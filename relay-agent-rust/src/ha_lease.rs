//! v195 NEXT_A suspect scheduling and shared PRIMARY heartbeat renewal.
//! No automatic role promotion here: the WMS probe, fresh role CAS, session
//! gate and complete election coordinator remain separate required gates.
use crate::{auth::AuthenticatedSession,firestore_session::{Transport,Error},ha_wire::{self,Role,Snapshot,LeaseRead,Lease},runtime_proof::PrimaryLease,sku_publish};
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum WatchAction{CheckIn(i64),DeferLegacy,CheckTakeover}
#[derive(Default)]
pub struct LeaseWatch{generation:String,primary:String,missing_since:Option<i64>}
impl LeaseWatch{
    pub fn observe(&mut self,role:Role,allowed:bool,generation:&str,primary:&str,now:i64,lease:Option<&LeaseRead>)->WatchAction{
        if self.generation!=generation||self.primary!=primary{
            self.generation=generation.into();self.primary=primary.into();self.missing_since=None;
        }
        if role!=Role::NextA||!allowed{self.missing_since=None;return WatchAction::CheckIn(30_000);}
        if generation.is_empty()||primary.is_empty(){self.missing_since=None;return WatchAction::CheckIn(1000);}
        let Some(l)=lease else{
            let start=*self.missing_since.get_or_insert(now);
            let age=now.saturating_sub(start).max(0);
            return if age>=ha_wire::FAILOVER_MS{WatchAction::DeferLegacy}
                else{WatchAction::CheckIn((ha_wire::FAILOVER_MS-age).max(1000))};
        };
        self.missing_since=None;
        if l.updated_at_ms<=0{return WatchAction::DeferLegacy;}
        let age=now.saturating_sub(l.updated_at_ms).max(0);
        if age>=ha_wire::FAILOVER_MS{
            return if l.common_protocol&&l.generation==generation&&l.primary==primary{
                WatchAction::CheckTakeover
            }else{WatchAction::DeferLegacy};
        }
        let boundary=if age<ha_wire::LEASE_HEARTBEAT_MS{ha_wire::LEASE_HEARTBEAT_MS}else{ha_wire::FAILOVER_MS};
        WatchAction::CheckIn((boundary-age).max(1000))
    }
}
/// Serialized owner of shared lease ACKs. Only apply snapshots from the actual
/// role coordinator, never a UI preference. Caller must hold a valid shared
/// session claim and apply the shared schedule before invoking the heartbeat.
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct AckProof{instance:String,generation:String,at:i64}
impl AckProof{
    pub fn matches(&self,instance:&str,generation:&str,now:i64)->bool{
        self.instance==instance&&self.generation==generation&&ha_wire::fresh_lease(self.at,now)
    }
    pub(crate) fn at(&self)->i64{self.at}
    #[cfg(test)]
    pub(crate) fn fixture(instance:&str,generation:&str,at:i64)->Self{
        Self{instance:instance.into(),generation:generation.into(),at}
    }
}
pub struct Heartbeat<T,C,S>{
    transport:T,clock:C,sleep:S,instance:String,snapshot:Option<Snapshot>,
    allowed:bool,wms_ready:bool,last_ack_ms:i64,
}
impl<T:Transport,C:FnMut()->i64,S:FnMut(u64)> Heartbeat<T,C,S>{
    pub fn new(transport:T,clock:C,sleep:S,instance:String)->Self{
        Self{transport,clock,sleep,instance,snapshot:None,allowed:false,wms_ready:false,last_ack_ms:0}
    }
    pub fn apply_snapshot(&mut self,snapshot:Option<Snapshot>,allowed:bool,wms_ready:bool){
        let same=self.snapshot.as_ref().zip(snapshot.as_ref()).is_some_and(|(a,b)|a.generation==b.generation&&a.primary==b.primary);
        if !same||!allowed{self.last_ack_ms=0;}
        self.snapshot=snapshot;self.allowed=allowed;self.wms_ready=wms_ready;
    }
    fn owns(&self,generation:&str)->bool{
        self.allowed&&!generation.is_empty()&&!self.instance.is_empty()&&self.snapshot.as_ref()
            .is_some_and(|s|s.primary==self.instance&&s.generation==generation)
    }
    pub fn ack_ms(&self)->i64{self.last_ack_ms}
    pub fn proof(&self,now:i64)->Option<AckProof>{
        let s=self.snapshot.as_ref()?;
        if !self.owns(&s.generation)||!ha_wire::fresh_lease(self.last_ack_ms,now){return None;}
        Some(AckProof{instance:self.instance.clone(),generation:s.generation.clone(),at:self.last_ack_ms})
    }
    pub fn due(&self,now:i64)->bool{
        self.snapshot.as_ref().is_some_and(|s|self.owns(&s.generation))&&
            (self.last_ack_ms==0||now<self.last_ack_ms||now-self.last_ack_ms>=ha_wire::LEASE_HEARTBEAT_MS)
    }
    /// Coalesce within 3 seconds, then at most two idempotent generation lease
    /// PATCH attempts with v195's 250ms delay. No role/other document writes.
    pub fn renew_lease(&mut self,session:&AuthenticatedSession,generation:&str)->Result<(),Error>{
        if !self.owns(generation){return Err(Error::InvalidDocument);}
        let now=(self.clock)();
        if now<=0||session.expires_at_ms<=now{self.last_ack_ms=0;return Err(Error::InvalidDocument);}
        if self.last_ack_ms>0&&(0..3000).contains(&now.saturating_sub(self.last_ack_ms)){return Ok(());}
        let snapshot=self.snapshot.as_ref().ok_or(Error::InvalidDocument)?;
        for attempt in 0..2{
            let time=(self.clock)();
            if time<now||session.expires_at_ms<=time{self.last_ack_ms=0;return Err(Error::InvalidDocument);}
            let lease=Lease{instance:&self.instance,generation,heartbeat_at_ms:time,wms_ready:self.wms_ready,
                schedule_key:&snapshot.schedule_key,schedule_decision:&snapshot.schedule_decision,
                boundary_ms:snapshot.decision_boundary_ms,override_until_ms:snapshot.relay_override_until_ms};
            match ha_wire::write_lease(&mut self.transport,&session.gate_session(),&lease){
                Ok(())=>{
                    let ack=(self.clock)();
                    if ack<time||session.expires_at_ms<=ack{self.last_ack_ms=0;return Err(Error::InvalidDocument);}
                    self.last_ack_ms=ack;return Ok(());
                }
                Err(e)=>{if attempt==1{return Err(e);}(self.sleep)(250);}
            }
        }
        Err(Error::Transport)
    }
}
impl<T:Transport,C:FnMut()->i64,S:FnMut(u64)> PrimaryLease for Heartbeat<T,C,S>{
    fn eligible(&self,generation:&str)->bool{self.wms_ready&&self.owns(generation)}
    fn renew(&mut self,session:&AuthenticatedSession,generation:&str)->Result<(),sku_publish::Error>{
        if !self.eligible(generation){return Err(sku_publish::Error::WorkerRejected);}
        self.renew_lease(session,generation).map_err(|_|sku_publish::Error::WorkerTransport)
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    use crate::firestore_session::{Request,Response};
    fn observed()->LeaseRead{LeaseRead{updated_at_ms:1000,common_protocol:true,generation:"g".into(),primary:"old".into(),schedule_key:"".into(),schedule_decision:"".into(),boundary_ms:0,override_until_ms:0}}
    #[test]fn next_a_uses_10s_and_15s_boundaries(){
        let mut w=LeaseWatch::default();let l=observed();
        assert_eq!(w.observe(Role::NextA,true,"g","old",1000,Some(&l)),WatchAction::CheckIn(10_000));
        assert_eq!(w.observe(Role::NextA,true,"g","old",11000,Some(&l)),WatchAction::CheckIn(5000));
        assert_eq!(w.observe(Role::NextA,true,"g","old",16000,Some(&l)),WatchAction::CheckTakeover);
        assert_eq!(w.observe(Role::NextB,true,"g","old",16000,Some(&l)),WatchAction::CheckIn(30_000));
    }
    #[test]fn missing_or_wrong_generation_never_authorizes_takeover(){
        let mut w=LeaseWatch::default();let mut l=observed();
        assert_eq!(w.observe(Role::NextA,true,"g","old",1000,None),WatchAction::CheckIn(15000));
        assert_eq!(w.observe(Role::NextA,true,"g","old",16000,None),WatchAction::DeferLegacy);
        assert_eq!(w.observe(Role::NextA,true,"new","old",16000,None),WatchAction::CheckIn(15000));
        assert_eq!(w.observe(Role::NextA,true,"new","old",16000,Some(&l)),WatchAction::DeferLegacy);
        l.common_protocol=false;
        assert_eq!(w.observe(Role::NextA,true,"g","old",16000,Some(&l)),WatchAction::DeferLegacy);
        l.common_protocol=true;l.updated_at_ms=0;
        assert_eq!(w.observe(Role::NextA,true,"g","old",16000,Some(&l)),WatchAction::DeferLegacy);
    }
    struct Wire{calls:usize,failures:usize}
    impl Transport for Wire{
        fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
            self.calls+=1;assert_eq!(r.method,"PATCH");assert!(r.url.contains("/lease_g?"));
            if self.calls<=self.failures{Err(Error::Transport)}else{Ok(Response{status:200,body:vec![]})}
        }
    }
    fn session()->AuthenticatedSession{AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"synthetic".into(),
        firebase_uid:"u".into(),app_user_id:"u".into(),login_name:"u".into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:1000000}}
    fn snapshot()->Snapshot{Snapshot{primary:"self".into(),generation:"g".into(),..Snapshot::default()}}
    #[test]fn heartbeat_coalesces_and_retries_only_same_generation(){
        let now=std::cell::Cell::new(1000);let slept=std::cell::Cell::new(0);
        let mut h=Heartbeat::new(Wire{calls:0,failures:1},||now.get(),|ms|slept.set(slept.get()+ms),"self".into());
        h.apply_snapshot(Some(snapshot()),true,true);
        assert!(h.due(1000));h.renew(&session(),"g").unwrap();
        assert_eq!(h.transport.calls,2);assert_eq!(slept.get(),250);assert_eq!(h.ack_ms(),1000);
        now.set(3999);h.renew(&session(),"g").unwrap();assert_eq!(h.transport.calls,2);
        assert!(!h.due(10999));assert!(h.due(11000));
        h.apply_snapshot(Some(Snapshot{primary:"other".into(),..snapshot()}),true,true);
        assert_eq!(h.ack_ms(),0);assert!(h.renew(&session(),"g").is_err());assert_eq!(h.transport.calls,2);
    }
    #[test]fn expired_session_during_retry_or_ack_never_publishes_proof(){
        let clock=std::cell::Cell::new(1000);
        let mut actor=session();actor.expires_at_ms=1100;
        let mut h=Heartbeat::new(Wire{calls:0,failures:1},||clock.get(),|_|clock.set(1100),"self".into());
        h.apply_snapshot(Some(snapshot()),true,true);
        assert!(h.renew_lease(&actor,"g").is_err());assert_eq!(h.transport.calls,1);assert_eq!(h.ack_ms(),0);
        assert!(h.proof(1100).is_none());
        assert!(h.renew_lease(&actor,"g").is_err());assert_eq!(h.transport.calls,1);
        let sample=std::cell::Cell::new(0);
        let mut h=Heartbeat::new(Wire{calls:0,failures:0},||{let i=sample.get();sample.set(i+1);if i>=2{1100}else{1000}},|_|{},"self".into());
        h.apply_snapshot(Some(snapshot()),true,true);
        assert!(h.renew_lease(&actor,"g").is_err());assert_eq!(h.transport.calls,1);assert!(h.proof(1100).is_none());
    }
    #[test]fn failed_lease_does_not_publish_ack(){
        let mut h=Heartbeat::new(Wire{calls:0,failures:9},||1000,|_|{},"self".into());
        h.apply_snapshot(Some(snapshot()),true,true);
        assert!(h.renew(&session(),"g").is_err());assert_eq!(h.transport.calls,2);assert_eq!(h.ack_ms(),0);
        h.apply_snapshot(Some(snapshot()),true,false);assert!(!h.eligible("g"));
    }
}


