//! v195 FirestoreQuotaGuard local estimates. No provider metrics polling.
//! Count document reads beyond the per-query minimum, never claim billing parity.
use std::collections::BTreeMap;
use std::sync::Mutex;

pub const REFERENCE_READS_PER_DAY:u64=50_000;
pub const REFERENCE_WRITES_PER_DAY:u64=20_000;
pub const REFERENCE_DELETES_PER_DAY:u64=20_000;
pub const SOFT_READS_PER_DAY:u64=45_000;
pub const SOFT_WRITES_PER_DAY:u64=15_000;
pub const SOFT_DELETES_PER_DAY:u64=3_000;
const MAX_KEYS:usize=320;
const RESILIENCE_BUDGET:u64=2_000;
type AuditMap=BTreeMap<String,u64>;
#[derive(Clone,Copy,Default,Debug,PartialEq,Eq)]
pub struct Counts{pub reads:u64,pub writes:u64,pub deletes:u64,pub resilience:u64}
#[derive(Default)]
struct Day{
    key:i64, counts:Counts, listener_reads:u64, bands:[u8;3],
    components:AuditMap, hourly:AuditMap, outcomes:AuditMap, elapsed:AuditMap,
    ha:AuditMap, listeners:AuditMap,
}
static STATE:Mutex<Option<Day>>=Mutex::new(None);
pub fn now_ms()->i64{std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
    .map(|d|d.as_millis().min(i64::MAX as u128) as i64).unwrap_or(0)}
