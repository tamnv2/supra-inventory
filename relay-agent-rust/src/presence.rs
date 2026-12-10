//! Existing v195 relay_poc_agents projection. No new collection or query.
//! Write cadence is chosen by the HA loop. Numeric wire build is deliberately
//! supplied by the caller: the v2 release must complete compatibility audit
//! before choosing and publishing a value to the mixed-version fleet.
use crate::{auth::AuthenticatedSession,firestore_session::{Transport,Error,Request},
    ha_wire::{self,Role,Snapshot},ha_election::Presence,session_gate::Session};
use serde_json::{json,Value};
const DOCS:&str="https://firestore.googleapis.com/v1/projects/supra-inventory-beta/databases/(default)/documents";
pub const QUERY_PATH:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents:runQuery";
const UA:&str="Agent-Auto-Confirm-Pick-Pack/D097";
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct View{pub presence:Presence,pub user:String,pub machine:String,pub build:i64,pub role:Role}
fn role_name(r:Role)->&'static str{match r{Role::Primary=>"PRIMARY",Role::NextA=>"NEXT_A",Role::NextB=>"NEXT_B",Role::DeepHibernate=>"DEEP_HIBERNATE"}}
// FirestoreAgentSync v195 serializes only these six fleet fields, at most ten.
pub(crate) fn parse_fleet_json(raw:&str)->Option<Vec<View>>{
    if raw.len()>32_768{return None;}
    let rows:Vec<Value>=serde_json::from_str(raw).ok()?;if rows.len()>10{return None;}
    let mut seen=std::collections::BTreeSet::new();let mut out=Vec::with_capacity(rows.len());
    for row in rows{
        let o=row.as_object()?;if o.len()!=6{return None;}
        let id=o.get("agent_instance_id")?.as_str()?;
        let machine=o.get("machine")?.as_str()?;
        if id.is_empty()||id.len()>160||!id.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'_'|b':'|b'-'))||
            !seen.insert(id.to_owned())||machine.encode_utf16().count()>160||machine.chars().any(char::is_control){return None;}
        let role=match o.get("role")?.as_str()?{"PRIMARY"=>Role::Primary,"NEXT_A"=>Role::NextA,"NEXT_B"=>Role::NextB,"DEEP_HIBERNATE"=>Role::DeepHibernate,_=>return None};
        let version=o.get("version")?.as_str()?;
        let build=if version=="--"{0}else{let n=version.strip_prefix('v')?.parse::<i64>().ok()?;if n<=0{return None;}n};
        let heartbeat_ms=o.get("heartbeat_at_ms")?.as_i64()?;if heartbeat_ms<=0{return None;}
        let wms_ready=o.get("wms_ready")?.as_bool()?;
        out.push(View{presence:Presence{instance:id.into(),heartbeat_ms,wms_ready},user:String::new(),machine:machine.into(),build,role});
    }
    out.sort_by(|a,b|a.presence.instance.cmp(&b.presence.instance));Some(out)
}
pub(crate) fn fleet_projection(rows:&[View],now:i64)->Option<String>{
    let mut rows:Vec<_>=rows.iter().filter(|r|r.presence.heartbeat_ms>0&&(-60_000..=ha_wire::PRESENCE_FRESH_MS).contains(&now.saturating_sub(r.presence.heartbeat_ms))).take(10).collect();
    if rows.is_empty()&&now<=0{return None;}
    rows.sort_by(|a,b|a.presence.instance.cmp(&b.presence.instance));
    let raw=serde_json::to_string(&rows.iter().map(|r|json!({"agent_instance_id":r.presence.instance,"machine":r.machine,"role":role_name(r.role),
        "version":if r.build>0{format!("v{}",r.build)}else{"--".into()},"wms_ready":r.presence.wms_ready,"heartbeat_at_ms":r.presence.heartbeat_ms})).collect::<Vec<_>>()).ok()?;
    parse_fleet_json(&raw)?;Some(raw)
}
fn valid_session(s:&Session<'_>)->bool{
    !s.id_token.trim().is_empty()&&!s.firebase_uid.trim().is_empty()&&
        ((s.role=="ADMIN"&&s.base_role=="ADMIN")||(s.role=="PICKPACK_ADMIN"&&s.base_role=="PICKPACK_ADMIN"))
}
pub fn cadence(role:Role,snapshot:Option<&Snapshot>,instance:&str)->i64{
    if role!=Role::Primary&&snapshot.is_some_and(|s|s.manual_holder==instance||s.preferred_vps==instance){15_000}
    else{ha_wire::PRESENCE_HEARTBEAT_MS}
}
fn query(cutoff:i64,limit:i64)->Value{
    json!({"structuredQuery":{"from":[{"collectionId":"relay_poc_agents"}],
        "where":{"fieldFilter":{"field":{"fieldPath":"heartbeat_at_ms"},"op":"GREATER_THAN_OR_EQUAL",
            "value":ha_wire::int_field(cutoff)}},
        "orderBy":[{"field":{"fieldPath":"heartbeat_at_ms"},"direction":"DESCENDING"}],
        "limit":limit}})
}
/// WinHTTP permits exactly this bounded read-only runQuery, not arbitrary
/// Firestore collection scans. This also constrains the safe POST read retry.
pub fn valid_query_body(body:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(body)else{return false;};
    let Some(cutoff)=v.pointer("/structuredQuery/where/fieldFilter/value/integerValue")
        .and_then(Value::as_str).and_then(|s|s.parse::<i64>().ok())else{return false;};
    let Some(limit)=v.pointer("/structuredQuery/limit").and_then(Value::as_i64)else{return false;};
    cutoff>=0&&(1..=50).contains(&limit)&&v==query(cutoff,limit)
}
pub fn publish(t:&mut impl Transport,s:&AuthenticatedSession,instance:&str,machine:&str,role:Role,
    wms_ready:bool,wire_build:i64,now:i64)->Result<(),Error>{
    if !valid_session(&s.gate_session())||instance.trim().is_empty()||machine.trim().is_empty()||
        s.login_name.trim().is_empty()||wire_build<=0||now<=0{return Err(Error::InvalidDocument);}
    let user=s.login_name.trim().rsplit(':').next().unwrap_or("").trim();
    if user.is_empty(){return Err(Error::InvalidDocument);}
    let f=json!({"agent_instance_id":ha_wire::string_field(instance),
        "agent_admin_user_id":ha_wire::string_field(user),"machine":ha_wire::string_field(machine),
        "heartbeat_at_ms":ha_wire::int_field(now),"wms_ready":{"booleanValue":wms_ready},
        "role":ha_wire::string_field(role_name(role)),"agent_build":ha_wire::int_field(wire_build)});
    let path=format!("{DOCS}/relay_poc_agents/{}{}",ha_wire::escape(instance),ha_wire::mask(f.as_object().ok_or(Error::InvalidDocument)?));
    let body=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
    let r=t.send(Request{method:"PATCH",url:&path,token:&s.id_token,body:Some(&body),user_agent:UA,
        timeout_ms:7000,safe_read_retry:false,component:"PRESENCE_WRITE"})?;
    if (200..300).contains(&r.status){Ok(())}else{Err(Error::Http(r.status))}
}
pub fn query_fresh(t:&mut impl Transport,s:&Session<'_>,snapshot:Option<&Snapshot>,now:i64,limit:i64,
    component:&'static str)->Result<Vec<View>,Error>{
    if !valid_session(s)||now<=0{return Err(Error::InvalidDocument);}
    let payload=query(now.saturating_sub(ha_wire::PRESENCE_FRESH_MS).max(0),limit.clamp(1,50));
    let body=serde_json::to_vec(&payload).map_err(|_|Error::InvalidDocument)?;
    let url=format!("{DOCS}:runQuery");
    let r=t.send(Request{method:"POST",url:&url,token:s.id_token,body:Some(&body),user_agent:UA,
        timeout_ms:7000,safe_read_retry:true,component})?;
    if !(200..300).contains(&r.status){return Err(Error::Http(r.status));}
    let rows:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
    let rows=rows.as_array().ok_or(Error::InvalidDocument)?;
    let _=crate::usage_guard::record_query_rows_component(rows.iter().filter(|r|r.get("document").is_some()).count(),component);
    let mut result=Vec::new();
    for row in rows{
        let Some(f)=row.pointer("/document/fields").filter(|x|x.is_object())else{continue;};
        let heartbeat=ha_wire::get_int(f,"heartbeat_at_ms");
        let id=ha_wire::get_string(f,"agent_instance_id");
        let age=now.saturating_sub(heartbeat);
        if heartbeat<=0||!(-60_000..=ha_wire::PRESENCE_FRESH_MS).contains(&age)||id.trim().is_empty(){continue;}
        let presence=Presence{instance:id.into(),heartbeat_ms:heartbeat,
            wms_ready:f.pointer("/wms_ready/booleanValue").and_then(Value::as_bool)==Some(true)};
        result.push(View{presence,user:ha_wire::get_string(f,"agent_admin_user_id").into(),
            machine:ha_wire::get_string(f,"machine").into(),build:ha_wire::get_int(f,"agent_build"),
            role:ha_wire::role_from_snapshot(snapshot,id)});
        if result.len()>=limit.clamp(1,50)as usize{break;}
    }
    Ok(result)
}
pub fn release(t:&mut impl Transport,s:&Session<'_>,instance:&str)->Result<(),Error>{
    if !valid_session(s)||instance.trim().is_empty(){return Err(Error::InvalidDocument);}
    let url=format!("{DOCS}/relay_poc_agents/{}",ha_wire::escape(instance));
    let r=t.send(Request{method:"DELETE",url:&url,token:s.id_token,body:None,user_agent:UA,
        timeout_ms:7000,safe_read_retry:false,component:"PRESENCE_RELEASE"})?;
    if r.status==404||(200..300).contains(&r.status){Ok(())}else{Err(Error::Http(r.status))}
}
#[cfg(test)]
mod tests{
    use super::*;
    use crate::firestore_session::Response;
    fn session()->Session<'static>{Session{firebase_uid:"u",app_user_id:"u",role:"ADMIN",base_role:"ADMIN",id_token:"synthetic"}}
    struct Wire{data:Value}
    impl Transport for Wire{
        fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
            assert_eq!(r.method,"POST");assert!(r.url.ends_with(QUERY_PATH));assert!(valid_query_body(r.body.unwrap()));
            assert!(r.safe_read_retry);Ok(Response{status:200,body:serde_json::to_vec(&self.data).unwrap()})
        }
    }
    #[test]fn only_bounded_presence_query_is_allowed(){
        let q=query(0,50);assert!(valid_query_body(&serde_json::to_vec(&q).unwrap()));
        for bad in [query(0,51),query(-1,1),json!({"structuredQuery":{"from":[{"collectionId":"other"}]}})]{
            assert!(!valid_query_body(&serde_json::to_vec(&bad).unwrap()));
        }
    }
    #[test]fn fresh_presence_uses_role_snapshot_not_client_claim(){
        let row=|id:&str,at:i64|json!({"document":{"fields":{
            "agent_instance_id":{"stringValue":id},"heartbeat_at_ms":{"integerValue":at.to_string()},
            "wms_ready":{"booleanValue":true},"role":{"stringValue":"PRIMARY"},
            "agent_build":{"integerValue":"195"},"machine":{"stringValue":"synthetic"}}}});
        let mut w=Wire{data:json!([row("old",1),row("p",400_000),row("a",401_000),row("future",500_000)])};
        let snapshot=Snapshot{primary:"p".into(),standby:"a".into(),generation:"g".into(),..Snapshot::default()};
        let got=query_fresh(&mut w,&session(),Some(&snapshot),401_000,50,"PRESENCE_FRESH_QUERY").unwrap();
        assert_eq!(got.len(),2);assert_eq!(got[0].role,Role::Primary);assert_eq!(got[1].role,Role::NextA);
    }
    #[test]fn cadence_preserves_existing_low_usage_policy(){
        let s=Snapshot{manual_holder:"a".into(),..Snapshot::default()};
        assert_eq!(cadence(Role::NextA,Some(&s),"a"),15000);
        assert_eq!(cadence(Role::Primary,Some(&s),"a"),300000);
        assert_eq!(cadence(Role::NextB,Some(&s),"b"),300000);
    }
}

#[cfg(test)]
mod shared_fleet_tests{
    use super::*;
    #[test]fn legacy_fleet_shape_and_authority_are_bounded(){
        let r=View{presence:Presence{instance:"agent-a".into(),heartbeat_ms:1000,wms_ready:true},user:"private-user".into(),machine:"pc".into(),build:195,role:Role::Primary};
        let raw=fleet_projection(&[r.clone()],1000).unwrap();assert!(!raw.contains("private-user"));assert_eq!(serde_json::from_str::<Value>(&raw).unwrap()[0].as_object().unwrap().len(),6);
        let mut expected=r;expected.user.clear();assert_eq!(parse_fleet_json(&raw),Some(vec![expected]));
        assert!(parse_fleet_json(&raw.replace("agent-a","")).is_none());assert!(parse_fleet_json(&raw.replace("PRIMARY","UNKNOWN")).is_none());
        assert!(parse_fleet_json(&format!("[{}]",std::iter::repeat_n(&raw[1..raw.len()-1],11).collect::<Vec<_>>().join(","))).is_none());
        assert_eq!(fleet_projection(&[],1000).as_deref(),Some("[]"));
    }
}
