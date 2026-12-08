//! v195 AgentConnectionDiagnostics: local state transitions, duplicate
//! suppression and 10-minute summary, independent of business authority.
use std::collections::VecDeque;
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Lane{Role=0,Presence=1,Lease=2,Session=3,Other=4}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Reason{Auth=1,Permission=2,Limit=3,Provider=4,Dns=5,Timeout=6,Connectivity=7,Transport=8,SessionRequired=9,Other=10}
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
    pub fn winhttp(code:u32)->Self{match code{12007|12180=>Self::Dns,12002=>Self::Timeout,12029|12030|12031=>Self::Connectivity,_=>Self::Transport}}
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum State{Started,Changed,Ongoing,Recovered}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub struct Notice{pub lane:Lane,pub state:State,pub reason:Reason,pub elapsed_ms:u64,pub repeats:u64}
#[derive(Clone,Copy)]
struct Incident{reason:Reason,start:u64,last:u64,repeats:u64}
#[derive(Default)]
pub struct Tracker{lanes:[Option<Incident>;5],out:VecDeque<Notice>}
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
        for n in notices{
            let code=match n.state{State::Started=>Code::ConnectionStarted,State::Changed=>Code::ConnectionChanged,State::Ongoing=>Code::ConnectionOngoing,State::Recovered=>Code::ConnectionRecovered};
            log.record(code,(n.lane as u64)*100+n.reason as u64);log.record(Code::ConnectionDuration,n.elapsed_ms);log.record(Code::ConnectionRepeats,n.repeats);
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
