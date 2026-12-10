//! v195 FirestoreAgentLeaderCoordinator shared role and lease wire contract.
//! This is not an election loop. Caller owns schedule state, CAS decisions,
//! RTDB liveness, takeover proofs and lease ACK state. No new collections.
use crate::{firestore_session::{Transport,Request,Error,Response},session_gate::Session};
use serde_json::{json,Value,Map};
const BASE:&str="https://firestore.googleapis.com/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination";
const UA:&str="Agent-Auto-Confirm-Pick-Pack/D097";
pub const FAILOVER_MS:i64=15_000;
pub const LEASE_HEARTBEAT_MS:i64=10_000;
pub const PRIMARY_ROLE_REFRESH_MS:i64=60_000;
pub const NEXT_A_ROLE_REFRESH_MS:i64=60_000;
pub const NEXT_B_ROLE_REFRESH_MS:i64=120_000;
pub const HIBERNATE_ROLE_REFRESH_MS:i64=600_000;
pub const PRESENCE_HEARTBEAT_MS:i64=300_000;
pub const PRESENCE_FRESH_MS:i64=390_000;

#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Role{DeepHibernate,NextB,NextA,Primary}
#[derive(Clone,Debug,Default,PartialEq,Eq)]
pub struct Snapshot{
    pub primary:String,pub standby:String,pub next_b:String,pub generation:String,
    pub manual_holder:String,pub preferred_vps:String,pub wms_handoff_generation:String,
    pub updated_at_ms:i64,pub schedule_key:String,pub schedule_decision:String,
    pub relay_override_until_ms:i64,pub decision_boundary_ms:i64,
}
#[derive(Clone,Debug,Default,PartialEq,Eq)]
pub struct RoleRead{pub exists:bool,pub revision:String,pub snapshot:Option<Snapshot>}
pub fn role_from_snapshot(s:Option<&Snapshot>,instance:&str)->Role{
    match s{
        Some(s) if s.primary==instance=>Role::Primary,
        Some(s) if s.standby==instance=>Role::NextA,
        Some(s) if s.next_b==instance=>Role::NextB,
        _=>Role::DeepHibernate,
    }
}
pub(crate) fn string_field(s:&str)->Value{json!({"stringValue":s})}
pub(crate) fn int_field(n:i64)->Value{json!({"integerValue":n.to_string()})}
pub(crate) fn get_string<'a>(fields:&'a Value,k:&str)->&'a str{
    fields.get(k).and_then(|v|v.get("stringValue")).and_then(Value::as_str).unwrap_or("")
}
pub(crate) fn get_int(fields:&Value,k:&str)->i64{
    fields.get(k).and_then(|v|v.get("integerValue"))
        .and_then(|v|v.as_i64().or_else(||v.as_str()?.parse().ok())).unwrap_or(0)
}
pub(crate) fn escape(s:&str)->String{
    const HEX:&[u8;16]=b"0123456789ABCDEF";
    let mut out=String::new();
    for b in s.bytes(){
        if b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'|b'.'|b'~'){out.push(b as char);}
        else{out.push('%');out.push(HEX[(b>>4)as usize]as char);out.push(HEX[(b&15)as usize]as char);}
    }
    out
}
pub(crate) fn mask(fields:&Map<String,Value>)->String{
    let mut out=String::new();
    for k in fields.keys(){out.push(if out.is_empty(){'?'}else{'&'});
        out.push_str("updateMask.fieldPaths=");out.push_str(k);}
    out
}
fn parse_read(body:&[u8])->Result<RoleRead,Error>{
    let doc:Value=serde_json::from_slice(body).map_err(|_|Error::InvalidDocument)?;
    if doc.is_null(){return Ok(RoleRead::default());}
    if !doc.is_object(){return Err(Error::InvalidDocument);}
    let revision=doc.get("updateTime").and_then(Value::as_str).unwrap_or("").to_owned();
    let snapshot=doc.get("fields").filter(|f|f.is_object()).map(|f|Snapshot{
        primary:get_string(f,"primary_agent_instance_id").into(),
        standby:get_string(f,"standby_agent_instance_id").into(),
        next_b:get_string(f,"next_b_agent_instance_id").into(),
        generation:get_string(f,"generation").into(),
        manual_holder:get_string(f,"manual_holder_agent_instance_id").into(),
        preferred_vps:get_string(f,"preferred_vps_agent_instance_id").into(),
        wms_handoff_generation:get_string(f,"wms_handoff_generation").into(),
        updated_at_ms:get_int(f,"updated_at_ms"),
        schedule_key:get_string(f,"schedule_key").into(),
        schedule_decision:get_string(f,"schedule_decision").into(),
        relay_override_until_ms:get_int(f,"relay_override_until_ms"),
        decision_boundary_ms:get_int(f,"decision_boundary_ms"),
    });
    Ok(RoleRead{exists:true,revision,snapshot})
}
pub(crate) fn send(t:&mut impl Transport,s:&Session<'_>,method:&'static str,url:&str,body:Option<&[u8]>,
    timeout_ms:u32,safe:bool,component:&'static str)->Result<Response,Error>{
    if s.id_token.trim().is_empty()||s.firebase_uid.trim().is_empty()||
        !((s.role=="ADMIN"&&s.base_role=="ADMIN")||(s.role=="PICKPACK_ADMIN"&&s.base_role=="PICKPACK_ADMIN")){
        return Err(Error::InvalidDocument);
    }
    t.send(Request{method,url,body,token:s.id_token,user_agent:UA,timeout_ms,safe_read_retry:safe,component})
}
fn success(code:u16)->bool{(200..300).contains(&code)}
pub fn read_roles(t:&mut impl Transport,s:&Session<'_>)->Result<RoleRead,Error>{
    let r=send(t,s,"GET",&format!("{BASE}/roles"),None,7000,true,"ROLE_READ")?;
    if r.status==404{Ok(RoleRead::default())}
    else if success(r.status){parse_read(&r.body)}else{Err(Error::Http(r.status))}
}
/// Caller must establish authorization and actual election decision first.
/// Routine writes do not preserve stale manual or WMS handoff generation markers.
pub fn write_roles(t:&mut impl Transport,s:&Session<'_>,next:&Snapshot,previous:&RoleRead,
    manual_owner_handoff:bool,wms_auto_handoff:bool)->Result<bool,Error>{
    if previous.exists&&previous.revision.trim().is_empty(){return Err(Error::InvalidRevision);}
    let mut f=Map::new();
    for(k,v)in [("primary_agent_instance_id",next.primary.as_str()),
        ("standby_agent_instance_id",next.standby.as_str()),("next_b_agent_instance_id",next.next_b.as_str()),
        ("generation",next.generation.as_str())]{f.insert(k.into(),string_field(v));}
    f.insert("updated_at_ms".into(),int_field(next.updated_at_ms));
    let new_gen=previous.snapshot.as_ref().is_none_or(|p|p.generation!=next.generation);
    if manual_owner_handoff||new_gen{
        f.insert("manual_holder_agent_instance_id".into(),string_field(if manual_owner_handoff{&next.primary}else{""}));
    }
    if wms_auto_handoff||new_gen{
        f.insert("wms_handoff_generation".into(),string_field(if wms_auto_handoff{&next.generation}else{""}));
    }
    let cas=if previous.exists{format!("&currentDocument.updateTime={}",escape(&previous.revision))}
        else{"&currentDocument.exists=false".into()};
    let url=format!("{BASE}/roles{}{cas}",mask(&f));
    let body=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
    let r=send(t,s,"PATCH",&url,Some(&body),7000,false,"ROLE_WRITE")?;
    match r.status{409|412=>Ok(false),code if success(code)=>Ok(true),code=>Err(Error::Http(code))}
}
/// v195 Owner preference changes only this field; never claim PRIMARY here.
pub(crate) fn write_owner_preference(t:&mut impl Transport,s:&Session<'_>,target:&str,previous:&RoleRead)->Result<bool,Error>{
    if !previous.exists||previous.snapshot.is_none()||previous.revision.trim().is_empty()||target.trim().is_empty()||target.encode_utf16().count()>160{return Err(Error::InvalidRevision);}
    let f=json!({"preferred_vps_agent_instance_id":string_field(target)});
    let url=format!("{BASE}/roles{}&currentDocument.updateTime={}",mask(f.as_object().ok_or(Error::InvalidDocument)?),escape(&previous.revision));
    let body=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
    let r=send(t,s,"PATCH",&url,Some(&body),7000,false,"D169_PREFERRED_OWNER_SET")?;
    match r.status{409|412=>Ok(false),code if success(code)=>Ok(true),code=>Err(Error::Http(code))}
}
pub struct Lease<'a>{
    pub instance:&'a str,pub generation:&'a str,pub heartbeat_at_ms:i64,pub wms_ready:bool,
    pub schedule_key:&'a str,pub schedule_decision:&'a str,pub boundary_ms:i64,pub override_until_ms:i64,
}
/// One lease PATCH using the v195 schema; caller handles the existing 250-ms
/// bounded retry, 3-s coalescing, and generation-matched ACK publication.
pub fn write_lease(t:&mut impl Transport,s:&Session<'_>,lease:&Lease<'_>)->Result<(),Error>{
    if lease.instance.trim().is_empty()||lease.generation.trim().is_empty(){return Err(Error::InvalidDocument);}
    let fields=json!({
        "generation":string_field(lease.generation),
        "primary_agent_instance_id":string_field(lease.instance),
        "heartbeat_at_ms":int_field(lease.heartbeat_at_ms),
        "cross_network_liveness_v1":{"booleanValue":true},
        "wms_ready":{"booleanValue":lease.wms_ready},
        "schedule_key":string_field(lease.schedule_key),
        "schedule_decision":string_field(lease.schedule_decision),
        "decision_boundary_ms":int_field(lease.boundary_ms.max(0)),
        "relay_override_until_ms":int_field(lease.override_until_ms.max(0)),
    });
    let suffix=mask(fields.as_object().ok_or(Error::InvalidDocument)?);
    let url=format!("{BASE}/lease_{}{suffix}",escape(lease.generation));
    let body=serde_json::to_vec(&json!({"fields":fields})).map_err(|_|Error::InvalidDocument)?;
    let r=send(t,s,"PATCH",&url,Some(&body),5000,false,"PRIMARY_LEASE_WRITE")?;
    if success(r.status){Ok(())}else{Err(Error::Http(r.status))}
}
pub fn fresh_lease(last_ack_ms:i64,now_ms:i64)->bool{
    last_ack_ms>0&&(0..FAILOVER_MS).contains(&now_ms.saturating_sub(last_ack_ms))
}
pub struct LocalFence<'a>{
    pub role:Role,pub generation:&'a str,pub instance:&'a str,pub last_lease_ack_ms:i64,
    pub relay_enabled:bool,pub wms_ready:bool,
}
#[derive(Debug,PartialEq,Eq)]
pub enum Fence{DeniedBeforeRead,GenerationChanged(RoleRead),ScheduleClosed,Verified}
/// Call on the live coordination path immediately before a mutation. Exactly
/// one authoritative role read; apply_schedule must apply the same shared
/// schedule and re-evaluate relay permission. A denied generation returns the
/// snapshot for the coordinator to apply; it NEVER authorizes the click.
pub fn verify_primary(t:&mut impl Transport,s:&Session<'_>,local:&LocalFence<'_>,
    now_ms:i64,mutation:bool,mut apply_schedule:impl FnMut(Option<&Snapshot>)->bool)->Result<Fence,Error>{
    if !local.relay_enabled||(mutation&&!local.wms_ready)||local.role!=Role::Primary||
        !fresh_lease(local.last_lease_ack_ms,now_ms){return Ok(Fence::DeniedBeforeRead);}
    let r=read_roles(t,s)?;
    let relay_after=apply_schedule(r.snapshot.as_ref());
    if !r.snapshot.as_ref().is_some_and(|x|x.primary==local.instance&&
        !x.generation.trim().is_empty()&&x.generation==local.generation){
        return Ok(Fence::GenerationChanged(r));
    }
    if !relay_after{return Ok(Fence::ScheduleClosed);}
    Ok(Fence::Verified)
}
pub fn may_record_lease_ack(role:Role,current_generation:&str,sent_generation:&str)->bool{
    role==Role::Primary&&current_generation==sent_generation
}

