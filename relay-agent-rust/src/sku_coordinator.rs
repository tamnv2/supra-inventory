//! Port of the active v195 D167SkuCoordinator.EvaluateOnce scheduling decisions.
//! The server owns the actual persisted slot targets, receipt and job grant.
//! Six-slot service profile E140_6 is separate from older shared UI projections.
//! No provider polling or local mutation is performed here.

pub const SERVICE_PROFILE:&str="E140_6";
pub const SERVICE_SLOTS:[&str;6]=["INITIAL_05","DELTA_07","DELTA_10","DELTA_13","DELTA_16","DELTA_19"];
pub const ATTEMPT_COOLDOWN_MS:i64=15*60*1000;
pub const NOT_READY_RECHECK_MS:i64=5*60*1000;
pub const AFTER_DONE_RECHECK_MS:i64=2000;
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Slot {
    pub slot:String,pub state:String,pub scheduled_at_ms:i64,
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum ScheduleDecision<'a>{
    Run(&'a Slot),WakeAfterMs(i64),WakeNextDay05,
}
/// Equivalent to stable LINQ ordering on the source list: the first slot
/// wins ties. Unfinished initial FULL always precedes DELTAs.
pub fn choose(slots:&[Slot],now_ms:i64)->ScheduleDecision<'_>{
    let done_full=slots.iter().any(|s|s.slot=="INITIAL_05"&&s.state=="DONE");
    let evening_due=slots.iter().any(|s|s.slot=="DELTA_19"&&s.scheduled_at_ms<=now_ms);
    let open=|s:&Slot|s.state!="DONE"&&s.state!="SKIPPED";
    let due=|s:&Slot|open(s)&&s.scheduled_at_ms<=now_ms&&(s.slot!="DELTA_12"||!evening_due);
    let mut eligible:Option<&Slot>=None;
    for s in slots.iter().filter(|s|due(s)){
        if !done_full && s.slot!="INITIAL_05"{continue;}
        let replace=eligible.map(|old|if done_full{s.scheduled_at_ms>old.scheduled_at_ms}
            else{s.scheduled_at_ms<old.scheduled_at_ms}).unwrap_or(true);
        if replace{eligible=Some(s);}
    }
    if let Some(s)=eligible{return ScheduleDecision::Run(s);}
    if let Some(next)=slots.iter().filter(|s|open(s)&&s.scheduled_at_ms>now_ms).min_by_key(|s|s.scheduled_at_ms){
        return ScheduleDecision::WakeAfterMs(next.scheduled_at_ms.saturating_sub(now_ms).max(5000));
    }
    ScheduleDecision::WakeNextDay05
}
/// Cooldown key is VN day + slot, never HA generation.
pub fn on_attempt_cooldown(last_key:&str,last_attempt_ms:i64,day:&str,slot:&str,now_ms:i64)->bool{
    last_key==format!("{day}/{slot}")&&now_ms.saturating_sub(last_attempt_ms)<ATTEMPT_COOLDOWN_MS
}
/// v195 Schedule accepts exactly six rows and only these slot names.
pub fn valid_service_slots(slots:&[Slot])->bool{
    slots.len()==SERVICE_SLOTS.len()&&SERVICE_SLOTS.iter().all(|k|slots.iter().filter(|s|s.slot==*k).count()==1)
}
#[cfg(test)]
mod tests{
    use super::*;
    fn s(slot:&str,state:&str,t:i64)->Slot{Slot{slot:slot.into(),state:state.into(),scheduled_at_ms:t}}
    #[test]
    fn full_first_and_newest_delta_only(){
        let mut slots=vec![s("INITIAL_05","PENDING",100),s("DELTA_07","PENDING",200),
            s("DELTA_10","PENDING",300),s("DELTA_13","PENDING",400),
            s("DELTA_16","PENDING",500),s("DELTA_19","PENDING",600)];
        assert!(valid_service_slots(&slots));
        assert_eq!(choose(&slots,450),ScheduleDecision::Run(&slots[0]));
        slots[0].state="DONE".into();
        assert_eq!(choose(&slots,450),ScheduleDecision::Run(&slots[3]));
        slots[3].state="SKIPPED".into();
        assert_eq!(choose(&slots,450),ScheduleDecision::Run(&slots[2]));
    }
    #[test]
    fn no_provider_minute_poll_and_noon_coalescing(){
        let slots=vec![s("INITIAL_05","DONE",100),s("DELTA_12","PENDING",200),s("DELTA_19","DONE",500)];
        assert_eq!(choose(&slots,600),ScheduleDecision::WakeNextDay05);
        let slots=vec![s("INITIAL_05","DONE",100),s("DELTA_07","PENDING",10_000)];
        assert_eq!(choose(&slots,1000),ScheduleDecision::WakeAfterMs(9000));
        assert_eq!(choose(&slots,9999),ScheduleDecision::WakeAfterMs(5000));
        assert!(!valid_service_slots(&slots));
    }
    #[test]
    fn same_slot_cooldown_survives_generation_change(){
        let key="2026-12-06/INITIAL_05";
        assert!(on_attempt_cooldown(key,1000,"2026-12-06","INITIAL_05",1000+ATTEMPT_COOLDOWN_MS-1));
        assert!(!on_attempt_cooldown(key,1000,"2026-12-06","INITIAL_05",1000+ATTEMPT_COOLDOWN_MS));
        assert!(!on_attempt_cooldown(key,1000,"2026-12-06","DELTA_07",1001));
    }
}

