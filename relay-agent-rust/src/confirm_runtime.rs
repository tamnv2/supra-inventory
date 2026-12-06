//! v195 ProcessOnce composition: listener first, one independent REST
//! watchdog, shared rate limiter, generation-fenced WMS and durable ACK.
//! Only the authenticated business owner may invoke this runtime.
use crate::{auth::AuthenticatedSession,confirm_pipeline::{Readiness,SharedRate,Web},
    confirm_queue::{Authority,Owner,Queue,Stats,RestResult},confirm_wire::{self,AckContext,Pending,Outcome},
    firestore_session::{Transport,Error},rate_wire::Limiter};
use std::{sync::Arc,thread::{self,JoinHandle}};
use serde_json::Value;

#[derive(Clone,Copy)]
pub struct PollState{pub listener_connected:bool,pub active_pda:bool,pub resilience:bool}
struct Watchdog{owner:Owner,task:JoinHandle<Result<Vec<Pending>,Error>>}
#[derive(Default)]
pub struct ConfirmRuntime{
    queue:Queue,limiter:Limiter,owner:Option<Owner>,watchdog:Option<Watchdog>,
}
pub struct CycleResult{pub stats:Stats,pub rest_error:Option<Error>}
impl ConfirmRuntime{
    fn start_rest<T:Transport+Send+'static>(&mut self,s:Arc<AuthenticatedSession>,owner:Owner,now:i64,
        state:PollState,reserve:impl FnMut()->bool,mut transport:T){
        if self.watchdog.is_some()||!self.queue.cadence.begin_rest(owner.clone(),now,
            state.listener_connected,state.active_pda,state.resilience,reserve){return;}
        let task=thread::spawn(move||confirm_wire::read_pending(&mut transport,&s,now));
        self.watchdog=Some(Watchdog{owner,task});
    }
    fn completed(&mut self,current:Option<&Owner>,now:i64)->Result<Option<RestResult>,Error>{
        if !self.watchdog.as_ref().is_some_and(|w|w.task.is_finished()){return Ok(None);}
        let w=self.watchdog.take().ok_or(Error::InvalidDocument)?;
        let docs=w.task.join().unwrap_or(Err(Error::Transport));
        self.queue.cadence.complete(&w.owner,current,now,docs)
    }
    /// Native callers provide their existing authority and real CDP browser.
    /// A blocked REST read never delays a listener delivery. Late results
    /// from a lost account/generation are discarded; only this thread ACKs.
    pub fn cycle<T:Transport+Send+'static>(&mut self,s:Arc<AuthenticatedSession>,c:&AckContext<'_>,
        authority:&mut impl Authority,ack_wire:&mut impl Transport,rate_wire:&mut impl Transport,
        rest_wire:T,web:&mut impl Web,ready:Readiness,state:PollState,listener:Vec<Pending>,
        mut clock:impl FnMut()->i64,token:impl FnMut()->String,sleep:impl FnMut(u64),
        reserve:impl FnMut()->bool,presence:impl FnMut(&Value)->Option<i64>,
        durable:impl FnMut(&Pending,&Outcome))->CycleResult{
        let current=authority.owner().filter(|o|o.valid_for(&s,c));
        if self.owner!=current{self.limiter.invalidate_all();self.owner=current.clone();}
        if let Some(owner)=current.clone(){self.start_rest(s.clone(),owner,clock(),state,reserve,rest_wire);}
        // Take only an already-completed result; Queue processes listener
        // before REST. A query that completes during WMS work waits a cycle.
        let (rest,rest_error)=match self.completed(current.as_ref(),clock()){
            Ok(r)=>(r,None),Err(e)=>(None,Some(e))};
        let mut rates=SharedRate{limiter:&mut self.limiter,transport:rate_wire,session:&s};
        let stats=self.queue.cycle(ack_wire,&s,c,authority,&mut rates,web,ready,listener,rest,
            clock,token,sleep,presence,durable);
        CycleResult{stats,rest_error}
    }
    /// Caller stops ingress before shutdown. Join the one bounded read
    /// before releasing the session; it cannot mutate or ACK.
    pub fn stop(&mut self){
        if let Some(w)=self.watchdog.take(){
            let _=w.task.join();
            let _=self.queue.cadence.complete(&w.owner,None,0,Err(Error::Transport));
        }
        self.owner=None;self.limiter.invalidate_all();
    }
}
impl Drop for ConfirmRuntime{fn drop(&mut self){self.stop();}}

