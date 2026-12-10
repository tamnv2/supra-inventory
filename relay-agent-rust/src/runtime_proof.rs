//! Active session refresh and SKU PRIMARY-proof orchestration.
//! Matches v195's on-demand two-minute refresh and twenty-second SKU
//! lease proof cache. One serialized owner must call these methods;
//! the live HA coordinator must implement PrimaryLease, not a UI flag.
use crate::{auth::{self,AuthenticatedSession},sku_publish::Error,sku_worker::SessionProof};

const REFRESH_MARGIN_MS:i64=120_000;
const SKU_PROOF_MS:i64=20_000;

pub trait PrimaryLease{
    /// True only for HA-allowed, browser-ready local PRIMARY owning generation.
    fn eligible(&self,generation:&str)->bool;
    /// Must refresh the existing generation lease and return only after ACK.
    /// Global 3s lease coalescing and bounded retry belong to the HA coordinator.
    fn renew(&mut self,session:&AuthenticatedSession,generation:&str)->Result<(),Error>;
}
pub trait Persistence{
    /// Persist refresh token to the isolated v2 DPAPI session store.
    fn save(&mut self,session:&AuthenticatedSession)->Result<(),Error>;
}

#[derive(Default)]
pub struct SkuLeaseProof{generation:String,at_ms:i64}
impl SkuLeaseProof{
    pub fn invalidate(&mut self){self.generation.clear();self.at_ms=0;}
    fn fresh(&self,generation:&str,now:i64)->bool{
        self.generation==generation&&self.at_ms>0&&
            (0..SKU_PROOF_MS).contains(&now.saturating_sub(self.at_ms))
    }
}
pub struct RuntimeProof<'a,A,H,P,C>{
    pub session:&'a mut AuthenticatedSession,
    pub auth:&'a mut A,
    pub ha:&'a mut H,
    pub persistence:&'a mut P,
    pub now_ms:C,
    pub cache:&'a mut SkuLeaseProof,
}
impl<A:auth::Transport,H:PrimaryLease,P:Persistence,C:FnMut()->i64> RuntimeProof<'_,A,H,P,C>{
    fn refresh_if_needed(&mut self)->Result<(),Error>{
        let now=(self.now_ms)();
        if self.session.expires_at_ms>now.saturating_add(REFRESH_MARGIN_MS){return Ok(());}
        let next=auth::refresh(self.auth,&self.session.login_name,&self.session.refresh_token,now)
            .map_err(|_|Error::WorkerTransport)?;
        // A refresh must not switch Firebase or business identity underneath
        // a previously claimed Agent instance. Do not retry or use old token.
        if next.firebase_uid!=self.session.firebase_uid||next.app_user_id!=self.session.app_user_id||
            next.role!=self.session.role||next.base_role!=self.session.base_role||
            next.expires_at_ms<=now{
            self.cache.invalidate();return Err(Error::WorkerRejected);
        }
        self.persistence.save(&next)?;
        *self.session=next;
        Ok(())
    }
}
impl<A:auth::Transport,H:PrimaryLease,P:Persistence,C:FnMut()->i64> SessionProof for RuntimeProof<'_,A,H,P,C>{
    fn prepare(&mut self,generation:Option<&str>)->Result<String,Error>{
        if let Some(g)=generation{
            if g.trim().is_empty()||!self.ha.eligible(g){
                self.cache.invalidate();return Err(Error::WorkerRejected);
            }
        }
        self.refresh_if_needed()?;
        if let Some(g)=generation{
            if !self.ha.eligible(g){self.cache.invalidate();return Err(Error::WorkerRejected);}
            let now=(self.now_ms)();
            if !self.cache.fresh(g,now){
                self.cache.invalidate();
                self.ha.renew(self.session,g)?;
                if !self.ha.eligible(g){return Err(Error::WorkerRejected);}
                self.cache.generation=g.into();self.cache.at_ms=(self.now_ms)();
            }
        }
        Ok(self.session.id_token.clone())
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    use serde_json::Value;
    struct Auth{calls:usize}
    impl auth::Transport for Auth{
        fn post(&mut self,e:auth::Endpoint,_:&Value,_:Option<&str>)->Result<auth::Response,auth::Error>{
            assert_eq!(e,auth::Endpoint::Refresh);self.calls+=1;
            Err(auth::Error::Network)
        }
    }
    struct Ha{generation:String,renewals:usize,lose_on_renew:bool}
    impl PrimaryLease for Ha{
        fn eligible(&self,g:&str)->bool{self.generation==g}
        fn renew(&mut self,_:&AuthenticatedSession,_:&str)->Result<(),Error>{
            self.renewals+=1;if self.lose_on_renew{self.generation.clear();}Ok(())
        }
    }
    struct Persist;
    impl Persistence for Persist{
        fn save(&mut self,_:&AuthenticatedSession)->Result<(),Error>{panic!("no refresh success")}
    }
    fn session()->AuthenticatedSession{
        AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"synthetic".into(),
            firebase_uid:"uid".into(),app_user_id:"user".into(),login_name:"user".into(),
            role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:1_000_000}
    }
    #[test]fn generation_scoped_cache_and_expiry(){
        let(mut s,mut a,mut h,mut p,mut cache)=(session(),Auth{calls:0},Ha{generation:"g".into(),renewals:0,lose_on_renew:false},Persist,SkuLeaseProof::default());
        let now=std::cell::Cell::new(1000);
        let mut r=RuntimeProof{session:&mut s,auth:&mut a,ha:&mut h,persistence:&mut p,now_ms:||now.get(),cache:&mut cache};
        assert!(r.prepare(Some("g")).is_ok());
        now.set(20_999);assert!(r.prepare(Some("g")).is_ok());assert_eq!(r.ha.renewals,1);
        now.set(21_000);assert!(r.prepare(Some("g")).is_ok());assert_eq!(r.ha.renewals,2);
        r.ha.generation="new".into();assert!(r.prepare(Some("new")).is_ok());assert_eq!(r.ha.renewals,3);
        assert_eq!(r.auth.calls,0);
    }
    #[test]fn lost_primary_never_releases_token(){
        let(mut s,mut a,mut h,mut p,mut cache)=(session(),Auth{calls:0},Ha{generation:"g".into(),renewals:0,lose_on_renew:true},Persist,SkuLeaseProof::default());
        let mut r=RuntimeProof{session:&mut s,auth:&mut a,ha:&mut h,persistence:&mut p,now_ms:||1000,cache:&mut cache};
        assert_eq!(r.prepare(Some("g")),Err(Error::WorkerRejected));
        assert_eq!(r.ha.renewals,1);assert!(!r.cache.fresh("g",1000));
        assert_eq!(r.prepare(Some("g")),Err(Error::WorkerRejected));assert_eq!(r.ha.renewals,1);
    }
    #[test]fn failed_refresh_never_returns_old_token_or_renews(){
        let(mut s,mut a,mut h,mut p,mut cache)=(session(),Auth{calls:0},Ha{generation:"g".into(),renewals:0,lose_on_renew:false},Persist,SkuLeaseProof::default());
        s.expires_at_ms=121_000;
        let mut r=RuntimeProof{session:&mut s,auth:&mut a,ha:&mut h,persistence:&mut p,now_ms:||1000,cache:&mut cache};
        assert_eq!(r.prepare(Some("g")),Err(Error::WorkerTransport));
        assert_eq!(r.auth.calls,1);assert_eq!(r.ha.renewals,0);
        assert_eq!(r.prepare(None),Err(Error::WorkerTransport));assert_eq!(r.auth.calls,2);
    }
    #[test]fn read_does_not_renew_lease_and_wrong_generation_denied_before_refresh(){
        let(mut s,mut a,mut h,mut p,mut cache)=(session(),Auth{calls:0},Ha{generation:"g".into(),renewals:0,lose_on_renew:false},Persist,SkuLeaseProof::default());
        let mut r=RuntimeProof{session:&mut s,auth:&mut a,ha:&mut h,persistence:&mut p,now_ms:||1000,cache:&mut cache};
        assert!(r.prepare(None).is_ok());assert_eq!(r.ha.renewals,0);
        r.session.expires_at_ms=1000;
        assert_eq!(r.prepare(Some("wrong")),Err(Error::WorkerRejected));assert_eq!(r.auth.calls,0);
    }
}
