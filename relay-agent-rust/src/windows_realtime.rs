//! Native Firestore v1 Listen (D157 v195 pending query).
//! One cancellable, owner-labelled HTTP/2 gRPC stream; no WMS credentials,
//! no provider writes and no automatic runtime activation in this adapter.
//! The shared session/PRIMARY/lease fence belongs to SessionRuntime.
//! Official protobuf types: googleapis-tonic-google-firestore-v1 0.34.0.
#![cfg(windows)]
use crate::{auth::AuthenticatedSession,confirm_queue::Owner,confirm_runtime::ListenerBatch,
    confirm_wire::{self,Pending},ha_wire,usage_guard};
use googleapis_tonic_google_firestore_v1::google::firestore::v1 as fs;
use fs::{firestore_client::FirestoreClient,listen_request,listen_response,structured_query as q,target,value};
use prost_types::Timestamp;
use serde_json::{json,Map,Value};
use std::{collections::{HashMap,VecDeque},sync::{Arc,Mutex},thread::{self,JoinHandle},time::Duration};
use tokio::sync::{mpsc,oneshot};
use tokio_stream::wrappers::ReceiverStream;
use tonic::{Code,Request,Status,transport::{Channel,ClientTlsConfig,Endpoint}};
use crate::windows_http::GrpcRoute;
use tokio::io::{AsyncReadExt,AsyncWriteExt};
use tower_service::Service;
use hyper_util::rt::TokioIo;
type ProxyStream=TokioIo<tokio::net::TcpStream>;
const CONNECT_REQUEST:&[u8]=b"CONNECT firestore.googleapis.com:443 HTTP/1.1\r\nHost: firestore.googleapis.com:443\r\n\r\n";
fn connect_accepted(header:&[u8])->bool{
    if header.len()>8192||!header.ends_with(b"\r\n\r\n"){return false;}
    // Require a complete HTTP response. Reject malformed/folded headers,
    // embedded controls and extra status lines; no alternate route is tried.
    let Ok(text)=std::str::from_utf8(header)else{return false;};
    let Some(body)=text.strip_suffix("\r\n\r\n")else{return false;};
    let mut lines=body.split("\r\n");
    let Some(line)=lines.next()else{return false;};
    let mut words=line.splitn(3,' ');
    if !matches!(words.next(),Some("HTTP/1.0"|"HTTP/1.1"))||words.next()!=Some("200")||
        words.next().is_some_and(|reason|reason.bytes().any(|b|b<32||b==127)){return false;}
    lines.all(|line|{
        let Some((name,value))=line.split_once(':')else{return false;};
        !name.is_empty()&&name.bytes().all(|b|b.is_ascii_alphanumeric()||b"!#$%&'*+-.^`_|~".contains(&b))&&
            value.bytes().all(|b|b==9||b>=32&&b!=127)
    })
}
async fn proxy_connect(host:&str,port:u16)->std::io::Result<ProxyStream>{
    let result=tokio::time::timeout(Duration::from_secs(7),async{
        let mut socket=tokio::net::TcpStream::connect((host,port)).await?;
        socket.write_all(CONNECT_REQUEST).await?;
        // Read exactly through the bounded header. Never send credentials
        // or Firebase metadata until tonic's end-to-end TLS handshake.
        let mut header=Vec::with_capacity(512);
        while header.len()<8192{
            header.push(socket.read_u8().await?);
            if header.ends_with(b"\r\n\r\n"){break;}
        }
        if !connect_accepted(&header){return Err(std::io::Error::other("System proxy CONNECT rejected"));}
        Ok(TokioIo::new(socket))
    }).await;
    result.map_err(|_|std::io::Error::new(std::io::ErrorKind::TimedOut,"System proxy CONNECT timeout"))?
}
#[derive(Clone)]
struct ProxyConnector{host:String,port:u16}
impl Service<tonic::codegen::http::Uri> for ProxyConnector{
    type Response=ProxyStream;
    type Error=std::io::Error;
    type Future=std::pin::Pin<Box<dyn std::future::Future<Output=std::io::Result<ProxyStream>>+Send>>;
    fn poll_ready(&mut self,_:&mut std::task::Context<'_>)->std::task::Poll<std::io::Result<()>>{std::task::Poll::Ready(Ok(()))}
    fn call(&mut self,uri:tonic::codegen::http::Uri)->Self::Future{
        let host=self.host.clone();let port=self.port;
        Box::pin(async move{
            if uri.host()!=Some("firestore.googleapis.com")||uri.port_u16().is_some_and(|p|p!=443)||uri.scheme_str()!=Some("https"){
                return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied,"Unexpected Firestore target"));
            }
            proxy_connect(&host,port).await
        })
    }
}
async fn firestore_channel(route:GrpcRoute)->Result<Channel,Status>{
    let endpoint=Endpoint::from_static("https://firestore.googleapis.com").connect_timeout(Duration::from_secs(7))
        .tls_config(ClientTlsConfig::new().with_native_roots()).map_err(|_|Status::unavailable("TLS configuration unavailable"))?;
    match route{
        GrpcRoute::Direct=>endpoint.connect().await,
        GrpcRoute::HttpProxy{host,port}=>endpoint.connect_with_connector(ProxyConnector{host,port}).await,
    }.map_err(|_|Status::unavailable("Firestore route unavailable"))
}
const DATABASE:&str="projects/supra-inventory-beta/databases/(default)";
const TARGET:i32=157;
const CAPACITY:usize=256;
const MAX_DRAIN:usize=100;
type Wake=Arc<dyn Fn()+Send+Sync>;
fn timestamp(ms:i64)->Timestamp{Timestamp{seconds:ms.div_euclid(1000),nanos:(ms.rem_euclid(1000)*1_000_000)as i32}}
fn stamp(t:&Timestamp)->Option<String>{
    if !(0..1_000_000_000).contains(&t.nanos){return None;}
    let s=confirm_wire::utc_stamp(t.seconds.checked_mul(1000)?)?;
    Some(format!("{}.{:09}Z",s.get(..19)?,t.nanos))
}
fn pending_target(now:i64)->fs::ListenRequest{
    let filter=|field:&str,op:i32,v:value::ValueType|q::Filter{filter_type:Some(q::filter::FilterType::FieldFilter(
        q::FieldFilter{field:Some(q::FieldReference{field_path:field.into()}),op,
            value:Some(fs::Value{value_type:Some(v)})}))};
    let query=fs::StructuredQuery{
        from:vec![q::CollectionSelector{collection_id:"relay_poc_jobs".into(),all_descendants:false}],
        r#where:Some(q::Filter{filter_type:Some(q::filter::FilterType::CompositeFilter(q::CompositeFilter{
            op:1,filters:vec![filter("status",5,value::ValueType::StringValue("PENDING".into())),
                filter("created_at",4,value::ValueType::TimestampValue(timestamp(now.saturating_sub(confirm_wire::MAX_PENDING_MS))))]}))}),
        order_by:vec![q::Order{field:Some(q::FieldReference{field_path:"created_at".into()}),direction:1}],
        ..Default::default()
    };
    fs::ListenRequest{database:DATABASE.into(),target_change:Some(listen_request::TargetChange::AddTarget(fs::Target{
        target_type:Some(target::TargetType::Query(target::QueryTarget{parent:format!("{DATABASE}/documents"),
            query_type:Some(target::query_target::QueryType::StructuredQuery(query))})),
        target_id:TARGET,..Default::default()})),..Default::default()}
}
fn typed(v:&fs::Value,depth:usize)->Option<Value>{
    if depth>12{return None;}
    Some(match v.value_type.as_ref()?{
        value::ValueType::StringValue(s)=>json!({"stringValue":s}),
        value::ValueType::IntegerValue(n)=>json!({"integerValue":n.to_string()}),
        value::ValueType::BooleanValue(b)=>json!({"booleanValue":b}),
        value::ValueType::DoubleValue(n) if n.is_finite()=>json!({"doubleValue":n}),
        value::ValueType::TimestampValue(t)=>json!({"timestampValue":stamp(t)?}),
        value::ValueType::ArrayValue(a)=>{
            if a.values.len()>2000{return None;}
            json!({"arrayValue":{"values":a.values.iter().filter_map(|v|typed(v,depth+1)).collect::<Vec<_>>()}})
        },
        value::ValueType::MapValue(m)=>json!({"mapValue":{"fields":m.fields.iter().filter_map(|(k,v)|typed(v,depth+1).map(|v|(k.clone(),v))).collect::<Map<String,Value>>()}}),
        value::ValueType::NullValue(_)=>json!({"nullValue":null}),
        _=>return None,
    })
}
fn document(d:&fs::Document)->Option<Pending>{
    let fields=d.fields.iter().filter_map(|(k,v)|typed(v,0).map(|v|(k.clone(),v))).collect::<Map<String,Value>>();
    // Keep full nanosecond revision for the same REST CAS updateTime.
    confirm_wire::parse(&json!({"name":d.name,"updateTime":stamp(d.update_time.as_ref()?)?,"fields":fields}))
}
#[derive(Default)]
struct Inbox{ids:VecDeque<String>,docs:HashMap<String,Pending>,connected:bool,done:Option<Code>}
impl Inbox{
    fn push(&mut self,d:Pending)->bool{
        let id=d.id().to_owned();
        let was_empty=self.docs.is_empty();
        if !self.docs.contains_key(&id){self.ids.push_back(id.clone());}
        self.docs.insert(id,d);
        while self.ids.len()>CAPACITY{if let Some(id)=self.ids.pop_front(){self.docs.remove(&id);}}
        was_empty
    }
    fn remove(&mut self,id:&str){self.docs.remove(id);self.ids.retain(|x|x!=id);}
    fn clear(&mut self){self.ids.clear();self.docs.clear();}
    fn drain(&mut self)->Vec<Pending>{
        let mut out=Vec::new();
        while out.len()<MAX_DRAIN{
            let Some(id)=self.ids.pop_front()else{break;};
            if let Some(d)=self.docs.remove(&id){out.push(d);}
        }
        out
    }
}
fn remove_name(inbox:&mut Inbox,name:&str){
    if let Some(id)=name.strip_prefix(&format!("{DATABASE}/documents/relay_poc_jobs/")){inbox.remove(id);}
}
fn target_change_applies(ids:&[i32],target:i32)->bool{ids.is_empty()||ids.contains(&target)}
fn permanent(code:Code)->bool{matches!(code,Code::InvalidArgument|Code::PermissionDenied|Code::FailedPrecondition|Code::NotFound|Code::ResourceExhausted|Code::Unimplemented)}
async fn listen(session:Arc<AuthenticatedSession>,inbox:Arc<Mutex<Inbox>>,wake:Wake,route:GrpcRoute)->Result<(),Status>{
    let channel=firestore_channel(route).await?;
    let mut client=FirestoreClient::new(channel).max_decoding_message_size(2*1024*1024);
    let (send,recv)=mpsc::channel(1);
    send.send(pending_target(usage_guard::now_ms())).await.map_err(|_|Status::cancelled("Listen request closed"))?;
    let mut request=Request::new(ReceiverStream::new(recv));
    let mut auth=format!("Bearer {}",session.id_token).parse::<tonic::metadata::MetadataValue<_>>()
        .map_err(|_|Status::unauthenticated("Invalid token metadata"))?;
    auth.set_sensitive(true);
    request.metadata_mut().insert("authorization",auth);
    request.metadata_mut().insert("google-cloud-resource-prefix",DATABASE.parse().map_err(|_|Status::internal("Invalid database"))?);
    request.metadata_mut().insert("x-goog-request-params",format!("database={}",ha_wire::escape(DATABASE)).parse()
        .map_err(|_|Status::internal("Invalid routing metadata"))?);
    // Keep sender alive: this is a bidirectional RPC, not a half-closed
    // REST request. No additional target or client heartbeat is invented.
    let mut stream=tokio::time::timeout(Duration::from_secs(12),client.listen(request)).await
        .map_err(|_|Status::deadline_exceeded("Listen open timeout"))??.into_inner();
    usage_guard::record_listener_event("PENDING","OPEN");
    loop{
        let Some(response)=stream.message().await? else{break;};
        if !usage_guard::allow_fast_path(){return Err(Status::resource_exhausted("Local read margin"));}
        let mut notify=false;
        {
            let mut state=inbox.lock().map_err(|_|Status::internal("Inbox unavailable"))?;
            match response.response_type{
                Some(listen_response::ResponseType::TargetChange(t))=>{
                    if !target_change_applies(&t.target_ids,TARGET){continue;}
                    if let Some(cause)=t.cause{if cause.code!=0{return Err(Status::new(Code::from_i32(cause.code),"Target rejected"));}}
                    // RESET invalidates queued target evidence. A REMOVE
                    // without a cause still ends this owned target.
                    if t.target_change_type==4{state.clear();}
                    if t.target_change_type==2{return Err(Status::unavailable("Target removed"));}
                },
                Some(listen_response::ResponseType::DocumentChange(c))=>{
                    if let Some(d)=c.document{
                        let _=usage_guard::record_pending_callback(false);
                        if c.removed_target_ids.contains(&TARGET){remove_name(&mut state,&d.name);}
                        else if c.target_ids.contains(&TARGET){if let Some(p)=document(&d){notify|=state.push(p);}}
                    }else{usage_guard::record_listener();}
                },
                Some(listen_response::ResponseType::DocumentRemove(d))=>{
                    let _=usage_guard::record_pending_callback(true);remove_name(&mut state,&d.document);
                },
                Some(listen_response::ResponseType::DocumentDelete(d))=>{
                    // Retain the stricter existing safety estimate for deletes.
                    usage_guard::record_listener();remove_name(&mut state,&d.document);
                },
                _=>{},
            }
            if !state.connected{
                state.connected=true;notify=true;
                usage_guard::record_listener_event("PENDING","CONNECTED");
            }
        }
        if notify{wake();}
    }
    drop(send);
    Err(Status::unavailable("Listen stream ended"))
}
pub struct PendingListener{
    owner:Owner,inbox:Arc<Mutex<Inbox>>,cancel:Option<oneshot::Sender<()>>,task:Option<JoinHandle<()>>,wake:Wake,
}
impl PendingListener{
    /// The runtime verifies current shared session, PRIMARY generation and
    /// lease before calling. An owner label is immutable for the stream.
    pub(crate) fn start(session:Arc<AuthenticatedSession>,owner:Owner,wake:Wake)->std::io::Result<Self>{
        if session.firebase_uid!=owner.firebase_uid||session.app_user_id!=owner.app_user||owner.generation.is_empty()||
            owner.instance.is_empty()||session.expires_at_ms<=usage_guard::now_ms()||!usage_guard::allow_fast_path(){
            return Err(std::io::Error::other("LISTEN_OWNER_UNVERIFIED"));
        }
        let inbox=Arc::new(Mutex::new(Inbox::default()));let inner=inbox.clone();
        let (cancel,mut stop)=oneshot::channel();
        let worker_wake=wake.clone();
        let task=thread::Builder::new().name("supra-confirm-listen".into()).spawn(move||{
            let wake=worker_wake;
            let code=if let Some(route)=crate::windows_http::firestore_grpc_route(){match tokio::runtime::Builder::new_current_thread().enable_all().build(){
                Ok(runtime)=>{
                    let result=runtime.block_on(async{
                        tokio::select!{
                            _=&mut stop=>Code::Cancelled,
                            r=listen(session,inner.clone(),wake.clone(),route)=>{
                                match r{
                                    Err(e)=>{
                                        let code=e.code();
                                        if !matches!(code,Code::Unauthenticated|Code::Cancelled)&&
                                            !matches!(e.message(),"Local read margin"|"Listen stream ended"){
                                            usage_guard::record_listener_event("PENDING","FAILED");
                                        }
                                        code
                                    },
                                    Ok(())=>Code::Unavailable,
                                }
                            },
                        }
                    });
                    runtime.shutdown_timeout(Duration::from_millis(1500));result
                },
                Err(_)=>Code::Unavailable,
            }}else{Code::Unavailable};
            if let Ok(mut state)=inner.lock(){state.connected=false;state.done=Some(code);}
            wake();
        })?;
        Ok(Self{owner,inbox,cancel:Some(cancel),task:Some(task),wake})
    }
    pub fn owner(&self)->&Owner{&self.owner}
    pub fn connected(&self)->bool{self.inbox.lock().is_ok_and(|s|s.connected)}
    pub fn finished(&self)->Option<Code>{self.inbox.lock().ok().and_then(|s|s.done)}
    pub fn drain(&mut self)->Option<ListenerBatch>{
        // A single wake is coalesced while the inbox is non-empty. After
        // draining at most 100, explicitly wake the serialized consumer
        // again for any remaining documents; never invoke it under the lock.
        let (docs,remaining)={
            let mut state=self.inbox.lock().ok()?;
            let docs=state.drain();
            (docs,!state.docs.is_empty())
        };
        if remaining{(self.wake)();}
        if docs.is_empty(){None}else{Some(ListenerBatch{owner:self.owner.clone(),docs})}
    }
    pub fn has_pending(&self)->bool{self.inbox.lock().is_ok_and(|s|!s.docs.is_empty())}
    pub(crate) fn pending_probe(&self)->Arc<dyn Fn()->bool+Send+Sync>{let inbox=self.inbox.clone();Arc::new(move||inbox.lock().map_or(true,|s|!s.docs.is_empty()||s.done.is_some()))}
    pub fn stop(&mut self)->std::thread::Result<()>{
        if let Some(cancel)=self.cancel.take(){let _=cancel.send(());}
        let result=self.task.take().map_or(Ok(()),JoinHandle::join);
        if let Ok(mut s)=self.inbox.lock(){s.clear();s.connected=false;}
        result
    }
}
impl Drop for PendingListener{fn drop(&mut self){let _=self.stop();}}
/// Reconnect policy belongs to the authenticated owner, not a stream holding
/// an old token. Permanent errors cool down; auth failure requests refresh.
#[derive(Default)]
pub struct Reconnect{owner:Option<Owner>,next:i64,backoff:i64}
impl Reconnect{
    pub fn due(&mut self,owner:&Owner,now:i64)->bool{
        if self.owner.as_ref()!=Some(owner){self.owner=Some(owner.clone());self.next=0;self.backoff=2000;}
        now>=self.next
    }
    pub fn accepted(&mut self){self.backoff=2000;}
    pub fn failed(&mut self,code:Code,now:i64){
        let wait=if permanent(code){300_000}else if matches!(code,Code::Unauthenticated|Code::Cancelled){2000}else{self.backoff.clamp(2000,60_000)};
        self.next=now.saturating_add(wait);
        self.backoff=if permanent(code)||matches!(code,Code::Unauthenticated|Code::Cancelled){2000}else{(wait*2).min(60_000)};
    }
}
// Existing v195 AgentSync and D157 Owner-consent observations share the
// existing connection; ordinary Agents retain the two-document target.
// Owner-only vps_reclaim is the existing exact document, never a scan.
const SYNC_TARGET:i32=134;
const AGENT_SYNC:&str="projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination/agent_sync";
const PICKER_SYNC:&str="projects/supra-inventory-beta/databases/(default)/documents/picker_presence_projection/current";
const PRIMARY_HANDOFF:&str="projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination/primary_handoff";
const VPS_RECLAIM:&str="projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination/vps_reclaim";
fn sync_target(owner:bool)->fs::ListenRequest{
    let mut documents=vec![AGENT_SYNC.into(),PICKER_SYNC.into(),PRIMARY_HANDOFF.into()];
    if owner{documents.push(VPS_RECLAIM.into());}
    fs::ListenRequest{database:DATABASE.into(),target_change:Some(listen_request::TargetChange::AddTarget(fs::Target{
        target_type:Some(target::TargetType::Documents(target::DocumentsTarget{documents})),
        target_id:SYNC_TARGET,..Default::default()})),..Default::default()}
}
#[derive(Default)]
struct SyncInbox{agent:Option<SyncAgentDoc>,picker:Option<Value>,picker_current:Option<Arc<Value>>,picker_ready:bool,reclaim:Option<Option<crate::vps_wire::Reclaim>>,
    handoff:Option<Option<crate::handoff::Handoff>>,support:Option<Option<crate::handoff::SupportRequest>>,drive:crate::windows_log_delivery::ReceiptQueue,connected:bool,done:Option<Code>,invalidated:bool}
