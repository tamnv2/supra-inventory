//! v195 FirestoreAgentSessionGate wire adapter.
//! No new collection, schema, auth route or provider resource.
//! Transport must use the registered Windows proxy path, authenticated TLS,
//! no redirects to an untrusted destination, and the v195 safe-read retry
//! policy. This module itself never opens a network connection.
use crate::session_gate::{Precondition,Record,Session,Store};
use serde_json::{json,Value};

const DOCUMENTS:&str="https://firestore.googleapis.com/v1/projects/supra-inventory-beta/databases/(default)/documents";
const USER_AGENT:&str="Agent-Auto-Confirm-Pick-Pack/D098";
const TIMEOUT_MS:u32=8000;
const MASK:&str="?updateMask.fieldPaths=firebase_uid&updateMask.fieldPaths=agent_instance_id&updateMask.fieldPaths=agent_admin_user_id&updateMask.fieldPaths=machine&updateMask.fieldPaths=claimed_at_ms";

#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Error { Transport, Http(u16), InvalidDocument, InvalidRevision }
pub struct Response {pub status:u16,pub body:Vec<u8>}
pub struct Request<'a> {
    pub method:&'static str,pub url:&'a str,pub token:&'a str,
    pub body:Option<&'a [u8]>,pub user_agent:&'static str,
    pub timeout_ms:u32,pub safe_read_retry:bool,pub component:&'static str,
}
/// Request deliberately has no Debug implementation (contains credentials).
/// Response bodies and tokens must not be persisted or logged by the caller.
pub trait Transport {
    fn send(&mut self,request:Request<'_>)->Result<Response,Error>;
}
pub struct FirestoreStore<T>{transport:T}
impl<T> FirestoreStore<T>{
    pub fn new(transport:T)->Self{Self{transport}}
    pub fn into_transport(self)->T{self.transport}
}
fn escape(s:&str)->String{
    let mut out=String::new();
    const HEX:&[u8;16]=b"0123456789ABCDEF";
    for b in s.bytes(){
        if b.is_ascii_alphanumeric() || matches!(b,b'-'|b'_'|b'.'|b'~'){out.push(b as char);}
        else{out.push('%');out.push(HEX[(b>>4) as usize] as char);out.push(HEX[(b&15) as usize] as char);}
    }
    out
}
fn document(uid:&str)->String{
    format!("{DOCUMENTS}/relay_poc_agent_sessions/{}",escape(uid))
}
fn success(status:u16)->bool{(200..300).contains(&status)}
fn parse_record(body:&[u8])->Result<Option<Record>,Error>{
    let doc:Value=serde_json::from_slice(body).map_err(|_|Error::InvalidDocument)?;
    if doc.is_null(){return Ok(None);}
    if !doc.is_object(){return Err(Error::InvalidDocument);}
    let value=|v:Option<&Value>|v.and_then(Value::as_str).unwrap_or("").to_owned();
    Ok(Some(Record{agent_instance_id:value(doc.pointer("/fields/agent_instance_id/stringValue")),
        update_time:value(doc.get("updateTime"))}))
}
impl<T:Transport> FirestoreStore<T>{
    fn send(&mut self,s:&Session<'_>,method:&'static str,url:&str,body:Option<&[u8]>,
        safe_read_retry:bool,component:&'static str)->Result<Response,Error>{
        self.transport.send(Request{method,url,token:s.id_token,body,user_agent:USER_AGENT,
            timeout_ms:TIMEOUT_MS,safe_read_retry,component})
    }
}
impl<T:Transport> Store for FirestoreStore<T>{
    type Error=Error;
    fn read(&mut self,s:&Session<'_>)->Result<Option<Record>,Error>{
        let r=self.send(s,"GET",&document(s.firebase_uid),None,true,"AGENT_SESSION_READ")?;
        if r.status==404{Ok(None)}
        else if success(r.status){parse_record(&r.body)}
        else{Err(Error::Http(r.status))}
    }
    fn claim_cas(&mut self,s:&Session<'_>,instance:&str,machine:&str,
        claimed_at_ms:i64,condition:Precondition<'_>)->Result<bool,Error>{
        let mut url=format!("{}{MASK}",document(s.firebase_uid));
        match condition{
            Precondition::Absent=>url.push_str("&currentDocument.exists=false"),
            Precondition::Revision(rev)=>{
                if rev.trim().is_empty(){return Err(Error::InvalidRevision);}
                url.push_str("&currentDocument.updateTime=");url.push_str(&escape(rev));
            }
        }
        let body=serde_json::to_vec(&json!({"fields":{
            "firebase_uid":{"stringValue":s.firebase_uid},
            "agent_instance_id":{"stringValue":instance},
            "agent_admin_user_id":{"stringValue":s.app_user_id},
            "machine":{"stringValue":machine},
            "claimed_at_ms":{"integerValue":claimed_at_ms.to_string()}
        }})).map_err(|_|Error::InvalidDocument)?;
        let r=self.send(s,"PATCH",&url,Some(&body),false,"AGENT_SESSION_CLAIM")?;
        match r.status{
            409|412=>Ok(false),
            status if success(status)=>Ok(true),
            status=>Err(Error::Http(status)),
        }
    }
    fn release_cas(&mut self,s:&Session<'_>,revision:&str)->Result<(),Error>{
        if revision.trim().is_empty(){return Err(Error::InvalidRevision);}
        let url=format!("{}?currentDocument.updateTime={}",document(s.firebase_uid),escape(revision));
        let r=self.send(s,"DELETE",&url,None,false,"AGENT_SESSION_RELEASE")?;
        if success(r.status){Ok(())}else{Err(Error::Http(r.status))}
    }
}

#[cfg(test)]
mod tests{
    use super::*;
    use crate::session_gate::{claim,is_current,release,Claim,GateError};
    use std::collections::VecDeque;
    struct Captured {method:String,url:String,body:Option<Value>,retry:bool,component:String}
    struct Synthetic {responses:VecDeque<Response>,calls:Vec<Captured>}
    impl Transport for Synthetic{
        fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
            assert_eq!(r.token,"synthetic");
            assert_eq!(r.user_agent,USER_AGENT);
            assert_eq!(r.timeout_ms,8000);
            self.calls.push(Captured{method:r.method.into(),url:r.url.into(),
                body:r.body.map(|b|serde_json::from_slice(b).unwrap()),
                retry:r.safe_read_retry,component:r.component.into()});
            self.responses.pop_front().ok_or(Error::Transport)
        }
    }
    fn session()->Session<'static>{
        Session{firebase_uid:"test/uid",app_user_id:"test-user",role:"ADMIN",base_role:"ADMIN",id_token:"synthetic"}
    }
    fn response(status:u16,body:Value)->Response{Response{status,body:serde_json::to_vec(&body).unwrap()}}
    fn record(id:&str)->Response{response(200,json!({"updateTime":"2026-12-06T00:00:00.123Z","fields":{"agent_instance_id":{"stringValue":id}}}))}
    fn store(responses:Vec<Response>)->FirestoreStore<Synthetic>{
        FirestoreStore::new(Synthetic{responses:responses.into(),calls:vec![]})
    }
    #[test]
    fn shared_uid_document_and_exact_legacy_payload(){
        let mut t=store(vec![response(404,Value::Null),response(200,json!({}))]);
        assert_eq!(claim(&mut t,&session(),"rust","pc",||123,false),Ok(Claim::Claimed));
        let t=t.into_transport();
        assert_eq!(t.calls[0].url,format!("{DOCUMENTS}/relay_poc_agent_sessions/test%2Fuid"));
        assert_eq!(t.calls[0].method,"GET");assert!(t.calls[0].retry);
        assert_eq!(t.calls[0].component,"AGENT_SESSION_READ");
        assert_eq!(t.calls[1].method,"PATCH");assert!(!t.calls[1].retry);
        assert!(t.calls[1].url.ends_with(&format!("{MASK}&currentDocument.exists=false")));
        assert_eq!(t.calls[1].body.as_ref().unwrap(),&json!({"fields":{
            "firebase_uid":{"stringValue":"test/uid"},"agent_instance_id":{"stringValue":"rust"},
            "agent_admin_user_id":{"stringValue":"test-user"},"machine":{"stringValue":"pc"},
            "claimed_at_ms":{"integerValue":"123"}
        }}));
    }
    #[test]
    fn conflict_and_replacement_share_cas_with_legacy(){
        let mut t=store(vec![record("legacy"),record("legacy"),response(412,Value::Null),
            record("legacy"),response(200,json!({})),record("rust"),record("rust"),record("rust")]);
        let s=session();
        assert_eq!(claim(&mut t,&s,"rust","pc",||1,false),Ok(Claim::Conflict{existing_instance:"legacy".into()}));
        assert_eq!(claim(&mut t,&s,"rust","pc",||2,true),Ok(Claim::Claimed));
        assert!(!is_current(&mut t,&s,"legacy").unwrap());
        release(&mut t,&s,"legacy").unwrap();
        assert!(is_current(&mut t,&s,"rust").unwrap());
        let t=t.into_transport();
        assert_eq!(t.calls.iter().filter(|r|r.method=="PATCH").count(),2);
        assert!(t.calls.iter().filter(|r|r.method=="PATCH").all(|r|
            r.url.ends_with("currentDocument.updateTime=2026-12-06T00%3A00%3A00.123Z")));
        assert!(!t.calls.iter().any(|r|r.method=="DELETE"));
    }
    #[test]
    fn release_never_unconditional_and_http_failure_propagates(){
        let mut t=store(vec![record("rust"),response(412,Value::Null),response(403,Value::Null)]);
        assert_eq!(release(&mut t,&session(),"rust"),Err(GateError::Transport(Error::Http(412))));
        assert_eq!(is_current(&mut t,&session(),"rust"),Err(GateError::Transport(Error::Http(403))));
        let t=t.into_transport();
        assert_eq!(t.calls[1].method,"DELETE");assert!(!t.calls[1].retry);
        assert!(t.calls[1].url.ends_with("?currentDocument.updateTime=2026-12-06T00%3A00%3A00.123Z"));
    }
}
