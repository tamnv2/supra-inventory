//! Deterministic state transitions from v195 FirestorePickerRateLimiter.cs.
//! This does not implement transport, cache, or unlock authorization.
//! Only commit Proposed state via the original Firestore CAS contract.
const STRIKE_WINDOW_MS:i64 = 60_000;
const RESET_ESCALATION_AFTER_MS:i64 = 86_400_000;

#[derive(Clone,Default,PartialEq,Eq)]
pub struct State {
    pub picker_user_id:String,
    pub picker_uid:String,
    pub strike_count:i32,
    pub strike_window_started_ms:i64,
    pub lock_level:i32,
    pub locked_until_ms:i64,
    pub last_lock_at_ms:i64,
    pub last_not_found_at_ms:i64,
    pub updated_at_ms:i64,
    pub last_request_id:String,
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub struct Decision {
    pub is_locked:bool,
    pub newly_locked:bool,
    pub strike_count:i32,
    pub lock_level:i32,
    pub lock_minutes:i32,
    pub locked_until_ms:i64,
}
pub enum RecordNotFound {
    NoWrite(Decision),
    Proposed { state:State, newly_locked:bool },
}
fn lock_minutes(level:i32)->i32 {
    match level { i32::MIN..=1=>5,2=>30,_=>60 }
}
pub fn normalize(state:&mut State,now:i64)->bool {
    if state.last_lock_at_ms <= 0 || now < state.locked_until_ms ||
       now-state.last_lock_at_ms < RESET_ESCALATION_AFTER_MS { return false; }
    state.lock_level=0;
    state.locked_until_ms=0;
    state.last_lock_at_ms=0;
    state.strike_count=0;
    state.strike_window_started_ms=0;
    state.last_request_id.clear();
    state.updated_at_ms=now;
    true
}
pub fn decision(state:&State,newly_locked:bool,now:i64)->Decision {
    let locked=state.locked_until_ms>now;
    let level=state.lock_level.max(0);
    Decision{is_locked:locked,newly_locked,strike_count:state.strike_count.max(0),
        lock_level:level,lock_minutes:if locked{lock_minutes(level)}else{0},
        locked_until_ms:state.locked_until_ms.max(0)}
}
pub fn record_not_found(mut state:State,picker_uid:&str,picker_user_id:&str,
    request_id:&str,now:i64)->RecordNotFound {
    state.picker_uid=picker_uid.to_owned();
    state.picker_user_id=picker_user_id.to_owned();
    normalize(&mut state,now);
    if state.last_request_id==request_id || state.locked_until_ms>now {
        return RecordNotFound::NoWrite(decision(&state,false,now));
    }
    if state.strike_window_started_ms<=0 ||
       now-state.strike_window_started_ms>STRIKE_WINDOW_MS {
        state.strike_window_started_ms=now;
        state.strike_count=1;
    } else { state.strike_count=state.strike_count.saturating_add(1); }
    state.last_request_id=request_id.to_owned();
    state.last_not_found_at_ms=now;
    state.updated_at_ms=now;
    let newly_locked=state.strike_count>=3;
    if newly_locked {
        state.lock_level=(state.lock_level.max(0)+1).min(3);
        state.locked_until_ms=now+i64::from(lock_minutes(state.lock_level))*60_000;
        state.last_lock_at_ms=now;
        state.strike_count=0;
        state.strike_window_started_ms=0;
    }
    RecordNotFound::Proposed{state,newly_locked}
}
/// Legacy ClearFound invalidates cache in all cases and deletes only when this
/// predicate holds. Caller preserves existing provider/error semantics.
pub fn should_clear_found(exists:bool,state:Option<&State>)->bool {
    exists && state.is_some_and(|s|s.strike_count>0 || s.lock_level>0 ||
        s.locked_until_ms>0 || s.last_lock_at_ms>0 || !s.last_request_id.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn miss(s:State,id:&str,t:i64)->(State,bool){
        match record_not_found(s,"test-picker","test-user",id,t){
            RecordNotFound::Proposed{state,newly_locked}=>(state,newly_locked),
            RecordNotFound::NoWrite(_)=>panic!("expected CAS proposal"),
        }
    }
    #[test]
    fn three_strikes_and_duplicate_request_id() {
        let (s,_)=miss(State::default(),"a",100_000);
        let r=record_not_found(s.clone(),"test-picker","test-user","a",110_000);
        assert!(matches!(r,RecordNotFound::NoWrite(Decision{strike_count:1,..})));
        let (s,_)=miss(s,"b",120_000);
        let (s,new)=miss(s,"c",160_000);
        assert!(new);
        assert_eq!(s.locked_until_ms,460_000);
        assert_eq!(decision(&s,true,160_000).lock_minutes,5);
        assert!(matches!(record_not_found(s.clone(),"test-picker","test-user","d",200_000),
            RecordNotFound::NoWrite(Decision{is_locked:true,..})));
        assert!(!decision(&s,false,460_000).is_locked);
        assert!(should_clear_found(true,Some(&s)));
    }
    #[test]
    fn window_boundary_and_escalation_reset() {
        let (s,_)=miss(State::default(),"a",100_000);
        let (s,_)=miss(s,"b",160_001);
        assert_eq!(s.strike_count,1);
        let mut s=State{lock_level:1,last_lock_at_ms:100_000,locked_until_ms:400_000,
            ..State::default()};
        let mut t=400_000;
        for level in [2,3,3] {
            for id in ["a","b","c"] {s=miss(s,id,t).0;t+=1;}
            assert_eq!(s.lock_level,level);
            assert_eq!(decision(&s,false,t).lock_minutes,if level==2{30}else{60});
            t=s.locked_until_ms;
        }
        let reset=s.last_lock_at_ms+RESET_ESCALATION_AFTER_MS;
        assert!(!normalize(&mut s,reset-1));
        assert!(normalize(&mut s,reset));
        assert_eq!(s.lock_level,0);
        assert!(s.last_request_id.is_empty());
        assert!(!should_clear_found(true,Some(&s)));
    }
    #[test]
    fn oversized_legacy_strike_count_cannot_wrap_into_an_unlocked_state() {
        let s=State{strike_count:i32::MAX,strike_window_started_ms:100_000,..State::default()};
        let (s,locked)=miss(s,"next",100_001);
        assert!(locked);assert_eq!(s.lock_level,1);assert_eq!(s.strike_count,0);
        assert!(decision(&s,true,100_001).is_locked);
    }
    #[test]
    fn found_clear_predicate() {
        let s=State{last_request_id:"synthetic".into(),..State::default()};
        assert!(should_clear_found(true,Some(&s)));
        assert!(!should_clear_found(false,Some(&s)));
        assert!(!should_clear_found(true,None));
    }
}
