//! One coalesced D157 summary task outside the Confirm latency path.
use crate::{auth::AuthenticatedSession,daily_summary,firestore_session::{Error,FirestoreStore},ha_wire,shared_schedule,session_lifecycle,usage_guard,windows_http::WindowsSessionTransport};
use std::{collections::BTreeSet,sync::{Arc,atomic::{AtomicBool,Ordering}},thread::{self,JoinHandle}};
type Wake=Arc<dyn Fn()+Send+Sync>;
struct Task{stop:Arc<AtomicBool>,generation:String,version:u64,summary:bool,handle:JoinHandle<Result<Option<(String,daily_summary::Totals)>,Error>>}
#[derive(Default)]
pub(crate) struct Runtime{
    generation:String,business_day:String,days:BTreeSet<String>,acks:u64,version:u64,last:i64,next:i64,last_calls_attempt:i64,last_picker_attempt:Option<u64>,cached:Option<(serde_json::Value,String)>,recovery:bool,task:Option<Task>,
}
impl Runtime{
    pub fn cache_sync(&mut self,f:&serde_json::Value,revision:&str){
        self.cached=Some((f.clone(),revision.to_owned()));
    }
    pub fn invalidate_sync(&mut self){self.cached=None;}
    pub fn ack(&mut self,created:i64){
        if let Some(day)=shared_schedule::key(created){self.days.insert(day);self.acks=self.acks.saturating_add(1);self.version=self.version.wrapping_add(1);}
    }
    pub fn tick(&mut self,session:Arc<AuthenticatedSession>,instance:String,generation:Option<String>,fleet:Option<&[crate::presence::View]>,picker_epoch:u64,picker:Option<crate::windows_realtime::PickerProjection>,fallback:impl FnOnce()->crate::picker_admin::FallbackSnapshot,history:impl FnOnce()->String,wake:Wake,now:i64)->Option<(String,daily_summary::Totals)>{
        let mut observed=None;
        if self.task.as_ref().is_some_and(|t|Some(t.generation.as_str())!=generation.as_deref()){
            if let Some(t)=&self.task{t.stop.store(true,Ordering::Release);}
        }
        if self.task.as_ref().is_some_and(|t|t.handle.is_finished()){
            let t=self.task.take().unwrap();
            if let Ok(Ok(result))=t.handle.join(){
                if t.summary&&Some(t.generation.as_str())==generation.as_deref(){
                    observed=result;self.last=now;self.recovery=false;
                    if t.version==self.version{self.days.clear();self.acks=0;}
                }
            }
        }
        let Some(g)=generation else{return observed;};
        let Some(today)=shared_schedule::key(now)else{return observed;};
        if self.business_day!=today{self.business_day=today.clone();self.recovery=true;self.next=0;}
        if self.generation!=g{self.generation=g.clone();self.recovery=true;self.next=0;self.last_calls_attempt=0;self.last_picker_attempt=None;}
        let summary=now>=self.next&&(self.recovery||self.acks>=50||self.acks>0&&(self.last==0||now.saturating_sub(self.last)>=300_000));
        let calls_due=self.last_calls_attempt==0||now<self.last_calls_attempt||now.saturating_sub(self.last_calls_attempt)>=300_000;
        let picker_due=picker_epoch!=0&&self.last_picker_attempt!=Some(picker_epoch);
        if self.task.is_some()||session.expires_at_ms<=now.saturating_add(60_000)||!(summary||calls_due||picker_due){return observed;}
        if summary{self.next=now.saturating_add(60_000);}
        if calls_due{self.last_calls_attempt=now;}
        let mut days=self.days.clone();days.insert(today.clone());
        if self.recovery{if let Some(previous)=shared_schedule::key(now.saturating_sub(86_400_000)){days.insert(previous);}}
        let history=if summary{history()}else{String::new()};let version=self.version;
        let fleet=if calls_due{fleet.map(|v|v.to_vec())}else{None};
        let fallback=if calls_due||picker_due{Some(fallback())}else{None};
        let cached=self.cached.clone();
        let stop=Arc::new(AtomicBool::new(false));let cancel=stop.clone();let task_generation=g.clone();
        let task=thread::Builder::new().name("supra-agent-d157-summary".into()).spawn(move||{
            let result=(||{
                let mut wire=WindowsSessionTransport;let mut fence=WindowsSessionTransport;let mut store=FirestoreStore::new(WindowsSessionTransport);
                let mut verify=||{
                    if cancel.load(Ordering::Acquire)||session.expires_at_ms<=usage_guard::now_ms()||
                        session_lifecycle::require_current(&mut store,&session,&instance).is_err(){return false;}
                    let s=session.gate_session();
                    let Ok(Some(l))=ha_wire::read_lease(&mut fence,&s,&g)else{return false;};
                    let Ok(r)=ha_wire::read_roles(&mut fence,&s)else{return false;};
                    let now=usage_guard::now_ms();
                    l.common_protocol&&l.generation==g&&l.primary==instance&&ha_wire::fresh_lease(l.updated_at_ms,now)&&
                        r.snapshot.as_ref().is_some_and(|x|x.generation==g&&x.primary==instance)&&
                        shared_schedule::allowed(r.snapshot.as_ref(),now)&&!cancel.load(Ordering::Acquire)
                };
                let summary_result=(||->Result<Option<(String,daily_summary::Totals)>,Error>{
                    let mut observed=None;
                    if summary{for day in days{
                        let n=daily_summary::checkpoint(&mut wire,&session.gate_session(),&day,&instance,&g,usage_guard::now_ms,&mut verify)?;
                        if day==today{daily_summary::publish_sync(&mut wire,&session.gate_session(),&day,n,&history,usage_guard::now_ms,&mut verify)?;observed=Some((day,n));}
                    }}
                    Ok(observed)
                })();
                if calls_due||picker_due{let _=crate::picker_admin::reconcile_calls(&mut wire,&session.gate_session(),calls_due,cached.as_ref(),fleet.as_deref(),picker.as_ref().map(|p|p.fields()),||picker.as_ref().is_some_and(|p|p.current()),fallback.as_ref(),usage_guard::now_ms,&mut verify);}
                summary_result
            })();
            wake();result
        });
        if let Ok(handle)=task{if calls_due||picker_due{self.last_picker_attempt=Some(picker_epoch);}self.task=Some(Task{stop,generation:task_generation,version,summary,handle});}
        observed
    }
    pub fn stop(&mut self){
        if let Some(t)=self.task.take(){t.stop.store(true,Ordering::Release);let _=t.handle.join();}
        self.generation.clear();self.business_day.clear();self.recovery=true;self.last_picker_attempt=None;self.cached=None;
    }
}
impl Drop for Runtime{fn drop(&mut self){self.stop();}}
