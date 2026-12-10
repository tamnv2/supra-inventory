//! v195 FirestoreVpsReclaim: existing vps_ready/vps_reclaim documents,
//! exact CAS, VPS identity and explicit Owner decision. No new provider route.
//! Numeric wire build is an explicit input until full mixed-fleet audit passes.
use crate::{auth::AuthenticatedSession,firestore_session::{Transport,Error,Request},
    ha_wire::{self,Snapshot,RoleRead},vps_reclaim::{self,ReclaimRecord,Cas}};
use serde_json::{json,Value};
const BASE:&str="https://firestore.googleapis.com/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination";
const UA:&str="Agent-Auto-Confirm-Pick-Pack/D169";
#[derive(Clone,Debug,Default,PartialEq,Eq)]
pub struct Ready{pub instance:String,pub at_ms:i64,pub build:i64,pub wms_ready:bool}
impl Ready{pub fn fresh(&self,now:i64)->bool{
    self.wms_ready&&self.build>=138&&!self.instance.trim().is_empty()&&self.at_ms>0&&
        (-5000..=30000).contains(&now.saturating_sub(self.at_ms))
}}
#[derive(Clone,Debug,Default,PartialEq,Eq)]
pub struct Reclaim{pub record:ReclaimRecord,pub primary:String,pub vps:String,pub generation:String,pub approved_by:String}
fn valid(s:&AuthenticatedSession)->bool{
    !s.id_token.trim().is_empty()&&!s.firebase_uid.trim().is_empty()&&!s.app_user_id.trim().is_empty()&&
        ((s.role=="ADMIN"&&s.base_role=="ADMIN")||(s.role=="PICKPACK_ADMIN"&&s.base_role=="PICKPACK_ADMIN"))
}
fn read(t:&mut impl Transport,s:&AuthenticatedSession,doc:&str,component:&'static str)->Result<Option<Value>,Error>{
    if !valid(s){return Err(Error::InvalidDocument);}
    let url=format!("{BASE}/{doc}");
    let r=t.send(Request{method:"GET",url:&url,token:&s.id_token,body:None,user_agent:UA,
        timeout_ms:5000,safe_read_retry:true,component})?;
    if r.status==404{return Ok(None);}
    if !(200..300).contains(&r.status){return Err(Error::Http(r.status));}
    let value:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
    if !value.get("fields").is_some_and(Value::is_object){return Err(Error::InvalidDocument);}
    Ok(Some(value))
}
fn write(t:&mut impl Transport,s:&AuthenticatedSession,doc:&str,fields:Value,
    cas:Option<Cas<'_>>,component:&'static str)->Result<bool,Error>{
    if !valid(s){return Err(Error::InvalidDocument);}
    let mut suffix=ha_wire::mask(fields.as_object().ok_or(Error::InvalidDocument)?);
    match cas{
        Some(Cas::Absent)=>suffix.push_str("&currentDocument.exists=false"),
        Some(Cas::Revision(rev))=>{
            if rev.trim().is_empty(){return Err(Error::InvalidRevision);}
            suffix.push_str("&currentDocument.updateTime=");suffix.push_str(&ha_wire::escape(rev));
        },
        None=>{},
    }
    let url=format!("{BASE}/{doc}{suffix}");
    let body=serde_json::to_vec(&json!({"fields":fields})).map_err(|_|Error::InvalidDocument)?;
    let r=t.send(Request{method:"PATCH",url:&url,token:&s.id_token,body:Some(&body),user_agent:UA,
        timeout_ms:7000,safe_read_retry:false,component})?;
    match r.status{409|412 if cas.is_some()=>Ok(false),code if (200..300).contains(&code)=>Ok(true),code=>Err(Error::Http(code))}
}
pub fn publish_ready(t:&mut impl Transport,s:&AuthenticatedSession,instance:&str,ready:bool,
    wire_build:i64,now:i64)->Result<bool,Error>{
    if !vps_reclaim::is_vps(&s.login_name,&s.role,&s.base_role)||instance.trim().is_empty()||
        wire_build<138||now<=0{return Ok(false);}
    write(t,s,"vps_ready",json!({"agent_instance_id":ha_wire::string_field(instance),
        "agent_user_id":ha_wire::string_field(&s.app_user_id),"firebase_uid":ha_wire::string_field(&s.firebase_uid),
        "ready_at_ms":ha_wire::int_field(now),"wms_ready":{"booleanValue":ready},
        "agent_build":ha_wire::int_field(wire_build)}),None,"D169_VPS_READY")
}
pub fn get_ready(t:&mut impl Transport,s:&AuthenticatedSession)->Result<Option<Ready>,Error>{
    let Some(v)=read(t,s,"vps_ready","D169_VPS_READY_READ")?else{return Ok(None);};
    let f=&v["fields"];
    Ok(Some(Ready{instance:ha_wire::get_string(f,"agent_instance_id").into(),
        at_ms:ha_wire::get_int(f,"ready_at_ms"),build:ha_wire::get_int(f,"agent_build"),
        wms_ready:f.pointer("/wms_ready/booleanValue").and_then(Value::as_bool)==Some(true)}))
}
pub fn get_request(t:&mut impl Transport,s:&AuthenticatedSession)->Result<Option<Reclaim>,Error>{
    let Some(v)=read(t,s,"vps_reclaim","D169_VPS_RECLAIM_READ")?else{return Ok(None);};
    let revision=v.get("updateTime").and_then(Value::as_str).ok_or(Error::InvalidRevision)?;
    parse_request(&v["fields"],revision).map(Some)
}
pub(crate) fn parse_request(f:&Value,revision:&str)->Result<Reclaim,Error>{
    if ha_wire::utc_ms(revision).is_none(){return Err(Error::InvalidRevision);}
    if !f.is_object(){return Err(Error::InvalidDocument);}
    Ok(Reclaim{record:ReclaimRecord{request_id:ha_wire::get_string(f,"request_id").into(),
        status:ha_wire::get_string(f,"status").into(),created_at_ms:ha_wire::get_int(f,"created_at_ms"),
        expires_at_ms:ha_wire::get_int(f,"expires_at_ms"),approved_at_ms:ha_wire::get_int(f,"approved_at_ms"),revision:revision.into()},
        primary:ha_wire::get_string(f,"primary_agent_instance_id").into(),vps:ha_wire::get_string(f,"vps_agent_instance_id").into(),
        generation:ha_wire::get_string(f,"generation").into(),approved_by:ha_wire::get_string(f,"approved_by_user_id").into()})
}
pub fn try_request(t:&mut impl Transport,s:&AuthenticatedSession,instance:&str,snapshot:&Snapshot,
    request_id:&str,now:i64)->Result<bool,Error>{
    try_request_with_clock(t,s,instance,snapshot,request_id,||Some(now))
}
pub fn try_request_with_clock(t:&mut impl Transport,s:&AuthenticatedSession,instance:&str,snapshot:&Snapshot,
    request_id:&str,mut clock:impl FnMut()->Option<i64>)->Result<bool,Error>{
    if !vps_reclaim::is_vps(&s.login_name,&s.role,&s.base_role)||instance.trim().is_empty()||
        snapshot.primary==instance||snapshot.primary.trim().is_empty()||snapshot.manual_holder!=snapshot.primary||
        snapshot.generation.trim().is_empty()||request_id.trim().is_empty()||clock().is_none_or(|n|n<=0){return Ok(false);}
    let last=get_request(t,s)?;
    let Some(now)=clock().filter(|n|*n>0)else{return Ok(false);};
    let Some(cas)=vps_reclaim::request_cas(true,instance,&snapshot.primary,&snapshot.generation,
        last.as_ref().map(|r|&r.record),now)else{return Ok(false);};
    write(t,s,"vps_reclaim",json!({"request_id":ha_wire::string_field(request_id),"status":ha_wire::string_field("PENDING"),
        "vps_agent_instance_id":ha_wire::string_field(instance),"primary_agent_instance_id":ha_wire::string_field(&snapshot.primary),
        "generation":ha_wire::string_field(&snapshot.generation),"created_at_ms":ha_wire::int_field(now),
        "expires_at_ms":ha_wire::int_field(now.saturating_add(vps_reclaim::REQUEST_TTL_MS)),
        "approved_by_user_id":ha_wire::string_field(""),"approved_at_ms":ha_wire::int_field(0)}),Some(cas),"D169_VPS_RECLAIM_REQUEST")
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Decision{Approve,Defer}
pub fn decide(t:&mut impl Transport,s:&AuthenticatedSession,request_id:&str,decision:Decision,now:i64)->Result<bool,Error>{
    decide_with_clock(t,s,request_id,decision,||now)
}
/// Re-sample after the network read, not before it: expiry and cancellation
/// during a slow GET cannot authorize a stale Owner decision.
pub fn decide_with_clock(t:&mut impl Transport,s:&AuthenticatedSession,request_id:&str,decision:Decision,
    mut clock:impl FnMut()->i64)->Result<bool,Error>{
    if !vps_reclaim::is_owner(&s.login_name,&s.role,&s.base_role)||request_id.trim().is_empty()||clock()<=0{return Ok(false);}
    let last=get_request(t,s)?;
    let now=clock();
    let Some(rev)=vps_reclaim::owner_decision_cas(true,request_id,last.as_ref().map(|r|&r.record),now)
        else{return Ok(false);};
    let (status,component)=match decision{Decision::Approve=>("APPROVED","D169_VPS_RECLAIM_APPROVE"),
        Decision::Defer=>("DEFERRED","D173_E123_VPS_DEFER_15M")};
    write(t,s,"vps_reclaim",json!({"status":ha_wire::string_field(status),
        "approved_by_user_id":ha_wire::string_field(&s.app_user_id),"approved_at_ms":ha_wire::int_field(now)}),
        Some(Cas::Revision(rev)),component)
}
#[derive(Default)]
pub struct ReturnTracker{candidate:String,generation:String,since:Option<i64>}
impl ReturnTracker{
    pub fn reset(&mut self){self.candidate.clear();self.generation.clear();self.since=None;}
    /// The owner of the current PRIMARY may safely return to a continuously
    /// ready VPS. A manual holder must have matching, unexpired Owner approval.
    /// Caller must recheck local WMS/idle and use the exact roles CAS.
    pub fn plan(&mut self,read:&RoleRead,instance:&str,ready:Option<&Ready>,consent:Option<&Reclaim>,
        allowed:bool,wms_ready:bool,safe_handoff:bool,now:i64,new_generation:impl FnOnce()->String)
        ->Option<(Snapshot,bool)>{
        let Some(s)=read.snapshot.as_ref().filter(|s|read.exists&&!read.revision.is_empty()&&
            !instance.trim().is_empty()&&s.primary==instance&&!s.generation.is_empty())else{self.reset();return None;};
        let Some(r)=ready.filter(|r|r.fresh(now)&&r.instance!=instance)else{self.reset();return None;};
        if !allowed||!wms_ready||!safe_handoff{return None;}
        if self.candidate!=r.instance||self.generation!=s.generation||self.since.is_some_and(|x|now<x){
            self.reset();self.candidate=r.instance.clone();self.generation=s.generation.clone();self.since=Some(now);return None;
        }
        if now.saturating_sub(self.since?)<30_000{return None;}
        let manual=s.manual_holder==s.primary;
        if manual&&!consent.is_some_and(|c|c.record.status=="APPROVED"&&!c.approved_by.trim().is_empty()&&
            c.record.approved_at_ms>0&&c.record.expires_at_ms>now&&c.record.approved_at_ms<=now.saturating_add(5000)&&
            c.primary==instance&&c.vps==r.instance&&c.generation==s.generation){return None;}
        let generation=new_generation();
        if generation.trim().is_empty()||generation==s.generation{return None;}
        let mut next=s.clone();next.primary=r.instance.clone();next.standby=instance.into();
        next.next_b=if s.standby==r.instance{s.next_b.clone()}else{s.standby.clone()};
        next.generation=generation;next.updated_at_ms=now;
        next.manual_holder=if manual{next.primary.clone()}else{String::new()};
        next.wms_handoff_generation.clear();
        Some((next,manual))
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    use crate::firestore_session::Response;
    fn session(login:&str)->AuthenticatedSession{
        AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"synthetic".into(),firebase_uid:"u".into(),
            app_user_id:"test".into(),login_name:login.into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:1000000}
    }
    fn snapshot()->Snapshot{Snapshot{primary:"p".into(),standby:"v".into(),next_b:"b".into(),generation:"g".into(),
        manual_holder:"p".into(),..Snapshot::default()}}
    struct Wire{calls:Vec<(String,Value)>,reply:Option<Value>,patch_status:u16}
    impl Transport for Wire{
        fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
            self.calls.push((format!("{} {}",r.method,r.url),r.body.map(|b|serde_json::from_slice(b).unwrap()).unwrap_or(Value::Null)));
            if r.method=="GET"{Ok(Response{status:if self.reply.is_some(){200}else{404},
                body:self.reply.as_ref().map(|v|serde_json::to_vec(v).unwrap()).unwrap_or_default()})}
            else{Ok(Response{status:self.patch_status,body:vec![]})}
        }
    }
    fn pending()->Value{json!({"updateTime":"2026-12-06T00:00:00Z","fields":{
        "status":{"stringValue":"PENDING"},"request_id":{"stringValue":"r"},
        "created_at_ms":{"integerValue":"1000"},"expires_at_ms":{"integerValue":"121000"}}})}
    #[test]fn owner_decision_and_request_are_exact_cas(){
        let mut w=Wire{calls:vec![],reply:Some(pending()),patch_status:200};
        assert!(!decide(&mut w,&session("vps"),"r",Decision::Approve,2000).unwrap());assert!(w.calls.is_empty());
        assert!(decide(&mut w,&session("admin"),"r",Decision::Defer,2000).unwrap());
        assert!(w.calls[1].0.contains("currentDocument.updateTime="));assert_eq!(w.calls[1].1.pointer("/fields/status/stringValue").unwrap(),"DEFERRED");
        w.calls.clear();w.reply=None;w.patch_status=409;
        assert!(!try_request(&mut w,&session("vps"),"v",&snapshot(),"r",1000).unwrap());
        assert!(w.calls[1].0.contains("currentDocument.exists=false"));
        assert_eq!(w.calls[1].1.pointer("/fields/expires_at_ms/integerValue").unwrap(),"121000");
    }
    #[test]fn request_ttl_and_cadence_are_sampled_after_read(){
        let mut w=Wire{calls:vec![],reply:None,patch_status:200};
        let mut times=[Some(1000),Some(5000)].into_iter();
        assert!(try_request_with_clock(&mut w,&session("vps"),"v",&snapshot(),"r",||times.next().unwrap()).unwrap());
        assert_eq!(w.calls[1].1.pointer("/fields/created_at_ms/integerValue").unwrap(),"5000");
        assert_eq!(w.calls[1].1.pointer("/fields/expires_at_ms/integerValue").unwrap(),"125000");
        w.calls.clear();let mut times=[Some(1000),None].into_iter();
        assert!(!try_request_with_clock(&mut w,&session("vps"),"v",&snapshot(),"r",||times.next().unwrap()).unwrap());
        assert_eq!(w.calls.len(),1);
        let invalid=pending();assert!(parse_request(&invalid["fields"],"not-a-revision").is_err());
    }
    #[test]fn consent_expiry_or_cancellation_during_get_never_patches(){
        let mut w=Wire{calls:vec![],reply:Some(pending()),patch_status:200};
        let mut times=[2000,121000].into_iter();
        assert!(!decide_with_clock(&mut w,&session("admin"),"r",Decision::Approve,||times.next().unwrap()).unwrap());
        assert_eq!(w.calls.len(),1);
        w.calls.clear();
        let mut times=[2000,0].into_iter();
        assert!(!decide_with_clock(&mut w,&session("admin"),"r",Decision::Defer,||times.next().unwrap()).unwrap());
        assert_eq!(w.calls.len(),1);
    }
    #[test]fn manual_return_requires_stable_ready_and_matching_owner_consent(){
        let read=RoleRead{exists:true,revision:"revision".into(),snapshot:Some(snapshot())};
        let mut tracker=ReturnTracker::default();
        let mut ready=Ready{instance:"v".into(),at_ms:1000,build:195,wms_ready:true};
        let gen=||"new".into();
        assert!(tracker.plan(&read,"p",Some(&ready),None,true,true,true,1000,gen).is_none());
        ready.at_ms=31000;
        assert!(tracker.plan(&read,"p",Some(&ready),None,true,true,true,31000,gen).is_none());
        let consent=Reclaim{record:ReclaimRecord{status:"APPROVED".into(),approved_at_ms:2000,expires_at_ms:100000,..ReclaimRecord::default()},
            primary:"p".into(),vps:"v".into(),generation:"g".into(),approved_by:"owner".into()};
        assert!(tracker.plan(&read,"p",Some(&ready),Some(&consent),true,true,false,31000,gen).is_none());
        let (next,manual)=tracker.plan(&read,"p",Some(&ready),Some(&consent),true,true,true,31000,gen).unwrap();
        assert!(manual);assert_eq!(next.primary,"v");assert_eq!(next.standby,"p");assert_eq!(next.manual_holder,"v");
        let mut stale=consent;stale.generation="other".into();
        assert!(tracker.plan(&read,"p",Some(&ready),Some(&stale),true,true,true,31000,gen).is_none());
    }
}
