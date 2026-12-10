//! Exact existing v195 FirestoreConfirmationTransport REST contract.
//! No scheduler, WMS clicks or automatic provider calls.
use crate::{auth::AuthenticatedSession,firestore_session::{Transport,Request,Response,Error},ha_wire,shared_schedule,rate_limit};
use serde_json::{json,Value};
use std::collections::HashSet;
const HOST:&str="https://firestore.googleapis.com";
const RESOURCE:&str="projects/supra-inventory-beta/databases/(default)/documents/relay_poc_jobs/";
const JOB_PATH:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_jobs/";
pub const QUERY_PATH:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents:runQuery";
pub const COMMIT_PATH:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents:commit";
pub const MAX_PENDING_MS:i64=35_000;
pub const NORMAL_PENDING_MS:i64=20_000;
pub const MAX_BATCH:usize=15;
fn id_ok(id:&str)->bool{!id.is_empty()&&id.len()<=256&&id!="."&&id!=".."&&id.bytes().all(|x|x.is_ascii_alphanumeric()||matches!(x,b'-'|b'_'|b'.'|b'~'))}
fn resource_id(name:&str)->Option<&str>{name.strip_prefix(RESOURCE).filter(|id|id_ok(id))}
fn send(t:&mut impl Transport,s:&AuthenticatedSession,method:&'static str,path:&str,body:Option<&[u8]>,safe:bool,component:&'static str)->Result<Response,Error>{
    if s.id_token.trim().is_empty()||s.firebase_uid.trim().is_empty()||s.app_user_id.trim().is_empty()||
        !matches!(s.role.as_str(),"ADMIN"|"PICKPACK_ADMIN")||s.role!=s.base_role{return Err(Error::InvalidDocument);}
    let url=format!("{HOST}{path}");
    t.send(Request{method,url:&url,token:&s.id_token,body,user_agent:"Agent-Auto-Confirm-Pick-Pack/D126",timeout_ms:12000,safe_read_retry:safe,component})
}
fn ok(code:u16)->bool{(200..300).contains(&code)}
pub(crate) fn utc_stamp(ms:i64)->Option<String>{
    let sec=ms.div_euclid(1000);let mut days=sec.div_euclid(86400);
    if !(0..=2_932_896).contains(&days){return None;}
    let leap=|y:i64|y%4==0&&(y%100!=0||y%400==0);
    let mut y=1970+days/146097*400;days%=146097;
    loop{let n=if leap(y){366}else{365};if days<n{break;}days-=n;y+=1;}
    if y>9999{return None;}
    for (m,n) in [31,if leap(y){29}else{28},31,30,31,30,31,31,30,31,30,31].into_iter().enumerate(){
        if days<n{let t=sec.rem_euclid(86400);return Some(format!("{y:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",m+1,days+1,t/3600,t%3600/60,t%60,ms.rem_euclid(1000)));}
        days-=n;
    }
    None
}
fn query(c:&str)->Value{json!({"structuredQuery":{"from":[{"collectionId":"relay_poc_jobs"}],
    "where":{"compositeFilter":{"op":"AND","filters":[
        {"fieldFilter":{"field":{"fieldPath":"status"},"op":"EQUAL","value":{"stringValue":"PENDING"}}},
        {"fieldFilter":{"field":{"fieldPath":"created_at"},"op":"GREATER_THAN_OR_EQUAL","value":{"timestampValue":c}}}]}},
    "orderBy":[{"field":{"fieldPath":"created_at"},"direction":"ASCENDING"}],"limit":100}})}
pub fn valid_query_body(b:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(b)else{return false;};
    let Some(c)=v.pointer("/structuredQuery/where/compositeFilter/filters/1/fieldFilter/value/timestampValue").and_then(Value::as_str)else{return false;};
    ha_wire::utc_ms(c).is_some()&&v==query(c)
}
#[derive(Clone)]
pub struct Work{pub id:String,pub suffix:String,pub picker_uid:String,pub picker_user_id:String,pub employee_code:String,pub display_name:String,
    pub session_generation:i64,pub client_sent_ms:i64,pub created_ms:i64,pub recovery_protocol:i64}