// v195 E141LeaseLoop: one independent local wake, with remote work only on
// the existing lease/VPS cadence. Never hold the mailbox lock during I/O.
// Role transitions publish their accepted snapshot; an old in-flight ACK
// cannot grant business authority after that snapshot/session is revoked.
use std::sync::{Arc,Mutex,Condvar};
use std::thread::{self,JoinHandle};
use std::time::{Duration,SystemTime,UNIX_EPOCH};
use crate::{ha_runtime::Local,vps_reclaim,vps_wire};
#[derive(Clone)]
struct LaneInput{
    session:Arc<AuthenticatedSession>,snapshot:Option<Snapshot>,role:Role,local:Local,
}
impl LaneInput{
    fn same(&self,b:&Self)->bool{
        Arc::ptr_eq(&self.session,&b.session)&&self.snapshot==b.snapshot&&self.role==b.role&&
            self.local.wms_ready==b.local.wms_ready&&self.local.owned_browser==b.local.owned_browser&&
            self.local.urgent_wms_failure==b.local.urgent_wms_failure
    }
    fn at(&self,now:i64)->Local{Local{now,..self.local}}
    fn allowed(&self,now:i64)->bool{
        self.session.expires_at_ms>now&&self.at(now).ha(self.snapshot.as_ref())
    }
}
#[derive(Default)]
struct LaneState{input:Option<LaneInput>,revision:u64,proof:Option<AckProof>,stopped:bool}
type Mailbox=Arc<(Mutex<LaneState>,Condvar)>;
pub struct LeaseLane{mailbox:Mailbox,thread:Option<JoinHandle<()>>}
fn lane_now()->i64{
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d|d.as_millis().min(i64::MAX as u128)as i64).unwrap_or(0)
}
impl LeaseLane{
    /// Explicit startup only; no traffic without a published authenticated
    /// coordinator snapshot. The caller must stop this lane before releasing
    /// role or shared session. wire_build is the verified shared protocol build.
    pub fn start<T:Transport+Send+'static>(transport:T,instance:String,wire_build:i64)->std::io::Result<Self>{
        Self::start_clock(transport,instance,wire_build,lane_now)
    }
    fn start_clock<T:Transport+Send+'static,C:Fn()->i64+Clone+Send+'static>(
        transport:T,instance:String,wire_build:i64,clock:C)->std::io::Result<Self>{
        if instance.trim().is_empty()||wire_build<138{return Err(std::io::Error::other("LEASE_LANE_CONFIG_INVALID"));}
        let mailbox:Mailbox=Arc::new((Mutex::new(LaneState::default()),Condvar::new()));
        let shared=mailbox.clone();
        let handle=thread::Builder::new().name("supra-ha-lease".into()).spawn(move||{
            let mut h=Heartbeat::new(transport,clock.clone(),|ms|thread::sleep(Duration::from_millis(ms)),instance.clone());
            let mut last_vps=0;
            let mut previous:Option<Arc<AuthenticatedSession>>=None;
            loop{
                let (revision,input)={
                    let Ok(s)=shared.0.lock()else{break;};
                    if s.stopped{break;}
                    (s.revision,s.input.clone())
                };
                let now=clock();
                let mut proof=None;
                if let Some(i)=input.as_ref(){
                    let same_account=previous.as_ref().is_some_and(|p|p.firebase_uid==i.session.firebase_uid&&
                        p.app_user_id==i.session.app_user_id&&p.role==i.session.role&&p.base_role==i.session.base_role);
                    if !same_account{h.apply_snapshot(None,false,false);last_vps=0;}
                    previous=Some(i.session.clone());
                    let allowed=i.allowed(now);
                    let primary=i.role==Role::Primary&&allowed;
                    h.apply_snapshot(i.snapshot.clone(),primary,i.local.wms_ready);
                    if primary{
                        if h.due(now){
                            if let Some(g)=i.snapshot.as_ref().map(|s|s.generation.as_str()){
                                let _=h.renew_lease(&i.session,g);
                            }
                        }
                        if i.allowed(clock()){proof=h.proof(clock());}
                    }else if allowed&&i.role!=Role::Primary&&
                        vps_reclaim::is_vps(&i.session.login_name,&i.session.role,&i.session.base_role)&&
                        (last_vps==0||now<last_vps||now.saturating_sub(last_vps)>=15_000){
                        if vps_wire::publish_ready(&mut h.transport,&i.session,&instance,i.local.wms_ready,wire_build,now)==Ok(true){
                            last_vps=clock();
                        }
                    }
                }else{h.apply_snapshot(None,false,false);previous=None;last_vps=0;}
                let Ok(mut s)=shared.0.lock()else{break;};
                if s.stopped{break;}
                if revision!=s.revision{
                    // Discard the obsolete ACK even if the next snapshot
                    // happens to have the same generation.
                    h.apply_snapshot(None,false,false);
                    continue;
                }
                s.proof=proof;
                if shared.1.wait_timeout(s,Duration::from_secs(1)).is_err(){break;}
            }
        })?;
        Ok(Self{mailbox,thread:Some(handle)})
    }
    pub(crate) fn publish(&self,session:Arc<AuthenticatedSession>,snapshot:Option<Snapshot>,role:Role,local:Local){
        let next=LaneInput{session,snapshot,role,local};
        let Ok(mut s)=self.mailbox.0.lock()else{return;};
        if s.stopped||s.input.as_ref().is_some_and(|i|i.same(&next)){return;}
        s.input=Some(next);s.revision=s.revision.wrapping_add(1);s.proof=None;
        self.mailbox.1.notify_one();
    }
    #[cfg(test)]
    pub(crate) fn has_input(&self)->bool{self.mailbox.0.lock().is_ok_and(|s|s.input.is_some())}
    pub fn clear(&self){
        let Ok(mut s)=self.mailbox.0.lock()else{return;};
        if s.input.is_none(){return;}
        s.input=None;s.revision=s.revision.wrapping_add(1);s.proof=None;
        self.mailbox.1.notify_one();
    }
    pub fn proof(&self,instance:&str,generation:&str,now:i64)->Option<AckProof>{
        let s=self.mailbox.0.lock().ok()?;
        let i=s.input.as_ref()?;
        if s.stopped||i.role!=Role::Primary||!i.allowed(now){return None;}
        s.proof.as_ref().filter(|p|p.matches(instance,generation,now)).cloned()
    }
    pub fn stop(&mut self)->std::thread::Result<()>{
        {
            // Poison recovery is only for revocation and shutdown, never proof.
            let mut s=self.mailbox.0.lock().unwrap_or_else(|e|e.into_inner());
            s.stopped=true;s.input=None;s.proof=None;
            self.mailbox.1.notify_one();
        }
        self.thread.take().map_or(Ok(()),|h|h.join())
    }
}
impl Drop for LeaseLane{fn drop(&mut self){let _=self.stop();}}