// Real D167 transaction orchestration. The authenticated Windows adapter
// owns session/lease proof; the same service grant fences all upload stages.
use crate::{sku_publish::{self,Error,Worker},sku_workbook::Workbook,shared_schedule};
use serde_json::{json,Value};
const DAY:i64=86_400_000;
/// D167 RequestStatus and EvaluateOnce use the VN calendar date.
/// The automatic caller already defers until 05:00.
pub fn day(now:i64)->Result<String,Error>{
    let civil=now.checked_add(7*3_600_000).ok_or(Error::WorkerRejected)?;
    let stamp=crate::confirm_wire::utc_stamp(civil).ok_or(Error::WorkerRejected)?;
    Ok(stamp[..10].to_owned())
}
/// D167 RunManual uses VNNow().AddHours(-5), already implemented by
/// the shared HA business-day key. Do not subtract five hours twice.
pub fn manual_day(now:i64)->Result<String,Error>{
    let key=shared_schedule::key(now).ok_or(Error::WorkerRejected)?;
    Ok(format!("{}-{}-{}",&key[..4],&key[4..6],&key[6..]))
}
fn text<'a>(v:&'a Value,k:&str)->&'a str{v[k].as_str().unwrap_or("")}
fn number(v:&Value,k:&str)->Option<i64>{v[k].as_i64().or_else(||v[k].as_str()?.parse().ok())}
fn display_state(s:&str)->&str{match s{
    "DONE"=>"Đã cập nhật","PENDING"=>"Chờ cập nhật","SKIPPED"=>"Bỏ qua","RUNNING"=>"Đang cập nhật",
    "RESERVED"=>"Đã giữ lượt","FAILED"=>"Chưa thành công",_=>"Chưa xác minh"}}
