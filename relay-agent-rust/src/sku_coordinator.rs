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
    slots.len()==SERVICE_SLOTS.len()&&slots.iter().all(|s|SERVICE_SLOTS.contains(&s.slot.as_str()))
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
