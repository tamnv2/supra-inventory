//! v195 AgentConnectionDiagnostics: local state transitions, duplicate
//! suppression and 10-minute summary, independent of business authority.
use std::collections::VecDeque;
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Lane{Role=0,Presence=1,Lease=2,Session=3,Other=4,Coordinator=5}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Reason{Auth,Permission,Limit,Provider,Dns,Timeout,Connectivity,Transport,SessionRequired,Other,Http(u16),HttpCanonical(u16,u8)}
impl Lane{
    // Static transport component vocabulary; never inspect request URLs or
    // user data. Shared session requests use AGENT_SESSION_* (v195 D098).
    pub(crate) fn for_component(component:&str)->Option<Self>{
        if component.starts_with("ROLE_"){Some(Self::Role)}
        else if component.starts_with("PRESENCE_"){Some(Self::Presence)}
        else if matches!(component,"PRIMARY_LEASE_READ"|"PRIMARY_LEASE_WRITE"){Some(Self::Lease)}
        else if component.starts_with("AGENT_SESSION_")||component.starts_with("SESSION_"){Some(Self::Session)}
        else{None}
    }
}
impl Reason{
    pub fn http(status:u16)->Option<Self>{match status{401=>Some(Self::Auth),403=>Some(Self::Permission),429=>Some(Self::Limit),500..=599=>Some(Self::Provider),_=>None}}
    pub fn unexpected_http(status:u16)->Self{Self::http(status).unwrap_or_else(||if (100..=599).contains(&status){Self::Http(status)}else{Self::Other})}
    /// Classify only canonical provider status names, never raw response text.
    /// A bounded JSON parse cannot mask the original HTTP response.
    pub fn http_response(status:u16,body:&[u8])->Self{
        if body.len()<=16_384{
            if let Ok(v)=serde_json::from_slice::<serde_json::Value>(body){
                let name=v.pointer("/error/status").or_else(||v.get("status")).and_then(serde_json::Value::as_str);
                const NAMES:[&str;16]=["CANCELLED","UNKNOWN","INVALID_ARGUMENT","DEADLINE_EXCEEDED","NOT_FOUND","ALREADY_EXISTS","PERMISSION_DENIED","RESOURCE_EXHAUSTED","FAILED_PRECONDITION","ABORTED","OUT_OF_RANGE","UNIMPLEMENTED","INTERNAL","UNAVAILABLE","DATA_LOSS","UNAUTHENTICATED"];
                if let Some(i)=name.and_then(|name|NAMES.iter().position(|n|n.eq_ignore_ascii_case(name))){
                    return Self::HttpCanonical(status,(i+1)as u8);
                }
            }
        }
        Self::unexpected_http(status)
    }
    fn code(self)->u64{match self{Self::HttpCanonical(status,_)=>Self::unexpected_http(status).code(),Self::Auth=>1,Self::Permission=>2,Self::Limit=>3,Self::Provider=>4,Self::Dns=>5,Self::Timeout=>6,Self::Connectivity=>7,Self::Transport=>8,Self::SessionRequired=>9,Self::Other=>10,Self::Http(_)=>11}}
    pub fn winhttp(code:u32)->Self{match code{12007|12167|12180=>Self::Dns,12002=>Self::Timeout,12029|12030|12031=>Self::Connectivity,_=>Self::Transport}}
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum State{Started,Changed,Ongoing,Recovered}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub struct Notice{pub lane:Lane,pub state:State,pub reason:Reason,pub elapsed_ms:u64,pub repeats:u64}
#[derive(Clone,Copy)]
struct Incident{reason:Reason,start:u64,last:u64,repeats:u64}
#[derive(Default)]
pub struct Tracker{lanes:[Option<Incident>;6],out:VecDeque<Notice>}
impl Tracker{
    fn push(&mut self,n:Notice){if self.out.len()==64{self.out.pop_front();}self.out.push_back(n);}
    pub fn observe(&mut self,lane:Lane,reason:Option<Reason>,now:u64){
        let i=lane as usize;
        match (self.lanes[i],reason){
            (None,None)=>{},
            (None,Some(reason))=>{self.lanes[i]=Some(Incident{reason,start:now,last:now,repeats:0});self.push(Notice{lane,state:State::Started,reason,elapsed_ms:0,repeats:0});},
            (Some(old),None)=>{self.lanes[i]=None;self.push(Notice{lane,state:State::Recovered,reason:old.reason,elapsed_ms:now.saturating_sub(old.start),repeats:old.repeats});},
            (Some(old),Some(reason)) if old.reason!=reason=>{
                self.push(Notice{lane,state:State::Changed,reason:old.reason,elapsed_ms:now.saturating_sub(old.start),repeats:old.repeats});
                self.lanes[i]=Some(Incident{reason,start:now,last:now,repeats:0});
                self.push(Notice{lane,state:State::Started,reason,elapsed_ms:0,repeats:0});
            },
            (Some(mut old),Some(reason))=>{
                old.repeats=old.repeats.saturating_add(1);
                if now.saturating_sub(old.last)>=600_000{
                    self.push(Notice{lane,state:State::Ongoing,reason,elapsed_ms:now.saturating_sub(old.start),repeats:old.repeats});old.last=now;old.repeats=0;
                }self.lanes[i]=Some(old);
            }
        }
    }
    pub fn drain(&mut self)->Vec<Notice>{self.out.drain(..).collect()}
}
#[cfg(windows)]
mod native{
    use super::*;use std::sync::{Mutex,OnceLock};use std::time::Instant;
    static TRACKER:OnceLock<Mutex<(Instant,Tracker)>>=OnceLock::new();
    fn tracker()->&'static Mutex<(Instant,Tracker)>{TRACKER.get_or_init(||Mutex::new((Instant::now(),Tracker::default())))}
    pub fn report(lane:Lane,reason:Option<Reason>){if let Ok(mut g)=tracker().lock(){let now=g.0.elapsed().as_millis().min(u64::MAX as u128)as u64;g.1.observe(lane,reason,now);}}
    pub fn flush(log:&crate::windows_logs::Log){
        let notices=if let Ok(mut g)=tracker().lock(){g.1.drain()}else{return;};
        use crate::windows_logs::Code;
        for warning in crate::usage_guard::drain_warnings(){log.quota_warning(warning);}
        crate::wms_diagnostics::flush(log);
        for n in notices{
            let code=match n.state{State::Started=>Code::ConnectionStarted,State::Changed=>Code::ConnectionChanged,State::Ongoing=>Code::ConnectionOngoing,State::Recovered=>Code::ConnectionRecovered};
            log.record(code,(n.lane as u64)*100+n.reason.code());match n.reason{
                Reason::Http(status)=>log.record(Code::ConnectionHttpStatus,u64::from(status)),
                Reason::HttpCanonical(status,canonical)=>{log.record(Code::ConnectionHttpStatus,u64::from(status));log.record(Code::ConnectionCanonicalStatus,u64::from(canonical));},
                _=>{},
            }log.record(Code::ConnectionDuration,n.elapsed_ms);log.record(Code::ConnectionRepeats,n.repeats);
        }
    }
    pub fn reset(){if let Ok(mut g)=tracker().lock(){g.1=Tracker::default();}}
}
#[cfg(windows)]pub use native::{report,flush,reset};
#[cfg(test)]mod tests{
    use super::*;
    #[test]fn session_transport_labels_are_not_lost(){
        for c in ["AGENT_SESSION_READ","AGENT_SESSION_CLAIM","AGENT_SESSION_RELEASE"]{
            assert_eq!(Lane::for_component(c),Some(Lane::Session));
        }
        assert_eq!(Lane::for_component("ROLE_READ"),Some(Lane::Role));
        assert_eq!(Lane::for_component("PRIMARY_LEASE_READ"),Some(Lane::Lease));
        assert_eq!(Lane::for_component("PRIMARY_LEASE_WRITE"),Some(Lane::Lease));
        assert_eq!(Lane::for_component("PRESENCE_RELEASE"),Some(Lane::Presence));
        assert_eq!(Lane::for_component("UNRELATED_RELEASE"),None);
        assert_eq!(Lane::for_component("PRESENCE_FRESH_QUERY"),Some(Lane::Presence));
        assert_eq!(Lane::for_component("CONFIRM_ACK_VERIFY"),None);
    }
    #[test]fn canonical_http_status_has_fixed_numeric_vocabulary(){
        let r=Reason::http_response(403,br#"{"error":{"status":"PERMISSION_DENIED","message":"synthetic private text"}}"#);
        assert_eq!(r,Reason::HttpCanonical(403,7));assert_eq!(r.code(),Reason::Permission.code());
        assert_eq!(Reason::http_response(503,br#"{"error":{"status":"unavailable"}}"#),Reason::HttpCanonical(503,14));
        assert_eq!(Reason::http_response(400,br#"{"status":"UNREGISTERED_VALUE"}"#),Reason::Http(400));
        assert_eq!(Reason::http_response(429,b"invalid"),Reason::Limit);
        assert_eq!(Reason::http_response(403,&vec![b'x';16385]),Reason::Permission);
    }
    #[test]fn coordinator_and_transport_incidents_are_independent(){
        let mut t=Tracker::default();
        t.observe(Lane::Coordinator,Some(Reason::SessionRequired),1);
        t.observe(Lane::Role,Some(Reason::unexpected_http(400)),2);
        t.observe(Lane::Coordinator,None,3);
        let n=t.drain();assert_eq!(n.len(),3);
        assert_eq!(n[1].reason,Reason::Http(400));assert_eq!(n[2].lane,Lane::Coordinator);
        assert_eq!(n[2].state,State::Recovered);assert_eq!(Reason::unexpected_http(403),Reason::Permission);
        assert_eq!(Reason::winhttp(12167),Reason::Dns);
    }
    #[test]fn transition_recovery_and_ten_minute_suppression(){
        let mut t=Tracker::default();t.observe(Lane::Role,Some(Reason::Timeout),0);
        for i in 1..100{t.observe(Lane::Role,Some(Reason::Timeout),i);}
        assert_eq!(t.drain().len(),1);
        t.observe(Lane::Role,Some(Reason::Timeout),600000);let n=t.drain();assert_eq!(n[0].state,State::Ongoing);assert_eq!(n[0].repeats,100);
        t.observe(Lane::Role,Some(Reason::Dns),600001);assert_eq!(t.drain().len(),2);
        t.observe(Lane::Role,None,600002);let n=t.drain();assert_eq!(n[0].state,State::Recovered);assert_eq!(n[0].reason,Reason::Dns);
        assert_eq!(Reason::http(429),Some(Reason::Limit));assert_eq!(Reason::http(412),None);assert_eq!(Reason::winhttp(12007),Reason::Dns);
    }
}