impl SyncInbox{
    fn invalidate(&mut self){
        self.agent=None;self.picker=None;self.picker_current=None;self.picker_ready=false;self.reclaim=Some(None);self.handoff=Some(None);self.support=Some(None);self.invalidated=true;
    }
    fn remove_document(&mut self,name:&str,owner:bool)->bool{
        match name{
            PRIMARY_HANDOFF=>{self.handoff=Some(None);self.support=Some(None);true},
            VPS_RECLAIM if owner=>{self.reclaim=Some(None);true},
            AGENT_SYNC|PICKER_SYNC=>{self.invalidate();true},
            _=>false,
        }
    }
}
pub(crate) struct SyncAgentDoc{pub fields:Value,pub revision:String}
pub(crate) struct SyncBatch{pub agent:Option<SyncAgentDoc>,pub picker:Option<Value>,
    pub reclaim:Option<Option<crate::vps_wire::Reclaim>>,pub handoff:Option<Option<crate::handoff::Handoff>>,pub support:Option<Option<crate::handoff::SupportRequest>>,pub drive:Vec<crate::windows_log_delivery::DriveReceipt>,pub invalidated:bool}
async fn sync_listen(session:Arc<AuthenticatedSession>,instance:String,inbox:Arc<Mutex<SyncInbox>>,wake:Wake,route:GrpcRoute)->Result<(),Status>{
    let channel=firestore_channel(route).await?;
    let mut client=FirestoreClient::new(channel).max_decoding_message_size(2*1024*1024);
    let (send,recv)=mpsc::channel(1);
    let owner=crate::vps_reclaim::is_owner(&session.login_name,&session.role,&session.base_role);
    send.send(sync_target(owner)).await.map_err(|_|Status::cancelled("Listen request closed"))?;
    let mut request=Request::new(ReceiverStream::new(recv));
    let mut auth=format!("Bearer {}",session.id_token).parse::<tonic::metadata::MetadataValue<_>>()
        .map_err(|_|Status::unauthenticated("Invalid token metadata"))?;
    auth.set_sensitive(true);request.metadata_mut().insert("authorization",auth);
    request.metadata_mut().insert("google-cloud-resource-prefix",DATABASE.parse().map_err(|_|Status::internal("Invalid database"))?);
    request.metadata_mut().insert("x-goog-request-params",format!("database={}",ha_wire::escape(DATABASE)).parse()
        .map_err(|_|Status::internal("Invalid routing metadata"))?);
    let mut stream=tokio::time::timeout(Duration::from_secs(12),client.listen(request)).await
        .map_err(|_|Status::deadline_exceeded("Listen open timeout"))??.into_inner();
    usage_guard::record_listener_event("AGENT_SYNC","OPEN");
    usage_guard::record_listener_event("HANDOFF","OPEN");
    while let Some(response)=stream.message().await?{
        let mut notify=false;
        {
            let mut state=inbox.lock().map_err(|_|Status::internal("Inbox unavailable"))?;
            match response.response_type{
                Some(listen_response::ResponseType::TargetChange(t))=>{
                    if !target_change_applies(&t.target_ids,SYNC_TARGET){continue;}
                    if let Some(c)=t.cause{if c.code!=0{return Err(Status::new(Code::from_i32(c.code),"Sync target rejected"));}}
                    if t.target_change_type==2{return Err(Status::unavailable("Sync target removed"));}
                    if t.target_change_type==4{state.invalidate();notify=true;}
                    if t.target_change_type==3{state.picker_ready=true;notify=true;}
                },
                Some(listen_response::ResponseType::DocumentChange(c))=>{
                    if let Some(d)=c.document{
                        usage_guard::record_sync_callback(match d.name.as_str(){AGENT_SYNC=>"AGENT_SYNC_LISTEN_EVENT",PICKER_SYNC=>"PICKER_PRESENCE_LISTEN_EVENT",PRIMARY_HANDOFF=>"D157_HANDOFF_LISTEN_EVENT",VPS_RECLAIM if owner=>"D169_VPS_RECLAIM_LISTEN_EVENT",_=>"unknown"});
                        if c.removed_target_ids.contains(&SYNC_TARGET){
                            notify|=state.remove_document(&d.name,owner);
                        }else if !c.target_ids.contains(&SYNC_TARGET){continue;}
                        else if d.name==PRIMARY_HANDOFF{
                            let fields=Value::Object(d.fields.iter().filter_map(|(k,v)|typed(v,0).map(|v|(k.clone(),v))).collect());
                            state.handoff=Some(d.update_time.as_ref().and_then(stamp).and_then(|rev|crate::handoff::parse(&fields,&rev).ok()));
                            state.support=Some(crate::handoff::parse_support(&fields));if let Some(r)=crate::windows_log_delivery::parse_drive_receipt(&fields).filter(|r|r.belongs_to(&instance)){state.drive.push(r);}notify=true;
                        }else if owner&&d.name==VPS_RECLAIM{
                            let fields=Value::Object(d.fields.iter().filter_map(|(k,v)|typed(v,0).map(|v|(k.clone(),v))).collect());
                            state.reclaim=Some(d.update_time.as_ref().and_then(stamp)
                                .and_then(|rev|crate::vps_wire::parse_request(&fields,&rev).ok()));
                            notify=true;
                        }else if d.name==AGENT_SYNC||d.name==PICKER_SYNC{
                            let fields=Value::Object(d.fields.iter().filter_map(|(k,v)|typed(v,0).map(|v|(k.clone(),v))).collect());
                            if d.name==AGENT_SYNC{
                                if let Some(revision)=d.update_time.as_ref().and_then(stamp){state.agent=Some(SyncAgentDoc{fields,revision});}
                            }else{state.picker_current=Some(Arc::new(fields.clone()));state.picker=Some(fields);}
                            notify=true;
                        }
                    }else{usage_guard::record_listener();}
                },
                Some(listen_response::ResponseType::DocumentDelete(d))=>{
                    usage_guard::record_listener();
                    notify|=state.remove_document(&d.document,owner);
                },
                Some(listen_response::ResponseType::DocumentRemove(d))=>{
                    usage_guard::record_listener();
                    notify|=state.remove_document(&d.document,owner);
                },
                _=>{},
            }
            if !state.connected{state.connected=true;notify=true;usage_guard::record_listener_event("AGENT_SYNC","CONNECTED");}
        }
        if notify{wake();}
    }
    usage_guard::record_listener_event("AGENT_SYNC","ENDED");
    drop(send);Err(Status::unavailable("Sync stream ended"))
}
pub(crate) struct PickerProjection{fields:Arc<Value>,inbox:Arc<Mutex<SyncInbox>>}
impl PickerProjection{
    pub fn fields(&self)->&Value{&self.fields}
    pub fn current(&self)->bool{self.inbox.lock().is_ok_and(|s|s.connected&&s.picker_ready&&!s.invalidated&&s.done.is_none()&&s.picker_current.as_ref().is_some_and(|v|Arc::ptr_eq(v,&self.fields)))}
}
pub(crate) struct SyncListener{inbox:Arc<Mutex<SyncInbox>>,cancel:Option<oneshot::Sender<()>>,task:Option<JoinHandle<()>>}
impl SyncListener{
    pub(crate) fn start(session:Arc<AuthenticatedSession>,instance:String,wake:Wake)->std::io::Result<Self>{
        if session.firebase_uid.is_empty()||session.app_user_id.is_empty()||session.expires_at_ms<=usage_guard::now_ms(){
            return Err(std::io::Error::other("SYNC_SESSION_UNVERIFIED"));
        }
        let inbox=Arc::new(Mutex::new(SyncInbox::default()));let inner=inbox.clone();
        let (cancel,mut stop)=oneshot::channel();
        let task=thread::Builder::new().name("supra-agent-sync".into()).spawn(move||{
            let code=if let Some(route)=crate::windows_http::firestore_grpc_route(){match tokio::runtime::Builder::new_current_thread().enable_all().build(){
                Ok(runtime)=>{
                    let code=runtime.block_on(async{tokio::select!{
                        _=&mut stop=>Code::Cancelled,
                        r=sync_listen(session,instance,inner.clone(),wake.clone(),route)=>r.err().map_or(Code::Unavailable,|e|{if e.code()!=Code::Cancelled&&e.message()!="Sync stream ended"{usage_guard::record_listener_event("AGENT_SYNC","FAILED");}e.code()})
                    }});
                    runtime.shutdown_timeout(Duration::from_millis(1500));code
                },
                Err(_)=>Code::Unavailable,
            }}else{Code::Unavailable};
            if let Ok(mut s)=inner.lock(){s.connected=false;s.done=Some(code);}
            wake();
        })?;
        Ok(Self{inbox,cancel:Some(cancel),task:Some(task)})
    }
    pub(crate) fn connected(&self)->bool{self.inbox.lock().is_ok_and(|s|s.connected)}
    pub(crate) fn finished(&self)->Option<Code>{self.inbox.lock().ok().and_then(|s|s.done)}
    pub(crate) fn picker_projection(&self)->Option<PickerProjection>{
        let s=self.inbox.lock().ok()?;
        if !s.connected||!s.picker_ready||s.invalidated||s.done.is_some(){return None;}
        Some(PickerProjection{fields:s.picker_current.clone()?,inbox:self.inbox.clone()})
    }
    pub(crate) fn drain(&mut self)->Option<SyncBatch>{
        let mut s=self.inbox.lock().ok()?;
        if s.agent.is_none()&&s.picker.is_none()&&s.reclaim.is_none()&&s.handoff.is_none()&&s.support.is_none()&&s.drive.is_empty()&&!s.invalidated{return None;}
        Some(SyncBatch{agent:s.agent.take(),picker:s.picker.take(),reclaim:s.reclaim.take(),handoff:s.handoff.take(),support:s.support.take(),drive:s.drive.drain(),invalidated:std::mem::take(&mut s.invalidated)})
    }
    pub(crate) fn stop(&mut self)->std::thread::Result<()>{
        if let Some(cancel)=self.cancel.take(){let _=cancel.send(());}
        let result=self.task.take().map_or(Ok(()),JoinHandle::join);
        if let Ok(mut s)=self.inbox.lock(){*s=SyncInbox::default();}
        result
    }
}
impl Drop for SyncListener{fn drop(&mut self){let _=self.stop();}}

