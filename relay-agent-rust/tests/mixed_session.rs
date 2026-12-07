//! Exact v195 C# session gate and Rust FirestoreStore share one isolated CAS
//! endpoint. Only synthetic sessions; no actual Firebase or WMS access.
//! This is mixed-version SESSION evidence, not whole mixed-fleet parity.
#![cfg(windows)]
use supra_agent_core::{firestore_session::{Error,FirestoreStore,Request,Response,Transport},
    session_gate::{self,Claim,Session}};
use serde_json::{json,Value};
use std::{collections::HashMap,io::{BufRead,BufReader,Read,Write},net::{TcpListener,TcpStream},
    path::PathBuf,process::{Command,Stdio},sync::{Arc,atomic::{AtomicBool,AtomicUsize,Ordering}},
    thread::{self,JoinHandle},time::Duration};

const PREFIX:&str="https://firestore.googleapis.com/v1/projects/supra-inventory-beta/databases/(default)/documents";
const COLLECTION:&str="/relay_poc_agent_sessions/";
const RUST:&str="rust-instance";
const LEGACY:&str="legacy-instance";
const MAX:usize=32*1024;

fn decode(s:&str)->Option<String>{
    let mut out=Vec::new();let mut i=0;let b=s.as_bytes();
    while i<b.len(){
        if b[i]==b'%'{
            let code=u8::from_str_radix(std::str::from_utf8(b.get(i+1..i+3)?).ok()?,16).ok()?;
            out.push(code);i+=3;
        }else{out.push(b[i]);i+=1;}
    }
    String::from_utf8(out).ok()
}
#[derive(Default)]
struct Documents{docs:HashMap<String,Value>,seq:usize}
impl Documents{
    fn request(&mut self,method:&str,path:&str,auth:&str,body:&[u8])->(u16,Value){
        let invalid=|| (400,json!({"error":"FIXTURE_INVALID_REQUEST"}));
        let (path,query)=path.split_once('?').unwrap_or((path,""));
        let Some(uid)=path.strip_prefix(COLLECTION)else{return invalid();};
        if !matches!(uid,"uid-a"|"uid-b"|"uid-race")||auth!=format!("Bearer synthetic-{uid}"){
            return (403,json!({}));
        }
        let current=self.docs.get(uid);
        if method=="GET"{
            if !query.is_empty()||!body.is_empty(){return invalid();}
            return current.map(|d|(200,d.clone())).unwrap_or((404,Value::Null));
        }
        let pairs:Option<Vec<_>>=query.split('&').map(|p|{let (k,v)=p.split_once('=')?;Some((k,decode(v)?))}).collect();
        let Some(pairs)=pairs else{return invalid();};
        let exists=pairs.iter().filter(|(k,v)|*k=="currentDocument.exists"&&v=="false").count();
        let revs:Vec<_>=pairs.iter().filter(|(k,_)|*k=="currentDocument.updateTime").map(|(_,v)|v).collect();
        let masks:Vec<_>=pairs.iter().filter(|(k,_)|*k=="updateMask.fieldPaths").map(|(_,v)|v.as_str()).collect();
        if pairs.len()!=exists+revs.len()+masks.len(){return invalid();}
        let correct=match (exists,revs.as_slice(),current){
            (1,[],None)=>true,
            (0,[rev],Some(d))=>d["updateTime"].as_str()==Some(rev.as_str()),
            _=>false,
        };
        if method=="PATCH"{
            const FIELDS:[&str;5]=["firebase_uid","agent_instance_id","agent_admin_user_id","machine","claimed_at_ms"];
            if masks.len()!=5||FIELDS.iter().any(|k|masks.iter().filter(|v|*v==k).count()!=1){return invalid();}
            let Ok(v)=serde_json::from_slice::<Value>(body)else{return invalid();};
            let Some(fields)=v.get("fields").and_then(Value::as_object)else{return invalid();};
            if fields.len()!=5||FIELDS.iter().any(|k|!fields.contains_key(*k))||
                v.pointer("/fields/firebase_uid/stringValue").and_then(Value::as_str)!=Some(uid)||
                v.pointer("/fields/agent_admin_user_id/stringValue").and_then(Value::as_str)!=Some(uid)||
                !matches!(v.pointer("/fields/agent_instance_id/stringValue").and_then(Value::as_str),Some(RUST|LEGACY))||
                v.pointer("/fields/machine/stringValue").and_then(Value::as_str).is_none()||
                v.pointer("/fields/claimed_at_ms/integerValue").and_then(Value::as_str).and_then(|s|s.parse::<i64>().ok()).is_none(){
                return invalid();
            }
            if !correct{return (412,json!({}));}
            self.seq+=1;
            let doc=json!({"updateTime":format!("2026-12-07T00:00:00.{:09}Z",self.seq),"fields":fields});
            self.docs.insert(uid.into(),doc.clone());return (200,doc);
        }
        if method=="DELETE"&&masks.is_empty()&&exists==0&&revs.len()==1&&body.is_empty(){
            if !correct{return (412,json!({}));}
            self.docs.remove(uid);return (200,json!({}));
        }
        invalid()
    }
}
fn serve(mut stream:TcpStream,docs:&mut Documents)->std::io::Result<u16>{
    // Winsock accepted sockets can inherit the listener's nonblocking mode.
    // Each accepted connection must use bounded blocking I/O, not a timing race.
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(6)))?;
    stream.set_write_timeout(Some(Duration::from_secs(6)))?;
    let mut reader=BufReader::new(&mut stream);
    let mut line=String::new();reader.read_line(&mut line)?;
    let request:Vec<_>=line.trim_end().split_whitespace().map(str::to_owned).collect();
    if request.len()!=3{return Err(std::io::Error::other("fixture request"));}
    let mut auth=String::new();let mut len=0;let mut total=line.len();
    loop{
        line.clear();if reader.read_line(&mut line)?==0{return Err(std::io::Error::other("fixture EOF"));}
        total+=line.len();if total>MAX{return Err(std::io::Error::other("fixture header limit"));}
        if line=="\r\n"||line=="\n"{break;}
        if let Some((name,val))=line.split_once(':'){
            if name.eq_ignore_ascii_case("Authorization"){auth=val.trim().into();}
            if name.eq_ignore_ascii_case("Content-Length"){len=val.trim().parse::<usize>().map_err(std::io::Error::other)?;}
        }
    }
    if len>MAX{return Err(std::io::Error::other("fixture body limit"));}
    let mut body=vec![0;len];reader.read_exact(&mut body)?;drop(reader);
    let (status,value)=docs.request(&request[0],&request[1],&auth,&body);
    let body=serde_json::to_vec(&value).map_err(std::io::Error::other)?;
    let reason=match status{200=>"OK",404=>"Not Found",412=>"Precondition Failed",403=>"Forbidden",_=>"Bad Request"};
    // A single response buffer prevents the exact C# WebException path from
    // disposing its 404/412 response between separate header/body writes.
    let mut response=format!("HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len()).into_bytes();
    response.extend_from_slice(&body);
    stream.write_all(&response)?;stream.flush()?;Ok(status)
}
struct Server{port:u16,stop:Arc<AtomicBool>,requests:Arc<AtomicUsize>,invalid:Arc<AtomicUsize>,task:Option<JoinHandle<()>>}
impl Server{
    fn start()->Self{
        let listener=TcpListener::bind(("127.0.0.1",0)).unwrap();
        let port=listener.local_addr().unwrap().port();listener.set_nonblocking(true).unwrap();
        let stop=Arc::new(AtomicBool::new(false));let requests=Arc::new(AtomicUsize::new(0));let invalid=Arc::new(AtomicUsize::new(0));
        let (s,r,i)=(stop.clone(),requests.clone(),invalid.clone());
        let task=thread::spawn(move||{
            let mut docs=Documents::default();
            while !s.load(Ordering::Acquire){
                match listener.accept(){
                    Ok((stream,_))=>{
                        r.fetch_add(1,Ordering::Relaxed);
                        match serve(stream,&mut docs){
                            Ok(200|404|412)=>{},
                            Ok(status)=>{eprintln!("fixture rejected HTTP status={status}");i.fetch_add(1,Ordering::Relaxed);},
                            Err(e)=>{eprintln!("fixture I/O kind={:?} os={:?}",e.kind(),e.raw_os_error());i.fetch_add(1,Ordering::Relaxed);},
                        }
                    },
                    Err(e) if e.kind()==std::io::ErrorKind::WouldBlock=>thread::sleep(Duration::from_millis(5)),
                    Err(_)=>{i.fetch_add(1,Ordering::Relaxed);break;},
                }
            }
        });
        Self{port,stop,requests,invalid,task:Some(task)}
    }
}
impl Drop for Server{
    fn drop(&mut self){self.stop.store(true,Ordering::Release);if let Some(t)=self.task.take(){let _=t.join();}}
}
struct Loopback(u16);
impl Transport for Loopback{
    fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
        let path=r.url.strip_prefix(PREFIX).filter(|p|p.starts_with(COLLECTION)).ok_or(Error::InvalidDocument)?;
        if r.user_agent!="Agent-Auto-Confirm-Pick-Pack/D098"||r.timeout_ms!=8000||
            !r.token.starts_with("synthetic-")||!matches!(r.method,"GET"|"PATCH"|"DELETE")||
            r.safe_read_retry!=(r.method=="GET"){return Err(Error::InvalidDocument);}
        let mut stream=TcpStream::connect(("127.0.0.1",self.0)).map_err(|_|Error::Transport)?;
        stream.set_read_timeout(Some(Duration::from_secs(6))).map_err(|_|Error::Transport)?;
        stream.set_write_timeout(Some(Duration::from_secs(6))).map_err(|_|Error::Transport)?;
        let body=r.body.unwrap_or(&[]);
        write!(stream,"{} {} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",r.method,path,r.token,body.len()).map_err(|_|Error::Transport)?;
        stream.write_all(body).map_err(|_|Error::Transport)?;
        let mut bytes=Vec::new();stream.take(MAX as u64).read_to_end(&mut bytes).map_err(|_|Error::Transport)?;
        let end=bytes.windows(4).position(|w|w==b"\r\n\r\n").ok_or(Error::InvalidDocument)?;
        let header=std::str::from_utf8(&bytes[..end]).map_err(|_|Error::InvalidDocument)?;
        let status=header.lines().next().and_then(|l|l.split_whitespace().nth(1)).and_then(|s|s.parse().ok()).ok_or(Error::InvalidDocument)?;
        Ok(Response{status,body:bytes[end+4..].to_vec()})
    }
}
fn legacy(exe:&PathBuf,port:u16,op:&str,uid:&str,role:&str)->String{
    let output=Command::new(exe).args([&port.to_string(),op,uid,LEGACY,role])
        .stdin(Stdio::null()).stderr(Stdio::null()).output().expect("start exact-source legacy fixture");
    assert!(output.status.success(),"legacy session gate fixture failed: {:?}",output.status.code());
    String::from_utf8(output.stdout).expect("fixture result").trim().to_owned()
}
fn session<'a>(uid:&'a str,token:&'a str,role:&'a str)->Session<'a>{
    Session{firebase_uid:uid,app_user_id:uid,role,base_role:role,id_token:token}
}
#[test]
#[ignore="requires CI-compiled exact v195 session gate fixture"]
fn actual_v195_rust_shared_session_cas(){
    let exe=PathBuf::from(std::env::var_os("SUPRA_CI_LEGACY_SESSION_FIXTURE").expect("exact v195 fixture required"));
    assert!(exe.is_absolute()&&exe.is_file());
    let server=Server::start();let port=server.port;
    let mut store=FirestoreStore::new(Loopback(port));
    let a=session("uid-a","synthetic-uid-a","ADMIN");
    let b=session("uid-b","synthetic-uid-b","PICKPACK_ADMIN");
    let claim=|store:&mut FirestoreStore<Loopback>,s:&Session<'_>,force|session_gate::claim(store,s,RUST,"synthetic-pc",||1,force);
    assert_eq!(legacy(&exe,port,"claim","uid-a","ADMIN"),"CLAIMED");
    assert_eq!(claim(&mut store,&a,false).unwrap(),Claim::Conflict{existing_instance:LEGACY.into()});
    assert_eq!(claim(&mut store,&a,true).unwrap(),Claim::Claimed);
    assert_eq!(legacy(&exe,port,"current","uid-a","ADMIN"),"NOT_CURRENT");
    assert_eq!(legacy(&exe,port,"release","uid-a","ADMIN"),"RELEASE_ATTEMPTED");
    assert!(session_gate::is_current(&mut store,&a,RUST).unwrap());
    assert_eq!(legacy(&exe,port,"claim","uid-a","ADMIN"),format!("CONFLICT:{RUST}"));
    assert_eq!(legacy(&exe,port,"force","uid-a","ADMIN"),"CLAIMED");
    assert!(!session_gate::is_current(&mut store,&a,RUST).unwrap());
    session_gate::release(&mut store,&a,RUST).unwrap();
    assert_eq!(legacy(&exe,port,"current","uid-a","ADMIN"),"CURRENT");
    assert_eq!(claim(&mut store,&b,false).unwrap(),Claim::Claimed);
    assert_eq!(legacy(&exe,port,"current","uid-a","ADMIN"),"CURRENT");
    assert_eq!(legacy(&exe,port,"claim","uid-b","PICKPACK_ADMIN"),format!("CONFLICT:{RUST}"));
    let before=server.requests.load(Ordering::Relaxed);
    let denied=session("uid-b","synthetic-uid-b","PICKER");
    assert!(matches!(claim(&mut store,&denied,true),Err(session_gate::GateError::InvalidSession)));
    assert_eq!(legacy(&exe,port,"force","uid-b","PICKER"),"DENIED");
    assert_eq!(server.requests.load(Ordering::Relaxed),before);
    // Concurrent non-force admission: CAS must allow exactly one owner.
    let race=session("uid-race","synthetic-uid-race","ADMIN");
    let c=thread::scope(|s|{
        let job=s.spawn(||legacy(&exe,port,"claim","uid-race","ADMIN"));
        let rust=claim(&mut store,&race,false).unwrap();
        (job.join().unwrap(),rust)
    });
    match c{
        (legacy,Claim::Claimed)=>{assert_eq!(legacy,format!("CONFLICT:{RUST}"));assert!(session_gate::is_current(&mut store,&race,RUST).unwrap());},
        (legacy,Claim::Conflict{existing_instance})=>{assert_eq!(legacy,"CLAIMED");assert_eq!(existing_instance,LEGACY);assert_eq!(legacy_current(&exe,port),"CURRENT");},
    }
    session_gate::release(&mut store,&b,RUST).unwrap();
    assert_eq!(legacy(&exe,port,"claim","uid-b","PICKPACK_ADMIN"),"CLAIMED");
    assert_eq!(server.invalid.load(Ordering::Relaxed),0);
}
fn legacy_current(exe:&PathBuf,port:u16)->String{legacy(exe,port,"current","uid-race","ADMIN")}