#[cfg(test)]
mod tests{
    use super::*;
    use std::collections::VecDeque;
    struct Fake{replies:VecDeque<Response>,calls:Vec<(String,String,Option<Value>,bool,u32)>}
    impl Transport for Fake{
        fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
            assert_eq!(r.user_agent,UA);
            self.calls.push((r.method.into(),r.url.into(),r.body.map(|b|serde_json::from_slice(b).unwrap()),r.safe_read_retry,r.timeout_ms));
            self.replies.pop_front().ok_or(Error::Transport)
        }
    }
    fn fake(replies:Vec<(u16,Value)>)->Fake{Fake{replies:replies.into_iter().map(|(status,b)|Response{status,body:serde_json::to_vec(&b).unwrap()}).collect(),calls:vec![]}}
    fn s()->Session<'static>{Session{firebase_uid:"synthetic",app_user_id:"synthetic",role:"ADMIN",base_role:"ADMIN",id_token:"synthetic"}}
    fn read(primary:&str,generation:&str)->Value{json!({"updateTime":"test:rev","fields":{
        "primary_agent_instance_id":string_field(primary),"generation":string_field(generation),
        "standby_agent_instance_id":string_field("standby"),"schedule_decision":string_field("OFF")
    }})}
    #[test]fn generation_fence_uses_shared_read_and_schedule(){
        let local=LocalFence{role:Role::Primary,generation:"g",instance:"rust",last_lease_ack_ms:1000,relay_enabled:true,wms_ready:true};
        let mut f=fake(vec![(200,read("rust","g")),(200,read("legacy","next")),(200,read("rust","g"))]);
        assert_eq!(verify_primary(&mut f,&s(),&local,16000,true,|_|panic!()),Ok(Fence::DeniedBeforeRead));
        assert!(f.calls.is_empty());
        assert_eq!(verify_primary(&mut f,&s(),&local,15999,true,|x|x.unwrap().schedule_decision=="ON"),Ok(Fence::ScheduleClosed));
        assert!(matches!(verify_primary(&mut f,&s(),&local,15999,true,|_|true),Ok(Fence::GenerationChanged(_))));
        assert_eq!(verify_primary(&mut f,&s(),&local,15999,true,|_|true),Ok(Fence::Verified));
        assert_eq!(f.calls.len(),3);
        assert!(f.calls.iter().all(|c|c.0=="GET"&&c.1==format!("{BASE}/roles")&&c.3&&c.4==7000));
    }
    #[test]fn role_cas_clears_generation_owned_markers(){
        let previous=parse_read(&serde_json::to_vec(&read("legacy","old")).unwrap()).unwrap();
        let next=Snapshot{primary:"rust".into(),generation:"new".into(),updated_at_ms:100,..Default::default()};
        let mut f=fake(vec![(412,Value::Null),(200,json!({})),(200,json!({}))]);
        assert_eq!(write_roles(&mut f,&s(),&next,&previous,false,false),Ok(false));
        assert_eq!(write_roles(&mut f,&s(),&next,&previous,true,false),Ok(true));
        let same=RoleRead{snapshot:Some(next.clone()),..previous};
        assert_eq!(write_roles(&mut f,&s(),&next,&same,false,false),Ok(true));
        let fields=&f.calls[0].2.as_ref().unwrap()["fields"];
        assert_eq!(fields["manual_holder_agent_instance_id"],string_field(""));
        assert_eq!(fields["wms_handoff_generation"],string_field(""));
        assert_eq!(f.calls[1].2.as_ref().unwrap()["fields"]["manual_holder_agent_instance_id"],string_field("rust"));
        assert!(f.calls[2].2.as_ref().unwrap()["fields"].get("manual_holder_agent_instance_id").is_none());
        assert!(f.calls.iter().all(|c|c.1.ends_with("currentDocument.updateTime=test%3Arev")&&!c.3));
    }
    #[test]fn lease_wire_and_no_stale_ack(){
        let lease=Lease{instance:"rust",generation:"g",heartbeat_at_ms:123,wms_ready:true,
            schedule_key:"day",schedule_decision:"ON",boundary_ms:100,override_until_ms:200};
        let mut f=fake(vec![(200,json!({}))]);
        assert_eq!(write_lease(&mut f,&s(),&lease),Ok(()));
        assert!(f.calls[0].1.starts_with(&format!("{BASE}/lease_g?")));
        let fields=&f.calls[0].2.as_ref().unwrap()["fields"];
        assert_eq!(fields["heartbeat_at_ms"],int_field(123));
        assert_eq!(fields["cross_network_liveness_v1"],json!({"booleanValue":true}));
        assert!(may_record_lease_ack(Role::Primary,"g","g"));
        assert!(!may_record_lease_ack(Role::Primary,"new","g"));
        assert!(!may_record_lease_ack(Role::NextA,"g","g"));
        assert!(!fresh_lease(1000,999));assert!(!fresh_lease(0,1000));
    }
}

