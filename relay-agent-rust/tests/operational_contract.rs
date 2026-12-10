//! Source-pinned deterministic checks of real Rust operational contracts.
//! These tests are not a full application/runtime parity receipt.
use supra_agent_core::{ha_wire as h, confirm_wire as w, confirm_queue::{Cadence,Owner},usage_guard as q};

fn number(source:&str,name:&str)->i64{
    let mut found=source.lines().filter_map(|line|{
        let (left,right)=line.split_once('=')?;
        if !left.split_whitespace().any(|word|word=="const")||
            left.split_whitespace().last()!=Some(name){return None;}
        Some(right.trim().trim_end_matches(';').trim_end_matches('L').parse::<i64>()
            .expect("numeric v195 source constant"))
    });
    let value=found.next().expect("v195 source constant missing");
    assert!(found.next().is_none(),"duplicate v195 constant");
    value
}

#[test]
fn v195_ha_and_quota_constants(){
    let ha=include_str!("../../relay-agent/FirestoreAgentLeaderCoordinator.cs");
    for (name,value) in [
        ("FailoverAfterMs",h::FAILOVER_MS),("StandbyTakeoverAgeMs",h::FAILOVER_MS),
        ("PrimaryLeaseHeartbeatMs",h::LEASE_HEARTBEAT_MS),
        ("PrimaryRoleRefreshMs",h::PRIMARY_ROLE_REFRESH_MS),
        ("NextARoleRefreshMs",h::NEXT_A_ROLE_REFRESH_MS),
        ("NextBRoleRefreshMs",h::NEXT_B_ROLE_REFRESH_MS),
        ("DeepHibernateRoleRefreshMs",h::HIBERNATE_ROLE_REFRESH_MS),
        ("PresenceHeartbeatIntervalMs",h::PRESENCE_HEARTBEAT_MS),
        ("PresenceFreshMs",h::PRESENCE_FRESH_MS),
    ]{assert_eq!(number(ha,name),value,"{name}");}
    let quota=include_str!("../../relay-agent/FirestoreQuotaGuard.cs");
    for (name,value) in [
        ("ReferenceReadsPerDay",q::REFERENCE_READS_PER_DAY),
        ("ReferenceWritesPerDay",q::REFERENCE_WRITES_PER_DAY),
        ("ReferenceDeletesPerDay",q::REFERENCE_DELETES_PER_DAY),
        ("SoftReadsPerDay",q::SOFT_READS_PER_DAY),
        ("SoftWritesPerDay",q::SOFT_WRITES_PER_DAY),
        ("SoftDeletesPerDay",q::SOFT_DELETES_PER_DAY),
    ]{assert_eq!(number(quota,name),value as i64,"{name}");}
}

#[test]
fn pending_watchdog_and_generation_change(){
    let legacy=include_str!("../../relay-agent/FirestoreConfirmationTransport.cs");
    let mut cadence=Cadence::default();
    let old=Owner{firebase_uid:"fixture".into(),app_user:"fixture".into(),generation:"g1".into(),instance:"rust".into()};
    let new=Owner{generation:"g2".into(),..old.clone()};
    let now=100_000;
    for (listener,pda,name) in [
        (true,true,"HealthyListenerActiveWatchdogMs"),(true,false,"HealthyListenerInactiveWatchdogMs"),
        (false,true,"PrimaryActivePollIntervalMs"),(false,false,"PrimaryInactivePollIntervalMs"),
    ]{assert_eq!(cadence.interval(now,listener,pda,false),number(legacy,name));}
    assert_eq!(w::MAX_BATCH as i64,number(legacy,"MaxConcurrentJobs"));
    assert_eq!(w::MAX_PENDING_MS,number(legacy,"MaxPendingAgeMs"));
    assert_eq!(w::NORMAL_PENDING_MS,number(legacy,"NormalPendingAgeMs"));
    assert!(cadence.begin_rest(old.clone(),now,false,true,false,||panic!("ordinary read has no resilience reservation")));
    assert!(!cadence.begin_rest(new.clone(),now+1,false,true,false,||false));
    assert!(cadence.complete(&old,Some(&new),now+2,Ok(vec![])).unwrap().is_none());
    assert!(cadence.begin_rest(new.clone(),now+3,false,true,true,||true));
    assert!(cadence.complete(&new,Some(&new),now+4,Ok(vec![])).unwrap().is_some());
    cadence.note_processed(now+4,1,2);
    assert_eq!(cadence.interval(now+5,false,true,false),number(legacy,"PrimaryHotPollIntervalMs"));
    assert_eq!(cadence.interval(now+15_004,false,true,false),number(legacy,"PrimaryActivePollIntervalMs"));
}

#[cfg(windows)]
#[test]
fn proxy_reconnect_generation_backoff(){
    use supra_agent_core::windows_realtime::Reconnect;
    use tonic::Code;
    let legacy=include_str!("../../relay-agent/FirestoreD157Realtime.cs");
    let initial=number(legacy,"InitialRetryMs");
    let ceiling=number(legacy,"MaxRetryMs");
    let old=Owner{firebase_uid:"fixture".into(),app_user:"fixture".into(),generation:"g1".into(),instance:"rust".into()};
    let new=Owner{generation:"g2".into(),..old.clone()};
    let mut r=Reconnect::default();
    let mut now=100_000;
    let mut expected=initial;
    assert!(r.due(&old,now));
    for _ in 0..8{
        r.failed(Code::Unavailable,now);
        assert!(!r.due(&old,now+expected-1));
        now+=expected;
        assert!(r.due(&old,now));
        expected=(expected*2).min(ceiling);
    }
    r.failed(Code::PermissionDenied,now);
    assert!(!r.due(&old,now+299_999));
    assert!(r.due(&new,now+1));
    r.failed(Code::Unauthenticated,now+1);
    assert!(!r.due(&new,now+initial));
    assert!(r.due(&new,now+initial+1));
}