#[cfg(test)]
mod lane_tests{
    use super::*;
    #[test]
    fn poisoned_mailbox_never_supplies_lease_proof_and_can_stop(){
        let mailbox:Mailbox=Arc::new((Mutex::new(LaneState::default()),Condvar::new()));
        let other=mailbox.clone();
        let _=std::thread::spawn(move||{let _guard=other.0.lock().expect("synthetic mailbox");panic!("synthetic poison");}).join();
        let mut lane=LeaseLane{mailbox,thread:None};
        assert!(!lane.has_input());
        assert!(lane.proof("self","g",1000).is_none());
        lane.clear();
        assert!(lane.stop().is_ok());
    }
    use crate::firestore_session::{Request,Response};
    use std::sync::mpsc::{self,Sender,Receiver};
    struct Blocking{sent:Sender<()>,resume:Receiver<()>}
    impl Transport for Blocking{
        fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
            assert_eq!(r.method,"PATCH");assert!(r.url.contains("/lease_g?"));
            self.sent.send(()).unwrap();
            self.resume.recv_timeout(Duration::from_secs(5)).unwrap();
            Ok(Response{status:200,body:vec![]})
        }
    }
    fn session()->Arc<AuthenticatedSession>{Arc::new(AuthenticatedSession{
        id_token:"synthetic".into(),refresh_token:"synthetic".into(),firebase_uid:"u".into(),app_user_id:"u".into(),
        login_name:"u".into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:100_000_000
    })}
    fn local()->Local{Local{now:1_000,wms_ready:true,owned_browser:true,urgent_wms_failure:false,safe_handoff:true}}
    fn snapshot()->Snapshot{Snapshot{primary:"self".into(),generation:"g".into(),relay_override_until_ms:100_000_000,..Snapshot::default()}}
    #[test]
    fn role_change_is_not_blocked_by_lease_io_and_old_ack_is_discarded(){
        let (sent,observe)=mpsc::channel();let (resume,wait)=mpsc::channel();
        let now=8*3600*1000; // 15:00 local, normal relay window
        let mut lane=LeaseLane::start_clock(Blocking{sent,resume:wait},"self".into(),195,move||now).unwrap();
        let s=session();
        lane.publish(s.clone(),Some(snapshot()),Role::Primary,local());
        observe.recv_timeout(Duration::from_secs(5)).unwrap();
        lane.publish(s,Some(Snapshot{primary:"other".into(),..snapshot()}),Role::NextA,local());
        assert!(lane.proof("self","g",now).is_none());
        resume.send(()).unwrap();
        lane.stop().unwrap();
        assert!(lane.proof("self","g",now).is_none());
    }
}
