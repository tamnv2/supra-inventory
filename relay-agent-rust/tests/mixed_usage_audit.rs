//! Cross-version audit differential on the actual v195 quota source.
//! Normalize only wall-clock hour/day (both implementations use a real clock).
#![cfg(windows)]
use supra_agent_core::usage_guard as q;
use std::{collections::BTreeMap,path::PathBuf,process::Command};

fn normalized(line:&str)->BTreeMap<String,String>{
    let mut fields=BTreeMap::new();
    let mut parts=line.split_whitespace();
    assert_eq!(parts.next(),Some("D166_USAGE_AUDIT"));
    for part in parts{
        let (key,value)=part.split_once('=').expect("audit field");
        let normalized=match key{
            "quota_day"=>{assert_eq!(value.len(),8);assert!(value.bytes().all(|b|b.is_ascii_digit()));"CLOCK_DAY".into()},
            "hourly"|"outcomes"|"elapsed_ms_sum"|"d167_ha_events"|"d171_listener_callbacks_estimate_not_billing"=>{
                if value=="NONE"{"NONE".into()}else{
                    let mut totals=BTreeMap::<String,u64>::new();
                    for row in value.split(','){
                        let (name,count)=row.rsplit_once(':').expect("audit map entry");
                        let (hour,kind)=name.split_once('|').expect("audit hour");
                        assert_eq!(hour.len(),11);
                        assert_eq!(hour.as_bytes()[8],b'T');
                        *totals.entry(kind.into()).or_default()+=count.parse::<u64>().unwrap();
                    }
                    totals.iter().map(|(k,v)|format!("{k}:{v}")).collect::<Vec<_>>().join(",")
                }
            },
            _=>value.to_owned()
        };
        assert!(fields.insert(key.into(),normalized).is_none(),"duplicate audit field");
    }
    assert_eq!(fields.len(),12);
    fields
}

#[test]
#[ignore="requires exact v195 compiled quota fixture; operational workflow runs explicitly"]
fn actual_v195_rust_quota_audit(){
    let exe=PathBuf::from(std::env::var_os("SUPRA_CI_LEGACY_QUOTA_FIXTURE").expect("pinned legacy quota fixture required"));
    assert!(exe.is_absolute()&&exe.is_file());
    let result=Command::new(exe).output().expect("run v195 quota fixture");
    assert!(result.status.success(),"legacy quota fixture exit={:?}",result.status.code());
    let output=String::from_utf8(result.stdout).unwrap();let mut lines=output.lines();
    let bands=lines.next().unwrap();assert_eq!(bands,"70,85,95");
    let legacy=normalized(lines.next().unwrap());assert!(lines.next().is_none());
    assert!(q::record_request_component("GET",false,"ROLE_READ").is_none());
    assert!(q::record_request_component("POST",true,"ROLE_READ").is_none());
    assert!(q::record_query_rows_component(4,"ROLE_READ").is_none());
    assert!(q::record_request_component("PATCH",false,"ROLE_WRITE").is_none());
    assert!(q::record_request_component("DELETE",false,"ROLE_WRITE").is_none());
    q::record_outcome("ROLE_READ","GET",true,15,"");
    q::record_outcome("ROLE_READ","GET",false,200000,"NETWORK");
    q::record_ha_diagnostic("NEXT_A_LIVENESS","COMMON_FIRESTORE");
    q::record_listener_event("PENDING","OPEN");
    assert_eq!(q::record_query_rows_component(31496,"ROLE_READ").unwrap().level,70);
    assert_eq!(q::record_query_rows_component(6751,"ROLE_READ").unwrap().level,85);
    assert!(q::allow_fast_path());
    assert_eq!(q::record_query_rows_component(4501,"ROLE_READ").unwrap().level,95);
    assert!(!q::allow_fast_path());
    for _ in 0..2000{assert!(q::reserve_resilience());}
    assert!(!q::reserve_resilience());
    let native=normalized(&q::snapshot_usage_audit().unwrap());
    assert_eq!(native,legacy);
    assert_eq!(native["reads"],"42750");assert_eq!(native["writes"],"1");assert_eq!(native["deletes"],"1");
}
