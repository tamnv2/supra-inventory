//! v195 FirestoreQuotaGuard local estimates. No provider metrics polling.
//! Count document reads beyond the per-query minimum, never claim billing parity.
use std::sync::Mutex;
#[derive(Clone,Copy,Default,Debug,PartialEq,Eq)]
pub struct Counts{pub reads:u64,pub writes:u64,pub deletes:u64,pub resilience:u64}
#[derive(Default)]
struct Day{key:i64,counts:Counts}
static STATE:Mutex<Day>=Mutex::new(Day{key:0,counts:Counts{reads:0,writes:0,deletes:0,resilience:0}});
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
fn with<R>(at:i64,f:impl FnOnce(&mut Counts)->R)->Option<R>{
    let key=day_key(at)?;
    let mut state=STATE.lock().ok()?;
    if state.key!=key{state.key=key;state.counts=Counts::default();}
    Some(f(&mut state.counts))
}
pub fn record_request(method:&str,query:bool){
    let _=with(now_ms(),|c|match method{
        "GET"=>c.reads=c.reads.saturating_add(1),
        "POST" if query=>c.reads=c.reads.saturating_add(1),
        "PATCH"|"PUT"|"POST"=>c.writes=c.writes.saturating_add(1),
        "DELETE"=>c.deletes=c.deletes.saturating_add(1),
        _=>{},
    });
}
pub fn record_query_rows(rows:usize){let _=with(now_ms(),|c|c.reads=c.reads.saturating_add(rows.saturating_sub(1)as u64));}
pub fn record_listener(){let _=with(now_ms(),|c|c.reads=c.reads.saturating_add(1));}
pub fn allow_fast_path()->bool{with(now_ms(),|c|c.reads<40_000).unwrap_or(false)}
pub fn reserve_resilience()->bool{with(now_ms(),|c|{if c.resilience>=2000{false}else{c.resilience+=1;true}}).unwrap_or(false)}
pub fn counts()->Option<Counts>{with(now_ms(),|c|*c)}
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
}
