//! Deterministic shared-role transport fixture; C# wire-shaped documents, not
//! an executing legacy HA coordinator. All mutations are in-memory test data.
use serde_json::{json,Value};
use supra_agent_core::{ha_wire as h,ha_election::{self,Inputs},
    firestore_session::{Transport,Request,Response,Error},session_gate::Session,
    ha_lease::{LeaseWatch,WatchAction},confirm_queue::{Cadence,Owner},
    sku_coordinator::ReservedJob};
use std::time::{Instant,Duration};

struct Roles{doc:Value,reads:usize,writes:usize}
impl Roles{
    fn new()->Self{Self{doc:json!({"updateTime":"r1","fields":{
        "primary_agent_instance_id":{"stringValue":"legacy"},
        "standby_agent_instance_id":{"stringValue":"rust"},
        "next_b_agent_instance_id":{"stringValue":""},
        "generation":{"stringValue":"g1"},
        "preferred_vps_agent_instance_id":{"stringValue":"legacy"},
        "manual_holder_agent_instance_id":{"stringValue":"legacy"},
        "schedule_decision":{"stringValue":"ON"},
        "updated_at_ms":{"integerValue":"1000"}
    }}),reads:0,writes:0}}
}
impl Transport for Roles{
    fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
        const PATH:&str="https://firestore.googleapis.com/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination/roles";
        assert_eq!(r.token,"synthetic");
        assert_eq!(r.timeout_ms,7000);
        match r.method{
            "GET"=>{
                assert_eq!(r.url,PATH);assert!(r.safe_read_retry);assert!(r.body.is_none());
                self.reads+=1;
                Ok(Response{status:200,body:serde_json::to_vec(&self.doc).unwrap()})
            },
            "PATCH"=>{
                assert!(!r.safe_read_retry);
                let query=r.url.strip_prefix(PATH).unwrap().strip_prefix('?').unwrap();
                let expected=format!("currentDocument.updateTime={}",self.doc["updateTime"].as_str().unwrap());
                if !query.split('&').any(|x|x==expected){return Ok(Response{status:412,body:vec![]});}
                let body:Value=serde_json::from_slice(r.body.unwrap()).unwrap();
                let fields=body["fields"].as_object().unwrap();
                assert_eq!(query.split('&').filter(|x|x.starts_with("updateMask.fieldPaths=")).count(),fields.len());
                for(k,v)in fields{
                    assert!(query.split('&').any(|x|x==format!("updateMask.fieldPaths={k}")));
                    self.doc["fields"][k]=v.clone();
                }
                self.writes+=1;self.doc["updateTime"]=json!(format!("r{}",self.writes+2));
                Ok(Response{status:200,body:vec![]})
            },
            _=>panic!("unexpected fixture method"),
        }
    }
}
fn session()->Session<'static>{Session{firebase_uid:"fixture",app_user_id:"fixture",
    role:"ADMIN",base_role:"ADMIN",id_token:"synthetic"}}
fn local(now:i64)->Inputs{Inputs{now_ms:now,allowed:true,wms_ready:true,urgent_wms_failure:false,safe_handoff:true}}
fn old_fence()->h::LocalFence<'static>{h::LocalFence{role:h::Role::Primary,generation:"g1",instance:"legacy",
    last_lease_ack_ms:15_000,relay_enabled:true,wms_ready:true}}

