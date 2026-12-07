//! D157 v195 exact primary_handoff request/result with field-mask CAS.
use crate::{auth::AuthenticatedSession,firestore_session::{Transport,Error},ha_wire::{self,RoleRead,Snapshot,LeaseRead},presence::View};
use serde_json::{Value,json};
const URL:&str="https://firestore.googleapis.com/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination/primary_handoff";
pub const TTL:i64=30_000;
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Handoff{pub id:String,pub status:String,pub target:String,pub requester:String,pub login:String,pub created:i64,pub expires:i64,pub generation:String,pub revision:String}
pub(crate) fn parse(f:&Value,revision:&str)->Result<Handoff,Error>{
    if !f.is_object()||revision.is_empty(){return Err(Error::InvalidDocument);}
    use ha_wire::{get_string as s,get_int as i};
    Ok(Handoff{id:s(f,"request_id").into(),status:s(f,"status").into(),target:s(f,"target_agent_instance_id").into(),
        requester:s(f,"requester_agent_instance_id").into(),login:s(f,"requester_login").into(),created:i(f,"created_at_ms"),
        expires:i(f,"expires_at_ms"),generation:s(f,"primary_generation").into(),revision:revision.into()})
}
// D161 support is an independent field family piggybacked on the
// existing primary_handoff document. It never grants PRIMARY authority.
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct SupportRequest{pub id:String,pub issued:i64,pub expires:i64}
pub fn support_privileged(s:&AuthenticatedSession)->bool{
    !s.firebase_uid.is_empty()&&!s.app_user_id.is_empty()&&s.role==s.base_role&&
        matches!(s.role.as_str(),"ADMIN"|"PICKPACK_ADMIN")&&crate::auth::privileged_login(&s.login_name).is_some()
}
pub(crate) fn support_id(id:&str)->bool{
    id.strip_prefix("support-").is_some_and(|s|(16..=80).contains(&s.len())&&s.bytes().all(|b|b.is_ascii_alphanumeric()))
}
pub(crate) fn parse_support(f:&Value)->Option<SupportRequest>{
    use ha_wire::{get_string as s,get_int as i};
    let id=s(f,"support_request_id");let trace=s(f,"support_trace_id");
    let issued=i(f,"support_issued_at_ms");let expires=i(f,"support_expires_at_ms");
    let login=s(f,"support_issued_by_login");
    if !support_id(id)||trace!=id||issued<=0||expires<=issued||expires>issued.saturating_add(300_000)||
        !["admin","tamnv2","vps"].iter().any(|x|login.eq_ignore_ascii_case(x))||s(f,"support_issued_by_user_id").is_empty(){return None;}
    Some(SupportRequest{id:id.into(),issued,expires})
}
// The Worker reports acceptance, not delivery to all devices.
pub(crate) fn support_receipt(raw:&[u8],id:&str)->Option<String>{
    if !support_id(id){return None;}
    let v:Value=serde_json::from_slice(raw).ok()?;
    if v["status"].as_str()!=Some("support_log_request_accepted")||v["request_id"].as_str()!=Some(id)||v["trace_id"].as_str()!=Some(id){return None;}
    Some(id.into())
}
impl SupportRequest{
    pub fn fresh(&self,now:i64,started:i64)->bool{
        started>0&&self.issued.saturating_add(2000)>=started&&self.issued<=now.saturating_add(5000)&&now<self.expires
    }
}
pub fn owner(s:&AuthenticatedSession)->bool{crate::vps_reclaim::is_owner(&s.login_name,&s.role,&s.base_role)}
impl Handoff{
    pub fn pending(&self,now:i64)->bool{
        now>0&&self.status=="PENDING"&&!self.id.is_empty()&&!self.target.is_empty()&&!self.requester.is_empty()&&
            (self.login.eq_ignore_ascii_case("admin")||self.login.eq_ignore_ascii_case("tamnv2"))&&self.created>0&&
            self.created<=now.saturating_add(5000)&&self.expires>now&&self.expires.saturating_sub(self.created)==TTL
    }
    pub fn same_request(&self,o:&Self)->bool{
        self.id==o.id&&self.target==o.target&&self.requester==o.requester&&self.login==o.login&&self.created==o.created&&self.expires==o.expires
    }
}
pub fn read(t:&mut impl Transport,s:&AuthenticatedSession)->Result<Option<Handoff>,Error>{
    let r=ha_wire::send(t,&s.gate_session(),"GET",URL,None,7000,true,"D157_HANDOFF_READ")?;
    if r.status==404{return Ok(None);}
    if !(200..300).contains(&r.status){return Err(Error::Http(r.status));}
    let d:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
    parse(&d["fields"],d["updateTime"].as_str().ok_or(Error::InvalidRevision)?).map(Some)
}
fn patch(t:&mut impl Transport,s:&AuthenticatedSession,f:Value,p:Option<&Handoff>,component:&'static str)->Result<bool,Error>{
    let cas=match p{Some(r) if !r.revision.is_empty()=>format!("&currentDocument.updateTime={}",ha_wire::escape(&r.revision)),Some(_)=>return Err(Error::InvalidRevision),None=>"&currentDocument.exists=false".into()};
    let url=format!("{URL}{}{cas}",ha_wire::mask(f.as_object().ok_or(Error::InvalidDocument)?));
    let body=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
    let r=ha_wire::send(t,&s.gate_session(),"PATCH",&url,Some(&body),7000,false,component)?;
    match r.status{409|412=>Ok(false),x if (200..300).contains(&x)=>Ok(true),x=>Err(Error::Http(x))}
}
pub fn create(t:&mut impl Transport,s:&AuthenticatedSession,instance:&str,id:&str,target:&View,clock:impl Fn()->i64)->Result<bool,Error>{
    if !owner(s)||instance.is_empty()||id.is_empty()||!target.presence.wms_ready||target.presence.instance.is_empty(){return Ok(false);}
    let previous=read(t,s)?;let now=clock();
    if previous.as_ref().is_some_and(|r|r.pending(now))||now<=0||target.presence.heartbeat_ms<=0||
        !(-60_000..=ha_wire::PRESENCE_FRESH_MS).contains(&now.saturating_sub(target.presence.heartbeat_ms)){return Ok(false);}
    use ha_wire::{string_field as x,int_field as i};
    patch(t,s,json!({"schema_version":i(1),"request_id":x(id),"status":x("PENDING"),"target_agent_instance_id":x(&target.presence.instance),
        "target_machine":x(&target.machine),"target_admin_user_id":x(&target.user),"requester_agent_instance_id":x(instance),
        "requester_user_id":x(&s.app_user_id),"requester_login":x(&s.login_name.to_ascii_lowercase()),"created_at_ms":i(now),
        "expires_at_ms":i(now.saturating_add(TTL)),"completed_at_ms":i(0),"result_detail":x(""),"primary_generation":x("")}),previous.as_ref(),"D157_HANDOFF_REQUEST")
}
pub fn current(t:&mut impl Transport,s:&AuthenticatedSession,r:&Handoff,instance:&str,clock:impl Fn()->i64)->Result<Option<Handoff>,Error>{
    Ok(read(t,s)?.filter(|v|v.same_request(r)&&v.target==instance&&v.pending(clock())))
}
pub fn complete(t:&mut impl Transport,s:&AuthenticatedSession,r:&Handoff,instance:&str,generation:Option<&str>,detail:&'static str,clock:impl Fn()->i64)->Result<bool,Error>{
    if generation.is_some_and(str::is_empty){return Ok(false);}
    if let Some(g)=generation{
        let roles=ha_wire::read_roles(t,&s.gate_session())?;
        if !roles.snapshot.as_ref().is_some_and(|v|v.primary==instance&&v.generation==g){return Ok(false);}
        let lease=ha_wire::read_lease(t,&s.gate_session(),g)?;
        if !lease.as_ref().is_some_and(|v|v.common_protocol&&v.primary==instance&&v.generation==g&&ha_wire::fresh_lease(v.updated_at_ms,clock())){return Ok(false);}
    }
    let Some(latest)=current(t,s,r,instance,&clock)?else{return Ok(false);};
    let now=clock();if !latest.pending(now){return Ok(false);}
    use ha_wire::{string_field as x,int_field as i};
    patch(t,s,json!({"status":x(if generation.is_some(){"SUCCESS"}else{"FAILED"}),"completed_at_ms":i(now),
        "result_detail":x(detail),"primary_generation":x(generation.unwrap_or(""))}),Some(&latest),"D157_HANDOFF_RESULT")
}
pub fn plan(read:&RoleRead,instance:&str,people:&[View],lease:Option<&LeaseRead>,now:i64,g:&str)->Result<Snapshot,Error>{
    if instance.is_empty()||now<=0||read.exists&&(read.revision.is_empty()||read.snapshot.is_none()){return Err(Error::InvalidDocument);}
    let mut n=read.snapshot.clone().unwrap_or_default();
    if n.primary==instance{return if n.generation.is_empty(){Err(Error::InvalidDocument)}else{Ok(n)};}
    if g.is_empty()||g==n.generation{return Err(Error::InvalidDocument);}
    let ready=|id:&str|people.iter().any(|p|p.presence.instance==id&&p.presence.wms_ready&&p.presence.heartbeat_ms>0&&(-60_000..=ha_wire::PRESENCE_FRESH_MS).contains(&now.saturating_sub(p.presence.heartbeat_ms)));
    let mut candidates=Vec::new();
    if lease.is_some_and(|l|l.common_protocol&&l.primary==n.primary&&l.generation==n.generation&&ha_wire::fresh_lease(l.updated_at_ms,now))&&ready(&n.primary){candidates.push(n.primary.clone());}
    for id in [&n.standby,&n.next_b]{if !id.is_empty()&&id!=instance&&ready(id)&&!candidates.contains(id){candidates.push(id.clone());}}
    n.primary=instance.into();n.standby=candidates.first().cloned().unwrap_or_default();n.next_b=candidates.get(1).cloned().unwrap_or_default();
    n.generation=g.into();n.manual_holder=instance.into();n.wms_handoff_generation.clear();n.updated_at_ms=now;Ok(n)
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn expiry_and_request_identity(){
        let r=Handoff{id:"id".into(),status:"PENDING".into(),target:"target".into(),requester:"source".into(),login:"admin".into(),created:1000,expires:31000,generation:String::new(),revision:"r".into()};
        assert!(r.pending(1000));assert!(!r.pending(31000));let mut b=r.clone();b.login="ordinary".into();assert!(!b.pending(2000));assert!(!b.same_request(&r));
    }
    #[test]fn generation_and_schedule(){
        let r=RoleRead{exists:true,revision:"r".into(),snapshot:Some(Snapshot{primary:"old".into(),standby:"target".into(),generation:"g".into(),schedule_key:"shift".into(),..Default::default()})};
        let n=plan(&r,"target",&[],None,1000,"new").unwrap();assert_eq!(n.primary,"target");assert_eq!(n.generation,"new");assert_eq!(n.manual_holder,"target");assert_eq!(n.schedule_key,"shift");
        assert!(plan(&r,"target",&[],None,1000,"g").is_err());assert_eq!(plan(&r,"old",&[],None,1000,"new").unwrap().generation,"g");
    }
}

