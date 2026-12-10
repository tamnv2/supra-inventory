//! Exact v195 D173-E278 incident policy, called by the existing UI/business
//! cycle. This state has no clock, thread, network or provider authority.
use crate::confirm_pipeline::Web;
use crate::{browser_dom::BulkResult,confirm_search::Search};
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Reason{SessionExpired,Unavailable}
impl Reason{pub fn wire(self)->&'static str{match self{Self::SessionExpired=>"SESSION_EXPIRED",Self::Unavailable=>"WEB_CONFIRM_UNAVAILABLE"}}}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Kind{Failed(Reason),Recovered}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Report{pub id:String,pub kind:Kind,pub healthy_for_ms:i64,serial:u64}
#[derive(Default)]
pub struct Health{
    last_nonempty:i64,last_empty:i64,strikes:u8,degraded:bool,login_first:i64,
    confirmed_since:i64,reported:bool,attempts:u8,last_alert:i64,last_rearm:i64,
    rearmed:bool,id:String,serial:u64,
}
fn due(now:i64,last:i64,interval:i64)->bool{now>0&&(last==0||now<last||now.saturating_sub(last)>=interval)}
fn age(now:i64,then:i64)->Option<i64>{(then>0&&now>=then).then(||now-then)}
pub fn valid_id(s:&str)->bool{s.len()==32&&s.bytes().all(|b|b.is_ascii_digit()||matches!(b,b'a'..=b'f'))}
impl Health{
    pub fn degraded(&self)->bool{self.degraded}
    pub fn recent_populated(&self,now:i64)->bool{age(now,self.last_nonempty).is_some_and(|n|n<=7_200_000)}
    fn restore(&mut self){self.degraded=false;self.strikes=0;self.last_empty=0;}
    fn invalidate_healthy(&mut self){
        if self.confirmed_since!=0{self.serial=self.serial.wrapping_add(1);}
        self.confirmed_since=0;
    }
    /// Only an actual protected browser DOM sample qualifies; unknown/
    /// operator-unlocked or intentionally blocked routing is not a login error.
    pub fn observe_view(&mut self,now:i64,view:Option<(bool,bool,bool)>){
        let Some((ready,login,populated))=view else{self.login_first=0;self.invalidate_healthy();return;};
        if ready&&populated{self.last_nonempty=now;self.restore();}
        if login{
            if self.login_first==0||now<self.login_first{self.login_first=now;}
            self.invalidate_healthy();
            if age(now,self.login_first).is_some_and(|n|n>=5000){self.rearmed=false;}
        }else{
            self.login_first=0;
            if !ready{self.invalidate_healthy();}
        }
    }
    /// Called only after the real pending-Confirm Search UI operation.
    pub fn observe_search(&mut self,now:i64,clicked:bool,codes:usize){
        if codes>0{self.last_nonempty=now;self.restore();return;}
        if !clicked||!self.recent_populated(now){return;}
        if age(now,self.last_empty).is_none_or(|n|n>60_000){self.strikes=0;}
        self.last_empty=now;self.strikes=self.strikes.saturating_add(1);self.invalidate_healthy();self.rearmed=false;
        if self.strikes>=2{self.degraded=true;}
    }
    pub fn confirmed(&mut self,now:i64){self.restore();if self.confirmed_since==0{self.confirmed_since=now;}}
    fn reason(&self,now:i64)->Option<Reason>{
        if age(now,self.login_first).is_some_and(|n|n>=5000){Some(Reason::SessionExpired)}
        else if self.degraded{Some(Reason::Unavailable)}else{None}
    }
    /// The caller must already own the current ingress lease. Attempt clocks
    /// are set before dispatch; no background retry and no duplicate in-flight task.
    pub fn begin(&mut self,now:i64,ready:bool,new_id:impl FnOnce()->Option<String>)->Option<Report>{
        let (kind,healthy)=if let Some(reason)=self.reason(now){
            if self.reported||self.attempts>=3||!due(now,self.last_alert,60_000){return None;}
            (Kind::Failed(reason),0)
        }else{
            let healthy=age(now,self.confirmed_since)?;
            if !ready||self.rearmed||healthy<300_000||!due(now,self.last_rearm,60_000){return None;}
            (Kind::Recovered,healthy)
        };
        if self.id.is_empty(){self.id=new_id().filter(|s|valid_id(s))?;}
        match kind{Kind::Failed(_)=>{self.attempts+=1;self.last_alert=now;self.confirmed_since=0;},Kind::Recovered=>self.last_rearm=now}
        Some(Report{id:self.id.clone(),kind,healthy_for_ms:healthy,serial:self.serial})
    }
    pub fn complete(&mut self,r:&Report,accepted:bool){
        if !accepted||self.id!=r.id{return;}
        match r.kind{
            Kind::Failed(_)=>self.reported=true,
            Kind::Recovered if r.serial==self.serial=>{
                self.rearmed=true;self.reported=false;self.id.clear();self.attempts=0;self.last_alert=0;
            },
            _=>{}
        }
    }
}
/// Observe the exact Search result of the live Confirm pipeline, not another
/// CDP query. The real browser, final-click fence and readback stay unchanged.
pub struct ObservedWeb<'a>{pub inner:&'a mut dyn Web,pub health:&'a mut Health,pub now:fn()->i64}
impl Web for ObservedWeb<'_>{
    fn search(&mut self,terms:&[String])->Result<Search,()>{
        let s=self.inner.search(terms)?;
        self.health.observe_search((self.now)(),s.clicked,s.all_codes);Ok(s)
    }
    fn confirm(&mut self,codes:&[String],wait:u64,recover:bool,token:&mut dyn FnMut()->String,fence:&mut dyn FnMut()->bool)->BulkResult{
        let result=self.inner.confirm(codes,wait,recover,token,fence);
        if result.result=="CONFIRMED"&&result.evidence==crate::browser_dom::ClickEvidence::FinalClicked{self.health.confirmed((self.now)());}
        result
    }
    fn readback(&mut self,code:&str,suffix:&str)->bool{self.inner.readback(code,suffix)}
}
#[cfg(test)]
mod tests{
    use super::*;
    fn id()->Option<String>{Some("0123456789abcdef0123456789abcdef".into())}
    #[test]fn empty_startup_and_no_search_never_trigger_incident(){
        let mut h=Health::default();
        h.observe_view(100,Some((true,false,false)));
        h.observe_search(101,true,0);h.observe_search(102,true,0);
        assert!(!h.degraded());assert!(h.begin(103,true,id).is_none());
        h.observe_view(200,Some((true,false,true)));
        h.observe_search(201,false,0);h.observe_search(202,false,0);
        assert!(!h.degraded());
        h.observe_search(203,true,0);h.observe_search(60_204,true,0);assert!(!h.degraded());
        h.observe_search(60_205,true,0);assert!(h.degraded());
        let a=h.begin(60_206,false,id).unwrap();assert_eq!(a.kind,Kind::Failed(Reason::Unavailable));
        h.complete(&a,true);assert!(h.begin(120_206,false,id).is_none());
        h.observe_view(120_207,Some((true,false,true)));assert!(!h.degraded());
    }
    #[test]fn login_grace_bounded_retry_and_rearm(){
        let mut h=Health::default();
        h.observe_view(100,Some((false,true,false)));
        assert!(h.begin(5099,false,id).is_none());
        let a=h.begin(5100,false,id).unwrap();assert_eq!(a.kind,Kind::Failed(Reason::SessionExpired));
        h.complete(&a,false);assert!(h.begin(65099,false,id).is_none());
        let b=h.begin(65100,false,id).unwrap();assert_eq!(a.id,b.id);
        h.complete(&b,false);
        let c=h.begin(125100,false,id).unwrap();h.complete(&c,false);
        assert!(h.begin(185100,false,id).is_none());
        h.observe_view(200000,Some((true,false,true)));h.confirmed(200000);
        assert!(h.begin(499999,true,id).is_none());
        let r=h.begin(500000,true,id).unwrap();assert_eq!(r.kind,Kind::Recovered);assert_eq!(r.healthy_for_ms,300000);
        h.complete(&r,true);assert!(h.begin(600000,true,id).is_none());
        h.observe_search(600001,true,0);h.observe_search(600002,true,0);
        assert!(h.begin(600003,false,id).is_some());
    }
    #[test]fn stale_recovery_receipt_does_not_erase_new_failure(){
        let mut h=Health::default();h.observe_view(100,Some((true,false,true)));h.confirmed(100);
        let r=h.begin(300100,true,id).unwrap();h.observe_search(300101,true,0);h.observe_search(300102,true,0);
        h.complete(&r,true);assert!(h.degraded());assert!(h.begin(300103,false,id).is_some());
    }
}