#[cfg(test)]
mod tests{
    use super::*;
    use crate::{firestore_session::{Request,Response},confirm_search::{Row,Search},
        browser_dom::{BulkResult,ClickEvidence}};
    use std::sync::mpsc::{self,Receiver,Sender};
    use std::time::Duration;
    use serde_json::json;
    fn now()->i64{crate::ha_wire::utc_ms("2026-12-07T02:00:01Z").unwrap()}
    fn session()->Arc<AuthenticatedSession>{Arc::new(AuthenticatedSession{id_token:"synthetic".into(),
        refresh_token:"synthetic".into(),firebase_uid:"u".into(),app_user_id:"app".into(),
        login_name:"agent".into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:i64::MAX})}
    fn owner()->Owner{Owner{firebase_uid:"u".into(),app_user:"app".into(),generation:"g".into(),instance:"rust".into()}}
    fn docs()->Vec<u8>{serde_json::to_vec(&json!([{"document":{
        "name":"projects/supra-inventory-beta/databases/(default)/documents/relay_poc_jobs/job-a",
        "updateTime":"2026-12-07T02:00:00Z","fields":{"status":{"stringValue":"PENDING"},
        "request_id":{"stringValue":"job-a"},"source":{"stringValue":"ANDROID_CONFIRM_V1"},
        "created_at":{"timestampValue":"2026-12-07T02:00:00Z"},
        "suffix":{"stringValue":"12345"},"picker_uid":{"stringValue":"picker"},
        "picker_user_id":{"stringValue":"user"}}}}])).unwrap()}
    struct Auth(Option<Owner>);
    impl Authority for Auth{
        fn owner(&self)->Option<Owner>{self.0.clone()}
        fn verify_ingress(&mut self)->bool{self.0.is_some()}
        fn verify_mutation(&mut self)->bool{self.0.is_some()}
        fn may_recover(&self,_:i64)->bool{false}
    }
    struct Wire{status:u16,calls:usize}
    impl Transport for Wire{fn send(&mut self,_:Request<'_>)->Result<Response,Error>{
        self.calls+=1;Ok(Response{status:self.status,body:vec![]})}}
    struct Slow{started:Sender<()>,release:Receiver<()>}
    impl Transport for Slow{fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
        assert!(r.url.ends_with(":runQuery"));self.started.send(()).unwrap();
        self.release.recv_timeout(Duration::from_secs(5)).map_err(|_|Error::Transport)?;
        Ok(Response{status:200,body:docs()})
    }}
    #[derive(Default)]struct Browser{clicks:usize}
    impl Web for Browser{
        fn search(&mut self,_:&[String])->Result<Search,()>{
            Ok(Search{rows:[("12345".into(),Row{candidates:vec!["PL12345".into()],
                selectable:vec!["PL12345".into()],confirmed:vec![]})].into(),all_codes:1,
                fingerprint:"synthetic".into(),clicked:false,reloaded:false})}
        fn confirm(&mut self,_:&[String],_:u64,_:bool,_:&mut dyn FnMut()->String,f:&mut dyn FnMut()->bool)->BulkResult{
            assert!(f());self.clicks+=1;BulkResult{result:"CONFIRMED",evidence:ClickEvidence::FinalClicked,
                recovery_reloaded:false,should_ack:true}}
        fn readback(&mut self,_:&str,_:&str)->bool{panic!("unexpected readback")}
    }
    fn ready()->Readiness{Readiness{ready:true,login_required:false,ready_standby:false,
        recent_populated_view:false,degraded:false}}
    fn poll()->PollState{PollState{listener_connected:true,active_pda:true,resilience:false}}
    #[test]fn listener_confirms_while_rest_is_blocked_and_duplicate_never_reclicks(){
        let mut runtime=ConfirmRuntime::default();let mut auth=Auth(Some(owner()));let s=session();
        let c=AckContext{instance:"rust",machine:"pc",network:"OFFICE"};
        let mut ack=Wire{status:200,calls:0};let mut rate=Wire{status:404,calls:0};let mut web=Browser::default();
        let (started,observed)=mpsc::channel();let (release,wait)=mpsc::channel();
        let first=runtime.cycle(s.clone(),&c,&mut auth,&mut ack,&mut rate,Slow{started,release:wait},
            &mut web,ready(),poll(),confirm_wire::decode_query(&docs()).unwrap(),now,
            ||"test".into(),|_|{},||false,|_|None,|_,_|{});
        assert_eq!(first.stats.acked,1);assert_eq!(web.clicks,1);
        observed.recv_timeout(Duration::from_secs(2)).unwrap();
        release.send(()).unwrap();
        // Explicitly finish the synthetic network task, not a timing sleep.
        let w=runtime.watchdog.take().unwrap();
        let result=w.task.join().unwrap();
        let rest=runtime.queue.cadence.complete(&w.owner,auth.0.as_ref(),now(),result).unwrap();
        let mut rates=SharedRate{limiter:&mut runtime.limiter,transport:&mut rate,session:&s};
        let result=runtime.queue.cycle(&mut ack,&s,&c,&mut auth,&mut rates,&mut web,
            ready(),vec![],rest,now,||"test".into(),|_|{},|_|None,|_,_|{});
        assert_eq!(result.acked,0);assert_eq!(web.clicks,1);assert_eq!(ack.calls,1);
    }
    #[test]fn old_generation_rest_result_is_discarded(){
        let mut runtime=ConfirmRuntime::default();let s=session();
        let (started,observed)=mpsc::channel();let (release,wait)=mpsc::channel();
        runtime.start_rest(s,owner(),now(),poll(),||false,Slow{started,release:wait});
        observed.recv_timeout(Duration::from_secs(2)).unwrap();release.send(()).unwrap();
        let w=runtime.watchdog.take().unwrap();let docs=w.task.join().unwrap();
        let mut next=owner();next.generation="new".into();
        assert!(runtime.queue.cadence.complete(&w.owner,Some(&next),now(),docs).unwrap().is_none());
    }
}