#[cfg(test)]
mod support_tests{
    use super::*;
    #[test]fn support_receipt_requires_exact_worker_acceptance(){
        let id="support-0123456789abcdef";
        let ok=json!({"status":"support_log_request_accepted","request_id":id,"trace_id":id});
        assert_eq!(support_receipt(&serde_json::to_vec(&ok).unwrap(),id).as_deref(),Some(id));
        assert!(support_receipt(br#"{"ok":true}"#,id).is_none());
        assert!(support_receipt(&serde_json::to_vec(&ok).unwrap(),"support-aaaaaaaaaaaaaaaa").is_none());
    }
    #[test]fn support_request_is_independent_fresh_and_server_shaped(){
        use ha_wire::{string_field as s,int_field as i};
        let id="support-0123456789abcdef";
        let mut f=json!({"support_request_id":s(id),"support_trace_id":s(id),"support_issued_at_ms":i(10000),
            "support_expires_at_ms":i(130000),"support_issued_by_login":s("vps"),"support_issued_by_user_id":s("fixture")});
        let r=parse_support(&f).unwrap();
        assert!(r.fresh(11000,10000));assert!(!r.fresh(11000,13000));assert!(!r.fresh(130000,10000));
        assert!(!r.fresh(1000,1000));
        f["support_trace_id"]=s("support-aaaaaaaaaaaaaaaa");assert!(parse_support(&f).is_none());
        f["support_trace_id"]=s(id);f["support_issued_by_login"]=s("picker");assert!(parse_support(&f).is_none());
    }
}
