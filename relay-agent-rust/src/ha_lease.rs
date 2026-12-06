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
        if self.last_ack_ms>0&&(0..3000).contains(&now.saturating_sub(self.last_ack_ms)){return Ok(());}
        let snapshot=self.snapshot.as_ref().ok_or(Error::InvalidDocument)?;
        for attempt in 0..2{
            let time=(self.clock)();
            let lease=Lease{instance:&self.instance,generation,heartbeat_at_ms:time,wms_ready:self.wms_ready,
                schedule_key:&snapshot.schedule_key,schedule_decision:&snapshot.schedule_decision,
                boundary_ms:snapshot.decision_boundary_ms,override_until_ms:snapshot.relay_override_until_ms};
            match ha_wire::write_lease(&mut self.transport,&session.gate_session(),&lease){
                Ok(())=>{self.last_ack_ms=(self.clock)();return Ok(());}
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
    #[test]fn failed_lease_does_not_publish_ack(){
        let mut h=Heartbeat::new(Wire{calls:0,failures:9},||1000,|_|{},"self".into());
        h.apply_snapshot(Some(snapshot()),true,true);
        assert!(h.renew(&session(),"g").is_err());assert_eq!(h.transport.calls,2);assert_eq!(h.ack_ms(),0);
        h.apply_snapshot(Some(snapshot()),true,false);assert!(!h.eligible("g"));
    }
}