const LOCK_TARGET:i32=140;
use std::sync::atomic::{AtomicU64,Ordering};
use crate::rate_wire::LockView;
fn lock_target(now:i64)->fs::ListenRequest{
    let query=fs::StructuredQuery{
        from:vec![q::CollectionSelector{collection_id:"relay_poc_rate_limits".into(),all_descendants:false}],
        r#where:Some(q::Filter{filter_type:Some(q::filter::FilterType::FieldFilter(q::FieldFilter{
            field:Some(q::FieldReference{field_path:"locked_until_ms".into()}),op:3,
            value:Some(fs::Value{value_type:Some(value::ValueType::IntegerValue(now))})}))}),..Default::default()};
    fs::ListenRequest{database:DATABASE.into(),target_change:Some(listen_request::TargetChange::AddTarget(fs::Target{
        target_type:Some(target::TargetType::Query(target::QueryTarget{parent:format!("{DATABASE}/documents"),
            query_type:Some(target::query_target::QueryType::StructuredQuery(query))})),target_id:LOCK_TARGET,..Default::default()})),..Default::default()}
}
#[derive(Default)]struct LockInbox{docs:HashMap<String,LockView>,ready:bool,done:Option<Code>}
fn lock_revision(epoch:&AtomicU64,ready:bool){let _=epoch.try_update(Ordering::AcqRel,Ordering::Acquire,|v|Some((v.wrapping_add(2)&!1)|u64::from(ready)));}
async fn lock_listen(session:Arc<AuthenticatedSession>,inbox:Arc<Mutex<LockInbox>>,epoch:Arc<AtomicU64>,wake:Wake,route:GrpcRoute)->Result<(),Status>{
    let channel=firestore_channel(route).await?;
    let mut client=FirestoreClient::new(channel).max_decoding_message_size(2*1024*1024);
    let (send,recv)=mpsc::channel(1);
    send.send(lock_target(usage_guard::now_ms())).await.map_err(|_|Status::cancelled("Listen request closed"))?;
    let mut request=Request::new(ReceiverStream::new(recv));
    let mut auth=format!("Bearer {}",session.id_token).parse::<tonic::metadata::MetadataValue<_>>()
        .map_err(|_|Status::unauthenticated("Invalid token metadata"))?;
    auth.set_sensitive(true);request.metadata_mut().insert("authorization",auth);
    request.metadata_mut().insert("google-cloud-resource-prefix",DATABASE.parse().map_err(|_|Status::internal("Invalid database"))?);
    request.metadata_mut().insert("x-goog-request-params",format!("database={}",ha_wire::escape(DATABASE)).parse()
        .map_err(|_|Status::internal("Invalid routing metadata"))?);
    let mut stream=tokio::time::timeout(Duration::from_secs(12),client.listen(request)).await
        .map_err(|_|Status::deadline_exceeded("Listen open timeout"))??.into_inner();
    while let Some(response)=stream.message().await?{
        let mut notify=false;
        {
            let mut state=inbox.lock().map_err(|_|Status::internal("Inbox unavailable"))?;
            match response.response_type{
                Some(listen_response::ResponseType::TargetChange(t))=>{
                    if let Some(c)=t.cause{if c.code!=0{return Err(Status::new(Code::from_i32(c.code),"Lock target rejected"));}}
                    if t.target_change_type==2{return Err(Status::unavailable("Lock target removed"));}
                    if t.target_change_type==4{state.docs.clear();state.ready=false;notify=true;}
                    if t.target_change_type==3&&!state.ready{state.ready=true;notify=true;}
                },
                Some(listen_response::ResponseType::DocumentChange(c))=>{
                    usage_guard::record_listener();
                    if let Some(d)=c.document{
                        if c.removed_target_ids.contains(&LOCK_TARGET){state.docs.remove(&d.name);notify=true;}
                        else if c.target_ids.contains(&LOCK_TARGET){
                            let fields=Value::Object(d.fields.iter().filter_map(|(k,v)|typed(v,0).map(|v|(k.clone(),v))).collect());
                            if let Some(v)=crate::rate_wire::parse_lock(&d.name,&fields){state.docs.insert(d.name,v);}else{state.docs.remove(&d.name);}
                            // Even unchanged display fields can mean rate-state revision changed.
                            notify=true;
                        }
                    }
                },
                Some(listen_response::ResponseType::DocumentRemove(d))=>{usage_guard::record_listener();state.docs.remove(&d.document);notify=true;},
                Some(listen_response::ResponseType::DocumentDelete(d))=>{usage_guard::record_listener();state.docs.remove(&d.document);notify=true;},
                _=>{},
            }
            if notify{lock_revision(&epoch,state.ready);}
        }
        if notify{wake();}
    }
    drop(send);Err(Status::unavailable("Lock stream ended"))
}
pub(crate) struct LockListener{inbox:Arc<Mutex<LockInbox>>,cancel:Option<oneshot::Sender<()>>,task:Option<JoinHandle<()>>}
impl LockListener{
    pub(crate) fn start(session:Arc<AuthenticatedSession>,epoch:Arc<AtomicU64>,wake:Wake)->std::io::Result<Self>{
        if session.firebase_uid.is_empty()||session.app_user_id.is_empty()||!matches!(session.role.as_str(),"ADMIN"|"PICKPACK_ADMIN")||session.role!=session.base_role||session.expires_at_ms<=usage_guard::now_ms(){return Err(std::io::Error::other("LOCK_SESSION_UNVERIFIED"));}
        let inbox=Arc::new(Mutex::new(LockInbox::default()));let inner=inbox.clone();let (cancel,mut stop)=oneshot::channel();
        let task=thread::Builder::new().name("supra-picker-locks".into()).spawn(move||{
            let code=if let Some(route)=crate::windows_http::firestore_grpc_route(){match tokio::runtime::Builder::new_current_thread().enable_all().build(){
                Ok(runtime)=>{let code=runtime.block_on(async{tokio::select!{_=&mut stop=>Code::Cancelled,
                    r=lock_listen(session,inner.clone(),epoch.clone(),wake.clone(),route)=>r.err().map_or(Code::Unavailable,|e|e.code())}});
                    runtime.shutdown_timeout(Duration::from_millis(1500));code},
                Err(_)=>Code::Unavailable,
            }}else{Code::Unavailable};
            if let Ok(mut s)=inner.lock(){s.ready=false;s.docs.clear();s.done=Some(code);}
            lock_revision(&epoch,false);wake();
        })?;
        Ok(Self{inbox,cancel:Some(cancel),task:Some(task)})
    }
    pub(crate) fn ready(&self)->bool{self.inbox.lock().is_ok_and(|s|s.ready)}
    pub(crate) fn finished(&self)->Option<Code>{self.inbox.lock().ok().and_then(|s|s.done)}
    pub(crate) fn snapshot(&self,now:i64)->Vec<LockView>{
        let Ok(s)=self.inbox.lock()else{return vec![];};if !s.ready{return vec![];}
        let mut v:Vec<_>=s.docs.values().filter(|v|v.until>now).cloned().collect();
        v.sort_by(|a,b|a.until.cmp(&b.until).then(a.key.cmp(&b.key)));v
    }
    pub(crate) fn stop(&mut self)->std::thread::Result<()>{
        if let Some(c)=self.cancel.take(){let _=c.send(());}self.task.take().map_or(Ok(()),JoinHandle::join)
    }
}
impl Drop for LockListener{fn drop(&mut self){let _=self.stop();}}

