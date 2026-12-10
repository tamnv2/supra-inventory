//! v195 D157 durable ACK aggregate checkpoint, existing daily_<day> and
//! agent_sync only. Never increment from local events or write history alone.
use crate::{firestore_session::{Transport,Error},session_gate::Session,ha_wire::{self,get_int,get_string,int_field,string_field},shared_schedule::{self,SIGNAL_PATH}};
use serde_json::{json,Value};
const BASE:&str="https://firestore.googleapis.com";
pub const AGG_PATH:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents:runAggregationQuery";
const DAILY:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination/daily_";
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub struct Totals{pub received:i64,pub confirmed:i64,pub errors:i64}
// Local request/terminal-ACK display is independent from durable provider totals.
#[derive(Default)]
pub(crate) struct DisplayFloor{day:String,observed:Option<Totals>,diagnostic_floor:Option<Totals>,received:i64,processed:i64,success:i64,failed:i64}
impl DisplayFloor{
    fn rollover(&mut self,now:i64)->bool{
        let Some(day)=shared_schedule::key(now)else{return false;};
        if self.day!=day{*self=Self{day,..Default::default()};}true
    }
    pub fn observe(&mut self,now:i64,day:&str,n:Totals)->bool{
        if shared_schedule::key(now).as_deref()!=Some(day)||!self.rollover(now){return false;}
        // D135 merges each diagnostic floor independently. It must not
        // replace the coherent provider observation used for shared totals.
        let old=self.diagnostic_floor.unwrap_or(Totals{received:0,confirmed:0,errors:0});
        self.diagnostic_floor=Some(Totals{received:old.received.max(n.received),
            confirmed:old.confirmed.max(n.confirmed),errors:old.errors.max(n.errors)});
        // Never replace a coherent durable observation with a regressing one.
        if self.observed.is_none_or(|old|n.received>=old.received&&n.confirmed>=old.confirmed&&n.errors>=old.errors){self.observed=Some(n);}
        true
    }
    pub fn received(&mut self,now:i64){
        if self.rollover(now){self.received=self.received.saturating_add(1);}
    }
    pub fn ack(&mut self,now:i64,confirmed:bool){
        if !self.rollover(now){return;}
        let mut floor=self.diagnostic_floor.unwrap_or(Totals{received:0,confirmed:0,errors:0});
        floor.received=floor.received.saturating_add(1);
        if confirmed{floor.confirmed=floor.confirmed.saturating_add(1);}else{floor.errors=floor.errors.saturating_add(1);}
        self.diagnostic_floor=Some(floor);
        self.processed=self.processed.saturating_add(1);
    }
    /// D160 FinalizeD160Outcomes records the handler result even if ACK
    /// is deferred or retried. The event belongs to its own business day.
    pub fn outcome(&mut self,now:i64,at:i64,confirmed:bool){
        if shared_schedule::key(at)!=shared_schedule::key(now)||!self.rollover(now){return;}
        if confirmed{self.success=self.success.saturating_add(1);}else{self.failed=self.failed.saturating_add(1);}
    }
    pub fn label(&self,now:i64)->Option<String>{
        let day=shared_schedule::key(now)?;
        let (received,processed,success,failed)=if day==self.day{
            (self.received,self.processed,self.success,self.failed)
        }else{(0,0,0,0)};
        // D149 retired the visible shared counter cluster. Keep the durable
        // and D135 diagnostic observations separate from this local UI.
        Some(format!("Agent này · Nhận {} · Đã xử lý {} · Thành công {} · Lỗi {} · Chờ {}",
            received,processed,success,failed,received.saturating_sub(processed).max(0)))
    }
}
fn day_ok(s:&str)->bool{s.len()==8&&s.bytes().all(|b|b.is_ascii_digit())&&
    ha_wire::utc_ms(&format!("{}-{}-{}T00:00:00Z",&s[..4],&s[4..6],&s[6..])).is_some()}