#[derive(Clone)]
pub enum Kind{Confirm(Work),Presence(Value)}
#[derive(Clone)]
pub struct Pending{name:String,revision:String,pub created_ms:i64,pub kind:Kind}
impl Pending{
    pub fn id(&self)->&str{resource_id(&self.name).unwrap_or("")}
    pub fn work(&self)->Option<&Work>{if let Kind::Confirm(w)=&self.kind{Some(w)}else{None}}
}
pub(crate) fn parse(d:&Value)->Option<Pending>{
    let name=d.get("name")?.as_str()?;let id=resource_id(name)?;
    let rev=d.get("updateTime")?.as_str()?;ha_wire::utc_ms(rev)?;
    let f=d.get("fields")?;let get=|k|ha_wire::get_string(f,k);let num=|k|ha_wire::get_int(f,k);
    if get("status")!="PENDING"||get("request_id")!=id{return None;}
    let created=ha_wire::utc_ms(f.pointer("/created_at/timestampValue")?.as_str()?)?;
    if created<=0{return None;}
    let kind=match get("source"){
        "ANDROID_PRESENCE_V1" if id=="picker_presence_current"&&num("schema_version")==4=>Kind::Presence(f.clone()),
        "ANDROID_CONFIRM_V1" if id!="picker_presence_current"=>{
            let suffix=get("suffix");if !(3..=20).contains(&suffix.len())||!suffix.bytes().all(|b|b.is_ascii_digit())||
                get("picker_uid").trim().is_empty()||get("picker_user_id").trim().is_empty(){return None;}
            Kind::Confirm(Work{id:id.into(),suffix:suffix.into(),picker_uid:get("picker_uid").into(),picker_user_id:get("picker_user_id").into(),
                employee_code:get("picker_employee_code").into(),display_name:get("picker_display_name").into(),
                session_generation:num("picker_session_generation"),client_sent_ms:num("client_sent_at_ms"),created_ms:created,recovery_protocol:num("recovery_protocol")})
        },_=>return None,
    };
    Some(Pending{name:name.into(),revision:rev.into(),created_ms:created,kind})
}
pub fn decode_query(b:&[u8])->Result<Vec<Pending>,Error>{decode_query_inner(b,false)}
fn decode_query_inner(b:&[u8],account:bool)->Result<Vec<Pending>,Error>{
    let v:Value=serde_json::from_slice(b).map_err(|_|Error::InvalidDocument)?;
    let rows=v.as_array().ok_or(Error::InvalidDocument)?;
    if account{let _=crate::usage_guard::record_query_rows_component(rows.iter().filter(|x|x.get("document").is_some()).count(),"CONFIRM_QUERY");}
    if rows.len()>101{return Err(Error::InvalidDocument);}
    let out=rows.iter().filter_map(|x|x.get("document").and_then(parse)).collect::<Vec<_>>();
    if out.len()>100{return Err(Error::InvalidDocument);}Ok(out)
}
pub fn read_pending(t:&mut impl Transport,s:&AuthenticatedSession,now:i64)->Result<Vec<Pending>,Error>{
    let c=utc_stamp(now.checked_sub(MAX_PENDING_MS).ok_or(Error::InvalidDocument)?).ok_or(Error::InvalidDocument)?;
    let b=serde_json::to_vec(&query(&c)).map_err(|_|Error::InvalidDocument)?;
    let r=send(t,s,"POST",QUERY_PATH,Some(&b),true,"CONFIRM_QUERY")?;
    if !ok(r.status){return Err(Error::Http(r.status));}decode_query_inner(&r.body,true)
}
#[derive(Default)]
pub struct Cycle(HashSet<String>);
impl Cycle{
    pub fn unique(&mut self,docs:Vec<Pending>)->Vec<Pending>{
        // Keep the latest arrival within the drain; keep listener priority
        // over a duplicate REST result. Do not reuse an older CAS revision.
        let mut indices=std::collections::HashMap::<String,usize>::new();
        let mut out=Vec::new();
        for d in docs{
            let id=d.id().to_owned();
            if let Some(&index)=indices.get(&id){out[index]=d;}
            else if self.0.insert(id.clone()){indices.insert(id,out.len());out.push(d);}
        }
        out
    }
}
pub fn eligible(w:&Work,now:i64,recovery:bool)->bool{
    let age=now.saturating_sub(w.created_ms);
    w.created_ms>0&&(0..=MAX_PENDING_MS).contains(&age)&&(age<=NORMAL_PENDING_MS||w.recovery_protocol==1&&recovery)
}
pub struct Outcome{pub result:String,pub cache_mode:String,pub route:String,pub http:i64,pub operation_ms:i64,pub matches:i64,
    pub candidates:Vec<String>,pub rate:rate_limit::Decision,pub should_ack:bool,pub guard_id:String,pub resolved_code:String,pub contractor:String,pub retire_ms:i64}