pub(crate) fn sync_retry(code:Code,backoff:i64)->(i64,i64){
    if permanent(code){(300_000,2000)}else if matches!(code,Code::Unauthenticated|Code::Cancelled){(2000,2000)}
    else{let wait=backoff.clamp(2000,60_000);(wait,(wait*2).min(60_000))}
}
#[cfg(test)]
mod tests{
    #[tokio::test(flavor="current_thread")]
    async fn system_proxy_connect_uses_only_firestore_and_rejects_auth_challenge(){
        use super::*;
        for (reply,expected) in [(b"HTTP/1.1 200 Connection Established\r\n\r\n".as_slice(),true),(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n".as_slice(),false)]{
            let server=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port=server.local_addr().unwrap().port();
            let task=tokio::spawn(async move{
                let (mut stream,_)=server.accept().await.unwrap();
                let mut request=vec![0;CONNECT_REQUEST.len()];
                stream.read_exact(&mut request).await.unwrap();assert_eq!(request,CONNECT_REQUEST);
                stream.write_all(reply).await.unwrap();
            });
            assert_eq!(proxy_connect("127.0.0.1",port).await.is_ok(),expected);
            task.await.unwrap();
        }
        assert!(!connect_accepted(b"HTTP/1.1 2000 invalid\r\n\r\n"));
        assert!(!connect_accepted(b"HTTP/1.1 200 incomplete"));
        assert!(connect_accepted(b"HTTP/1.0 200 OK\r\nProxy-Agent: fixture\r\n\r\n"));
        for bad in [b"HTTP/1.1 200 OK\r\nHTTP/1.1 407 Denied\r\n\r\n".as_slice(),
            b"HTTP/1.1 200 OK\r\n folded: value\r\n\r\n".as_slice(),
            b"HTTP/1.1 200 OK\nInjected: value\r\n\r\n".as_slice(),
            b"HTTP/1.1 200 OK\r\nX: bad\x00value\r\n\r\n".as_slice()]{
            assert!(!connect_accepted(bad));
        }
    }
    #[test]fn picker_snapshot_is_invalidated_on_reset(){
        use super::*;let fields=Arc::new(json!({}));
        let inbox=Arc::new(Mutex::new(SyncInbox{picker_current:Some(fields.clone()),picker_ready:true,connected:true,..Default::default()}));
        let snapshot=PickerProjection{fields,inbox:inbox.clone()};assert!(snapshot.current());
        inbox.lock().unwrap().invalidate();assert!(!snapshot.current());
    }
    #[test]fn sync_reset_and_removal_clear_stale_unconsumed_hints(){
        use super::*;
        let mut s=SyncInbox::default();
        s.agent=Some(SyncAgentDoc{fields:json!({}),revision:"fixture".into()});
        s.picker=Some(json!({}));
        assert!(!s.remove_document("unrelated",true));assert!(s.agent.is_some());
        assert!(!s.remove_document(VPS_RECLAIM,false));assert!(s.reclaim.is_none());
        assert!(s.remove_document(PICKER_SYNC,false));assert!(s.invalidated);
        assert!(s.agent.is_none()&&s.picker.is_none());
        assert!(matches!(s.reclaim,Some(None))&&matches!(s.handoff,Some(None))&&matches!(s.support,Some(None)));
        s.invalidated=false;s.reclaim=None;
        assert!(s.remove_document(VPS_RECLAIM,true));assert!(matches!(s.reclaim,Some(None)));assert!(!s.invalidated);
    }
    #[test]fn sync_target_is_exact_and_retry_is_bounded(){
        let r=super::sync_target(false);
        let Some(super::listen_request::TargetChange::AddTarget(t))=r.target_change else{panic!()};
        assert_eq!(t.target_id,134);
        let Some(super::target::TargetType::Documents(d))=t.target_type else{panic!()};
        assert_eq!(d.documents,vec![super::AGENT_SYNC.to_owned(),super::PICKER_SYNC.to_owned(),super::PRIMARY_HANDOFF.to_owned()]);
        let r=super::sync_target(true);
        let Some(super::listen_request::TargetChange::AddTarget(t))=r.target_change else{panic!()};
        let Some(super::target::TargetType::Documents(d))=t.target_type else{panic!()};
        assert_eq!(d.documents,vec![super::AGENT_SYNC.to_owned(),super::PICKER_SYNC.to_owned(),super::PRIMARY_HANDOFF.to_owned(),super::VPS_RECLAIM.to_owned()]);
        assert_eq!(super::sync_retry(tonic::Code::PermissionDenied,2000),(300000,2000));
        assert_eq!(super::sync_retry(tonic::Code::Unavailable,60000),(60000,60000));
        assert_eq!(super::sync_retry(tonic::Code::Cancelled,60000),(2000,2000));
    }

    use super::*;
    fn at()->i64{ha_wire::utc_ms("2026-12-07T02:00:00Z").unwrap()}
    fn owner()->Owner{Owner{firebase_uid:"u".into(),app_user:"a".into(),generation:"g".into(),instance:"rust".into()}}
    fn pending(id:&str,rev:&str)->Pending{
        confirm_wire::parse(&json!({"name":format!("{DATABASE}/documents/relay_poc_jobs/{id}"),"updateTime":rev,
            "fields":{"status":{"stringValue":"PENDING"},"request_id":{"stringValue":id},"source":{"stringValue":"ANDROID_CONFIRM_V1"},
            "created_at":{"timestampValue":"2026-12-07T02:00:00Z"},"suffix":{"stringValue":"123"},
            "picker_uid":{"stringValue":"synthetic"},"picker_user_id":{"stringValue":"synthetic"}}})).unwrap()
    }
    #[test]fn exact_lock_query_and_epoch(){
        let req=lock_target(at());let Some(listen_request::TargetChange::AddTarget(t))=req.target_change else{panic!()};
        assert_eq!(t.target_id,140);
        let Some(target::TargetType::Query(q))=t.target_type else{panic!()};
        let Some(target::query_target::QueryType::StructuredQuery(query))=q.query_type else{panic!()};
        assert_eq!(query.from[0].collection_id,"relay_poc_rate_limits");
        let Some(q::filter::FilterType::FieldFilter(f))=query.r#where.unwrap().filter_type else{panic!()};
        assert_eq!(f.op,3);assert_eq!(f.field.unwrap().field_path,"locked_until_ms");
        let e=AtomicU64::new(0);lock_revision(&e,true);assert_eq!(e.load(Ordering::Acquire),3);
        lock_revision(&e,false);assert_eq!(e.load(Ordering::Acquire),4);
    }
    #[test]fn stream_target_admission_and_oversized_projection_fail_closed(){
        assert!(target_change_applies(&[],TARGET));assert!(target_change_applies(&[TARGET],TARGET));
        assert!(!target_change_applies(&[SYNC_TARGET],TARGET));assert!(!target_change_applies(&[TARGET],SYNC_TARGET));
        let item=fs::Value{value_type:Some(value::ValueType::IntegerValue(1))};
        let raw=fs::Value{value_type:Some(value::ValueType::ArrayValue(fs::ArrayValue{values:vec![item;2001]}))};
        assert!(typed(&raw,0).is_none());
    }
    #[test]fn exact_query_and_revision(){
        let req=pending_target(at());assert_eq!(req.database,DATABASE);
        let Some(listen_request::TargetChange::AddTarget(t))=req.target_change else{panic!()};
        assert_eq!(t.target_id,157);
        let Some(target::TargetType::Query(query))=t.target_type else{panic!()};
        let Some(target::query_target::QueryType::StructuredQuery(q))=query.query_type else{panic!()};
        assert_eq!(q.from[0].collection_id,"relay_poc_jobs");assert!(q.limit.is_none());
        assert_eq!(stamp(&Timestamp{seconds:at()/1000,nanos:123456789}).unwrap(),"2026-12-07T02:00:00.123456789Z");
    }
    #[test]fn bounded_inbox_removal_and_readd(){
        let mut q=Inbox::default();let rev="2026-12-07T02:00:00.123456Z";
        for n in 0..300{q.push(pending(&format!("j{n}"),rev));}
        assert_eq!(q.docs.len(),256);assert_eq!(q.ids.len(),256);
        q.remove("j299");q.push(pending("j299",rev));
        assert_eq!(q.ids.iter().filter(|x|*x=="j299").count(),1);
        let docs=q.drain();assert_eq!(docs.len(),100);assert_eq!(docs[0].id(),"j44");
    }
    #[test]fn bounded_drain_rearms_wake_until_inbox_empty(){
        use std::sync::atomic::{AtomicUsize,Ordering};
        let calls=Arc::new(AtomicUsize::new(0));let count=calls.clone();
        let wake:Wake=Arc::new(move||{count.fetch_add(1,Ordering::SeqCst);});
        let inbox=Arc::new(Mutex::new(Inbox::default()));
        for n in 0..256{inbox.lock().unwrap().push(pending(&format!("j{n}"),"2026-12-07T02:00:00.123456Z"));}
        let mut listener=PendingListener{owner:owner(),inbox,cancel:None,task:None,wake};
        let first=listener.drain().unwrap();
        assert!(first.owner==owner());assert_eq!(first.docs.len(),100);
        assert_eq!(calls.load(Ordering::SeqCst),1);
        assert_eq!(listener.drain().unwrap().docs.len(),100);
        assert_eq!(calls.load(Ordering::SeqCst),2);
        assert_eq!(listener.drain().unwrap().docs.len(),56);
        assert_eq!(calls.load(Ordering::SeqCst),2);
        assert!(listener.drain().is_none());assert!(!listener.has_pending());
    }
    #[test]fn retry_cooldown_is_generation_scoped(){
        let mut r=Reconnect::default();let mut a=owner();let t=at();
        assert!(r.due(&a,t));r.failed(Code::PermissionDenied,t);
        assert!(!r.due(&a,t+299999));assert!(r.due(&a,t+300000));
        r.failed(Code::Unavailable,t);assert!(!r.due(&a,t+1999));
        a.generation="new".into();assert!(r.due(&a,t+1));
    }
}