// US Pacific rules for 2007 onward (the supported Agent lifecycle).
// DST starts second Sunday March 10 UTC and ends first Sunday November 09 UTC.
fn pacific_ms(ms:i64)->Option<i64>{
    let stamp=crate::confirm_wire::utc_stamp(ms)?;
    let year=stamp.get(..4)?.parse::<i32>().ok()?;
    if year<2007{return None;}
    let sunday=|month:u8,hour:u8,second:bool|->Option<i64>{
        let start=crate::ha_wire::utc_ms(&format!("{year:04}-{month:02}-01T{hour:02}:00:00Z"))?;
        let dow=(start.div_euclid(86_400_000)+4).rem_euclid(7);
        Some(start+((7-dow).rem_euclid(7)+if second{7}else{0})*86_400_000)
    };
    let offset=if ms>=sunday(3,10,true)?&&ms<sunday(11,9,false)?{7}else{8};
    ms.checked_sub(offset*3_600_000)
}
fn day_key(ms:i64)->Option<i64>{Some(pacific_ms(ms)?.div_euclid(86_400_000))}
/// Exact E150 quota day and paced burst allowance, not VN business date.
pub(crate) fn activity_budget(ms:i64)->Option<(String,i64)>{
    let local=pacific_ms(ms)?;
    let stamp=crate::confirm_wire::utc_stamp(local)?;
    let day=stamp.get(..10)?.replace('-',"");
    let elapsed=local.rem_euclid(86_400_000);
    Some((day,(75+1500*elapsed/86_400_000).min(1500)))
}
fn with<R>(at:i64,f:impl FnOnce(&mut Day)->R)->Option<R>{
    let key=day_key(at)?;
    let mut guard=STATE.lock().ok()?;
    let state=guard.get_or_insert_with(Day::default);
    if state.key!=key{*state=Day{key,..Day::default()};}
    Some(f(state))
}
fn hour(at:i64)->Option<String>{
    let stamp=crate::confirm_wire::utc_stamp(at.checked_add(7*3_600_000)?)?;
    Some(format!("{}T{}",stamp.get(..10)?.replace('-',""),
        stamp.get(11..13)?))
}
/// Only compile-time operation labels enter the audit, never URL, request,
/// token, document ID, user name or exception payload.
fn safe(s:&'static str)->&'static str{
    let s=s.trim();
    if s.is_empty()||s.len()>64||!s.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'_'|b'-'|b'.')){"unknown"}else{s}
}
fn add(m:&mut AuditMap,key:String,delta:u64){
    if let Some(v)=m.get_mut(&key){*v=v.saturating_add(delta);}
    else if m.len()<MAX_KEYS{m.insert(key,delta);}
    else{let v=m.entry("OVERFLOW".into()).or_default();*v=v.saturating_add(delta);}
}
fn band(n:u64,limit:u64)->u8{
    if limit==0{return 0;}
    [95u8,85,70].into_iter().find(|p|u128::from(n)*100>=u128::from(limit)*u128::from(*p)).unwrap_or(0)
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub struct Warning{pub counts:Counts,pub level:u8,pub document_aware:bool}
impl Warning{
    pub fn text(self)->String{
        format!("FIRESTORE QUOTA local_guard reads={}/{} writes={}/{} deletes={}/{} level={} quota_day=America/Los_Angeles reference_only=true provider_poll=false{}",
            self.counts.reads,SOFT_READS_PER_DAY,self.counts.writes,SOFT_WRITES_PER_DAY,self.counts.deletes,SOFT_DELETES_PER_DAY,self.level,
            if self.document_aware{" document_aware=true"}else{""})
    }
}
impl Day{
    fn warning(&mut self,extra:bool)->Option<Warning>{
        let next=[band(self.counts.reads,SOFT_READS_PER_DAY),band(self.counts.writes,SOFT_WRITES_PER_DAY),band(self.counts.deletes,SOFT_DELETES_PER_DAY)];
        if !next.iter().zip(self.bands).any(|(n,o)|*n>o){return None;}
        for (old,new) in self.bands.iter_mut().zip(next){*old=(*old).max(new);}
        Some(Warning{counts:self.counts,level:self.bands.into_iter().max().unwrap_or(0),document_aware:extra})
    }
    fn record(&mut self,h:&str,method:&str,query:bool,component:&'static str)->Option<Warning>{
        let (counter,op)=if method.eq_ignore_ascii_case("DELETE"){(&mut self.counts.deletes,"DELETE")}
        else if method.eq_ignore_ascii_case("GET")||(method.eq_ignore_ascii_case("POST")&&query){(&mut self.counts.reads,"READ")}
        else if ["PATCH","PUT","POST"].iter().any(|m|method.eq_ignore_ascii_case(m)){(&mut self.counts.writes,"WRITE")}
        else{return None;};
        *counter=counter.saturating_add(1);
        let c=safe(component);
        add(&mut self.components,c.to_ascii_lowercase(),1);
        add(&mut self.hourly,format!("{h}|{op}|{c}"),1);
        self.warning(false)
    }
    fn extra(&mut self,h:&str,rows:usize,component:&'static str)->Option<Warning>{
        let n=rows.saturating_sub(1) as u64;
        if n==0{return None;}
        self.counts.reads=self.counts.reads.saturating_add(n);
        let c=safe(component);
        add(&mut self.components,c.to_ascii_lowercase(),n);
        add(&mut self.hourly,format!("{h}|READ_EXTRA_DOCS|{c}"),n);
        self.warning(true)
    }
    fn outcome(&mut self,h:&str,component:&'static str,method:&'static str,success:bool,elapsed:u64,failure:&str){
        let outcome=if success{"SUCCESS"}else{match failure{
            "HTTP_401"|"HTTP_403"|"HTTP_429"|"HTTP_5XX"|"NETWORK"=>failure,_=>"OTHER_FAILURE"}};
        let key=format!("{h}|{}|{}|{outcome}",safe(component),safe(method));
        add(&mut self.outcomes,key.clone(),1);
        add(&mut self.elapsed,key,elapsed.min(120_000));
    }
}
pub fn record_request_component(method:&str,query:bool,component:&'static str)->Option<Warning>{
    let at=now_ms();let h=hour(at)?;
    with(at,|s|s.record(&h,method,query,component)).flatten()
}
pub fn record_request(method:&str,query:bool){let _=record_request_component(method,query,"unknown");}
pub fn record_query_rows_component(rows:usize,component:&'static str)->Option<Warning>{
    if rows<=1{return None;}
    let at=now_ms();let h=hour(at)?;
    with(at,|s|s.extra(&h,rows,component)).flatten()
}
pub fn record_query_rows(rows:usize){let _=record_query_rows_component(rows,"unknown");}
pub fn record_outcome(component:&'static str,method:&'static str,success:bool,elapsed:u64,failure:&str){
    let at=now_ms();let Some(h)=hour(at)else{return;};
    let _=with(at,|s|s.outcome(&h,component,method,success,elapsed,failure));
}
pub fn record_http_outcome(component:&'static str,method:&'static str,status:u16,elapsed:u64){
    let failure=match status{401=>"HTTP_401",403=>"HTTP_403",429=>"HTTP_429",500..=u16::MAX=>"HTTP_5XX",0=>"NETWORK",_=>"OTHER_FAILURE"};
    record_outcome(component,method,(200..300).contains(&status),elapsed,failure);
}
pub fn record_ha_diagnostic(cause:&'static str,outcome:&'static str){
    let at=now_ms();let Some(h)=hour(at)else{return;};
    let _=with(at,|s|add(&mut s.ha,format!("{h}|{}|{}",safe(cause),safe(outcome)),1));
}
pub fn record_listener_event(stream:&str,outcome:&str){
    if !matches!(stream,"PENDING"|"HANDOFF"|"AGENT_SYNC")||
        !matches!(outcome,"OPEN"|"CONNECTED"|"DOCUMENT"|"REMOVED"|"RECONNECT"|"ENDED"|"FAILED"){return;}
    let at=now_ms();let Some(h)=hour(at)else{return;};
    let _=with(at,|s|add(&mut s.listeners,format!("{h}|{stream}|{outcome}"),1));
}
/// Keep the existing Rust listener-inclusive safety budget, separately
/// from the REST estimate reported by the v195 audit.
pub fn record_listener(){let _=with(now_ms(),|s|s.listener_reads=s.listener_reads.saturating_add(1));}
pub fn allow_fast_path()->bool{
    with(now_ms(),|s|s.counts.reads.saturating_add(s.listener_reads)<40_000).unwrap_or(false)
}
pub fn reserve_resilience()->bool{
    with(now_ms(),|s|{if s.counts.resilience>=RESILIENCE_BUDGET{false}else{s.counts.resilience+=1;true}}).unwrap_or(false)
}
pub fn can_use_resilience_read()->bool{
    with(now_ms(),|s|s.counts.resilience<RESILIENCE_BUDGET).unwrap_or(false)
}
pub fn counts()->Option<Counts>{with(now_ms(),|s|Counts{reads:s.counts.reads.saturating_add(s.listener_reads),..s.counts})}
fn audit_format(m:&AuditMap)->String{
    if m.is_empty(){"NONE".into()}else{m.iter().map(|(k,v)|format!("{k}:{v}")).collect::<Vec<_>>().join(",")}
}
pub fn snapshot_usage_audit()->Option<String>{
    let at=now_ms();let day=crate::confirm_wire::utc_stamp(pacific_ms(at)?)?.get(..10)?.replace('-',"");
    with(at,|s|format!("D166_USAGE_AUDIT schema=1 source=AGENT_ESTIMATE_NOT_BILLING quota_day={day} reads={} writes={} deletes={} hourly={} outcomes={} elapsed_ms_sum={} d167_ha_events={} d171_listener_callbacks_estimate_not_billing={} incomplete=PROCESS_LOCAL_RESTART_RESETS_COUNTS",
        s.counts.reads,s.counts.writes,s.counts.deletes,audit_format(&s.hourly),audit_format(&s.outcomes),
        audit_format(&s.elapsed),audit_format(&s.ha),audit_format(&s.listeners)))
}
fn grouped(v:u64)->String{
    let d=v.to_string();let mut out=String::with_capacity(d.len()+d.len()/3);
    for (i,c) in d.chars().enumerate(){if i>0&&(d.len()-i)%3==0{out.push(',');}out.push(c);}
    out
}
fn snapshot(s:&Day)->String{
    format!("Firestore cục bộ · đọc {} · ghi {} · xóa {} · D158 dự phòng {}/2,000 · soft {}/{}/{}",
        grouped(s.counts.reads),grouped(s.counts.writes),grouped(s.counts.deletes),grouped(s.counts.resilience),
        grouped(SOFT_READS_PER_DAY),grouped(SOFT_WRITES_PER_DAY),grouped(SOFT_DELETES_PER_DAY))
}
pub fn snapshot_text()->Option<String>{with(now_ms(),|s|snapshot(s))}
pub fn snapshot_detail()->Option<String>{with(now_ms(),|s|{
    let mut text=snapshot(s);
    if !s.components.is_empty(){text.push_str(" · ");text.push_str(&s.components.iter().map(|(k,v)|format!("{k}={v}")).collect::<Vec<_>>().join(","));}
    text
})}
#[cfg(test)]
mod tests{
    use super::*;
    fn at(s:&str)->i64{crate::ha_wire::utc_ms(s).unwrap()}
    #[test]fn pacific_quota_midnight_with_dst(){
        assert_ne!(day_key(at("2026-07-01T06:59:59Z")),day_key(at("2026-07-01T07:00:00Z")));
        assert_ne!(day_key(at("2026-12-01T07:59:59Z")),day_key(at("2026-12-01T08:00:00Z")));
        assert_eq!(day_key(at("2026-03-08T09:59:59Z")),day_key(at("2026-03-08T10:00:00Z")));
        assert_eq!(day_key(at("2026-11-01T08:59:59Z")),day_key(at("2026-11-01T09:00:00Z")));
    }
    #[test]fn request_and_document_counts(){
        let mut d=Day::default();let h="20261208T09";
        d.record(h,"GET",false,"ROLE_READ");
        d.record(h,"post",true,"ROLE_READ");
        d.record(h,"POST",false,"WRITE");
        d.record(h,"DELETE",false,"WRITE");
        d.record(h,"HEAD",false,"UNKNOWN");
        d.extra(h,0,"ROLE_READ");d.extra(h,1,"ROLE_READ");d.extra(h,4,"ROLE_READ");
        assert_eq!(d.counts,Counts{reads:5,writes:1,deletes:1,resilience:0});
        assert_eq!(d.components.get("role_read"),Some(&5));
        assert_eq!(d.hourly.get("20261208T09|READ_EXTRA_DOCS|ROLE_READ"),Some(&3));
    }
    #[test]fn soft_bands_only_rise(){
        let mut d=Day::default();let h="20261208T09";
        d.counts.reads=31_499;
        assert_eq!(d.record(h,"GET",false,"TEST").unwrap().level,70);
        assert!(d.record(h,"GET",false,"TEST").is_none());
        d.counts.reads=38_249;
        assert_eq!(d.extra(h,2,"TEST").unwrap().level,85);
        d.counts.reads=42_749;
        assert_eq!(d.record(h,"GET",false,"TEST").unwrap().level,95);
    }
    #[test]fn audit_bounds_and_outcomes(){
        let mut d=Day::default();let h="20261208T09";
        for i in 0..325{add(&mut d.hourly,format!("key{i}"),1);}
        assert_eq!(d.hourly.len(),321);assert_eq!(d.hourly.get("OVERFLOW"),Some(&5));
        d.outcome(h,"ROLE_READ","GET",false,125_000,"HTTP_403");
        d.outcome(h,"ROLE_READ","GET",false,4,"raw error");
        d.outcome(h,"ROLE_READ","GET",true,10,"ignored");
        assert_eq!(d.elapsed.get("20261208T09|ROLE_READ|GET|HTTP_403"),Some(&120_000));
        assert_eq!(d.outcomes.get("20261208T09|ROLE_READ|GET|OTHER_FAILURE"),Some(&1));
        assert_eq!(d.outcomes.get("20261208T09|ROLE_READ|GET|SUCCESS"),Some(&1));
        assert_eq!(safe("https://invalid"),"unknown");
        assert_eq!(grouped(45000),"45,000");
    }
}
