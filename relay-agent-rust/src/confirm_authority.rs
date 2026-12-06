//! Bind the serialized Confirm queue to the actual shared Agent session and
//! generation-scoped HA lease. No UI Boolean can grant business authority.
use crate::{auth::AuthenticatedSession,confirm_queue::{Authority,Owner},firestore_session::Transport,
    ha_lease::AckProof,ha_runtime::{Coordinator,Local},ha_wire::Role,session_gate::Store,session_lifecycle};

pub struct Bound<'a,S,T,L,A>{
    session:&'a AuthenticatedSession,instance:&'a str,store:&'a mut S,
    roles:&'a mut T,coordinator:&'a mut Coordinator,local:L,ack:A,
}
impl<'a,S:Store,T:Transport,L:Fn()->Local,A:Fn()->Option<AckProof>> Bound<'a,S,T,L,A>{
    pub fn new(session:&'a AuthenticatedSession,instance:&'a str,store:&'a mut S,roles:&'a mut T,
        coordinator:&'a mut Coordinator,local:L,ack:A)->Self{
        Self{session,instance,store,roles,coordinator,local,ack}
    }
    fn candidate(&self,l:Local,ack:Option<&AckProof>)->Option<Owner>{
        let snap=self.coordinator.snapshot()?;
        if self.instance.is_empty()||self.session.firebase_uid.is_empty()||self.session.app_user_id.is_empty()||
            self.session.expires_at_ms<=l.now||l.now<=0||!self.coordinator.coordination_healthy()||
            self.coordinator.role()!=Role::Primary||snap.primary!=self.instance||!l.relay(Some(snap))||
            !ack.is_some_and(|a|a.matches(self.instance,&snap.generation,l.now)){return None;}
        Some(Owner{firebase_uid:self.session.firebase_uid.clone(),app_user:self.session.app_user_id.clone(),
            generation:snap.generation.clone(),instance:self.instance.into()})
    }
    fn verify(&mut self,mutation:bool)->bool{
        let l=(self.local)();let a=(self.ack)();
        let Some(owner)=self.candidate(l,a.as_ref())else{return false;};
        if mutation&&(!l.wms_ready||!l.owned_browser){return false;}
        if session_lifecycle::require_current(self.store,self.session,self.instance).is_err(){
            self.coordinator.mark_failure();return false;
        }
        let l=(self.local)();let a=(self.ack)();
        if self.candidate(l,a.as_ref()).as_ref()!=Some(&owner)||mutation&&(!l.wms_ready||!l.owned_browser){
            return false;
        }
        let result=if mutation{self.coordinator.verify_confirm(self.roles,self.session,l,a.as_ref())}
            else{self.coordinator.verify_ingress(self.roles,self.session,l,a.as_ref())};
        // A slow authority GET cannot extend a lease, session or local WMS
        // readiness window. Sample them again before giving the caller proof.
        let after=(self.local)();let ack=(self.ack)();
        matches!(result,Ok(true))&&self.candidate(after,ack.as_ref()).as_ref()==Some(&owner)&&
            (!mutation||after.wms_ready&&after.owned_browser)
    }
}
impl<S:Store,T:Transport,L:Fn()->Local,A:Fn()->Option<AckProof>> Authority for Bound<'_,S,T,L,A>{
    fn owner(&self)->Option<Owner>{let ack=(self.ack)();self.candidate((self.local)(),ack.as_ref())}
    fn verify_ingress(&mut self)->bool{self.verify(false)}
    fn verify_mutation(&mut self)->bool{self.verify(true)}
    fn may_recover(&self,created:i64)->bool{
        let l=(self.local)();let a=(self.ack)();
        self.candidate(l,a.as_ref()).is_some()&&l.owned_browser&&self.coordinator.may_recover(created,l,a.as_ref())
    }
}
#[cfg(test)]
mod tests{
    use super::*;use crate::{firestore_session::{Request,Response,Error},session_gate::{Session,Record,Precondition}};
    use std::cell::Cell;use serde_json::json;
    fn time()->i64{crate::ha_wire::utc_ms("2026-12-07T02:00:00Z").unwrap()}
    fn session()->AuthenticatedSession{AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"synthetic".into(),firebase_uid:"uid".into(),
        app_user_id:"user".into(),login_name:"ordinary".into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:i64::MAX}}
    fn local(now:i64,ready:bool)->Local{Local{now,wms_ready:ready,owned_browser:ready,urgent_wms_failure:false,safe_handoff:false}}
    struct Wire<'a>{primary:&'a str,gen:&'a str,reads:usize,clock:Option<&'a Cell<i64>>}
    impl Transport for Wire<'_>{
        fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
            assert_eq!(r.method,"GET");assert!(r.url.ends_with("/roles"));self.reads+=1;
            if let Some(c)=self.clock{c.set(c.get()+15_000);}
            Ok(Response{status:200,body:serde_json::to_vec(&json!({"updateTime":"2026-12-07T02:00:00Z","fields":{
                "primary_agent_instance_id":{"stringValue":self.primary},"generation":{"stringValue":self.gen}}})).unwrap()})
        }
    }
    struct Gate{instance:String,reads:usize}
    impl Store for Gate{
        type Error=();
        fn read(&mut self,_:&Session<'_>)->Result<Option<Record>,()>{self.reads+=1;Ok(Some(Record{agent_instance_id:self.instance.clone(),update_time:"rev".into()}))}
        fn claim_cas(&mut self,_:&Session<'_>,_:&str,_:&str,_:i64,_:Precondition<'_>)->Result<bool,()>{panic!("no claim")}
        fn release_cas(&mut self,_:&Session<'_>,_:&str)->Result<(),()>{panic!("no release")}
    }
    fn coordinator(s:&AuthenticatedSession)->Coordinator{
        let mut c=Coordinator::new("rust".into()).unwrap();
        c.refresh_role(&mut Wire{primary:"rust",gen:"g",reads:0,clock:None},s,||local(time(),true),||"unused".into()).unwrap();
        c
    }
    #[test]fn replaced_session_blocks_before_role_or_wms(){
        let s=session();let mut c=coordinator(&s);let mut gate=Gate{instance:"legacy".into(),reads:0};
        let mut roles=Wire{primary:"rust",gen:"g",reads:0,clock:None};
        let mut b=Bound::new(&s,"rust",&mut gate,&mut roles,&mut c,||local(time(),true),||Some(AckProof::fixture("rust","g",time())));
        assert!(!b.verify_mutation());assert!(b.owner().is_none());assert_eq!(gate.reads,1);assert_eq!(roles.reads,0);
    }
    #[test]fn fresh_session_lease_and_roles_required_for_mutation(){
        let s=session();let mut c=coordinator(&s);let mut gate=Gate{instance:"rust".into(),reads:0};
        let mut roles=Wire{primary:"rust",gen:"g",reads:0,clock:None};
        let ready=Cell::new(false);let mut b=Bound::new(&s,"rust",&mut gate,&mut roles,&mut c,||local(time(),ready.get()),||Some(AckProof::fixture("rust","g",time())));
        assert!(b.verify_ingress());assert!(!b.verify_mutation());
        ready.set(true);assert!(b.verify_mutation());assert_eq!(gate.reads,2);assert_eq!(roles.reads,2);
    }
    #[test]fn expired_lease_after_slow_authority_read_denies(){
        let s=session();let mut c=coordinator(&s);let mut gate=Gate{instance:"rust".into(),reads:0};
        let clock=Cell::new(time());let mut roles=Wire{primary:"rust",gen:"g",reads:0,clock:Some(&clock)};
        let mut b=Bound::new(&s,"rust",&mut gate,&mut roles,&mut c,||local(clock.get(),true),||Some(AckProof::fixture("rust","g",time())));
        assert!(!b.verify_mutation());assert!(b.owner().is_none());assert_eq!(roles.reads,1);
    }
    #[test]fn changed_generation_denies_even_if_local_ack_is_fresh(){
        let s=session();let mut c=coordinator(&s);let mut gate=Gate{instance:"rust".into(),reads:0};
        let mut roles=Wire{primary:"legacy",gen:"next",reads:0,clock:None};
        let mut b=Bound::new(&s,"rust",&mut gate,&mut roles,&mut c,||local(time(),true),||Some(AckProof::fixture("rust","g",time())));
        assert!(!b.verify_mutation());assert_eq!(roles.reads,1);
    }
}
