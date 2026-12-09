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
/// Label delivery with the original stream owner, never the drain-time owner.
pub struct ListenerBatch{pub owner:Owner,pub docs:Vec<Pending>}
struct Watchdog{owner:Owner,task:JoinHandle<Result<Vec<Pending>,Error>>}
#[derive(Default)]
pub struct ConfirmRuntime{
    queue:Queue,limiter:Limiter,owner:Option<Owner>,watchdog:Option<Watchdog>,
}
pub struct CycleResult{pub stats:Stats,pub rest_error:Option<Error>}
impl ConfirmRuntime{
    pub fn attach_rate_revision(&mut self,revision:Arc<std::sync::atomic::AtomicU64>){self.limiter.attach_revision(revision);}
    pub(crate) fn set_contractors(&mut self,rows:std::collections::HashMap<(String,String,i64),String>){self.queue.set_contractors(rows);}
    /// Local scheduling only: the existing cadence remains the authority
    /// for the actual REST admission and quota reservation.
    pub fn needs_cycle(&self,owner:Option<&Owner>,now:i64,state:PollState)->bool{
        if self.watchdog.as_ref().is_some_and(|w|w.task.is_finished()){return true;}
        owner.is_some_and(|o|self.queue.cadence.due(o,now,state.listener_connected,state.active_pda,state.resilience))
    }
    fn start_rest<T:Transport+Send+'static>(&mut self,s:Arc<AuthenticatedSession>,owner:Owner,now:i64,
        state:PollState,reserve:impl FnMut()->bool,admit:impl FnOnce()->bool,mut transport:T){
        if self.watchdog.is_some()||!self.queue.cadence.begin_rest(owner.clone(),now,
            state.listener_connected,state.active_pda,state.resilience,reserve){return;}
        // Only check the shared ingress fence when a watchdog is due.
        if !admit(){
            let _=self.queue.cadence.complete(&owner,None,now,Err(Error::Transport));
            return;
        }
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
        rest_wire:T,web:&mut dyn Web,ready:Readiness,state:PollState,listener:Option<ListenerBatch>,
        mut clock:impl FnMut()->i64,token:impl FnMut()->String,sleep:impl FnMut(u64),
        reserve:impl FnMut()->bool,presence:impl FnMut(&Value)->Option<i64>,observed:impl FnMut(&confirm_wire::Work),
        durable:impl FnMut(&Pending,&Outcome))->CycleResult{
        let current=authority.owner().filter(|o|o.valid_for(&s,c));
        if self.owner!=current{self.limiter.invalidate_all();self.owner=current.clone();}
        let listener=listener.filter(|batch|current.as_ref()==Some(&batch.owner)&&authority.owner().as_ref()==Some(&batch.owner)).map(|batch|batch.docs).unwrap_or_default();
        // Take only an already-completed result; Queue processes listener
        // before REST. A query that completes during WMS work waits a cycle.
        let (rest,rest_error)=match self.completed(current.as_ref(),clock()){
            Ok(r)=>(r,None),Err(e)=>(None,Some(e))};
        let mut rates=SharedRate{limiter:&mut self.limiter,transport:rate_wire,session:&s};
        let stats=self.queue.cycle(ack_wire,&s,c,authority,&mut rates,web,ready,listener,rest,
            &mut clock,token,sleep,presence,observed,durable);
        // Listener delivery and any completed REST result have priority.
        // A slow new watchdog admission must not block an already queued
        // listener document; the actual query still runs on its own worker.
        if let Some(owner)=current.clone().filter(|o|!stats.ack_auth_failed&&authority.owner().as_ref()==Some(o)){
            self.start_rest(s.clone(),owner.clone(),clock(),state,reserve,||authority.owner().as_ref()==Some(&owner)&&authority.verify_ingress(),rest_wire);
        }
        CycleResult{stats,rest_error}
    }
    pub(crate) fn recover_rejected(&mut self,s:&AuthenticatedSession,c:&AckContext<'_>,
        authority:&mut impl Authority,wire:&mut impl Transport,stats:&mut Stats,now:i64,
        sleep:impl FnMut(u64),durable:impl FnMut(&Pending,&Outcome)){
        self.queue.recover_rejected(wire,s,c,authority,stats,now,sleep,durable);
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
            &mut web,ready(),poll(),Some(ListenerBatch{owner:owner(),docs:confirm_wire::decode_query(&docs()).unwrap()}),now,
            ||"test".into(),|_|{},||false,|_|None,|_|{},|_,_|{});
        assert_eq!(first.stats.acked,1);assert_eq!(web.clicks,1);
        observed.recv_timeout(Duration::from_secs(2)).unwrap();
        release.send(()).unwrap();
        // Explicitly finish the synthetic network task, not a timing sleep.
        let w=runtime.watchdog.take().unwrap();
        let result=w.task.join().unwrap();
        let rest=runtime.queue.cadence.complete(&w.owner,auth.0.as_ref(),now(),result).unwrap();
        let mut rates=SharedRate{limiter:&mut runtime.limiter,transport:&mut rate,session:&s};
        let result=runtime.queue.cycle(&mut ack,&s,&c,&mut auth,&mut rates,&mut web,
            ready(),vec![],rest,now,||"test".into(),|_|{},|_|None,|_|{},|_,_|{});
        assert_eq!(result.acked,0);assert_eq!(web.clicks,1);assert_eq!(ack.calls,1);
    }
    #[test]fn stale_listener_delivery_cannot_reach_browser_or_ack(){
        let mut runtime=ConfirmRuntime::default();let mut auth=Auth(Some(owner()));let s=session();
        let c=AckContext{instance:"rust",machine:"pc",network:"OFFICE"};
        let mut ack=Wire{status:200,calls:0};let mut rate=Wire{status:404,calls:0};let mut web=Browser::default();
        let mut old=owner();old.generation="old".into();
        assert!(runtime.queue.cadence.begin_rest(owner(),now(),true,true,false,||false));
        assert!(runtime.queue.cadence.complete(&owner(),Some(&owner()),now(),Err(Error::Transport)).is_err());
        let got=runtime.cycle(s,&c,&mut auth,&mut ack,&mut rate,Wire{status:500,calls:0},
            &mut web,ready(),poll(),Some(ListenerBatch{owner:old,docs:confirm_wire::decode_query(&docs()).unwrap()}),now,
            ||"test".into(),|_|{},||false,|_|None,|_|{},|_,_|panic!("stale ACK"));
        assert_eq!(got.stats.pending,0);assert_eq!(web.clicks,0);assert_eq!(ack.calls,0);
    }
    #[test]fn degraded_receiver_durable_ack_without_browser_and_defers_for_standby(){
        for standby in [false,true]{
            let mut runtime=ConfirmRuntime::default();let mut auth=Auth(Some(owner()));let s=session();
            let c=AckContext{instance:"rust",machine:"pc",network:"OFFICE"};
            let mut ack=Wire{status:200,calls:0};let mut rate=Wire{status:404,calls:0};
            assert!(runtime.queue.cadence.begin_rest(owner(),now(),true,true,false,||false));
            assert!(runtime.queue.cadence.complete(&owner(),Some(&owner()),now(),Err(Error::Transport)).is_err());
            let mut browser=crate::confirm_pipeline::UnavailableWeb;
            let mut durable=0;
            let got=runtime.cycle(s,&c,&mut auth,&mut ack,&mut rate,Wire{status:500,calls:0},&mut browser,
                Readiness{ready:false,login_required:false,ready_standby:standby,recent_populated_view:false,degraded:true},
                poll(),Some(ListenerBatch{owner:owner(),docs:confirm_wire::decode_query(&docs()).unwrap()}),
                now,||"test".into(),|_|{},||false,|_|None,|_|{},|_,out|{
                    assert_eq!(out.result,"WMS_SESSION_REQUIRED");durable+=1;
                });
            assert_eq!(got.stats.acked,usize::from(!standby));assert_eq!(durable,usize::from(!standby));
            assert_eq!(ack.calls,usize::from(!standby));
        }
    }
    #[test]fn foreign_instance_listener_is_fenced_before_and_after_authority_transfer(){
        // Synthetic boundary adapters; real ConfirmRuntime/Queue/ACK path.
        // Models a v195-labelled instance, not an executed C# fleet test.
        let mut runtime=ConfirmRuntime::default();let s=session();
        let mut legacy=owner();legacy.instance="legacy-v195".into();
        let mut auth=Auth(Some(legacy.clone()));
        let c=AckContext{instance:"rust",machine:"pc",network:"OFFICE"};
        let mut ack=Wire{status:200,calls:0};let mut rate=Wire{status:404,calls:0};let mut web=Browser::default();
        let denied=runtime.cycle(s.clone(),&c,&mut auth,&mut ack,&mut rate,Wire{status:500,calls:0},
            &mut web,ready(),poll(),Some(ListenerBatch{owner:legacy.clone(),docs:confirm_wire::decode_query(&docs()).unwrap()}),
            now,||"test".into(),|_|{},||false,|_|None,|_|{},|_,_|panic!("foreign ACK"));
        assert_eq!(denied.stats.pending,0);assert_eq!(web.clicks,0);assert_eq!(ack.calls,0);
        auth.0=Some(owner());
        // Keep the deterministic test on the listener path; record one
        // prior REST attempt so no asynchronous watchdog is needed.
        assert!(runtime.queue.cadence.begin_rest(owner(),now(),true,true,false,||false));
        assert!(runtime.queue.cadence.complete(&owner(),Some(&owner()),now(),Err(Error::Transport)).is_err());
        let stale=runtime.cycle(s.clone(),&c,&mut auth,&mut ack,&mut rate,Wire{status:500,calls:0},
            &mut web,ready(),poll(),Some(ListenerBatch{owner:legacy,docs:confirm_wire::decode_query(&docs()).unwrap()}),
            now,||"test".into(),|_|{},||false,|_|None,|_|{},|_,_|panic!("stale ACK"));
        assert_eq!(stale.stats.pending,0);assert_eq!(web.clicks,0);assert_eq!(ack.calls,0);
        let mut durable=0;
        let fresh=runtime.cycle(s,&c,&mut auth,&mut ack,&mut rate,Wire{status:500,calls:0},
            &mut web,ready(),poll(),Some(ListenerBatch{owner:owner(),docs:confirm_wire::decode_query(&docs()).unwrap()}),
            now,||"test".into(),|_|{},||false,|_|None,|_|{},|_,_|durable+=1);
        assert_eq!(fresh.stats.acked,1);assert_eq!(web.clicks,1);assert_eq!(ack.calls,1);assert_eq!(durable,1);
    }
    #[test]fn old_generation_rest_result_is_discarded(){
        let mut runtime=ConfirmRuntime::default();let s=session();
        let (started,observed)=mpsc::channel();let (release,wait)=mpsc::channel();
        runtime.start_rest(s,owner(),now(),poll(),||false,||true,Slow{started,release:wait});
        observed.recv_timeout(Duration::from_secs(2)).unwrap();release.send(()).unwrap();
        let w=runtime.watchdog.take().unwrap();let docs=w.task.join().unwrap();
        let mut next=owner();next.generation="new".into();
        assert!(runtime.queue.cadence.complete(&w.owner,Some(&next),now(),docs).unwrap().is_none());
    }
}