#[test]
fn takeover_cas_fences_old_confirm_rest_and_reserved_sku(){
    let mut roles=Roles::new();let actor=session();
    let old=h::read_roles(&mut roles,&actor).unwrap();
    let mut lease=h::LeaseRead{updated_at_ms:1000,common_protocol:true,generation:"g1".into(),primary:"legacy".into(),
        schedule_key:"".into(),schedule_decision:"ON".into(),boundary_ms:0,override_until_ms:0};
    let mut watch=LeaseWatch::default();
    assert_eq!(watch.observe(h::Role::NextA,true,"g1","legacy",15999,Some(&lease)),WatchAction::CheckIn(1000));
    assert_eq!(watch.observe(h::Role::NextA,true,"g1","legacy",16000,Some(&lease)),WatchAction::CheckTakeover);
    assert!(ha_election::takeover_plan(&old,"rust","g1",h::Role::NextA,local(16000),&lease,false,||"g2".into()).unwrap().is_none());
    lease.updated_at_ms=15999;
    assert!(ha_election::takeover_plan(&old,"rust","g1",h::Role::NextA,local(16000),&lease,true,||"g2".into()).unwrap().is_none());
    lease.updated_at_ms=1000;
    let next=ha_election::takeover_plan(&old,"rust","g1",h::Role::NextA,local(16000),&lease,true,||"g2".into()).unwrap().unwrap();
    assert_eq!(next.role,h::Role::Primary);
    // Competing revision from the shared authority; no write without fresh CAS.
    roles.doc["updateTime"]=json!("competitor");
    assert!(!h::write_roles(&mut roles,&actor,next.snapshot.as_ref().unwrap(),&old,false,false).unwrap());
    assert_eq!(roles.writes,0);
    let fresh=h::read_roles(&mut roles,&actor).unwrap();
    let next=ha_election::takeover_plan(&fresh,"rust","g1",h::Role::NextA,local(16000),&lease,true,||"g2".into()).unwrap().unwrap();
    assert!(h::write_roles(&mut roles,&actor,next.snapshot.as_ref().unwrap(),&fresh,false,false).unwrap());
    assert_eq!(roles.writes,1);
    let current=h::read_roles(&mut roles,&actor).unwrap().snapshot.unwrap();
    assert_eq!(current.primary,"rust");assert_eq!(current.generation,"g2");
    assert_eq!(current.preferred_vps,"legacy");assert!(current.manual_holder.is_empty());
    assert!(matches!(h::verify_primary(&mut roles,&actor,&old_fence(),16000,true,|_|true).unwrap(),h::Fence::GenerationChanged(_)));
    let new_fence=h::LocalFence{role:h::Role::Primary,generation:"g2",instance:"rust",last_lease_ack_ms:16000,relay_enabled:true,wms_ready:true};
    assert_eq!(h::verify_primary(&mut roles,&actor,&new_fence,16000,true,|_|true).unwrap(),h::Fence::Verified);
    assert_eq!(h::verify_primary(&mut roles,&actor,&new_fence,31000,true,|_|true).unwrap(),h::Fence::DeniedBeforeRead);
    let mut cadence=Cadence::default();
    let old=Owner{firebase_uid:"fixture".into(),app_user:"fixture".into(),generation:"g1".into(),instance:"rust".into()};
    let new=Owner{generation:"g2".into(),..old.clone()};
    assert!(cadence.begin_rest(old.clone(),15999,false,true,false,||false));
    assert!(cadence.complete(&old,Some(&new),16000,Ok(vec![])).unwrap().is_none());
    let start=Instant::now();
    let mut request=json!({"day_vn":"2026-12-10","slot":"INITIAL_05","instance_id":"legacy","generation":"g1"});
    let receipt=json!({"status":"RESERVED","day_vn":"2026-12-10","slot":"INITIAL_05","job_grant":"a".repeat(64),"lease_expires_in_ms":1000});
    let grant=ReservedJob::from_reply(&request,&receipt,start).unwrap();
    request["job_grant"]=receipt["job_grant"].clone();
    assert!(grant.permits("stage",&request,start+Duration::from_millis(999)));
    assert!(!grant.permits("reserve",&request,start));
    assert!(!grant.permits("manual-start",&request,start));
    let mut wrong=request.clone();wrong["generation"]=json!("g2");
    assert!(!grant.permits("publish",&wrong,start));
    assert!(!grant.permits("publish",&request,start+Duration::from_secs(1)));
}