pub struct AckContext<'a>{pub instance:&'a str,pub machine:&'a str,pub network:&'a str}
const ACK_STR:&[&str]=&["status","agent_id","agent_instance_id","agent_admin_user_id","agent_login_name","agent_network","lookup_status",
    "resolved_picklist_code","picker_contractor_name","lookup_route","cache_mode","guard_id","business_day"];
const ACK_INT:&[&str]=&["agent_received_at_ms","agent_ack_at_ms","lookup_matches","lookup_ms","lookup_http","rate_strikes","lock_level",
    "locked_until_ms","retire_at_ms","terminal_at_ms","terminal_duration_ms"];
const REC_STR:&[&str]=&["recovery_generation","recovery_agent_instance_id","recovery_admin_user_id"];
const REC_INT:&[&str]=&["recovery_granted_at_ms"];
const CONTROL_STR:&[&str]=&["status","agent_id","agent_instance_id","agent_admin_user_id","agent_login_name","lookup_status","lookup_route","cache_mode"];
const CONTROL_INT:&[&str]=&["agent_ack_at_ms","lookup_matches"];
fn typed(f:&Value,ss:&[&str],nn:&[&str],array:bool)->bool{
    let Some(m)=f.as_object()else{return false;};
    let text=|v:&Value|v.as_object().is_some_and(|x|x.len()==1)&&v.get("stringValue").is_some_and(Value::is_string);
    m.len()==ss.len()+nn.len()+usize::from(array)&&ss.iter().all(|k|m.get(*k).is_some_and(text))&&nn.iter().all(|k|
        m.get(*k).is_some_and(|v|v.as_object().is_some_and(|x|x.len()==1)&&v.get("integerValue").and_then(Value::as_str).and_then(|s|s.parse::<i64>().ok()).is_some_and(|n|n>=0)))&&
        (!array||m.get("candidate_picklists").and_then(|v|v.pointer("/arrayValue/values")).and_then(Value::as_array).is_some_and(|a|a.len()<=100&&a.iter().all(text)))
}
fn ack_fields(s:&AuthenticatedSession,d:&Pending,o:&Outcome,c:&AckContext<'_>,now:i64)->Result<Value,Error>{
    let w=d.work().ok_or(Error::InvalidDocument)?;
    if !o.should_ack||o.result.trim().is_empty()||c.instance.trim().is_empty()||c.machine.trim().is_empty()||now<=0{return Err(Error::InvalidDocument);}
    let day=shared_schedule::key(w.created_ms).ok_or(Error::InvalidDocument)?;
    let sf=ha_wire::string_field;let n=ha_wire::int_field;
    Ok(json!({"status":sf("ACK"),"agent_id":sf(c.machine),"agent_instance_id":sf(c.instance),"agent_admin_user_id":sf(&s.app_user_id),
        "agent_login_name":sf(if s.login_name.trim().is_empty(){&s.app_user_id}else{&s.login_name}),"agent_network":sf(c.network),
        "agent_received_at_ms":n(now),"agent_ack_at_ms":n(now),"lookup_status":sf(&o.result),"lookup_matches":n(o.matches.max(0)),
        "candidate_picklists":{"arrayValue":{"values":o.candidates.iter().map(|x|sf(x)).collect::<Vec<_>>()}},
        "resolved_picklist_code":sf(&o.resolved_code),"picker_contractor_name":sf(&o.contractor),"lookup_ms":n(o.operation_ms.max(0)),
        "lookup_route":sf(&o.route),"lookup_http":n(o.http.max(0)),"cache_mode":sf(&o.cache_mode),"rate_strikes":n(i64::from(o.rate.strike_count.max(0))),
        "lock_level":n(i64::from(o.rate.lock_level.max(0))),"locked_until_ms":n(o.rate.locked_until_ms.max(0)),"guard_id":sf(&o.guard_id),
        "retire_at_ms":n(if o.retire_ms>0{o.retire_ms}else{now}),"business_day":sf(&day),"terminal_at_ms":n(now),
        "terminal_duration_ms":n(now.saturating_sub(w.client_sent_ms.max(0)).max(0))}))
}
fn commit_value(name:&str,rev:&str,f:&Value)->Value{
    json!({"writes":[{"update":{"name":name,"fields":f},"updateMask":{"fieldPaths":f.as_object().unwrap().keys().collect::<Vec<_>>()},
        "currentDocument":{"updateTime":rev}}]})
}
pub fn valid_commit_body(b:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(b)else{return false;};
    let Some(name)=v.pointer("/writes/0/update/name").and_then(Value::as_str)else{return false;};
    let Some(rev)=v.pointer("/writes/0/currentDocument/updateTime").and_then(Value::as_str)else{return false;};
    let Some(f)=v.pointer("/writes/0/update/fields")else{return false;};
    resource_id(name).is_some_and(|id|id!="picker_presence_current")&&ha_wire::utc_ms(rev).is_some()&&typed(f,ACK_STR,ACK_INT,true)&&
        ha_wire::get_string(f,"status")=="ACK"&&!ha_wire::get_string(f,"lookup_status").is_empty()&&v==commit_value(name,rev,f)
}
pub fn valid_job_path(p:&str,method:&str)->bool{
    let Some(t)=p.strip_prefix(JOB_PATH)else{return false;};let id=t.split('?').next().unwrap_or("");
    id_ok(id)&&match method{"GET"=>t==id,"PATCH"=>t.contains("?updateMask.fieldPaths="),_=>false}
}
fn cas_path(d:&Pending,f:&Value)->String{format!("{JOB_PATH}{}{}&currentDocument.updateTime={}",d.id(),ha_wire::mask(f.as_object().unwrap()),ha_wire::escape(&d.revision))}
pub fn valid_patch_body(p:&str,b:&[u8])->bool{
    if !valid_job_path(p,"PATCH"){return false;}
    let id=p.strip_prefix(JOB_PATH).unwrap().split('?').next().unwrap();
    let Ok(v)=serde_json::from_slice::<Value>(b)else{return false;};
    let Some(f)=v.get("fields")else{return false;};
    let valid=if id=="picker_presence_current"{typed(f,CONTROL_STR,CONTROL_INT,false)&&ha_wire::get_string(f,"status")=="ACK"&&ha_wire::get_string(f,"lookup_status")=="PRESENCE_APPLIED"}
        else{typed(f,REC_STR,REC_INT,false)&&!ha_wire::get_string(f,"recovery_generation").is_empty()};
    if !valid||v!=json!({"fields":f}){return false;}
    let prefix=format!("{JOB_PATH}{id}{}&currentDocument.updateTime=",ha_wire::mask(f.as_object().unwrap()));
    let Some(rev)=p.strip_prefix(&prefix)else{return false;};
    let rev=rev.replace("%3A",":");
    ha_wire::utc_ms(&rev).is_some()&&p==format!("{prefix}{}",ha_wire::escape(&rev))
}
/// Caller supplies fresh PRIMARY ingress and automatic-takeover proof.
pub fn grant_recovery(t:&mut impl Transport,s:&AuthenticatedSession,d:&mut Pending,c:&AckContext<'_>,g:&str,now:i64,verify:impl FnOnce()->bool)->Result<bool,Error>{
    if !d.work().is_some_and(|w|w.recovery_protocol==1&&eligible(w,now,true))||g.is_empty()||!verify(){return Ok(false);}
    let f=json!({"recovery_generation":ha_wire::string_field(g),"recovery_agent_instance_id":ha_wire::string_field(c.instance),
        "recovery_admin_user_id":ha_wire::string_field(&s.app_user_id),"recovery_granted_at_ms":ha_wire::int_field(now)});
    let b=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
    let r=send(t,s,"PATCH",&cas_path(d,&f),Some(&b),false,"CONFIRM_FAILOVER_RECOVERY_PROOF")?;
    if matches!(r.status,409|412){return Ok(false);}if !ok(r.status){return Err(Error::Http(r.status));}
    let v:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
    d.revision=v.get("updateTime").and_then(Value::as_str).filter(|x|ha_wire::utc_ms(x).is_some()).ok_or(Error::InvalidRevision)?.into();Ok(true)
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Ack{Durable,AlreadyTerminal,Deferred}
fn read_ack(t:&mut impl Transport,s:&AuthenticatedSession,d:&Pending,c:&AckContext<'_>,o:&Outcome)->Option<Ack>{
    let r=send(t,s,"GET",&format!("{JOB_PATH}{}",d.id()),None,true,"CONFIRM_ACK_VERIFY").ok()?;
    if !ok(r.status){return None;}let v:Value=serde_json::from_slice(&r.body).ok()?;
    if v.get("name").and_then(Value::as_str)!=Some(d.name.as_str()){return None;}
    let f=v.get("fields")?;if ha_wire::get_string(f,"status")!="ACK"||ha_wire::get_string(f,"request_id")!=d.id(){return None;}
    let w=d.work()?;let g=|k|ha_wire::get_string(f,k);let n=|k|ha_wire::get_int(f,k);
    if g("source")!="ANDROID_CONFIRM_V1"||g("suffix")!=w.suffix||g("picker_uid")!=w.picker_uid||
        g("picker_user_id")!=w.picker_user_id||n("picker_session_generation")!=w.session_generation||
        n("client_sent_at_ms")!=w.client_sent_ms||
        f.pointer("/created_at/timestampValue").and_then(Value::as_str).and_then(ha_wire::utc_ms)!=Some(w.created_ms){return None;}
    let own=g("agent_instance_id")==c.instance&&g("agent_admin_user_id")==s.app_user_id&&g("lookup_status")==o.result&&
        shared_schedule::key(w.created_ms).as_deref()==Some(g("business_day"));
    Some(if own{Ack::Durable}else{Ack::AlreadyTerminal})
}
/// An interrupted conditional commit retains its exact serialized bytes and
/// remaining attempt budget, never a credential or a new WMS operation.
pub(crate) struct RejectedAck{body:Vec<u8>,attempt:u64}
pub fn ack(t:&mut impl Transport,s:&AuthenticatedSession,d:&Pending,o:&Outcome,c:&AckContext<'_>,now:i64,
    verify:impl FnMut()->bool,sleep:impl FnMut(u64))->Result<Ack,Error>{
    ack_record(t,s,d,o,c,now,verify,sleep,&mut None)
}
pub(crate) fn ack_record(t:&mut impl Transport,s:&AuthenticatedSession,d:&Pending,o:&Outcome,c:&AckContext<'_>,now:i64,
    mut verify:impl FnMut()->bool,mut sleep:impl FnMut(u64),rejected:&mut Option<RejectedAck>)->Result<Ack,Error>{
    *rejected=None;
    if !o.should_ack||!verify(){return Ok(Ack::Deferred);}
    let b=serde_json::to_vec(&commit_value(&d.name,&d.revision,&ack_fields(s,d,o,c,now)?)).map_err(|_|Error::InvalidDocument)?;
    if !valid_commit_body(&b){return Err(Error::InvalidDocument);}
    run_ack(t,s,d,o,c,b,1,&mut verify,&mut sleep,rejected)
}
fn run_ack(t:&mut impl Transport,s:&AuthenticatedSession,d:&Pending,o:&Outcome,c:&AckContext<'_>,
    b:Vec<u8>,first:u64,verify:&mut impl FnMut()->bool,sleep:&mut impl FnMut(u64),rejected:&mut Option<RejectedAck>)->Result<Ack,Error>{
    for attempt in first..=3{
        if attempt>1&&!verify(){return Ok(Ack::Deferred);}
        match send(t,s,"POST",COMMIT_PATH,Some(&b),false,"CONFIRM_ACK_DURABLE_COMMIT"){
            Ok(r) if ok(r.status)=>return Ok(Ack::Durable),
            result=>{
                let rejected_status=match &result{Ok(r) if matches!(r.status,401|403)=>Some(r.status),
                    Err(Error::Http(n @ (401|403)))=>Some(*n),_=>None};
                if let Some(status)=rejected_status{
                    *rejected=Some(RejectedAck{body:b,attempt});
                    return Err(Error::Http(status));
                }
                if let Some(a)=read_ack(t,s,d,c,o){return Ok(a);}
                if result.as_ref().is_ok_and(|r|r.status==400&&serde_json::from_slice::<Value>(&r.body).ok().is_some_and(|v|v.pointer("/error/status").and_then(Value::as_str)==Some("FAILED_PRECONDITION"))){return Ok(Ack::Deferred);}
                let e=match result{Ok(r)=>Error::Http(r.status),Err(e)=>e};
                if matches!(e,Error::Http(409|412)){return Ok(Ack::Deferred);}
                if attempt==3||!matches!(e,Error::Transport|Error::Http(408|429|500..=599)){return Err(e);}
                sleep(150*attempt);
            }
        }
    }
    Ok(Ack::Deferred)
}
/// The serialized caller has refreshed the same actor and rebound its lease
/// proof. Read back first, then retry only the original conditional bytes
/// within the original three-attempt budget (including the rejected attempt).
pub(crate) fn resume_ack(t:&mut impl Transport,s:&AuthenticatedSession,d:&Pending,o:&Outcome,c:&AckContext<'_>,
    rejected:RejectedAck,mut verify:impl FnMut()->bool,mut sleep:impl FnMut(u64))->Result<Ack,Error>{
    if !verify(){return Ok(Ack::Deferred);}
    if let Some(a)=read_ack(t,s,d,c,o){return Ok(a);}
    if rejected.attempt>=3{return Ok(Ack::Deferred);}
    sleep(150*rejected.attempt);
    run_ack(t,s,d,o,c,rejected.body,rejected.attempt+1,&mut verify,&mut sleep,&mut None)
}
pub fn ack_presence(t:&mut impl Transport,s:&AuthenticatedSession,d:&Pending,c:&AckContext<'_>,count:i64,now:i64,verify:impl FnOnce()->bool)->Result<bool,Error>{
    if !matches!(&d.kind,Kind::Presence(_))||!verify(){return Ok(false);}
    let sf=ha_wire::string_field;let n=ha_wire::int_field;
    let f=json!({"status":sf("ACK"),"agent_id":sf(c.machine),"agent_instance_id":sf(c.instance),"agent_admin_user_id":sf(&s.app_user_id),
        "agent_login_name":sf(if s.login_name.is_empty(){&s.app_user_id}else{&s.login_name}),"agent_ack_at_ms":n(now),
        "lookup_status":sf("PRESENCE_APPLIED"),"lookup_matches":n(count.max(0)),"lookup_route":sf("PRESENCE_SNAPSHOT"),"cache_mode":sf("EVENT_DRIVEN")});
    let b=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
    let r=send(t,s,"PATCH",&cas_path(d,&f),Some(&b),false,"PRESENCE_ACK_CONTROL")?;
    if ok(r.status){return Ok(true);}
    if matches!(r.status,409|412)||r.status==400&&serde_json::from_slice::<Value>(&r.body).ok().is_some_and(|v|v.pointer("/error/status").and_then(Value::as_str)==Some("FAILED_PRECONDITION")){return Ok(false);}
    Err(Error::Http(r.status))
}
#[cfg(test)]
mod tests{
    use super::*;use std::collections::VecDeque;
    fn ts()->i64{ha_wire::utc_ms("2026-12-07T02:00:00Z").unwrap()}
    fn session()->AuthenticatedSession{AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"test".into(),firebase_uid:"u".into(),
        app_user_id:"u".into(),login_name:"agent".into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:i64::MAX}}
    fn doc()->Value{json!({"name":format!("{RESOURCE}job-a"),"updateTime":"2026-12-07T02:00:00.001Z","fields":{
        "status":{"stringValue":"PENDING"},"request_id":{"stringValue":"job-a"},"source":{"stringValue":"ANDROID_CONFIRM_V1"},
        "created_at":{"timestampValue":"2026-12-07T02:00:00Z"},"suffix":{"stringValue":"12345"},"picker_uid":{"stringValue":"synthetic-picker"},
        "picker_user_id":{"stringValue":"picker"},"recovery_protocol":{"integerValue":"1"}}})}
    fn ctx()->AckContext<'static>{AckContext{instance:"rust",machine:"machine",network:"OFFICE"}}
    fn outcome()->Outcome{Outcome{result:"CONFIRMED".into(),cache_mode:"NONE".into(),route:"WEB".into(),http:0,operation_ms:10,matches:1,
        candidates:vec!["PL12345".into()],rate:rate_limit::decision(&rate_limit::State::default(),false,ts()),should_ack:true,
        guard_id:"".into(),resolved_code:"PL12345".into(),contractor:"".into(),retire_ms:0}}
    struct Wire{r:VecDeque<Result<Response,Error>>,calls:Vec<(&'static str,String,Vec<u8>)>}
    impl Transport for Wire{fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
        self.calls.push((r.method,r.url.into(),r.body.unwrap_or(&[]).to_vec()));self.r.pop_front().unwrap_or(Err(Error::Transport))
    }}
    fn wire(r:impl IntoIterator<Item=Result<Response,Error>>)->Wire{Wire{r:r.into_iter().collect(),calls:vec![]}}
    fn response(status:u16,v:Value)->Result<Response,Error>{Ok(Response{status,body:serde_json::to_vec(&v).unwrap()})}
    #[test]fn query_and_identity_age_dedupe(){
        let now=ts();assert_eq!(utc_stamp(now).as_deref(),Some("2026-12-07T02:00:00.000Z"));
        let mut w=wire([response(200,json!([{"document":doc()}]))]);
        let docs=read_pending(&mut w,&session(),now).unwrap();
        assert!(valid_query_body(&w.calls[0].2));assert_eq!(docs.len(),1);let d=docs[0].work().unwrap();
        assert!(eligible(d,now+20_000,false));assert!(!eligible(d,now+20_001,false));assert!(eligible(d,now+20_001,true));
        let mut bad=doc();bad["updateTime"]=Value::Null;assert!(parse(&bad).is_none());
        bad=doc();bad["name"]=json!("projects/other/databases/(default)/documents/relay_poc_jobs/job-a");assert!(parse(&bad).is_none());
        let mut cycle=Cycle::default();assert_eq!(cycle.unique(docs).len(),1);assert!(cycle.unique(vec![parse(&doc()).unwrap()]).is_empty());
    }
    #[test]fn ack_v195_business_day_and_client_time_use_original_work(){
        let now=ha_wire::utc_ms("2026-12-07T22:00:01Z").unwrap();let mut raw=doc();
        raw["fields"]["created_at"]=json!({"timestampValue":"2026-12-07T21:59:59Z"});
        raw["fields"]["client_sent_at_ms"]=ha_wire::int_field(now-3000);
        let d=parse(&raw).unwrap();let mut s=session();s.login_name="  ".into();
        let fields=ack_fields(&s,&d,&outcome(),&ctx(),now).unwrap();
        assert_eq!(ha_wire::get_string(&fields,"business_day"),"20261207");
        assert_eq!(ha_wire::get_string(&fields,"agent_login_name"),s.app_user_id.as_str());
        assert_eq!(ha_wire::get_int(&fields,"terminal_duration_ms"),3000);
        raw["fields"]["client_sent_at_ms"]=ha_wire::int_field(0);let d=parse(&raw).unwrap();
        assert_eq!(ha_wire::get_int(&ack_fields(&s,&d,&outcome(),&ctx(),now).unwrap(),"terminal_duration_ms"),now);
        raw["fields"]["client_sent_at_ms"]=ha_wire::int_field(now+100);let d=parse(&raw).unwrap();
        assert_eq!(ha_wire::get_int(&ack_fields(&s,&d,&outcome(),&ctx(),now).unwrap(),"terminal_duration_ms"),0);
    }
    #[test]fn foreign_ack_readback_never_rewrites(){
        let mut d=doc();d["fields"]["status"]=json!({"stringValue":"ACK"});d["fields"]["agent_instance_id"]=json!({"stringValue":"legacy"});
        d["fields"]["lookup_status"]=json!({"stringValue":"CONFIRMED"});
        let mut w=wire([Err(Error::Transport),response(200,d)]);
        assert_eq!(ack(&mut w,&session(),&parse(&doc()).unwrap(),&outcome(),&ctx(),ts()+1000,||true,|_|panic!()).unwrap(),Ack::AlreadyTerminal);
        assert_eq!(w.calls.len(),2);assert!(valid_commit_body(&w.calls[0].2));
        let mut v:Value=serde_json::from_slice(&w.calls[0].2).unwrap();v["writes"][0]["currentDocument"]=Value::Null;
        assert!(!valid_commit_body(&serde_json::to_vec(&v).unwrap()));
    }
    #[test]fn rejected_ack_token_returns_before_stale_read_or_retry(){
        for code in [401,403]{
            let mut w=wire([response(code,Value::Null)]);
            assert_eq!(ack(&mut w,&session(),&parse(&doc()).unwrap(),&outcome(),&ctx(),ts(),||true,|_|panic!("stale retry")),Err(Error::Http(code)));
            assert_eq!(w.calls.len(),1);
        }
    }
    #[test]fn refreshed_ack_reads_before_retry_and_reuses_exact_bytes_and_budget(){
        let mut s=session();let d=parse(&doc()).unwrap();let o=outcome();let c=ctx();
        let mut w=wire([response(503,Value::Null),response(404,Value::Null),response(401,Value::Null),
            response(404,Value::Null),response(503,Value::Null),response(404,Value::Null)]);
        let mut rejected=None;let mut waits=vec![];
        assert_eq!(ack_record(&mut w,&s,&d,&o,&c,ts(),||true,|n|waits.push(n),&mut rejected),Err(Error::Http(401)));
        s.id_token="refreshed-fixture".into();
        assert_eq!(resume_ack(&mut w,&s,&d,&o,&c,rejected.unwrap(),||true,|n|waits.push(n)),Err(Error::Http(503)));
        assert_eq!(waits,vec![150,300]);
        assert_eq!(w.calls.iter().map(|c|c.0).collect::<Vec<_>>(),vec!["POST","GET","POST","GET","POST","GET"]);
        assert_eq!(w.calls[0].2,w.calls[2].2);assert_eq!(w.calls[0].2,w.calls[4].2);
    }
    #[test]fn refreshed_ack_readback_does_not_repeat_visible_terminal_or_lost_authority(){
        let mut s=session();let d=parse(&doc()).unwrap();let o=outcome();let c=ctx();
        let mut visible=doc();visible["fields"]["status"]=ha_wire::string_field("ACK");
        visible["fields"]["agent_instance_id"]=ha_wire::string_field("rust");
        visible["fields"]["agent_admin_user_id"]=ha_wire::string_field("u");
        visible["fields"]["lookup_status"]=ha_wire::string_field("CONFIRMED");
        visible["fields"]["business_day"]=ha_wire::string_field(&shared_schedule::key(ts()).unwrap());
        for allowed in [true,false]{
            let mut w=wire([response(403,Value::Null),response(200,visible.clone())]);let mut rejected=None;
            assert_eq!(ack_record(&mut w,&s,&d,&o,&c,ts(),||true,|_|panic!(),&mut rejected),Err(Error::Http(403)));
            s.id_token="refreshed-fixture".into();
            assert_eq!(resume_ack(&mut w,&s,&d,&o,&c,rejected.unwrap(),||allowed,|_|panic!("visible terminal must not retry")).unwrap(),
                if allowed{Ack::Durable}else{Ack::Deferred});
            assert_eq!(w.calls.len(),if allowed{2}else{1});
        }
    }
    #[test]fn ack_readback_requires_original_identity_and_owned_business_day(){
        let d=parse(&doc()).unwrap();let mut visible=doc();
        visible["fields"]["status"]=ha_wire::string_field("ACK");
        visible["fields"]["agent_instance_id"]=ha_wire::string_field("rust");
        visible["fields"]["agent_admin_user_id"]=ha_wire::string_field("u");
        visible["fields"]["lookup_status"]=ha_wire::string_field("CONFIRMED");
        visible["fields"]["business_day"]=ha_wire::string_field(&shared_schedule::key(ts()).unwrap());
        let mut w=wire([response(200,visible.clone())]);
        assert_eq!(read_ack(&mut w,&session(),&d,&ctx(),&outcome()),Some(Ack::Durable));
        visible["fields"]["client_sent_at_ms"]=ha_wire::int_field(1);
        let mut w=wire([response(200,visible)]);
        assert_eq!(read_ack(&mut w,&session(),&d,&ctx(),&outcome()),None);
    }
    #[test]fn canonical_precondition_loss_defers_without_retry_or_new_revision(){
        let mut wire=wire([response(400,json!({"error":{"status":"FAILED_PRECONDITION"}})),response(404,Value::Null)]);
        let d=parse(&doc()).unwrap();
        assert_eq!(ack(&mut wire,&session(),&d,&outcome(),&ctx(),ts(),||true,|_|panic!("no retry")).unwrap(),Ack::Deferred);
        assert_eq!(wire.calls.len(),2);
        let mut wire=self::wire([response(400,json!({"error":{"status":"INVALID_ARGUMENT"}})),response(404,Value::Null)]);
        assert_eq!(ack(&mut wire,&session(),&d,&outcome(),&ctx(),ts(),||true,|_|panic!("no retry")),Err(Error::Http(400)));
    }
    #[test]fn retry_same_cas_and_no_authority_no_io(){
        let mut w=wire([response(503,Value::Null),response(404,Value::Null),response(200,Value::Null)]);
        let s=session();let d=parse(&doc()).unwrap();let o=outcome();let c=ctx();
        assert_eq!(ack(&mut w,&s,&d,&o,&c,ts(),||false,|_|{}).unwrap(),Ack::Deferred);assert!(w.calls.is_empty());
        assert_eq!(ack(&mut w,&s,&d,&o,&c,ts(),||true,|ms|assert_eq!(ms,150)).unwrap(),Ack::Durable);
        assert_eq!(w.calls[0].2,w.calls[2].2);
    }
    #[test]fn recovery_updates_revision(){
        let mut d=parse(&doc()).unwrap();let s=session();let c=ctx();let rev="2026-12-07T02:00:01Z";
        let mut w=wire([response(200,json!({"updateTime":rev})),response(200,Value::Null)]);
        assert!(grant_recovery(&mut w,&s,&mut d,&c,"new",ts()+1000,||true).unwrap());
        assert!(valid_patch_body(w.calls[0].1.strip_prefix(HOST).unwrap(),&w.calls[0].2));
        assert_eq!(d.revision,rev);assert_eq!(ack(&mut w,&s,&d,&outcome(),&c,ts()+1000,||true,|_|{}).unwrap(),Ack::Durable);
        let v:Value=serde_json::from_slice(&w.calls[1].2).unwrap();assert_eq!(v["writes"][0]["currentDocument"]["updateTime"],rev);
    }
}