fn id_ok(s:&str)->bool{!s.is_empty()&&s.len()<=256&&s.bytes().all(|b|b.is_ascii_graphic())}
fn filter(field:&str,op:&str,v:Value)->Value{json!({"fieldFilter":{"field":{"fieldPath":field},"op":op,"value":v}})}
fn query(day:&str,confirmed:bool)->Value{
    let mut filters=vec![filter("status","EQUAL",string_field("ACK")),filter("business_day","EQUAL",string_field(day))];
    if confirmed{filters.push(filter("lookup_status","IN",json!({"arrayValue":{"values":[string_field("CONFIRMED"),string_field("ALREADY_CONFIRMED")]}})));}
    json!({"structuredAggregationQuery":{"structuredQuery":{"from":[{"collectionId":"relay_poc_jobs"}],"where":{"compositeFilter":{"op":"AND","filters":filters}}},"aggregations":[{"alias":"count","count":{}}]}})
}
pub fn valid_query(raw:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(raw)else{return false;};
    let Some(day)=v.pointer("/structuredAggregationQuery/structuredQuery/where/compositeFilter/filters/1/fieldFilter/value/stringValue").and_then(Value::as_str)else{return false;};
    day_ok(day)&&(v==query(day,false)||v==query(day,true))
}
fn count(t:&mut impl Transport,s:&Session<'_>,day:&str,confirmed:bool)->Result<i64,Error>{
    let b=serde_json::to_vec(&query(day,confirmed)).map_err(|_|Error::InvalidDocument)?;
    let r=ha_wire::send(t,s,"POST",&format!("{BASE}{AGG_PATH}"),Some(&b),10_000,true,"D157_SUMMARY_AGGREGATION")?;
    if r.status!=200{return Err(Error::Http(r.status));}
    let v:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
    v.as_array().ok_or(Error::InvalidDocument)?.iter().filter_map(|r|r.pointer("/result/aggregateFields/count/integerValue"))
        .filter_map(|v|v.as_str()?.parse::<i64>().ok()).filter(|v|*v>=0).max().ok_or(Error::InvalidDocument)
}
fn daily_fields(day:&str,owner:&str,g:&str,now:i64,n:Totals)->Value{json!({
    "schema_version":int_field(2),"business_day":string_field(day),"owner_agent_id":string_field(owner),
    "updated_at_ms":int_field(now),"received_total":int_field(n.received),"confirmed_total":int_field(n.confirmed),
    "error_total":int_field(n.errors),"checkpoint_mode":string_field("D157_AGGREGATE_ABSOLUTE"),"checkpoint_generation":string_field(g)})}
fn sync_fields(day:&str,now:i64,version:i64,n:Totals,history:&str)->Value{json!({
    "counter_business_day":string_field(day),"received_total":int_field(n.received),"confirmed_total":int_field(n.confirmed),
    "error_total":int_field(n.errors),"picker_history_json":string_field(history),"updated_at_ms":int_field(now),"version":int_field(version)})}