fn clean(s:&str)->String{s.replace(['\r','\n']," ").chars().take(120).collect()}
fn scheduled(ms:i64)->String{
    if ms<=0{return "—".into();}
    let minutes=(ms.saturating_add(7*3600000).div_euclid(60000)).rem_euclid(1440);
    format!("{:02}:{:02}",minutes/60,minutes%60)
}
fn row(v:&Value,manual:bool)->String{
    let slot=text(v,"slot");
    let title=if manual{"Thủ công".into()}else if slot=="INITIAL_05"{"FULL 05:00".into()}else{format!("DELTA {}",slot.strip_prefix("DELTA_").unwrap_or(""))};
    let at=number(v,if manual{"authorized_at_ms"}else{"scheduled_at_ms"}).unwrap_or(0);
    let complete=clean(text(v,"complete_at"));
    let receipt=serde_json::from_str::<Value>(text(v,"receipt_json")).unwrap_or(Value::Null);
    format!("{title} · {} · {} · {} · {}",scheduled(at),display_state(text(v,"state")),
        if complete.is_empty(){"—"}else{&complete},clean(text(&receipt,"actor_display")))
}
pub struct ScheduleView{pub slots:Vec<Slot>,pub lines:Vec<String>}
pub fn load(worker:&mut impl Worker,day:&str)->Result<ScheduleView,Error>{
    let v=worker.send("schedule",&json!({"day_vn":day}))?;
    let rows=v["slots"].as_array().ok_or(Error::WorkerRejected)?;
    let slots=rows.iter().map(|v|{
        let scheduled_at_ms=number(v,"scheduled_at_ms").filter(|n|*n>0).ok_or(Error::WorkerRejected)?;
        if text(v,"day_vn")!=day||text(v,"state").is_empty(){return Err(Error::WorkerRejected);}
        Ok(Slot{slot:text(v,"slot").into(),state:text(v,"state").into(),scheduled_at_ms})
    }).collect::<Result<Vec<_>,Error>>()?;
    if !valid_service_slots(&slots){return Err(Error::WorkerRejected);}
    let mut lines=vec![format!("Ngày {day} · Trạng thái từ Worker")];
    for k in SERVICE_SLOTS{if let Some(v)=rows.iter().find(|v|text(v,"slot")==k){lines.push(row(v,false));}}
    if let Some(recent)=v["recent_manual"].as_array(){for v in recent.iter().take(5){lines.push(row(v,true));}}
    Ok(ScheduleView{slots,lines})
}
pub fn manual_slot(worker:&mut impl Worker,day:&str,instance:&str,generation:&str,run_id:&str,credential:&str)->Result<String,Error>{
    if credential.is_empty()||credential.encode_utf16().count()>128||run_id.len()!=32||
        !run_id.bytes().all(|b|b.is_ascii_hexdigit()){return Err(Error::WorkerRejected);}
    let v=worker.send("manual-start",&json!({"day_vn":day,"instance_id":instance,"generation":generation,"run_id":run_id,"proof":credential}))?;
    let slot=text(&v,"slot");
    let valid=slot=="INITIAL_05"||slot.strip_prefix("MANUAL_DELTA_").is_some_and(|s|s.len()==32&&s.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)));
    if text(&v,"status")!="AUTHORIZED"||!valid{return Err(Error::WorkerRejected);}
    Ok(slot.into())
}
pub fn run_job(worker:&mut impl Worker,day:&str,slot:&str,instance:&str,generation:&str,
    export:impl FnOnce()->Result<Workbook,Error>,approve:impl FnMut(&str)->bool)->Result<Workbook,Error>{
    let base=json!({"day_vn":day,"slot":slot,"instance_id":instance,"generation":generation});
    let reserve=worker.send("reserve",&base)?;
    let grant=text(&reserve,"job_grant");
    if text(&reserve,"status")!="RESERVED"||grant.len()!=64||!grant.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)){
        return Err(Error::InvalidGrant);
    }
    let result=(||{
        let workbook=export()?;
        sku_publish::upload_and_publish(worker,&sku_publish::Job{day,slot,instance,generation,grant},&workbook,approve)?;
        Ok(workbook)
    })();
    if result.is_err(){
        let mut abort=base;abort["job_grant"]=json!(grant);
        let _=worker.send("abort",&abort);
    }
    result
}
#[derive(Default)]
pub struct Runtime{pub next:i64,last_key:String,last_attempt:i64}
impl Runtime{
    pub fn reset_wake(&mut self){self.next=0;}
    pub fn defer(&mut self,now:i64,delay:i64){self.next=now.saturating_add(delay.max(1000));}
    pub fn until_next_05(now:i64)->i64{DAY-(now.saturating_add(2*3600000)).rem_euclid(DAY)}
    pub fn due(&self,now:i64)->bool{now>=self.next}
    pub fn select(&mut self,slots:&[Slot],day:&str,now:i64)->Option<String>{
        match choose(slots,now){
            ScheduleDecision::WakeAfterMs(ms)=>{self.defer(now,ms);None},
            ScheduleDecision::WakeNextDay05=>{self.defer(now,Self::until_next_05(now));None},
            ScheduleDecision::Run(s)=>{
                if on_attempt_cooldown(&self.last_key,self.last_attempt,day,&s.slot,now){
                    self.defer(now,ATTEMPT_COOLDOWN_MS);return None;
                }
                self.last_key=format!("{day}/{}",s.slot);self.last_attempt=now;
                self.defer(now,ATTEMPT_COOLDOWN_MS);Some(s.slot.clone())
            }
        }
    }
}
#[cfg(test)]
mod transaction_tests{
    use super::*;
    use std::collections::VecDeque;
    struct Fake{responses:VecDeque<Value>,calls:Vec<&'static str>}
    impl Worker for Fake{
        fn send(&mut self,op:&'static str,_:&Value)->Result<Value,Error>{
            self.calls.push(op);self.responses.pop_front().ok_or(Error::WorkerTransport)
        }
    }
    #[test]fn failed_export_aborts_reserved_job_and_never_stages(){
        let mut f=Fake{responses:[json!({"status":"RESERVED","job_grant":"a".repeat(64)}),json!({})].into(),calls:vec![]};
        let result=run_job(&mut f,"2026-12-07","INITIAL_05","agent","g",||Err(Error::InvalidWorkbook),|_|panic!("no preview"));
        assert!(matches!(result,Err(Error::InvalidWorkbook)));assert_eq!(f.calls,vec!["reserve","abort"]);
    }
    #[test]fn invalid_manual_authority_never_reserves(){
        let mut f=Fake{responses:[json!({"status":"AUTHORIZED","slot":"DELTA_07"})].into(),calls:vec![]};
        assert!(manual_slot(&mut f,"2026-12-07","agent","g",&"a".repeat(32),"synthetic").is_err());
        assert_eq!(f.calls,vec!["manual-start"]);
    }
    #[test]fn manual_sku_day_changes_at_05_vn_not_midnight(){
        let before=crate::ha_wire::utc_ms("2026-12-06T21:59:59Z").unwrap();
        let after=crate::ha_wire::utc_ms("2026-12-06T22:00:00Z").unwrap();
        assert_eq!(day(before).unwrap(),"2026-12-07");
        assert_eq!(manual_day(before).unwrap(),"2026-12-06");
        assert_eq!(manual_day(after).unwrap(),"2026-12-07");
        let midnight=crate::ha_wire::utc_ms("2026-12-06T17:00:00Z").unwrap();
        assert_eq!(day(midnight-1).unwrap(),"2026-12-06");
        assert_eq!(day(midnight).unwrap(),"2026-12-07");
        assert_eq!(manual_day(midnight).unwrap(),"2026-12-06");
    }
    #[test]fn duplicates_rejected_and_wake_is_next_boundary(){
        let s=Slot{slot:"INITIAL_05".into(),state:"DONE".into(),scheduled_at_ms:1};
        assert!(!valid_service_slots(&vec![s;6]));
        let now=crate::ha_wire::utc_ms("2026-12-06T21:00:00Z").unwrap();
        assert_eq!(Runtime::until_next_05(now),3600000);
        assert_eq!(day(now).unwrap(),"2026-12-07");
        assert_eq!(manual_day(now).unwrap(),"2026-12-06");
    }
}