#[derive(Clone,Debug,PartialEq,Eq)]
pub struct LeaseRead{
    pub updated_at_ms:i64,pub common_protocol:bool,pub generation:String,pub primary:String,
    pub schedule_key:String,pub schedule_decision:String,pub boundary_ms:i64,pub override_until_ms:i64,
}
/// Firestore emits UTC RFC3339 timestamps with up to nine fractional digits.
/// Reject malformed timestamps instead of treating them as stale owner proof.
pub(crate) fn utc_ms(s:&str)->Option<i64>{
    let b=s.as_bytes();
    if b.len()<20||!s.ends_with('Z')||b[4]!=b'-'||b[7]!=b'-'||b[10]!=b'T'||b[13]!=b':'||b[16]!=b':'{return None;}
    let num=|a:usize,z:usize|->Option<i64>{
        let x=b.get(a..z)?;
        if x.is_empty()||!x.iter().all(u8::is_ascii_digit){return None;}
        std::str::from_utf8(x).ok()?.parse().ok()
    };
    let(y,m,d,h,min,sec)=(num(0,4)?,num(5,7)?,num(8,10)?,num(11,13)?,num(14,16)?,num(17,19)?);
    if !(1970..=9999).contains(&y)||!(1..=12).contains(&m)||h>23||min>59||sec>59{return None;}
    let leap=|n:i64|n%4==0&&(n%100!=0||n%400==0);
    let lengths=[31,if leap(y){29}else{28},31,30,31,30,31,31,30,31,30,31];
    if d<1||d>lengths[(m-1)as usize]{return None;}
    let leaps=|n:i64|n/4-n/100+n/400;
    let days=(y-1970)*365+leaps(y-1)-leaps(1969)+lengths[..(m-1)as usize].iter().sum::<i64>()+d-1;
    let frac=if b.len()==20{0}else{
        if b[19]!=b'.'||!(22..=30).contains(&b.len()){return None;}
        let n=b.len()-21;let v=num(20,b.len()-1)?;
        if n<=3{v*10i64.pow((3-n)as u32)}else{v/10i64.pow((n-3)as u32)}
    };
    Some(((days*24+h)*60*60+min*60+sec)*1000+frac)
}
pub fn read_lease(t:&mut impl Transport,s:&Session<'_>,generation:&str)->Result<Option<LeaseRead>,Error>{
    if generation.trim().is_empty(){return Err(Error::InvalidDocument);}
    let r=send(t,s,"GET",&format!("{BASE}/lease_{}",escape(generation)),None,5000,true,"PRIMARY_LEASE_READ")?;
    if r.status==404{return Ok(None);}
    if !success(r.status){return Err(Error::Http(r.status));}
    let doc:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
    let f=doc.get("fields").filter(|x|x.is_object()).ok_or(Error::InvalidDocument)?;
    let updated_at_ms=doc.get("updateTime").and_then(Value::as_str).and_then(utc_ms)
        .filter(|x|*x>0).ok_or(Error::InvalidDocument)?;
    Ok(Some(LeaseRead{updated_at_ms,common_protocol:f.pointer("/cross_network_liveness_v1/booleanValue").and_then(Value::as_bool)==Some(true),
        generation:get_string(f,"generation").into(),primary:get_string(f,"primary_agent_instance_id").into(),
        schedule_key:get_string(f,"schedule_key").into(),schedule_decision:get_string(f,"schedule_decision").into(),
        boundary_ms:get_int(f,"decision_boundary_ms"),override_until_ms:get_int(f,"relay_override_until_ms")}))
}
#[cfg(test)]
mod lease_read_tests{
    use super::*;
    struct Wire(u16,Vec<u8>);
    impl Transport for Wire{
        fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
            assert_eq!(r.method,"GET");assert!(r.url.ends_with("/lease_g%2F1"));assert!(r.safe_read_retry);
            Ok(Response{status:self.0,body:self.1.clone()})
        }
    }
    fn sess()->Session<'static>{Session{firebase_uid:"test",app_user_id:"test",role:"ADMIN",base_role:"ADMIN",id_token:"synthetic"}}
    #[test]fn server_timestamp_and_common_protocol(){
        assert_eq!(utc_ms("2026-01-01T00:00:00.123456Z"),Some(1767225600123));
        assert_eq!(utc_ms("2024-02-29T00:00:00Z"),Some(1709164800000));
        for bad in ["2025-02-29T00:00:00Z","2026-01-01T00:00:00.Z","2026-01-01T24:00:00Z","bad"]{assert_eq!(utc_ms(bad),None);}
        let doc=json!({"updateTime":"2026-01-01T00:00:00Z","fields":{"generation":{"stringValue":"g/1"},
            "primary_agent_instance_id":{"stringValue":"old"},"cross_network_liveness_v1":{"booleanValue":true}}});
        let got=read_lease(&mut Wire(200,serde_json::to_vec(&doc).unwrap()),&sess(),"g/1").unwrap().unwrap();
        assert_eq!(got.updated_at_ms,1767225600000);assert!(got.common_protocol);assert_eq!(got.primary,"old");
    }
    #[test]fn missing_denied_and_invalid_document_are_distinct(){
        assert_eq!(read_lease(&mut Wire(404,vec![]),&sess(),"g/1"),Ok(None));
        assert_eq!(read_lease(&mut Wire(403,vec![]),&sess(),"g/1"),Err(Error::Http(403)));
        assert_eq!(read_lease(&mut Wire(200,b"{}".to_vec()),&sess(),"g/1"),Err(Error::InvalidDocument));
    }
}