fn totals(f:&Value)->Option<Totals>{
    let read=|key:&str|->Option<i64>{
        let raw=f.get(key)?.get("integerValue")?;
        raw.as_i64().or_else(||raw.as_str()?.parse::<i64>().ok())
    };
    let received=read("received_total")?;let confirmed=read("confirmed_total")?;let errors=read("error_total")?;
    (received>=0&&confirmed>=0&&errors>=0&&confirmed.checked_add(errors)==Some(received)).then_some(Totals{received,confirmed,errors})
}
pub(crate) fn sync_totals(f:&Value)->Option<(&str,Totals)>{
    let day=get_string(f,"counter_business_day");
    if get_int(f,"schema_version")!=4||!day_ok(day){return None;}
    Some((day,totals(f)?))
}
fn cas_path(path:&str,f:&Value,revision:Option<&str>)->String{
    format!("{path}{}{}",ha_wire::mask(f.as_object().unwrap()),match revision{
        Some(v)=>format!("&currentDocument.updateTime={}",ha_wire::escape(v)),
        None=>"&currentDocument.exists=false".into()})
}
fn cas_valid(path:&str,base:&str,f:&Value,create:bool)->bool{
    let prefix=format!("{base}{}&currentDocument.updateTime=",ha_wire::mask(f.as_object().unwrap()));
    path.strip_prefix(&prefix).is_some_and(|v|!v.is_empty()&&v.len()<=100&&v.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'.'|b'%')))||
        create&&path==cas_path(base,f,None)
}
pub fn daily_path(path:&str,method:&str)->bool{
    let Some(tail)=path.strip_prefix(DAILY)else{return false;};
    let day=tail.split('?').next().unwrap_or("");
    day_ok(day)&&match method{"GET"=>tail==day,"PATCH"=>tail.starts_with(&format!("{day}?")),_=>false}
}
pub fn valid_daily_patch(path:&str,raw:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(raw)else{return false;};
    let f=&v["fields"];let Some(n)=totals(f)else{return false;};
    let day=get_string(f,"business_day");let owner=get_string(f,"owner_agent_id");let g=get_string(f,"checkpoint_generation");let now=get_int(f,"updated_at_ms");
    if !day_ok(day)||!id_ok(owner)||!id_ok(g)||now<=0{return false;}
    let expected=daily_fields(day,owner,g,now,n);
    v==json!({"fields":expected})&&cas_valid(path,&format!("{DAILY}{day}"),&expected,true)
}
pub fn valid_sync_patch(path:&str,raw:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(raw)else{return false;};
    let f=&v["fields"];let Some(n)=totals(f)else{return false;};
    let day=get_string(f,"counter_business_day");let now=get_int(f,"updated_at_ms");let version=get_int(f,"version");
    let history=get_string(f,"picker_history_json");
    if !day_ok(day)||now<=0||version<now||crate::history::merge_compact("",history).ok().as_deref()!=Some(history){return false;}
    let expected=sync_fields(day,now,version,n,history);
    v==json!({"fields":expected})&&cas_valid(path,SIGNAL_PATH,&expected,false)
}
fn read_doc(t:&mut impl Transport,s:&Session<'_>,path:&str)->Result<Option<(String,Value)>,Error>{
    let r=ha_wire::send(t,s,"GET",&format!("{BASE}{path}"),None,7000,true,"D157_SUMMARY_READ")?;
    if r.status==404{return Ok(None);}
    if r.status!=200{return Err(Error::Http(r.status));}
    let v:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
    let rev=v["updateTime"].as_str().filter(|v|ha_wire::utc_ms(v).is_some()).ok_or(Error::InvalidRevision)?;
    if !v["fields"].is_object(){return Err(Error::InvalidDocument);}
    Ok(Some((rev.into(),v["fields"].clone())))
}
fn patch(t:&mut impl Transport,s:&Session<'_>,path:&str,f:&Value,revision:Option<&str>,verify:&mut impl FnMut()->bool)->Result<bool,Error>{
    let path=cas_path(path,f,revision);let raw=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
    if !verify(){return Err(Error::InvalidDocument);}
    let r=ha_wire::send(t,s,"PATCH",&format!("{BASE}{path}"),Some(&raw),7000,false,"D157_DAILY_SUMMARY_CHECKPOINT")?;
    match r.status{200..=299=>Ok(true),409|412=>Ok(false),n=>Err(Error::Http(n))}
}
/// Aggregate only durable ACKs. CAS prevents the previous leader replacing a
/// later checkpoint. An inconsistent two-query observation defers, never
/// creates a fabricated error total.
pub fn checkpoint(t:&mut impl Transport,s:&Session<'_>,day:&str,owner:&str,g:&str,clock:impl Fn()->i64,
    verify:&mut impl FnMut()->bool)->Result<Totals,Error>{
    if !day_ok(day)||!id_ok(owner)||!id_ok(g)||!verify(){return Err(Error::InvalidDocument);}
    let received=count(t,s,day,false)?;let confirmed=count(t,s,day,true)?;
    if confirmed>received{return Err(Error::InvalidDocument);}
    let n=Totals{received,confirmed,errors:received-confirmed};
    let path=format!("{DAILY}{day}");
    for _ in 0..3{
        let old=read_doc(t,s,&path)?;
        if let Some((_,f))=&old{
            if get_int(f,"schema_version")!=2||get_string(f,"business_day")!=day{return Err(Error::InvalidDocument);}
            let p=totals(f).ok_or(Error::InvalidDocument)?;
            if p.received>n.received||p.confirmed>n.confirmed||p.errors>n.errors{return Err(Error::InvalidDocument);}
            if p==n&&get_string(f,"checkpoint_generation")==g{return Ok(p);}
        }
        let f=daily_fields(day,owner,g,clock(),n);
        if patch(t,s,&path,&f,old.as_ref().map(|v|v.0.as_str()),verify)?{return Ok(n);}
    }
    Err(Error::InvalidRevision)
}
/// Piggyback history only when durable counters change, preserving other
/// AgentSync fields and concurrent history from C#.
pub fn publish_sync(t:&mut impl Transport,s:&Session<'_>,day:&str,n:Totals,history:&str,clock:impl Fn()->i64,
    verify:&mut impl FnMut()->bool)->Result<(),Error>{
    for _ in 0..3{
        if shared_schedule::key(clock()).as_deref()!=Some(day){return Ok(());}
        let (rev,f)=read_doc(t,s,SIGNAL_PATH)?.ok_or(Error::InvalidDocument)?;
        let old_day=get_string(&f,"counter_business_day");let old=totals(&f).ok_or(Error::InvalidDocument)?;
        if get_int(&f,"schema_version")!=4||get_int(&f,"version")<=0||old_day>day{return Err(Error::InvalidDocument);}
        if old_day==day{
            if old==n{return Ok(());}
            if old.received>n.received||old.confirmed>n.confirmed||old.errors>n.errors{return Err(Error::InvalidDocument);}
        }
        let history=crate::history::merge_compact(if old_day==day{get_string(&f,"picker_history_json")}else{""},history).map_err(|_|Error::InvalidDocument)?;
        let now=clock();
        // The reads may have crossed the 05:00 VN business-day boundary.
        // Never publish a previous-day projection after rollover.
        if shared_schedule::key(now).as_deref()!=Some(day){return Ok(());}
        let version=get_int(&f,"version").checked_add(1).ok_or(Error::InvalidDocument)?.max(now);
        let f=sync_fields(day,now,version,n,&history);
        if patch(t,s,SIGNAL_PATH,&f,Some(&rev),verify)?{return Ok(());}
    }
    Err(Error::InvalidRevision)
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn display_floor_resets_at_business_boundary_and_separates_local_counts(){
        let now=ha_wire::utc_ms("2026-12-09T21:59:59Z").unwrap();let day=shared_schedule::key(now).unwrap();
        let mut d=DisplayFloor::default();let n=Totals{received:10,confirmed:8,errors:2};
        assert!(d.observe(now,&day,n));d.received(now);d.outcome(now,now,true);
        assert_eq!(d.label(now).unwrap(),"Agent này · Nhận 1 · Đã xử lý 0 · Thành công 1 · Lỗi 0 · Chờ 1");
        d.ack(now,true);
        assert!(d.observe(now,&day,Totals{received:8,confirmed:6,errors:2}));
        assert_eq!(d.observed,Some(n));
        assert_eq!(d.label(now).unwrap(),"Agent này · Nhận 1 · Đã xử lý 1 · Thành công 1 · Lỗi 0 · Chờ 0");
        assert_eq!(d.label(now+1000).unwrap(),"Agent này · Nhận 0 · Đã xử lý 0 · Thành công 0 · Lỗi 0 · Chờ 0");
        assert!(!d.observe(now+1000,&day,n));
        d.outcome(now+1000,now,false); // a late report must not count against the new day
        d.received(now+1000);d.outcome(now+1000,now+1000,false);
        assert_eq!(d.label(now+1000).unwrap(),"Agent này · Nhận 1 · Đã xử lý 0 · Thành công 0 · Lỗi 1 · Chờ 1");
    }
    #[test]fn d135_ack_floor_merges_independent_counters_and_never_changes_shared_totals(){
        let now=ha_wire::utc_ms("2026-12-09T21:59:59Z").unwrap();let day=shared_schedule::key(now).unwrap();
        let mut d=DisplayFloor::default();
        let n=Totals{received:10,confirmed:8,errors:2};
        assert!(d.observe(now,&day,n));d.ack(now,true);d.ack(now,false);
        assert_eq!(d.diagnostic_floor,Some(Totals{received:12,confirmed:9,errors:3}));
        assert_eq!(d.observed,Some(n));
        assert!(d.observe(now,&day,Totals{received:12,confirmed:8,errors:4}));
        assert_eq!(d.diagnostic_floor,Some(Totals{received:12,confirmed:9,errors:4}));
        assert_eq!(d.observed,Some(Totals{received:12,confirmed:8,errors:4}));
        d.ack(now+1000,true);
        assert_eq!(d.diagnostic_floor,Some(Totals{received:1,confirmed:1,errors:0}));
        assert!(d.observed.is_none());
    }
    #[test]fn shared_counter_observation_never_fabricates_a_total(){
        let mut f=sync_fields("20261207",100,100,Totals{received:9,confirmed:8,errors:1},"[]");
        f["schema_version"]=int_field(4);
        assert_eq!(sync_totals(&f),Some(("20261207",Totals{received:9,confirmed:8,errors:1})));
        f["error_total"]=int_field(0);assert!(sync_totals(&f).is_none());
        f["error_total"]=int_field(1);f.as_object_mut().unwrap().remove("confirmed_total");assert!(sync_totals(&f).is_none());
        f["confirmed_total"]=int_field(8);f["counter_business_day"]=string_field("20260230");assert!(sync_totals(&f).is_none());
    }
    #[test]fn malformed_daily_checkpoint_cannot_be_a_zero_snapshot(){
        let mut f=daily_fields("20261209","agent","generation",100,Totals{received:0,confirmed:0,errors:0});
        assert_eq!(totals(&f),Some(Totals{received:0,confirmed:0,errors:0}));
        f.as_object_mut().unwrap().remove("error_total");assert!(totals(&f).is_none());
        f["error_total"]=string_field("0");assert!(totals(&f).is_none());
        f["error_total"]=int_field(0);f["received_total"]=int_field(-1);assert!(totals(&f).is_none());
    }
    #[test]fn aggregate_and_patch_scope(){
        let q=query("20261207",true);assert!(valid_query(q.to_string().as_bytes()));
        let mut bad=q;bad["structuredAggregationQuery"]["structuredQuery"]["from"][0]["collectionId"]=json!("obpp");
        assert!(!valid_query(bad.to_string().as_bytes()));
        let f=daily_fields("20261207","agent","gen",100,Totals{received:9,confirmed:8,errors:1});
        let p=cas_path(&format!("{DAILY}20261207"),&f,None);let raw=json!({"fields":f});
        assert!(valid_daily_patch(&p,raw.to_string().as_bytes()));assert!(!valid_daily_patch(&p.replace("20261207","20261208"),raw.to_string().as_bytes()));
        let mut bad=raw;bad["fields"]["other"]=int_field(3);assert!(!valid_daily_patch(&p,bad.to_string().as_bytes()));
    }
}
