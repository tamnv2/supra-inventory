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
const MAX_QUEUED_WARNINGS:usize=18;
type AuditMap=BTreeMap<String,u64>;
#[derive(Clone,Copy,Default,Debug,PartialEq,Eq)]
pub struct Counts{pub reads:u64,pub writes:u64,pub deletes:u64,pub resilience:u64}
#[derive(Default)]
struct Day{
    key:i64, counts:Counts, listener_reads:u64, bands:[u8;3],
    components:AuditMap, hourly:AuditMap, outcomes:AuditMap, elapsed:AuditMap,
    ha:AuditMap, listeners:AuditMap, warnings:Vec<Warning>,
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
    state.roll(key);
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
    ["GET","POST","PATCH","PUT","DELETE"].into_iter().find(|m|m.eq_ignore_ascii_case(s.trim())).unwrap_or("unknown")
}
// Persisted audit labels are restricted to the existing static transport
// components; an unknown label is aggregated without disclosing its value.
fn valid_component(s:&str)->bool{
    matches!(s,
        "unknown"|"AGENT_SESSION_READ"|"AGENT_SESSION_CLAIM"|"AGENT_SESSION_RELEASE"|
        "ROLE_READ"|"ROLE_WRITE"|"PRIMARY_LEASE_READ"|"PRIMARY_LEASE_WRITE"|
        "PRESENCE_WRITE"|"PRESENCE_RELEASE"|"PRESENCE_READ"|"PRESENCE_FRESH_QUERY"|
        "D169_VPS_READY"|"D169_VPS_READY_READ"|"D169_VPS_RECLAIM_READ"|"D169_VPS_RECLAIM_REQUEST"|
        "D169_VPS_RECLAIM_APPROVE"|"D173_E123_VPS_DEFER_15M"|
        "D157_HANDOFF_READ"|"D157_HANDOFF_REQUEST"|"D157_HANDOFF_RESULT"|
        "D157_HANDOFF_DISCOVERY"|"D157_HANDOFF_TARGET_DISCOVERY"|"E140_WMS_FAILOVER"|
        "SCHEDULE_WRITE"|"OPERATING_SCHEDULE_PROJECTION"|"AGENT_SYNC_COORDINATION_READ"|"AGENT_SYNC_COORDINATION_SIGNAL"|
        "CONFIRM_QUERY"|"CONFIRM_FAILOVER_RECOVERY_PROOF"|"CONFIRM_ACK_VERIFY"|"CONFIRM_ACK_DURABLE_COMMIT"|"PRESENCE_ACK_CONTROL"|
        "RATE_READ"|"RATE_WRITE"|"RATE_CLEAR_FOUND"|"PICKER_LOCK_RESET_CAS"|
        "AGENT_SYNC_KICK_READ"|"AGENT_SYNC_KICK"|"PICKER_CALL_QUERY"|"PICKER_CALL_RESOLVE"|
        "AGENT_SYNC_CALL_RECONCILE_READ"|"AGENT_SYNC_CALL_RECONCILE"|"AGENT_SYNC_CALL_READ"|"AGENT_SYNC_CALL"|
        "PICKER_CONTACT_PREFLIGHT"|"PICKER_CALL_READ"|"PICKER_CALL_UPSERT"|"PICKER_CHAT_DIRECT"|"PICKER_CHAT_FCM"|
        "PICKER_CALL_RESOLVE_READ"|"AGENT_SYNC_CALL_RESOLVE_READ"|"AGENT_SYNC_CALL_RESOLVE"|
        "D157_SUMMARY_AGGREGATION"|"D157_SUMMARY_READ"|"D157_DAILY_SUMMARY_CHECKPOINT"|
        "AGENT_SYNC_ACTIVITY_READ"|"AGENT_SYNC_ACTIVITY_BATCH"|"ROSTER_SYNC"|"ROSTER_PICKER"|"ROSTER_FLEET"|
        "PICKER_KICK_PREFLIGHT"|"AGENT_LOG_UPLOAD"|"FIRESTORE_CAPABILITY"|
        "D157_PENDING_LISTEN_REMOVE"|"D157_PENDING_LISTEN_EVENT"|"AGENT_SYNC_LISTEN_EVENT"|"PICKER_PRESENCE_LISTEN_EVENT"|"D157_HANDOFF_LISTEN_EVENT"|"D169_VPS_RECLAIM_LISTEN_EVENT")
}
fn component(s:&'static str)->&'static str{if valid_component(s){s}else{"unknown"}}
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
    fn roll(&mut self,key:i64){
        if self.key!=key{
            // A quota request can cross midnight before the existing log lane
            // drains. Reset counters/maps, not the bounded pending notices.
            let warnings=std::mem::take(&mut self.warnings);
            *self=Day{key,warnings,..Day::default()};
        }
    }
    fn warning(&mut self,extra:bool)->Option<Warning>{
        let next=[band(self.counts.reads,SOFT_READS_PER_DAY),band(self.counts.writes,SOFT_WRITES_PER_DAY),band(self.counts.deletes,SOFT_DELETES_PER_DAY)];
        if !next.iter().zip(self.bands).any(|(n,o)|*n>o){return None;}
        for (old,new) in self.bands.iter_mut().zip(next){*old=(*old).max(new);}
        let warning=Warning{counts:self.counts,level:self.bands.into_iter().max().unwrap_or(0),document_aware:extra};
        // At most nine rising band transitions per quota day, no per-request disk I/O.
        if self.warnings.len()==MAX_QUEUED_WARNINGS{self.warnings.remove(0);}
        self.warnings.push(warning);
        Some(warning)
    }
    fn record(&mut self,h:&str,method:&str,query:bool,component:&'static str)->Option<Warning>{
        let (counter,op)=if method.eq_ignore_ascii_case("DELETE"){(&mut self.counts.deletes,"DELETE")}
        else if method.eq_ignore_ascii_case("GET")||(method.eq_ignore_ascii_case("POST")&&query){(&mut self.counts.reads,"READ")}
        else if ["PATCH","PUT","POST"].iter().any(|m|method.eq_ignore_ascii_case(m)){(&mut self.counts.writes,"WRITE")}
        else{return None;};
        *counter=counter.saturating_add(1);
        let c=self::component(component);
        add(&mut self.components,c.to_ascii_lowercase(),1);
        add(&mut self.hourly,format!("{h}|{op}|{c}"),1);
        self.warning(false)
    }
    fn extra(&mut self,h:&str,rows:usize,component:&'static str)->Option<Warning>{
        let n=rows.saturating_sub(1) as u64;
        if n==0{return None;}
        self.counts.reads=self.counts.reads.saturating_add(n);
        let c=self::component(component);
        add(&mut self.components,c.to_ascii_lowercase(),n);
        add(&mut self.hourly,format!("{h}|READ_EXTRA_DOCS|{c}"),n);
        self.warning(true)
    }
    // v195 estimates one read for a valid PENDING callback and separately
    // classifies the callback. Count only once against the safety margin.
    fn pending_callback(&mut self,h:&str,removed:bool)->Option<Warning>{
        let (event,component)=if removed{("REMOVED","D157_PENDING_LISTEN_REMOVE")}else{("DOCUMENT","D157_PENDING_LISTEN_EVENT")};
        let warning=self.record(h,"GET",false,component);
        add(&mut self.listeners,format!("{h}|PENDING|{event}"),1);
        warning
    }
    fn outcome(&mut self,h:&str,component:&'static str,method:&'static str,success:bool,elapsed:u64,failure:&str){
        let outcome=if success{"SUCCESS"}else{match failure{
            "HTTP_401"|"HTTP_403"|"HTTP_429"|"HTTP_5XX"|"NETWORK"=>failure,_=>"OTHER_FAILURE"}};
        let key=format!("{h}|{}|{}|{outcome}",self::component(component),safe(method));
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
fn valid_ha_pair(cause:&str,outcome:&str)->bool{
    matches!((cause,outcome),("NEXT_A_LIVENESS","COMMON_FIRESTORE")|("PRIMARY_LEASE","GET_ATTEMPT"))
}
pub fn record_ha_diagnostic(cause:&'static str,outcome:&'static str){
    let at=now_ms();let Some(h)=hour(at)else{return;};
    if !valid_ha_pair(cause,outcome){return;}
    let _=with(at,|s|add(&mut s.ha,format!("{h}|{cause}|{outcome}"),1));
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
pub fn record_pending_callback(removed:bool)->Option<Warning>{
    let at=now_ms();let h=hour(at)?;
    with(at,|s|s.pending_callback(&h,removed)).flatten()
}
/// Count a known callback exactly once; the merged stream carries two logical lanes.
pub fn record_sync_callback(component:&'static str){
    let stream=match component{
        "AGENT_SYNC_LISTEN_EVENT"|"PICKER_PRESENCE_LISTEN_EVENT"=>Some("AGENT_SYNC"),
        "D157_HANDOFF_LISTEN_EVENT"=>Some("HANDOFF"),
        "D169_VPS_RECLAIM_LISTEN_EVENT"=>None,
        _=>{record_listener();return;}
    };
    let at=now_ms();let Some(h)=hour(at)else{return;};
    let _=with(at,|s|{
        let warning=s.record(&h,"GET",false,component);
        if let Some(stream)=stream{add(&mut s.listeners,format!("{h}|{stream}|DOCUMENT"),1);}
        warning
    });
}
#[cfg(windows)]
pub(crate) fn drain_warnings()->Vec<Warning>{
    // Drain the prior day's notices too if the existing log lane wakes after midnight.
    STATE.lock().ok().and_then(|mut state|state.as_mut().map(|day|std::mem::take(&mut day.warnings))).unwrap_or_default()
}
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
pub(crate) const MAX_AUDIT_BYTES:usize=256*1024;
fn decimal(s:&str)->bool{
    !s.is_empty()&&s.bytes().all(|b|b.is_ascii_digit())&&s.parse::<u64>().is_ok()
}
fn date(s:&str)->bool{
    s.len()==8&&s.bytes().all(|b|b.is_ascii_digit())&&{
        let y=s[..4].parse::<u32>().unwrap_or(0);
        let m=s[4..6].parse::<usize>().unwrap_or(0);
        let d=s[6..8].parse::<u32>().unwrap_or(0);
        let leap=y%4==0&&(y%100!=0||y%400==0);
        let days=[31,if leap{29}else{28},31,30,31,30,31,31,30,31,30,31];
        y>0&&m>=1&&m<=12&&d>=1&&d<=days[m-1]
    }
}
fn valid_hour(s:&str)->bool{
    s.len()==11&&s.is_ascii()&&date(&s[..8])&&s.as_bytes()[8]==b'T'&&
        s[9..].bytes().all(|b|b.is_ascii_digit())&&s[9..].parse::<u8>().is_ok_and(|n|n<24)
}
fn valid_map(raw:&str,kind:u8)->bool{
    if raw=="NONE"{return true;}
    let mut previous="";
    let mut count=0usize;
    for entry in raw.split(','){
        count+=1;if count>MAX_KEYS+1{return false;}
        let Some((key,value))=entry.rsplit_once(':')else{return false;};
        if !decimal(value)||key<=previous{return false;}
        previous=key;
        if key=="OVERFLOW"{continue;}
        let fields=key.split('|').collect::<Vec<_>>();
        if fields.first().is_none_or(|h|!valid_hour(h)){return false;}
        let valid=match (kind,fields.as_slice()){
            (0,[_,op,c])=>matches!(*op,"READ"|"WRITE"|"DELETE"|"READ_EXTRA_DOCS")&&valid_component(c),
            (1|2,[_,c,m,result])=>valid_component(c)&&matches!(*m,"GET"|"POST"|"PATCH"|"PUT"|"DELETE"|"unknown")&&
                matches!(*result,"SUCCESS"|"HTTP_401"|"HTTP_403"|"HTTP_429"|"HTTP_5XX"|"NETWORK"|"OTHER_FAILURE"),
            // HA audit labels require an explicitly registered fixed code;
            // never accept arbitrary persisted strings into an outbound bundle.
            (3,[_,cause,outcome])=>valid_ha_pair(cause,outcome),
            (4,[_,stream,event])=>matches!(*stream,"PENDING"|"HANDOFF"|"AGENT_SYNC")&&
                matches!(*event,"OPEN"|"CONNECTED"|"DOCUMENT"|"REMOVED"|"RECONNECT"|"ENDED"|"FAILED"),
            _=>false,
        };
        if !valid{return false;}
    }
    count>0
}
/// Validate the exact v195 audit envelope on both creation and pending
/// recovery. A free-form line is never accepted as local diagnostic data.
pub(crate) fn valid_usage_audit(line:&str)->bool{
    if line.len()>MAX_AUDIT_BYTES||!line.is_ascii(){return false;}
    let fields=line.split(' ').collect::<Vec<_>>();
    let [prefix,schema,source,day,reads,writes,deletes,hourly,outcomes,elapsed,ha,listeners,incomplete]=fields.as_slice()else{return false;};
    *prefix=="D166_USAGE_AUDIT"&&*schema=="schema=1"&&*source=="source=AGENT_ESTIMATE_NOT_BILLING"&&
        day.strip_prefix("quota_day=").is_some_and(date)&&
        reads.strip_prefix("reads=").is_some_and(decimal)&&writes.strip_prefix("writes=").is_some_and(decimal)&&deletes.strip_prefix("deletes=").is_some_and(decimal)&&
        hourly.strip_prefix("hourly=").is_some_and(|s|valid_map(s,0))&&outcomes.strip_prefix("outcomes=").is_some_and(|s|valid_map(s,1))&&
        elapsed.strip_prefix("elapsed_ms_sum=").is_some_and(|s|valid_map(s,2))&&ha.strip_prefix("d167_ha_events=").is_some_and(|s|valid_map(s,3))&&
        listeners.strip_prefix("d171_listener_callbacks_estimate_not_billing=").is_some_and(|s|valid_map(s,4))&&
        *incomplete=="incomplete=PROCESS_LOCAL_RESTART_RESETS_COUNTS"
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
    #[test]fn outcome_method_labels_always_match_sealed_schema(){
        let mut d=Day::default();let h="20261208T09";
        for m in ["GET","post"," PATCH ","PUT","delete","HEAD","fixture-secret-label"]{d.outcome(h,"ROLE_READ",m,false,200_000,"NETWORK");}
        assert_eq!(d.outcomes.get("20261208T09|ROLE_READ|POST|NETWORK"),Some(&1));
        assert_eq!(d.outcomes.get("20261208T09|ROLE_READ|unknown|NETWORK"),Some(&2));
        assert_eq!(d.elapsed.get("20261208T09|ROLE_READ|unknown|NETWORK"),Some(&240_000));
        assert!(valid_map(&audit_format(&d.outcomes),1));assert!(valid_map(&audit_format(&d.elapsed),2));
        assert!(!audit_format(&d.outcomes).contains("fixture-secret"));
    }
    #[test]fn persisted_audit_uses_real_calendar_days(){
        for day in ["20260229","20260431","20260001","20261301","20261200","00000101","19000229"]{assert!(!date(day),"{day}");}
        for day in ["20240229","20000229","20261231"]{assert!(date(day),"{day}");}
        assert!(!valid_hour("20260230T12"));assert!(valid_hour("20240229T23"));
    }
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
        assert_eq!(d.warnings.iter().map(|w|w.level).collect::<Vec<_>>(),vec![70,85,95]);
        assert!(d.warnings[1].document_aware);
        assert_eq!(d.warnings[2].counts.reads,42_750);
    }
    #[test]fn pacific_rollover_keeps_undrained_warning_and_resets_counts(){
        let mut d=Day{key:1,..Day::default()};let h="20261208T09";
        d.counts.reads=31_499;d.record(h,"GET",false,"ROLE_READ");
        d.roll(2);assert_eq!(d.counts,Counts::default());assert!(d.hourly.is_empty());
        assert_eq!(d.bands,[0;3]);assert_eq!(d.warnings.len(),1);
        assert_eq!(d.warnings[0].counts.reads,31_500);
        for key in 3..30{d.roll(key);d.counts.reads=31_499;d.record(h,"GET",false,"ROLE_READ");}
        assert_eq!(d.warnings.len(),MAX_QUEUED_WARNINGS);
    }
    #[test]fn ha_audit_is_limited_to_active_common_channel_pairs(){
        for (cause,outcome) in [("NEXT_A_LIVENESS","COMMON_FIRESTORE"),("PRIMARY_LEASE","GET_ATTEMPT")]{
            assert!(valid_ha_pair(cause,outcome));assert!(valid_map(&format!("20261208T09|{cause}|{outcome}:1"),3));
        }
        for (cause,outcome) in [("RTDB_HEARTBEAT","SUCCESS"),("ROLE_READ","READY"),("NEXT_A_LIVENESS","GET_ATTEMPT")]{
            assert!(!valid_ha_pair(cause,outcome));assert!(!valid_map(&format!("20261208T09|{cause}|{outcome}:1"),3));
        }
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
    #[test]fn sealed_audit_requires_fixed_labels_and_exact_envelope(){
        let empty="D166_USAGE_AUDIT schema=1 source=AGENT_ESTIMATE_NOT_BILLING quota_day=20261208 reads=2 writes=0 deletes=0 hourly=20261208T09|READ|ROLE_READ:2 outcomes=20261208T09|ROLE_READ|GET|SUCCESS:2 elapsed_ms_sum=20261208T09|ROLE_READ|GET|SUCCESS:15 d167_ha_events=NONE d171_listener_callbacks_estimate_not_billing=20261208T09|PENDING|OPEN:1 incomplete=PROCESS_LOCAL_RESTART_RESETS_COUNTS";
        assert!(valid_usage_audit(empty));
        assert!(!valid_usage_audit(&empty.replace("ROLE_READ","UNREGISTERED_VALUE")));
        assert!(!valid_usage_audit(&empty.replace("T09","T99")));
        assert!(!valid_usage_audit(&empty.replace("reads=2","reads=+2")));
        assert!(!valid_usage_audit(&format!("{empty}\nraw")));
        assert!(!valid_usage_audit(&empty.replace("hourly=20261208T09|READ|ROLE_READ:2","hourly=20261208T09|READ|ROLE_READ:2,20261208T09|READ|ROLE_READ:3")));
        assert_eq!(component("UNREGISTERED_VALUE"),"unknown");
    }
    #[test]fn sync_and_ha_labels_remain_safe(){
        for c in ["AGENT_SYNC_LISTEN_EVENT","PICKER_PRESENCE_LISTEN_EVENT","D157_HANDOFF_LISTEN_EVENT","D169_VPS_RECLAIM_LISTEN_EVENT"]{assert!(valid_component(c));}
        assert!(valid_map("20261208T09|NEXT_A_LIVENESS|COMMON_FIRESTORE:1,20261208T09|PRIMARY_LEASE|GET_ATTEMPT:2",3));
        assert!(!valid_map("20261208T09|NEXT_A_LIVENESS|raw_secret:1",3));
    }
    #[test]fn pending_callback_has_one_read_and_one_separate_event(){
        let mut d=Day::default();let h="20261208T09";
        d.pending_callback(h,false);d.pending_callback(h,true);
        assert_eq!(d.counts.reads,2);assert_eq!(d.listener_reads,0);
        assert_eq!(d.hourly.get("20261208T09|READ|D157_PENDING_LISTEN_EVENT"),Some(&1));
        assert_eq!(d.hourly.get("20261208T09|READ|D157_PENDING_LISTEN_REMOVE"),Some(&1));
        assert_eq!(d.listeners.get("20261208T09|PENDING|DOCUMENT"),Some(&1));
        assert_eq!(d.listeners.get("20261208T09|PENDING|REMOVED"),Some(&1));
        assert!(valid_map(&audit_format(&d.hourly),0));assert!(valid_map(&audit_format(&d.listeners),4));
    }
}
