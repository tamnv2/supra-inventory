//! E150 durable per-actor outbox; one bounded independent delivery task
//! only when there is new activity. No provider polling or business ACK I/O.
use crate::{activity::{self,Entry,Rows,Snapshot,Published},auth::AuthenticatedSession,
    firestore_session::{Error,FirestoreStore},windows_http::WindowsSessionTransport,windows_session,session_lifecycle,usage_guard};
use std::{fs::File,io::{self,Read},path::PathBuf,sync::{Arc,atomic::{AtomicBool,Ordering}},thread::{self,JoinHandle}};
type Wake=Arc<dyn Fn()+Send+Sync>;
struct Task{stop:Arc<AtomicBool>,batch:Rows,handle:JoinHandle<Result<Published,Error>>}
pub(crate) struct Runtime{
    path:PathBuf,pending:Rows,visible:Rows,cached:Option<Snapshot>,healthy:bool,dirty:bool,
    next:i64,backoff:i64,task:Option<Task>,
}
impl Runtime{
    pub fn load(data:PathBuf)->Self{
        let path=data.join("activity-outbox.json");
        let loaded=(||->io::Result<Rows>{
            let f=match File::open(&path){
                Ok(f)=>f,Err(e) if e.kind()==io::ErrorKind::NotFound=>return Ok(Rows::new()),Err(e)=>return Err(e)};
            let mut raw=String::new();f.take((activity::MAX_BYTES+1)as u64).read_to_string(&mut raw)?;
            activity::parse_outbox(&raw).map_err(|_|io::Error::other("ACTIVITY_OUTBOX_INVALID"))
        })();
        let healthy=loaded.is_ok();let pending=loaded.unwrap_or_default();let visible=pending.clone();
        Self{path,pending,visible,cached:None,healthy,dirty:false,next:0,backoff:2000,task:None}
    }
    pub fn healthy(&self)->bool{self.healthy}
    pub fn invalidate(&mut self){self.cached=None;}
    pub fn update(&mut self,fields:&serde_json::Value,revision:&str){
        if let Ok(s)=Snapshot::new(fields,revision){
            if self.cached.as_ref().is_none_or(|old|old.version()<=s.version()){
                for e in s.rows.values(){activity::merge(&mut self.visible,e.clone());}
                activity::trim_visible(&mut self.visible);self.cached=Some(s);
            }
        }
    }
    pub fn picker(&self,id:&str,g:i64)->Option<&Entry>{
        self.visible.get(&("P".into(),id.into())).filter(|x|x.generation==g)
    }
    pub fn agent(&self,instance:&str,owner:&str)->Option<&Entry>{
        activity::agent_for(&self.visible,instance,owner)
    }
    pub fn record_agent(&mut self,s:&AuthenticatedSession,instance:&str,confirm:bool,now:i64){
        if let Some(e)=Entry::agent(instance,&s.login_name,&s.app_user_id,confirm,now){
            self.enqueue(e,now);
        }
    }
    pub fn observe(&mut self,w:&crate::confirm_wire::Work,outcome:Option<&str>,now:i64){
        let key=("P".into(),w.picker_user_id.clone());
        if let Some(e)=Entry::picker(w,outcome,now,self.visible.get(&key)){
            self.enqueue(e,now);
        }
    }
    pub fn enqueue(&mut self,e:Entry,now:i64){
        if !activity::merge(&mut self.visible,e.clone()){return;}
        activity::trim_visible(&mut self.visible);
        if !self.healthy{return;}
        let was_empty=self.pending.is_empty();
        if activity::merge(&mut self.pending,e){
            activity::trim(&mut self.pending);self.dirty=true;
            if was_empty||self.next==0{self.next=self.next.max(now.saturating_add(1500));}
            // E150 acknowledges an observation locally only after its bounded
            // latest-per-actor file is persisted. Coalesce provider patches,
            // not crash durability. Never retry a failed storage path here.
            self.flush();
        }
    }
    /// Atomic bounded local snapshot, no provider operation. A failed storage
    /// path remains fail-closed; optional activity cannot veto a WMS ACK.
    pub fn flush(&mut self){
        if !self.dirty||!self.healthy{return;}
        if windows_session::atomic_write(&self.path,activity::encode(&self.pending).as_bytes()).is_err(){self.healthy=false;}
        else{self.dirty=false;}
    }
    pub fn tick(&mut self,session:Arc<AuthenticatedSession>,instance:String,wake:Wake,now:i64){
        if self.task.as_ref().is_some_and(|t|t.handle.is_finished()){
            let task=self.task.take().unwrap();
            match task.handle.join(){
                Ok(Ok(result))=>{
                    self.accept_receipt(&task.batch,result,now);
                },
                _=>{self.invalidate();self.next=now.saturating_add(self.backoff);self.backoff=(self.backoff*2).min(60_000);}
            }
        }
        self.flush();
        if !self.healthy||self.pending.is_empty()||self.task.is_some()||now<self.next||
            session.expires_at_ms<=now.saturating_add(60_000){return;}
        if self.next==0{self.next=now.saturating_add(1500);return;}
        let batch=self.pending.clone();let items=batch.clone();let cached=self.cached.clone();
        let stop=Arc::new(AtomicBool::new(false));let cancel=stop.clone();
        let task=thread::Builder::new().name("supra-agent-activity".into()).spawn(move||{
            let mut wire=WindowsSessionTransport;let mut store=FirestoreStore::new(WindowsSessionTransport);
            let result=activity::publish(&mut wire,&session.gate_session(),cached,&items,usage_guard::now_ms,||{
                !cancel.load(Ordering::Acquire)&&session.expires_at_ms>usage_guard::now_ms()&&
                    session_lifecycle::require_current(&mut store,&session,&instance).is_ok()&&!cancel.load(Ordering::Acquire)
            });
            wake();result
        });
        match task{Ok(handle)=>self.task=Some(Task{stop,batch,handle}),Err(_)=>self.next=now.saturating_add(10_000)}
    }
    fn accept_receipt(&mut self,batch:&Rows,result:Published,now:i64){
        for e in batch.values(){
            let k=e.key();
            if self.pending.get(&k).is_some_and(|latest|activity::can_prune(&result.snapshot.rows,e,latest)){
                self.pending.remove(&k);self.dirty=true;
            }
        }
        self.update_cache(result.snapshot);
        self.next=now.saturating_add(result.retry_ms.max(10_000));self.backoff=2000;
    }
    fn update_cache(&mut self,s:Snapshot){
        if self.cached.as_ref().is_none_or(|old|old.version()<=s.version()){
            for e in s.rows.values(){activity::merge(&mut self.visible,e.clone());}
            activity::trim_visible(&mut self.visible);self.cached=Some(s);
        }
    }
    pub fn stop(&mut self){
        if let Some(t)=self.task.take(){
            t.stop.store(true,Ordering::Release);
            // If the in-flight CAS already returned a verified receipt, retain
            // that evidence before shutdown; otherwise keep every pending row.
            if let Ok(Ok(result))=t.handle.join(){self.accept_receipt(&t.batch,result,usage_guard::now_ms());}
        }
        self.flush();self.invalidate();
    }
}
impl Drop for Runtime{fn drop(&mut self){self.stop();}}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn shutdown_persists_verified_receipt_without_pruning_newer_event(){
        let dir=std::env::temp_dir().join(format!("supra-activity-receipt-{}",windows_session::fresh_guid().unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut runtime=Runtime::load(dir.clone());
        let e=Entry::agent("instance","operator","",false,100).unwrap();
        runtime.enqueue(e.clone(),100);runtime.flush();
        let mut batch=Rows::new();activity::merge(&mut batch,e.clone());
        let fields=serde_json::json!({
            "schema_version":crate::ha_wire::int_field(4),"version":crate::ha_wire::int_field(100),
            "activity_quota_day":crate::ha_wire::string_field("20261209"),
            "activity_daily_patches":crate::ha_wire::int_field(1),
            "activity_json":crate::ha_wire::string_field(&activity::encode(&batch))
        });
        let snapshot=Snapshot::new(&fields,"2026-12-09T00:00:00Z").unwrap();
        let result=Published{snapshot,retry_ms:10_000};
        runtime.task=Some(Task{stop:Arc::new(AtomicBool::new(false)),batch,handle:thread::spawn(move||Ok(result))});
        let newer=Entry::agent("instance","operator","",true,101).unwrap();
        runtime.enqueue(newer.clone(),101);runtime.stop();drop(runtime);
        let mut reopened=Runtime::load(dir.clone());
        assert!(reopened.healthy());assert_eq!(reopened.pending.len(),1);
        assert!(reopened.pending.get(&newer.key())==Some(&newer));
        let batch=reopened.pending.clone();
        let mut fields=fields;fields["activity_json"]=crate::ha_wire::string_field(&activity::encode(&batch));
        fields["version"]=crate::ha_wire::int_field(101);
        let snapshot=Snapshot::new(&fields,"2026-12-09T00:00:01Z").unwrap();
        reopened.task=Some(Task{stop:Arc::new(AtomicBool::new(false)),batch,handle:thread::spawn(move||Ok(Published{snapshot,retry_ms:10_000}))});
        reopened.stop();drop(reopened);
        assert!(Runtime::load(dir.clone()).pending.is_empty());std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]fn enqueue_is_durable_before_cycle_and_respects_existing_cooldown(){
        let dir=std::env::temp_dir().join(format!("supra-activity-enqueue-{}",windows_session::fresh_guid().unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut runtime=Runtime::load(dir.clone());
        runtime.next=20_000;
        let event=Entry::agent("instance","operator","",false,100).unwrap();
        runtime.enqueue(event.clone(),100);
        assert!(!runtime.dirty);assert_eq!(runtime.next,20_000);
        // Read immediately, without tick, flush, or dropping the writer.
        let reopened=Runtime::load(dir.clone());
        assert!(reopened.pending.get(&event.key())==Some(&event));
        drop(reopened);drop(runtime);
        let mut runtime=Runtime::load(dir.clone());
        runtime.pending.clear();runtime.visible.clear();runtime.next=0;
        let next=Entry::agent("instance","operator","",true,21_000).unwrap();
        runtime.enqueue(next.clone(),21_000);
        assert_eq!(runtime.next,22_500);
        assert!(Runtime::load(dir.clone()).pending.get(&next.key())==Some(&next));
        drop(runtime);std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]fn blank_disk_outbox_is_retained_without_overwrite(){
        let dir=std::env::temp_dir().join(format!("supra-activity-test-{}",windows_session::fresh_guid().unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        let path=dir.join("activity-outbox.json");
        std::fs::write(&path,b" \n").unwrap();
        {
            let mut runtime=Runtime::load(dir.clone());
            assert!(!runtime.healthy());
            runtime.enqueue(Entry{kind:"P".into(),id:"synthetic".into(),owner:"synthetic".into(),
                generation:1,at:100,request:"r".into(),label:"synthetic".into(),terminal:true},100);
            assert!(runtime.picker("synthetic",1).is_some());
            runtime.flush();
            assert_eq!(std::fs::read(&path).unwrap(),b" \n");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
