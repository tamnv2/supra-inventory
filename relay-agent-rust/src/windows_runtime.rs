//! Windows Agent session lifecycle, bound to existing provider adapters and
//! isolated v2 persistence. No runtime starts simply because DPAPI exists.
//! UI must serialize these operations on its worker and stop HA/Confirm/SKU
//! before invoking protected logout. No automatic login replacement.
#![cfg(windows)]
use crate::{auth::{self,AuthenticatedSession},firestore_session::{FirestoreStore,Error as StoreError},
    local_identity::LocalPaths,session_gate,session_lifecycle,
    windows_http::{WindowsAuthTransport,WindowsSessionTransport},windows_session,
    windows_host_process::OwnedHost,windows_host_window::HostWindow};
#[derive(Debug,PartialEq,Eq)]
pub enum Error{AlreadyAuthenticated,NotAuthenticated,Auth(auth::Error),
    Shared(session_lifecycle::Error<StoreError>),LocalStorage,VerificationDenied,
    IdentityChanged,ReleaseDeferred,BrowserUnavailable,BrowserStopUnverified,
    Ha(StoreError),HaStopUnverified,HistoryStorage}
pub struct SessionRuntime<'a>{
    paths:LocalPaths,instance:String,machine:String,
    auth:WindowsAuthTransport<'a>,store:FirestoreStore<WindowsSessionTransport>,
    session:Option<std::sync::Arc<AuthenticatedSession>>,
}
/// Explicit owner of the two v195 HA lanes. Construction does not claim
/// PRIMARY; a verified role cycle must publish authority. The caller must
/// serialize business admission and stop ingress before shutdown.
pub struct NativeHa{
    coordinator:crate::ha_runtime::Coordinator,
    lease:crate::ha_lease::LeaseLane,
    instance:String,firebase_uid:String,app_user_id:String,
    stopping:bool,
}
impl NativeHa{
    pub fn coordinator(&mut self)->&mut crate::ha_runtime::Coordinator{&mut self.coordinator}
    pub fn proof(&self,generation:&str,now:i64)->Option<crate::ha_lease::AckProof>{
        if self.stopping{return None;}
        self.lease.proof(&self.instance,generation,now)
    }
    fn matches(&self,instance:&str,s:&AuthenticatedSession)->bool{
        self.instance==instance&&self.firebase_uid==s.firebase_uid&&self.app_user_id==s.app_user_id
    }
}
use crate::history;
use std::sync::{Arc,atomic::{AtomicBool,AtomicU64,Ordering}};
use crate::vps_reclaim::Notice;
struct ConsentTask{id:String,cancel:Arc<AtomicBool>,join:Option<std::thread::JoinHandle<Result<bool,Error>>>}
impl Drop for ConsentTask{
    fn drop(&mut self){
        self.cancel.store(true,Ordering::Release);
        if let Some(join)=self.join.take(){let _=join.join();}
    }
}
/// One owner for native HA, serialized Confirm and local terminal history.
/// No scheduler or listener is started implicitly.
#[derive(Clone)]
pub struct SkuPermit{pub session:Arc<AuthenticatedSession>,pub instance:String,pub generation:String,pub until:i64,pub pending:Arc<dyn Fn()->bool+Send+Sync>}

struct RosterRead{lines:Vec<crate::picker_admin::Row>,fleet:Option<Vec<crate::presence::View>>,sync:Option<crate::windows_realtime::SyncAgentDoc>,picker:Option<serde_json::Value>,reporter:Option<Vec<crate::picker_admin::Row>>}
struct ReporterTask{cancel:Arc<AtomicBool>,actor:Arc<AuthenticatedSession>,join:Option<std::thread::JoinHandle<Option<Vec<crate::picker_admin::Row>>>>}
impl Drop for ReporterTask{fn drop(&mut self){self.cancel.store(true,Ordering::Release);if let Some(j)=self.join.take(){let _=j.join();}}}
struct RosterTask{cancel:Arc<AtomicBool>,actor:Arc<AuthenticatedSession>,picker_serial:u64,picker_revision:u64,fleet_serial:u64,join:Option<std::thread::JoinHandle<Option<RosterRead>>>}
impl Drop for RosterTask{fn drop(&mut self){self.cancel.store(true,Ordering::Release);if let Some(j)=self.join.take(){let _=j.join();}}}
fn roster_snapshot(s:&AuthenticatedSession,instance:&str,cancel:&AtomicBool)->Option<RosterRead>{
    use crate::{ha_wire,roster_view as view};
    let current=||!cancel.load(Ordering::Acquire)&&s.expires_at_ms>now_ms()&&session_lifecycle::require_current(&mut FirestoreStore::new(WindowsSessionTransport),s,instance).is_ok();
    if !current(){return None;}
    let session=s.gate_session();
    let read=|path:&str,component|{
        if cancel.load(Ordering::Acquire){return None;}
        let url=format!("https://firestore.googleapis.com{path}");
        let r=ha_wire::send(&mut WindowsSessionTransport,&session,"GET",&url,None,7000,false,component).ok()?;
        if r.status!=200{return None;}
        let doc:serde_json::Value=serde_json::from_slice(&r.body).ok()?;
        Some(crate::windows_realtime::SyncAgentDoc{fields:doc.get("fields")?.clone(),revision:doc.get("updateTime")?.as_str()?.to_owned()})
    };
    let (sync,picker,reporter,fleet)=std::thread::scope(|scope|{
        let a=scope.spawn(||read(crate::shared_schedule::SIGNAL_PATH,"ROSTER_SYNC"));
        let b=scope.spawn(||read(view::PICKER_PATH,"ROSTER_PICKER").map(|d|d.fields));
        let c=scope.spawn(||if cancel.load(Ordering::Acquire){None}else{crate::windows_http::fetch_reporter_roster(s)});
        let d=scope.spawn(||{
            if cancel.load(Ordering::Acquire){return None;}
            let roles=ha_wire::read_roles(&mut WindowsSessionTransport,&session).ok()?.snapshot?;
            if cancel.load(Ordering::Acquire){return None;}
            crate::presence::query_fresh(&mut WindowsSessionTransport,&session,Some(&roles),now_ms(),10,"ROSTER_FLEET").ok()
        });
        (a.join().ok().flatten(),b.join().ok().flatten(),c.join().ok().flatten(),d.join().ok().flatten())
    });
    if !current(){return None;}
    let sync=sync.filter(|d|ha_wire::utc_ms(&d.revision).is_some()&&view::sync_lines(&d.fields).is_some());
    let picker=picker.filter(|f|view::picker_lines(f).is_some());
    let sources=[sync.is_some(),picker.is_some(),reporter.is_some(),fleet.is_some()];
    let mut status=view::refresh_status(sources);
    status[0].push_str(&format!(" · ảnh chụp lúc {}",crate::shared_schedule::hhmm(now_ms())));
    let out=status.into_iter().map(view::plain).collect();
    Some(RosterRead{lines:out,fleet,sync,picker,reporter})
}
#[derive(Clone)]
struct KickCommand{target:crate::picker_admin::Target,id:String,refreshed:bool}
struct KickTask{cancel:Arc<AtomicBool>,command:KickCommand,join:Option<std::thread::JoinHandle<Result<(i64,bool),Error>>>}
impl Drop for KickTask{fn drop(&mut self){self.cancel.store(true,Ordering::Release);if let Some(j)=self.join.take(){let _=j.join();}}}
fn run_picker_kick(s:&AuthenticatedSession,instance:&str,gateway:&str,command:&KickCommand,cancel:&AtomicBool)->Result<(i64,bool),Error>{
    use crate::{picker_admin as admin,ha_wire as h};
    let mut store=FirestoreStore::new(WindowsSessionTransport);
    let mut current=||!cancel.load(Ordering::Acquire)&&s.expires_at_ms>now_ms()&&
        session_lifecycle::require_current(&mut store,s,instance).is_ok()&&!cancel.load(Ordering::Acquire);
    if !current(){return Err(Error::VerificationDenied);}
    // First admission verifies the selected generation against the direct
    // Android authority. Retries reuse the exact command even if Worker
    // already revoked it and the response was lost.
    if !command.refreshed{
        let url=format!("https://firestore.googleapis.com{}",crate::roster_view::PICKER_PATH);
        let r=h::send(&mut WindowsSessionTransport,&s.gate_session(),"GET",&url,None,7000,false,"PICKER_KICK_PREFLIGHT").map_err(Error::Ha)?;
        if r.status!=200{return Err(Error::Ha(StoreError::Http(r.status)));}
        let doc:serde_json::Value=serde_json::from_slice(&r.body).map_err(|_|Error::Ha(StoreError::InvalidDocument))?;
        if !doc.get("fields").is_some_and(|f|admin::present(f,&command.target)){return Err(Error::VerificationDenied);}
    }
    let mut wire=WindowsAuthTransport::new("",gateway);
    if !current(){return Err(Error::VerificationDenied);}
    let mut result=auth::revoke_picker(&mut wire,s,&command.target,instance,&command.id);
    if matches!(result,Err(auth::Error::Network|auth::Error::Http(0|408|429|500|502|503|504))){
        std::thread::sleep(std::time::Duration::from_millis(150));
        if !current(){return Err(Error::VerificationDenied);}
        result=auth::revoke_picker(&mut wire,s,&command.target,instance,&command.id);
    }
    let generation=result.map_err(Error::Auth)?;
    // Receipt is authoritative even if secondary shared display write fails.
    let shared=admin::publish_kick(&mut WindowsSessionTransport,&s.gate_session(),&command.target,generation,now_ms,&mut current).is_ok();
    Ok((generation,shared))
}
fn launch_kick(s:Arc<AuthenticatedSession>,instance:String,gateway:&'static str,command:KickCommand,wake:Arc<dyn Fn()+Send+Sync>)->Result<KickTask,Error>{
    let cancel=Arc::new(AtomicBool::new(false));let flag=cancel.clone();let work=command.clone();
    let join=std::thread::Builder::new().name("supra-picker-kick".into()).spawn(move||{
        let result=run_picker_kick(&s,&instance,gateway,&work,&flag);wake();result
    }).map_err(|_|Error::LocalStorage)?;
    Ok(KickTask{cancel,command,join:Some(join)})
}
struct CallCloseTask{cancel:Arc<AtomicBool>,join:Option<std::thread::JoinHandle<Result<crate::picker_admin::CallCloseResult,Error>>>}
impl Drop for CallCloseTask{fn drop(&mut self){self.cancel.store(true,Ordering::Release);if let Some(j)=self.join.take(){let _=j.join();}}}
struct ContactTask{cancel:Arc<AtomicBool>,join:Option<std::thread::JoinHandle<Result<crate::picker_admin::ContactResult,Error>>>}
impl Drop for ContactTask{fn drop(&mut self){self.cancel.store(true,Ordering::Release);if let Some(j)=self.join.take(){let _=j.join();}}}
#[derive(Clone)]
struct BulkCommand{id:Option<String>,targets:Vec<crate::picker_admin::Target>,refreshed:bool}
fn current_bulk_preview(preview:Option<(i64,usize)>,count:usize,now:i64)->bool{
    count>0&&preview.is_some_and(|(at,n)|n==count&&at>0&&now.checked_sub(at).is_some_and(|age|(0..=60_000).contains(&age)))
}
struct BulkTask{cancel:Arc<AtomicBool>,command:BulkCommand,join:Option<std::thread::JoinHandle<Result<crate::picker_admin::BulkOutcome,Error>>>}
impl Drop for BulkTask{fn drop(&mut self){self.cancel.store(true,Ordering::Release);if let Some(j)=self.join.take(){let _=j.join();}}}
fn launch_bulk(s:Arc<AuthenticatedSession>,instance:String,gateway:String,command:BulkCommand,wake:Arc<dyn Fn()+Send+Sync>)->Result<BulkTask,Error>{
    let cancel=Arc::new(AtomicBool::new(false));let flag=cancel.clone();let id=command.id.clone();
    let join=std::thread::Builder::new().name("supra-picker-bulk".into()).spawn(move||{
        let mut store=FirestoreStore::new(WindowsSessionTransport);
        let result=if flag.load(Ordering::Acquire)||s.expires_at_ms<=now_ms()||session_lifecycle::require_current(&mut store,&s,&instance).is_err()||flag.load(Ordering::Acquire){Err(Error::VerificationDenied)}
            else{crate::windows_http::bulk_picker(&s,id.as_deref(),&gateway,||!flag.load(Ordering::Acquire)&&s.expires_at_ms>now_ms()&&session_lifecycle::require_current(&mut store,&s,&instance).is_ok()&&!flag.load(Ordering::Acquire)).map_err(Error::Auth)};
        wake();result
    }).map_err(|_|Error::LocalStorage)?;
    Ok(BulkTask{cancel,command,join:Some(join)})
}
struct RemoteIssueTask{cancel:Arc<AtomicBool>,join:Option<std::thread::JoinHandle<Result<(),Error>>>}
impl Drop for RemoteIssueTask{fn drop(&mut self){self.cancel.store(true,Ordering::Release);if let Some(j)=self.join.take(){let _=j.join();}}}
struct RemoteClaimTask{cancel:Arc<AtomicBool>,hint:crate::remote_control::Hint,join:Option<std::thread::JoinHandle<Result<crate::remote_control::Permit,Error>>>}
impl Drop for RemoteClaimTask{fn drop(&mut self){self.cancel.store(true,Ordering::Release);if let Some(j)=self.join.take(){let _=j.join();}}}
struct IncidentTask{cancel:Arc<AtomicBool>,report:crate::confirm_incident::Report,join:Option<std::thread::JoinHandle<bool>>}
impl Drop for IncidentTask{fn drop(&mut self){self.cancel.store(true,Ordering::Release);if let Some(j)=self.join.take(){let _=j.join();}}}
pub struct NativeBusiness{
    ha:NativeHa,confirm:crate::confirm_runtime::ConfirmRuntime,history:history::History,incident:crate::confirm_incident::Health,incident_task:Option<IncidentTask>,
    fleet:Vec<crate::presence::View>,fleet_observed:Option<(String,i64)>,synced_fleet:Option<Vec<crate::presence::View>>,
    locks:Option<crate::windows_realtime::LockListener>,rate_epoch:Arc<AtomicU64>,lock_next:i64,lock_backoff:i64,unlock_task:Option<ConsentTask>,
    pending:Option<crate::windows_realtime::PendingListener>,
    reconnect:crate::windows_realtime::Reconnect,
    realtime_refresh_at:Option<std::time::Instant>,
    picker:PickerRoster,sync:Option<crate::windows_realtime::SyncListener>,sync_next:i64,sync_backoff:i64,
    sync_version:i64,sync_revision:String,coordination_signal:String,direct_seen:bool,counter_floor:crate::daily_summary::DisplayFloor,sku_terminal:Option<crate::sku_coordinator::TerminalSnapshot>,activity:crate::windows_activity::Runtime,summary:crate::windows_summary::Runtime,
    consent:Option<Notice>,consent_stream:bool,consent_terminal:String,consent_poll:i64,consent_task:Option<ConsentTask>,
    handoff:Option<crate::handoff::Handoff>,handoff_seen:String,handoff_receipt:Option<(crate::handoff::Handoff,String)>,handoff_sent:Option<(String,i64)>,
    support_started:i64,support_seen:String,support_request:Option<crate::handoff::SupportRequest>,
    log_receipts:crate::windows_log_delivery::ReceiptQueue,
    roster_task:Option<RosterTask>,roster_last:i64,roster_snapshot:Vec<crate::picker_admin::Row>,manual_fleet:Option<Vec<crate::presence::View>>,fleet_serial:u64,manual_picker_at:i64,manual_sync_at:i64,reporter_task:Option<ReporterTask>,reporter_last:i64,reporter_at:i64,reporter_rows:Option<Vec<crate::picker_admin::Row>>,picker_serial:u64,
    kick_task:Option<KickTask>,kick_circuit:i64,call_close_task:Option<CallCloseTask>,contact_task:Option<ContactTask>,bulk_task:Option<BulkTask>,bulk_preview:Option<(i64,usize)>,own_calls:Vec<crate::picker_admin::CallRef>,remote_inbox:crate::remote_control::Inbox,remote_issue:Option<RemoteIssueTask>,remote_claim:Option<RemoteClaimTask>,
}
/// v195 D160 coalesces realtime token refresh attempts across all three
/// listener lanes, including failed attempts; the business owner is per session.
fn claim_realtime_refresh(last:&mut Option<std::time::Instant>,now:std::time::Instant)->bool{
    if last.is_some_and(|at|now.checked_duration_since(at).is_some_and(|age|age<std::time::Duration::from_secs(5))){return false;}
    *last=Some(now);true
}
/// v195 D119/FirestoreConfirmationTransport: local generation-fenced
/// presence projection, used for the accepted active-PDA watchdog cadence.
/// Direct presence and shared Agent sync remain separate source contracts.
#[derive(Clone,Debug,PartialEq,Eq)]
struct PickerEntry{generation:i64,picklist:bool,label:String,code:String,name:String,uid:String,metadata:[String;5]}
#[derive(Default)]
struct PickerRoster{
    rows:std::collections::HashMap<String,PickerEntry>,
    removed:std::collections::HashMap<String,i64>,
    removed_uid:std::collections::HashMap<String,i64>,
    shared:std::collections::HashMap<String,PickerEntry>,
    revision:u64,
    local_fallback:std::collections::HashMap<String,(String,i64)>,
    projection_epoch:Arc<AtomicU64>,publication_epoch:u64,
}
impl PickerRoster{
    fn bump(&mut self){self.revision=self.revision.wrapping_add(1);self.projection_epoch.store(self.revision,Ordering::Release);}
    fn fallback_snapshot(&self)->crate::picker_admin::FallbackSnapshot{
        let rows=self.local_fallback.iter().filter_map(|(id,(uid,generation))|{
            let row=self.rows.get(id)?;
            if !row.picklist||row.uid!=*uid||row.generation!=*generation||self.revoked(id,uid,*generation){return None;}
            Some(serde_json::json!({"user_id":id,"firebase_uid":uid,"employee_code":row.code,"display_name":row.name,
                "contractor_name":row.metadata[0],"app_version":row.metadata[1],"login_at":row.metadata[2],
                "device_id":row.metadata[4],"source":"PICKLIST","session_generation":generation}))
        }).collect();
        crate::picker_admin::FallbackSnapshot::new(rows,self.projection_epoch.clone(),self.revision)
    }
    fn revoked(&self,id:&str,uid:&str,generation:i64)->bool{
        self.removed.get(id).is_some_and(|g|generation<=*g)||
            (!uid.is_empty()&&self.removed_uid.get(uid).is_some_and(|g|generation<=*g))
    }
    fn contractor_snapshot(&self)->std::collections::HashMap<(String,String,i64),String>{
        let mut names=std::collections::HashMap::new();
        // Shared baseline is a fallback; direct authority wins when both
        // have the same exact user/UID/session generation.
        for (id,p) in self.shared.iter().chain(self.rows.iter()){
            if p.generation<=0||p.uid.trim().is_empty()||p.metadata[0].trim().is_empty()||
                self.revoked(id,&p.uid,p.generation){continue;}
            names.insert((id.clone(),p.uid.clone(),p.generation),p.metadata[0].clone());
        }
        names
    }
    fn accepts_activity(&self,w:&crate::confirm_wire::Work)->bool{
        w.session_generation>0&&!self.revoked(&w.picker_user_id,&w.picker_uid,w.session_generation)&&
            self.rows.get(&w.picker_user_id).is_none_or(|r|r.generation<=w.session_generation)
    }
    fn observe(&mut self,w:&crate::confirm_wire::Work){
        let id=&w.picker_user_id;let generation=w.session_generation.max(0);
        if id.is_empty()||self.revoked(id,&w.picker_uid,generation){return;}
        if self.rows.get(id).is_some_and(|r|generation<=0||r.generation>=generation){return;}
        self.removed.remove(id);
        if self.rows.len()<2000||self.rows.contains_key(id){
            self.rows.insert(id.clone(),PickerEntry{generation,picklist:true,label:if w.employee_code.is_empty(){id.clone()}else{format!("{} · {}",w.employee_code,w.display_name)},code:if w.employee_code.is_empty(){id.clone()}else{w.employee_code.clone()},name:w.display_name.clone(),uid:w.picker_uid.clone(),metadata:Default::default()});
            if generation>0&&!w.picker_uid.is_empty()&&(self.local_fallback.len()<2000||self.local_fallback.contains_key(id)){
                self.local_fallback.insert(id.clone(),(w.picker_uid.clone(),generation));
                self.publication_epoch=self.publication_epoch.wrapping_add(1);
            }
            self.bump();
        }
    }
    fn apply(&mut self,f:&serde_json::Value)->Option<i64>{
        use crate::ha_wire::{get_string,get_int};
        if get_int(f,"schema_version")!=4{return None;}
        let reason=get_string(f,"reason");
        let direct=matches!(reason,"DIRECT_PRESENCE_LISTEN"|"DIRECT_PRESENCE_MANUAL_READ");
        let raw=get_string(f,"removed_sessions_json");
        // Reject a malformed removal payload instead of treating it as an
        // empty removal set and acknowledging potentially stale state.
        let removals=if raw.trim().is_empty(){vec![]}else{
            serde_json::from_str::<Vec<serde_json::Value>>(raw).ok()?
        };
        let mut incoming=std::collections::HashMap::<String,PickerEntry>::new();
        let mut count=0i64;
        if let Some(values)=f.pointer("/pickers/arrayValue/values"){
            for v in values.as_array()?.iter().take(2000){
                let Some(row)=v.pointer("/mapValue/fields")else{continue;};
                let id=get_string(row,"user_id");if id.trim().is_empty(){continue;}
                count+=1;
                let code=get_string(row,"employee_code");let name=get_string(row,"display_name");
                let label=format!("{} · {}",if code.is_empty(){id}else{code},name).trim_end_matches(" · ").to_owned();
                let p=PickerEntry{generation:get_int(row,"session_generation").max(0),picklist:get_string(row,"source")=="PICKLIST",label,code:if code.is_empty(){id.to_owned()}else{code.to_owned()},name:name.to_owned(),uid:get_string(row,"firebase_uid").into(),metadata:std::array::from_fn(|i|get_string(row,["contractor_name","app_version","login_at","device_seen_at","device_id"][i]).to_owned())};
                if incoming.get(id).is_none_or(|old|p.generation>old.generation||
                    p.generation==old.generation&&old.picklist&&!p.picklist){incoming.insert(id.into(),p);}
            }
        }
        for removal in removals{
            let id=removal.get("user_id").and_then(serde_json::Value::as_str).unwrap_or("");
            let generation=removal.get("session_generation").and_then(|v|v.as_i64().or_else(||v.as_str()?.parse().ok())).unwrap_or(0);
            if !id.is_empty()&&generation>0{
                let old=self.removed.entry(id.into()).or_default();*old=(*old).max(generation);
            }
        }
        if direct{
            for (id,old) in &self.rows{
                if !incoming.contains_key(id){
                    let g=self.removed.entry(id.clone()).or_default();*g=(*g).max(old.generation);
                }
            }
        }
        let mut next=std::collections::HashMap::new();
        for (id,p) in incoming{
            if self.revoked(&id,&p.uid,p.generation){continue;}
            let mut chosen=self.rows.get(&id).filter(|old|old.generation>p.generation).cloned().unwrap_or(p);
            if let Some(old)=self.rows.get(&id).filter(|old|old.generation==chosen.generation&&old.uid==chosen.uid){
                for (i,(value,previous)) in chosen.metadata.iter_mut().zip(&old.metadata).enumerate(){if value.is_empty()&&(i!=2||!chosen.picklist&&!old.picklist){*value=previous.clone();}}
            }
            if !self.revoked(&id,&chosen.uid,chosen.generation){
                self.removed.remove(&id);next.insert(id,chosen);
            }
        }
        if !direct{
            for (id,old) in &self.rows{
                if old.picklist&&!next.contains_key(id)&&next.len()<2000&&
                    !self.revoked(id,&old.uid,old.generation){next.insert(id.clone(),old.clone());}
            }
        }
        if self.rows!=next{self.bump();}self.rows=next;Some(count)
    }
    // v195 D161: shared presence changes are a second event path, not
    // a replacement for a newer direct observation. Every kick is fenced
    // by the revoked generation; unrelated counters must not repaint.
    fn target(&self,id:&str)->Option<crate::picker_admin::Target>{
        let row=self.rows.get(id)?;let t=crate::picker_admin::Target{user:id.into(),uid:row.uid.clone(),generation:row.generation,label:row.label.clone()};
        (t.valid()&&!self.revoked(id,&t.uid,t.generation)).then_some(t)
    }
    fn revoke(&mut self,t:&crate::picker_admin::Target,g:i64){
        let old=self.removed.entry(t.user.clone()).or_default();*old=(*old).max(g);
        let old=self.removed_uid.entry(t.uid.clone()).or_default();*old=(*old).max(g);
        self.rows.retain(|id,row|!(id==&t.user&&row.generation<=g));
        self.local_fallback.remove(&t.user);self.bump();
    }
    fn apply_shared(&mut self,f:&serde_json::Value,direct_seen:bool)->Option<()>{
        use crate::ha_wire::{get_int,get_string};
        use serde_json::Value;
        if get_int(f,"schema_version")!=4||get_int(f,"version")<=0{return None;}
        let raw_rows=get_string(f,"pickers_json");
        let raw_kicks=get_string(f,"kicks_json");
        // Missing is not an authoritative empty roster. Malformed payloads
        // cannot erase existing rows or consume a newer version.
        if raw_rows.is_empty()||raw_kicks.is_empty(){return None;}
        let rows=serde_json::from_str::<Vec<Value>>(raw_rows).ok()?;
        let kicks=serde_json::from_str::<Vec<Value>>(raw_kicks).ok()?;
        if rows.len()>500||kicks.len()>4000{return None;}
        let mut incoming=std::collections::HashMap::<String,PickerEntry>::new();
        for v in rows{
            let id=v.get("user_id").and_then(Value::as_str).unwrap_or("");
            if id.trim().is_empty(){continue;}
            let get=|k:&str|v.get(k).and_then(Value::as_str).unwrap_or("");
            let g=v.get("session_generation").and_then(|v|v.as_i64().or_else(||v.as_str()?.parse().ok())).unwrap_or(0).max(0);
            let code=get("employee_code");let name=get("display_name");
            let label=format!("{} · {}",if code.is_empty(){id}else{code},name).trim_end_matches(" · ").to_owned();
            let p=PickerEntry{generation:g,picklist:get("source")=="PICKLIST",label,code:if code.is_empty(){id.to_owned()}else{code.to_owned()},name:name.to_owned(),uid:get("firebase_uid").into(),metadata:std::array::from_fn(|i|get(["contractor_name","app_version","login_at","device_seen_at","device_id"][i]).to_owned())};
            if incoming.get(id).is_none_or(|old|p.generation>old.generation||p.generation==old.generation&&old.picklist&&!p.picklist){incoming.insert(id.into(),p);}
        }
        let before=self.rows.clone();
        for k in kicks{
            let id=k.get("user_id").and_then(Value::as_str).unwrap_or("");
            let uid=k.get("firebase_uid").and_then(Value::as_str).unwrap_or("");
            let g=k.get("revoked_generation").and_then(|v|v.as_i64().or_else(||v.as_str()?.parse().ok())).unwrap_or(0);
            if g<=0{continue;}
            if !uid.trim().is_empty(){let old=self.removed_uid.entry(uid.into()).or_default();*old=(*old).max(g);}
            else if !id.trim().is_empty(){let old=self.removed.entry(id.into()).or_default();*old=(*old).max(g);}
        }
        let changed=self.shared!=incoming;
        let previous=std::mem::replace(&mut self.shared,incoming.clone());
        if !direct_seen||changed{
            // Only a real present-to-absent shared delta removes a direct row.
            // A newer direct generation survives an older shared removal.
            for (id,old) in &self.rows{
                if !incoming.contains_key(id)&&previous.get(id).is_some_and(|p|old.generation<=p.generation){
                    let tombstone=self.removed.entry(id.clone()).or_default();*tombstone=(*tombstone).max(old.generation);
                }
            }
            if !direct_seen{
                // Initial shared snapshot supplies the baseline, preserving
                // newer local PickList evidence and all tombstones.
                self.rows.retain(|id,row|incoming.contains_key(id)||row.picklist);
            }
            for (id,mut p) in incoming{
                if self.revoked(&id,&p.uid,p.generation){continue;}
                if let Some(old)=self.rows.get(&id).filter(|old|old.generation==p.generation&&old.uid==p.uid){
                    for (i,(v,prev)) in p.metadata.iter_mut().zip(&old.metadata).enumerate(){
                        // For the current exact actor, retain an already observed
                        // direct contractor; shared metadata is only its fallback.
                        if (i==0&&direct_seen&&!old.picklist&&!prev.trim().is_empty())||
                            (v.is_empty()&&(i!=2||!p.picklist&&!old.picklist)){*v=prev.clone();}
                    }
                }
                if self.rows.get(&id).is_none_or(|old|p.generation>old.generation||
                    p.generation==old.generation&&old.picklist&&!p.picklist||p.generation==old.generation&&old.uid==p.uid&&!p.picklist&&p.metadata!=old.metadata){
                    if self.rows.len()<2000||self.rows.contains_key(&id){self.rows.insert(id,p);}
                }
            }
        }
        let removed=&self.removed;let removed_uid=&self.removed_uid;
        self.rows.retain(|id,p|removed.get(id).is_none_or(|g|p.generation>*g)&&removed_uid.get(&p.uid).is_none_or(|g|p.generation>*g));
        if before!=self.rows{self.bump();}
        Some(())
    }
    fn apply_direct(&mut self,f:&serde_json::Value)->bool{
        use crate::ha_wire::{get_string,get_int};
        if get_int(f,"schema_version")!=4||get_string(f,"presence_source")!="ANDROID_SESSION_AUTHORITY"{return false;}
        let Some(array)=f.pointer("/pickers/arrayValue").and_then(|v|v.as_object())else{return false;};
        let empty=vec![];
        let values=match array.get("values"){None=>&empty,Some(v)=>match v.as_array(){Some(a)=>a,None=>return false}};
        if values.len()>2000{return false;}
        let rows:Vec<_>=values.iter().filter(|v|v.pointer("/mapValue/fields").is_some_and(|row|
            get_string(row,"status")=="PDA_READY"&&!get_string(row,"user_id").trim().is_empty())).cloned().collect();
        let event=serde_json::json!({"schema_version":{"integerValue":"4"},"reason":{"stringValue":"DIRECT_PRESENCE_LISTEN"},
            "pickers":{"arrayValue":{"values":rows}}});
        let accepted=self.apply(&event).is_some();
        if accepted{self.publication_epoch=self.publication_epoch.wrapping_add(1);}
        accepted
    }
}
// Compare exact Firestore updateTime, including sub-millisecond precision.
fn sync_revision_key(rev:&str)->Option<(i64,u32)>{
    let ms=crate::ha_wire::utc_ms(rev)?;
    let nanos=if rev.len()==20{0}else{let s=rev.get(20..rev.len()-1)?;s.parse::<u32>().ok()?.checked_mul(10u32.pow((9-s.len())as u32))?};
    Some((ms,nanos))
}
fn sync_admissible(version:i64,revision:&str,last:i64,last_revision:&str)->bool{
    let Some(next)=sync_revision_key(revision)else{return false;};
    version>0&&version>=last&&(last==0||sync_revision_key(last_revision).is_some_and(|old|next>=old))
}
impl NativeBusiness{
    pub fn roster_busy(&self)->bool{self.roster_task.is_some()}
    pub fn reap_roster(&mut self,current:Option<&AuthenticatedSession>){
        if !self.roster_task.as_ref().and_then(|t|t.join.as_ref()).is_some_and(|j|j.is_finished()){return;}
        if let Some(mut task)=self.roster_task.take(){
            let read=task.join.take().and_then(|j|j.join().ok()).flatten();
            if let Some(read)=read.filter(|_|current.is_some_and(|s|s.id_token==task.actor.id_token)&&!task.cancel.load(Ordering::Acquire)){
                self.reporter_at=now_ms();self.reporter_rows=read.reporter;
                let direct_unchanged=task.picker_serial==self.picker_serial&&task.picker_revision==self.picker.revision;
                self.manual_sync_at=0;self.manual_picker_at=0;
                if let Some(doc)=read.sync{
                    if self.apply_sync_doc(doc){self.manual_sync_at=now_ms();}
                }
                if direct_unchanged{
                    if let Some(f)=read.picker{
                        if self.picker.apply_direct(&f){self.direct_seen=true;self.picker_serial=self.picker_serial.wrapping_add(1);self.manual_picker_at=now_ms();}
                    }
                }
                // A delayed manual read cannot replace a newer regular fleet
                // observation, and never changes HA election authority.
                if task.fleet_serial==self.fleet_serial{self.manual_fleet=read.fleet;}
                self.roster_snapshot=read.lines;
            }else{self.reporter_at=0;self.reporter_rows=None;self.manual_fleet=None;self.manual_sync_at=0;self.manual_picker_at=0;self.roster_snapshot=vec![("Không xác minh được phiên đọc danh sách".into(),None,None,None)];}
        }
    }
    fn apply_sync_doc(&mut self,doc:crate::windows_realtime::SyncAgentDoc)->bool{
        use crate::ha_wire::{get_int,get_string};
        let f=doc.fields;let version=get_int(&f,"version");
        if get_int(&f,"schema_version")!=4||!sync_admissible(version,&doc.revision,self.sync_version,&self.sync_revision){return false;}
        // Roster JSON must be valid to apply its presence delta. Other
        // independent sync fields are still consumed from the exact doc.
        let roster_ok=self.picker.apply_shared(&f,self.direct_seen).is_some();
        if roster_ok{self.picker_serial=self.picker_serial.wrapping_add(1);}
        self.own_calls=crate::picker_admin::own_calls(&f,&self.ha.instance,now_ms()).unwrap_or_default();
        self.synced_fleet=crate::presence::parse_fleet_json(get_string(&f,"fleet_json"));
        self.remote_inbox.observe(get_string(&f,"remote_agent_commands_json"),&self.ha.instance,now_ms());
        self.sync_version=version;self.sync_revision=doc.revision.clone();self.activity.update(&f,&doc.revision);self.summary.cache_sync(&f,&doc.revision);
        self.sku_terminal=crate::sku_coordinator::TerminalSnapshot::from_fields(&f,&doc.revision);
        let signal=get_string(&f,"coordination_signal");
        if !signal.is_empty()&&signal!=self.coordination_signal{self.coordination_signal=signal.into();self.ha.coordinator.request_refresh();}
        let day=get_string(&f,"counter_business_day");let _=self.history.merge_shared(now_ms(),day,get_string(&f,"picker_history_json"));
        if let Some((day,n))=crate::daily_summary::sync_totals(&f){let _=self.counter_floor.observe(now_ms(),day,n);}
        roster_ok
    }
    pub fn take_log_receipt(&mut self)->Option<crate::windows_log_delivery::DriveReceipt>{self.log_receipts.pop()}
    pub fn pending_support(&self,now:i64)->Option<&crate::handoff::SupportRequest>{
        self.support_request.as_ref().filter(|r|r.id!=self.support_seen&&r.fresh(now,self.support_started))
    }
    pub fn mark_support_queued(&mut self,id:&str){
        if self.support_request.as_ref().is_some_and(|r|r.id==id){self.support_seen=id.into();self.support_request=None;}
    }
    pub fn sku_terminal_snapshot(&self)->Option<crate::sku_coordinator::TerminalSnapshot>{self.sku_terminal.clone()}
    pub fn role(&self)->crate::ha_wire::Role{self.ha.coordinator.role()}
    pub fn healthy(&self)->bool{!self.ha.stopping&&self.ha.coordinator.coordination_healthy()}
    pub fn active_pda_count(&self)->usize{self.picker.rows.len()}
    pub fn schedule_view(&self,local:crate::ha_runtime::Local)->crate::shared_schedule::View{
        crate::shared_schedule::view(self.ha.coordinator.snapshot().filter(|_|self.healthy()),local.now,local.wms_ready&&local.owned_browser)
    }
    pub fn kick_busy(&self)->bool{self.kick_task.is_some()||self.call_close_task.is_some()||self.contact_task.is_some()||self.bulk_task.is_some()||self.remote_issue.is_some()}
    pub fn own_calls(&self)->Vec<crate::picker_admin::CallRef>{
        if !self.sync.as_ref().is_some_and(|s|s.connected()){return vec![];}
        let now=now_ms();self.own_calls.iter().filter(|c|c.until>now).cloned().collect()
    }
    pub fn observation_lines(&self)->Vec<crate::picker_admin::Row>{
        let now=now_ms();
        let verified=self.direct_seen&&self.sync.as_ref().is_some_and(|s|s.connected());
        let manual_verified=self.direct_seen&&crate::roster_view::manual_fresh(self.manual_picker_at,now);
        let mut out=vec![(if verified||manual_verified{format!("PDA_READY: {}",self.picker.rows.len())}
            else{"PDA: chưa có dữ liệu trực tiếp đã xác minh".into()},None,None,None)];
        if let Some(s)=self.counter_floor.label(now){out.push((s,None,None,None));}
        if verified||manual_verified{
            let mut rows:Vec<_>=self.picker.rows.iter().map(|(id,p)|{
                let mut label=format!("PDA · PICKER · {} · {} · {} · {} · {}",p.label,p.metadata[0],p.metadata[1],p.metadata[2],p.metadata[3]);
                if let Some(a)=self.activity.picker(id,p.generation){label.push_str(&format!(" · {} · {}",a.label,crate::shared_schedule::hhmm(a.at)));}
                label.push_str(if p.picklist{" · PICKLIST"}else{" · LOGIN"});
                let activity=self.activity.picker(id,p.generation).map(|a|format!("{} · {}",a.label,crate::activity::display_time(a.at)))
                    .unwrap_or_else(||format!("Đăng nhập: {}",crate::roster_view::local_time(crate::roster_view::session_ms(&p.metadata[2]))));
                let d=crate::roster_view::detail(crate::roster_view::Filter::Picker,&p.metadata[0],&p.code,&p.name,"PICKER",&format!("{} / PDA",p.metadata[1]),&p.metadata[2],&activity,"Phiên PDA ghi nhận",if p.picklist{"PICKLIST"}else{"LOGIN"},None);
                // A manual REST observation is display-only without the
                // connected authoritative listener; never grant a kick target.
                (label,if verified{self.picker.target(id)}else{None},None,Some(d))
            }).collect();
            rows.sort_by(|a,b|a.0.cmp(&b.0).then(a.1.as_ref().map(|t|&t.user).cmp(&b.1.as_ref().map(|t|&t.user))));out.extend(rows);
        }
        if self.roster_task.is_some(){out.push(("Đang đọc danh sách từ 4 nguồn…".into(),None,None,None));}
        let manual_fresh=crate::roster_view::manual_fresh(self.roster_last,now);
        if manual_fresh{out.extend(self.roster_snapshot.iter().cloned());}
        out.push(("— Web / Reporter —".into(),None,None,None));
        if self.reporter_at>0&&now>=self.reporter_at&&now-self.reporter_at<=300_000{
            match &self.reporter_rows{Some(rows) if rows.is_empty()=>out.push(("Không có dữ liệu".into(),None,None,None)),Some(rows)=>out.extend(rows.iter().cloned()),None=>out.push(("Web không khả dụng".into(),None,None,None))}
        }else{out.push(("Chưa xác minh được Web / Reporter".into(),None,None,None));}
        let direct=if self.healthy()&&self.role()==crate::ha_wire::Role::Primary{self.fleet.as_slice()}
            else if self.sync.as_ref().is_some_and(|l|l.connected())||crate::roster_view::manual_fresh(self.manual_sync_at,now){self.synced_fleet.as_deref().unwrap_or(&[])}
            else{&[]};
        let source=if manual_fresh{self.manual_fleet.as_deref().unwrap_or(direct)}else{direct};
        let fleet=source.iter().filter(|v|v.presence.heartbeat_ms>0&&(-60_000..=crate::ha_wire::PRESENCE_FRESH_MS).contains(&now.saturating_sub(v.presence.heartbeat_ms))).cloned().collect();
        out.extend(crate::roster_view::fleet_rows_with_activity(fleet,&self.ha.instance,|id,owner|{
            self.activity.agent(id,owner).map(|a|format!("{} · {}",a.label,crate::activity::display_time(a.at)))
        }));
        if !self.activity.healthy(){out.push(("Không lưu được hàng đợi hoạt động; dữ liệu cũ được giữ nguyên.".into(),None,None,None));}
        out
    }
    fn observe_consent(&mut self,record:Option<&crate::vps_wire::Reclaim>,stream:bool){
        self.consent_stream=stream;
        self.consent=record.and_then(|r|crate::vps_reclaim::notice(&r.record,now_ms()))
            .filter(|n|n.request_id!=self.consent_terminal);
    }
    pub fn consent_notice(&self)->Option<Notice>{
        self.consent.as_ref().filter(|n|n.expires_at_ms>now_ms()&&!self.stopping()).cloned()
    }
    pub fn reap_consent(&mut self)->Option<(String,Result<bool,Error>)>{
        if !self.consent_task.as_ref()?.join.as_ref()?.is_finished(){return None;}
        let mut task=self.consent_task.take()?;
        let result=task.join.take()?.join().unwrap_or(Err(Error::HaStopUnverified));
        let id=task.id.clone();
        if result.is_ok(){
            self.consent_terminal=id.clone();
            if self.consent.as_ref().is_some_and(|n|n.request_id==id){self.consent=None;}
        }
        Some((id,result))
    }
    fn stop_consent(&mut self){
        self.consent_task=None;self.consent=None;self.consent_stream=false;self.consent_poll=0;
    }
    fn stop_sync(&mut self)->Result<(),Error>{
        if let Some(p)=self.sync.as_mut(){p.stop().map_err(|_|Error::HaStopUnverified)?;}
        self.sync=None;self.synced_fleet=None;self.fleet_observed=None;self.own_calls.clear();self.bulk_preview=None;self.direct_seen=false;self.manual_picker_at=0;self.manual_sync_at=0;self.picker_serial=self.picker_serial.wrapping_add(1);self.sku_terminal=None;self.activity.invalidate();self.summary.invalidate_sync();self.handoff=None;self.handoff_receipt=None;self.support_request=None;
        if self.consent_stream{self.consent=None;}Ok(())
    }
    fn stop_locks(&mut self){self.unlock_task=None;self.locks=None;self.lock_next=0;self.lock_backoff=2000;}
    pub fn lock_view(&self,now:i64)->Vec<crate::rate_wire::LockView>{self.locks.as_ref().map_or_else(Vec::new,|l|l.snapshot(now))}
    pub fn lock_revision(&self)->u64{self.rate_epoch.load(Ordering::Acquire)}
    pub fn unlock_busy(&self)->bool{self.unlock_task.is_some()}
    pub fn reap_unlock(&mut self)->Option<Result<bool,Error>>{if !self.unlock_task.as_ref()?.join.as_ref()?.is_finished(){return None;}let mut t=self.unlock_task.take()?;Some(t.join.take()?.join().unwrap_or(Err(Error::HaStopUnverified)))}
    pub fn network_transition(&mut self)->Result<(),Error>{
        if let Some(t)=&self.incident_task{t.cancel.store(true,Ordering::Release);}self.incident.observe_view(now_ms(),None);
        self.roster_task=None;self.roster_snapshot.clear();self.manual_fleet=None;self.reporter_task=None;self.reporter_rows=None;self.reporter_at=0;if let Some(k)=self.kick_task.as_ref(){k.cancel.store(true,Ordering::Release);}if let Some(k)=self.call_close_task.as_ref(){k.cancel.store(true,Ordering::Release);}if let Some(k)=self.contact_task.as_ref(){k.cancel.store(true,Ordering::Release);}self.bulk_preview=None;if let Some(k)=self.bulk_task.as_ref(){k.cancel.store(true,Ordering::Release);}if let Some(k)=self.remote_issue.as_ref(){k.cancel.store(true,Ordering::Release);}if let Some(k)=self.remote_claim.as_ref(){k.cancel.store(true,Ordering::Release);}
        self.ha.lease.clear();self.ha.coordinator.mark_failure();
        if self.pending.is_some(){crate::usage_guard::record_listener_event("PENDING","RECONNECT");}
        if self.sync.is_some(){crate::usage_guard::record_listener_event("HANDOFF","RECONNECT");}
        self.stop_consent();self.stop_locks();self.stop_pending()?;self.stop_sync()?;self.activity.stop();self.summary.stop();
        self.reconnect=Default::default();self.sync_next=0;self.sync_backoff=2000;
        Ok(())
    }
    pub fn sku_generation(&self,local:crate::ha_runtime::Local)->Option<String>{
        let snapshot=self.ha.coordinator.snapshot()?;
        if self.stopping()||!self.healthy()||self.role()!=crate::ha_wire::Role::Primary||
            snapshot.primary!=self.ha.instance||!local.ha(Some(snapshot))||!local.wms_ready||!local.owned_browser||
            self.ha.proof(&snapshot.generation,local.now).is_none(){return None;}
        Some(snapshot.generation.clone())
    }
    /// A confirmed new HA owner/generation, not a missing or stale snapshot.
    pub fn sku_confirmed_handover(&self,generation:&str)->bool{
        !self.stopping()&&self.healthy()&&self.ha.coordinator.snapshot().is_some_and(|s|
            !s.primary.is_empty()&&!s.generation.is_empty()&&(s.primary!=self.ha.instance||s.generation!=generation))
    }
    pub fn sku_route_authority_lost(&self,generation:&str)->bool{
        self.stopping()||self.healthy()&&(self.role()!=crate::ha_wire::Role::Primary||
            self.ha.coordinator.snapshot().is_none_or(|s|s.primary!=self.ha.instance||s.generation!=generation))
    }
    pub fn confirm_degraded(&self)->bool{self.incident.degraded()}
    pub fn observe_confirm_view(&mut self,view:Option<(bool,bool,bool)>){self.incident.observe_view(now_ms(),view);}
    pub fn pending_confirm(&self)->bool{self.pending.as_ref().is_some_and(|p|p.has_pending())}
    pub fn request_role_refresh(&mut self){self.ha.coordinator.request_refresh();}
    pub fn stopping(&self)->bool{self.ha.stopping}
    pub fn history_snapshot(&self)->String{self.history.compact_snapshot()}
    pub fn history_revision(&self)->u64{self.history.revision()}
    pub fn history_view(&self,now:i64)->history::HistoryView{self.history.view(now)}
    pub fn history_invalid_records(&self)->usize{self.history.invalid_records()}
    fn stop_pending(&mut self)->Result<(),Error>{
        if let Some(p)=self.pending.as_mut(){p.stop().map_err(|_|Error::HaStopUnverified)?;}
        self.pending=None;Ok(())
    }
    fn ready_standby(&self,now:i64)->bool{
        self.ha.coordinator.snapshot().is_some_and(|s|self.fleet.iter().any(|v|{
            let p=&v.presence;p.wms_ready&&p.heartbeat_ms>0&&
                (-60_000..=crate::ha_wire::PRESENCE_FRESH_MS).contains(&now.saturating_sub(p.heartbeat_ms))&&
                (p.instance==s.standby||p.instance==s.next_b)
        }))
    }
}
impl Drop for NativeBusiness{
    fn drop(&mut self){self.ha.lease.clear();self.incident_task=None;self.stop_consent();self.stop_locks();let _=self.stop_pending();let _=self.stop_sync();self.activity.stop();self.summary.stop();self.confirm.stop();}
}
fn now_ms()->i64{
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|d|d.as_millis().min(i64::MAX as u128) as i64).unwrap_or(0)
}
impl<'a> SessionRuntime<'a>{
    /// The main-instance mutex must already be held by the application.
    /// No live request or local write occurs until the caller chooses login/restore.
    pub fn new(paths:LocalPaths,instance:String,machine:String,firebase_key:&'a str,gateway_url:&'a str)->Result<Self,Error>{
        if instance.trim().is_empty()||machine.trim().is_empty(){return Err(Error::IdentityChanged);}
        Ok(Self{paths,instance,machine,auth:WindowsAuthTransport::new(firebase_key,gateway_url),
            store:FirestoreStore::new(WindowsSessionTransport),session:None})
    }
    pub fn session(&self)->Option<&AuthenticatedSession>{self.session.as_deref()}
    pub fn network_session(&mut self)->Result<std::sync::Arc<AuthenticatedSession>,Error>{self.refresh_if_needed()?;self.session.clone().ok_or(Error::NotAuthenticated)}
    pub fn instance_id(&self)->&str{&self.instance}
    pub fn usage_cache_dir(&self)->&std::path::Path{&self.paths.data}
    pub fn logs_dir(&self)->std::path::PathBuf{self.paths.logs.clone()}
    pub fn log_delivery(&self)->crate::windows_log_delivery::Delivery{
        crate::windows_log_delivery::Delivery::new(self.paths.data.clone(),self.instance.clone(),self.machine.clone())
    }
    pub fn log_session(&self)->Option<std::sync::Arc<AuthenticatedSession>>{self.session.clone()}
    pub fn support_actor(&mut self,refresh:bool)->Result<Arc<AuthenticatedSession>,Error>{
        if !self.session.as_ref().is_some_and(|s|crate::handoff::support_privileged(s)){return Err(Error::VerificationDenied);}
        if refresh{self.refresh_session(true)?;}
        self.require_current()?;
        self.session.clone().filter(|s|crate::handoff::support_privileged(s)).ok_or(Error::VerificationDenied)
    }
    /// The existing Worker owns job grants, account proof and catalog CAS.
    /// Authenticated read and reserved job operations never substitute a UI
    /// role flag. Reserve/manual-start require the same native HA lease.
    pub fn sku_client<'r>(&'r mut self,business:Option<&'r NativeBusiness>,local:crate::ha_runtime::Local)
        ->crate::sku_worker::Client<crate::windows_http::WindowsSkuWire,SkuProof<'r,'a>>{
        crate::sku_worker::Client{wire:crate::windows_http::WindowsSkuWire,proof:SkuProof{runtime:self,business,local}}
    }
    /// Local-only snapshot for the independent SKU lane. The actual worker
    /// rechecks the shared session before using it; no extra provider polling.
    pub fn sku_permit(&self,b:&NativeBusiness,local:crate::ha_runtime::Local,read_only:bool)->Option<SkuPermit>{
        let session=self.session.as_ref()?.clone();
        if b.stopping()||!b.ha.matches(&self.instance,&session)||session.expires_at_ms<=local.now{return None;}
        let pending=b.pending.as_ref().map(|p|p.pending_probe()).unwrap_or_else(||Arc::new(||false));
        let (generation,until)=if read_only{(String::new(),session.expires_at_ms)}else{
            let g=b.sku_generation(local)?;
            let ack=b.ha.proof(&g,local.now)?;
            (g,ack.at().saturating_add(crate::ha_wire::FAILOVER_MS).min(session.expires_at_ms))
        };
        Some(SkuPermit{session,instance:self.instance.clone(),generation,until,pending})
    }
    /// Only a pre-exported Office SKU task can request this permit. It
    /// never authorizes WMS mutation or changes role/lease authority.
    pub fn sku_worker_route_permit(&self,b:&NativeBusiness,local:crate::ha_runtime::Local,generation:&str)->Option<SkuPermit>{
        let session=self.session.as_ref()?.clone();
        let snapshot=b.ha.coordinator.snapshot()?;
        if b.sku_route_authority_lost(generation)||!b.healthy()||!b.ha.matches(&self.instance,&session)||
            snapshot.primary!=self.instance||snapshot.generation!=generation||!local.relay(Some(snapshot))||
            !local.owned_browser||session.expires_at_ms<=local.now||b.pending_confirm(){return None;}
        let ack=b.ha.proof(generation,local.now)?;
        let pending=b.pending.as_ref().map(|p|p.pending_probe()).unwrap_or_else(||Arc::new(||false));
        Some(SkuPermit{session:session.clone(),instance:self.instance.clone(),generation:generation.into(),
            until:ack.at().saturating_add(crate::ha_wire::FAILOVER_MS).min(session.expires_at_ms),pending})
    }
    pub fn request_code(&mut self,identifier:&str)->Result<(),Error>{
        if self.session.is_some(){return Err(Error::AlreadyAuthenticated);}
        auth::request_code(&mut self.auth,identifier).map_err(Error::Auth)
    }
    pub fn login(&mut self,identifier:&str,password:&str,preferred_role:Option<&str>,
        confirm_replacement:impl FnMut(&str)->bool)->Result<(),Error>{
        if self.session.is_some(){return Err(Error::AlreadyAuthenticated);}
        let hint=if preferred_role.is_none(){windows_session::load_role_hint(&self.paths.role_hints,identifier)}else{None};
        let s=session_lifecycle::login_and_claim(&mut self.auth,&mut self.store,identifier,password,preferred_role.or(hint.as_deref()),
            &self.instance,&self.machine,now_ms,confirm_replacement).map_err(Error::Shared)?;
        let privileged=auth::privileged_login(&s.login_name).is_some();
        let verifier=if privileged{windows_session::clear_session(&self.paths.exit_verifier)}
            else{windows_session::save_exit_verifier(&self.paths.exit_verifier,&s.app_user_id,password)};
        if verifier.is_err()||windows_session::save_session(&self.paths.session,&windows_session::StoredSession::from(&s)).is_err(){
            let release=session_gate::release(&mut self.store,&s.gate_session(),&self.instance);
            let _=windows_session::clear_session(&self.paths.session);
            let _=windows_session::clear_session(&self.paths.exit_verifier);
            return Err(if release.is_err(){Error::ReleaseDeferred}else{Error::LocalStorage});
        }
        // Only a fully admitted, persisted ordinary login updates the hint.
        // A failed preference write never changes authorization or login success.
        if !privileged{let _=windows_session::save_role_hint(&self.paths.role_hints,identifier,&s.role);}
        self.session=Some(std::sync::Arc::new(s));Ok(())
    }
    pub fn restore(&mut self)->Result<bool,Error>{
        if self.session.is_some(){return Err(Error::AlreadyAuthenticated);}
        let result=self.restore_inner();
        if result.is_err(){
            // Match v195: a failed restore never authorizes runtime and clears
            // the stale local session; explicit login is required to replace.
            if windows_session::clear_session(&self.paths.session).is_err(){return Err(Error::LocalStorage);}
        }
        result
    }
    fn restore_inner(&mut self)->Result<bool,Error>{
        let Some(stored)=windows_session::load_session(&self.paths.session).map_err(|_|Error::LocalStorage)?
            else{return Ok(false);};
        let s=auth::refresh(&mut self.auth,&stored.login_name,&stored.refresh_token,now_ms()).map_err(Error::Auth)?;
        // A cached role is only a hint, but a restored refresh token must not
        // silently switch the account owning this isolated local session.
        if !stored.matches_actor(&s){return Err(Error::IdentityChanged);}
        match session_gate::claim(&mut self.store,&s.gate_session(),&self.instance,&self.machine,now_ms,false)
            .map_err(|e|Error::Shared(session_lifecycle::Error::Gate(e)))?{
            session_gate::Claim::Claimed=>{},
            session_gate::Claim::Conflict{..}=>return Err(Error::Shared(session_lifecycle::Error::Conflict)),
        }
        if windows_session::save_session(&self.paths.session,&windows_session::StoredSession::from(&s)).is_err(){
            let release=session_gate::release(&mut self.store,&s.gate_session(),&self.instance);
            return Err(if release.is_err(){Error::ReleaseDeferred}else{Error::LocalStorage});
        }
        self.session=Some(std::sync::Arc::new(s));Ok(true)
    }
    pub fn refresh_if_needed(&mut self)->Result<(),Error>{self.refresh_session(false)}
    fn refresh_session(&mut self,force:bool)->Result<(),Error>{
        let old=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
        let now=now_ms();
        if !force&&old.expires_at_ms>now.saturating_add(120_000){return Ok(());}
        let next=auth::refresh(&mut self.auth,&old.login_name,&old.refresh_token,now).map_err(|e|{
            // A definitive revoked/invalid-role refresh follows the existing
            // native expiration path: stop owned business and clear only v2
            // local credentials. Transient failures remain retryable.
            if e==auth::Error::Unauthorized{Error::IdentityChanged}else{Error::Auth(e)}
        })?;
        if next.firebase_uid!=old.firebase_uid||next.app_user_id!=old.app_user_id||next.role!=old.role||
            next.base_role!=old.base_role||next.expires_at_ms<=now{return Err(Error::IdentityChanged);}
        windows_session::save_session(&self.paths.session,&windows_session::StoredSession::from(&next))
            .map_err(|_|Error::LocalStorage)?;
        self.session=Some(std::sync::Arc::new(next));Ok(())
    }
    pub fn require_current(&mut self)->Result<(),Error>{
        self.refresh_if_needed()?;
        session_lifecycle::require_current(&mut self.store,self.session.as_ref().ok_or(Error::NotAuthenticated)?,&self.instance)
            .map_err(Error::Shared)
    }
    /// Bind the already authenticated session to the existing HA transport.
    /// One explicit start per native business owner; no provider writes here.
    pub fn start_ha(&mut self)->Result<NativeHa,Error>{
        self.require_current()?;
        let session=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
        let coordinator=crate::ha_runtime::Coordinator::new(self.instance.clone()).map_err(Error::Ha)?;
        let lease=crate::ha_lease::LeaseLane::start(WindowsSessionTransport,self.instance.clone(),195)
            .map_err(|_|Error::HaStopUnverified)?;
        Ok(NativeHa{coordinator,lease,instance:self.instance.clone(),firebase_uid:session.firebase_uid.clone(),
            app_user_id:session.app_user_id.clone(),stopping:false})
    }
    /// Serialized role/presence lane; independent lease worker owns only
    /// lease/VPS-ready writes. Sample real WMS state after provider reads.
    /// Caller supplies the actual network and readiness; no UI-ready shortcut.
    pub fn ha_cycle(&mut self,ha:&mut NativeHa,mut local:impl FnMut()->crate::ha_runtime::Local,
        office:bool,mut probe:impl FnMut()->bool,mut generation:impl FnMut()->String)
        ->Result<Option<Vec<crate::presence::View>>,Error>{
        if ha.stopping{ha.lease.clear();return Err(Error::HaStopUnverified);}
        let result=(||{
            self.refresh_if_needed()?;
            let session=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
            if !ha.matches(&self.instance,&session){return Err(Error::IdentityChanged);}
            let mut wire=WindowsSessionTransport;
            if ha.coordinator.role_due(&session,local(),office){
                self.require_current()?;
                let current=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
                if !ha.matches(&self.instance,&current){return Err(Error::IdentityChanged);}
                ha.coordinator.refresh_role(&mut wire,&current,&mut local,&mut generation).map_err(Error::Ha)?;
            }
            let current=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
            ha.coordinator.update_lease_lane(&ha.lease,current.clone(),local());
            ha.coordinator.check_standby(&mut wire,&current,&mut local,&mut probe,&mut generation).map_err(Error::Ha)?;
            // A standby takeover may have changed generation; publish it
            // before any slow presence/fleet reads.
            ha.coordinator.update_lease_lane(&ha.lease,current.clone(),local());
            ha.coordinator.maintain_presence(&mut wire,&current,&self.machine,195,local()).map_err(Error::Ha)?;
            ha.coordinator.fleet(&mut wire,&current,local().now).map_err(Error::Ha)
        })();
        use crate::connection_diagnostics::{self as diag,Lane,Reason};
        let reason=match &result{
            Ok(_)=>None,
            Err(Error::NotAuthenticated|Error::IdentityChanged)=>Some(Reason::SessionRequired),
            Err(Error::Ha(StoreError::Http(status))|Error::Auth(auth::Error::Http(status)))=>Some(Reason::unexpected_http(*status)),
            Err(Error::Ha(StoreError::Transport)|Error::Auth(auth::Error::Network))=>Some(Reason::Transport),
            Err(_)=>Some(Reason::Other),
        };
        diag::report(Lane::Coordinator,reason);
        if result.is_err(){ha.coordinator.mark_failure();ha.lease.clear();}
        result
    }
    /// Stop ingress/Confirm before calling this, then stop the lease worker
    /// before releasing shared HA/presence. Failed release is retryable and
    /// never silently discards ownership or restarts a stopped lease worker.
    pub fn stop_ha(&mut self,ha:&mut NativeHa,generation:impl FnMut()->String)->Result<(),Error>{
        ha.stopping=true;
        ha.lease.stop().map_err(|_|Error::HaStopUnverified)?;
        self.refresh_if_needed()?;
        let session=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
        if !ha.matches(&self.instance,session){return Err(Error::IdentityChanged);}
        ha.coordinator.release(&mut WindowsSessionTransport,session,195,now_ms(),generation).map_err(Error::Ha)
    }
    pub fn start_business(&mut self)->Result<NativeBusiness,Error>{
        let mut history=history::History::new(self.paths.data.clone());
        history.load_day(now_ms()).map_err(|_|Error::HistoryStorage)?;
        let activity=crate::windows_activity::Runtime::load(self.paths.data.clone());
        let rate_epoch=Arc::new(AtomicU64::new(0));let mut confirm=crate::confirm_runtime::ConfirmRuntime::default();confirm.attach_rate_revision(rate_epoch.clone());
        Ok(NativeBusiness{ha:self.start_ha()?,confirm,history,incident:Default::default(),incident_task:None,locks:None,rate_epoch,lock_next:0,lock_backoff:2000,unlock_task:None,fleet:Vec::new(),fleet_observed:None,synced_fleet:None,pending:None,reconnect:crate::windows_realtime::Reconnect::default(),realtime_refresh_at:None,picker:PickerRoster::default(),sync:None,sync_next:0,sync_backoff:2000,sync_version:0,sync_revision:String::new(),coordination_signal:String::new(),direct_seen:false,counter_floor:Default::default(),sku_terminal:None,activity,summary:Default::default(),
            consent:None,consent_stream:false,consent_terminal:String::new(),consent_poll:0,consent_task:None,
            handoff:None,handoff_seen:String::new(),handoff_receipt:None,handoff_sent:None,support_started:now_ms(),support_seen:String::new(),support_request:None,log_receipts:Default::default(),roster_task:None,roster_last:0,roster_snapshot:vec![],manual_fleet:None,fleet_serial:0,manual_picker_at:0,manual_sync_at:0,reporter_task:None,reporter_last:0,reporter_at:0,reporter_rows:None,picker_serial:0,kick_task:None,kick_circuit:0,call_close_task:None,contact_task:None,bulk_task:None,bulk_preview:None,own_calls:vec![],remote_inbox:Default::default(),remote_issue:None,remote_claim:None})
    }
    /// Exact v195 AgentSync observation, available in all authenticated roles.
    /// Shared signals request an authority refresh; never grant PRIMARY.
    pub fn start_picker_kick(&mut self,b:&mut NativeBusiness,target:crate::picker_admin::Target,gateway:&'static str,wake:Arc<dyn Fn()+Send+Sync>)->Result<(),Error>{
        if b.stopping()||b.kick_busy()||now_ms()<b.kick_circuit||!b.direct_seen||!b.sync.as_ref().is_some_and(|l|l.connected())||
            !b.picker.target(&target.user).is_some_and(|t|t.same(&target)){return Err(Error::VerificationDenied);}
        self.refresh_if_needed()?;let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        if !b.ha.matches(&self.instance,&s){return Err(Error::IdentityChanged);}
        let guid=windows_session::fresh_guid().map_err(|_|Error::LocalStorage)?.replace("-","");
        let command=KickCommand{target,id:format!("single-{guid}"),refreshed:false};
        if !crate::picker_admin::request_id(&command.id){return Err(Error::LocalStorage);}
        b.kick_task=Some(launch_kick(s,self.instance.clone(),gateway,command,wake)?);Ok(())
    }
    pub fn reap_picker_kick(&mut self,b:&mut NativeBusiness,gateway:&'static str,wake:Arc<dyn Fn()+Send+Sync>)->Option<Result<bool,Error>>{
        if !b.kick_task.as_ref()?.join.as_ref()?.is_finished(){return None;}
        let mut task=b.kick_task.take()?;let result=task.join.take()?.join().unwrap_or(Err(Error::HaStopUnverified));
        if !b.ha.matches(&self.instance,self.session.as_ref()?)||b.stopping(){return Some(Err(Error::IdentityChanged));}
        match result{
            Ok((g,shared))=>{b.picker.revoke(&task.command.target,g);b.picker_serial=b.picker_serial.wrapping_add(1);Some(Ok(shared))},
            Err(Error::Auth(auth::Error::Http(401))) if !task.command.refreshed&&!task.cancel.load(Ordering::Acquire)=>{
                let retry=(||{
                    if claim_realtime_refresh(&mut b.realtime_refresh_at,std::time::Instant::now()){self.refresh_session(true)?;}
                    let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
                    if !b.ha.matches(&self.instance,&s){return Err(Error::IdentityChanged);}
                    let mut command=task.command.clone();command.refreshed=true;
                    b.kick_task=Some(launch_kick(s,self.instance.clone(),gateway,command,wake)?);Ok(())})();
                match retry{Ok(())=>None,Err(e)=>Some(Err(e))}
            },
            Err(e)=>{if matches!(e,Error::Auth(auth::Error::Http(401))){b.kick_circuit=now_ms().saturating_add(60_000);}Some(Err(e))}
        }
    }
    pub fn start_contact(&mut self,b:&mut NativeBusiness,targets:Vec<crate::picker_admin::Target>,kind:crate::picker_admin::ContactKind,wake:Arc<dyn Fn()+Send+Sync>)->Result<(),Error>{
        if b.stopping()||b.kick_busy()||!b.direct_seen||!b.sync.as_ref().is_some_and(|l|l.connected())||targets.is_empty()||targets.len()>500||
            targets.iter().any(|t|!b.picker.target(&t.user).is_some_and(|v|v.same(t))){return Err(Error::VerificationDenied);}
        self.refresh_if_needed()?;let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        if !b.ha.matches(&self.instance,&s){return Err(Error::IdentityChanged);}
        let instance=self.instance.clone();let cancel=Arc::new(AtomicBool::new(false));let flag=cancel.clone();
        let join=std::thread::Builder::new().name("supra-picker-contact".into()).spawn(move||{
            let mut store=FirestoreStore::new(WindowsSessionTransport);
            let current=||!flag.load(Ordering::Acquire)&&s.expires_at_ms>now_ms()&&session_lifecycle::require_current(&mut store,&s,&instance).is_ok()&&!flag.load(Ordering::Acquire);
            let result=crate::picker_admin::contact_batch(&mut WindowsSessionTransport,&s.gate_session(),&instance,&targets,&kind,now_ms,current,
                ||windows_session::fresh_guid().ok().map(|g|g.replace("-","")),||std::thread::sleep(std::time::Duration::from_millis(150))).map_err(Error::Ha);
            wake();result
        }).map_err(|_|Error::LocalStorage)?;
        b.contact_task=Some(ContactTask{cancel,join:Some(join)});Ok(())
    }
    pub fn reap_contact(&mut self,b:&mut NativeBusiness)->Option<Result<crate::picker_admin::ContactResult,Error>>{
        if !b.contact_task.as_ref()?.join.as_ref()?.is_finished(){return None;}
        let mut task=b.contact_task.take()?;let result=task.join.take()?.join().unwrap_or(Err(Error::HaStopUnverified));
        if !b.ha.matches(&self.instance,self.session.as_ref()?)||b.stopping(){return Some(Err(Error::IdentityChanged));}Some(result)
    }
    pub fn start_remote_issue(&mut self,b:&mut NativeBusiness,target:crate::remote_control::Target,action:Option<crate::remote_control::Action>,proof:auth::RemoteProof,wake:Arc<dyn Fn()+Send+Sync>)->Result<(),Error>{
        if b.stopping()||b.kick_busy()||!target.valid()||!b.observation_lines().iter().any(|r|r.2.as_ref()==Some(&target)){return Err(Error::VerificationDenied);}
        self.refresh_if_needed()?;let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        if !b.ha.matches(&self.instance,&s){return Err(Error::IdentityChanged);}
        let instance=self.instance.clone();let cancel=Arc::new(AtomicBool::new(false));let flag=cancel.clone();
        let join=std::thread::Builder::new().name("supra-remote-issue".into()).spawn(move||{
            let mut store=FirestoreStore::new(WindowsSessionTransport);
            let result=if flag.load(Ordering::Acquire)||s.expires_at_ms<=now_ms()||session_lifecycle::require_current(&mut store,&s,&instance).is_err()||flag.load(Ordering::Acquire){Err(Error::VerificationDenied)}
                else{auth::issue_remote(&mut WindowsAuthTransport::new("",""),&s,&instance,&target,action,&proof).map_err(Error::Auth)};
            wake();result
        }).map_err(|_|Error::LocalStorage)?;
        b.remote_issue=Some(RemoteIssueTask{cancel,join:Some(join)});Ok(())
    }
    pub fn reap_remote_issue(&mut self,b:&mut NativeBusiness)->Option<Result<(),Error>>{
        if !b.remote_issue.as_ref()?.join.as_ref()?.is_finished(){return None;}
        let mut t=b.remote_issue.take()?;let result=t.join.take()?.join().unwrap_or(Err(Error::HaStopUnverified));
        if !b.ha.matches(&self.instance,self.session.as_ref()?)||b.stopping(){return Some(Err(Error::IdentityChanged));}Some(result)
    }
    pub fn remote_cycle(&mut self,b:&mut NativeBusiness,wake:Arc<dyn Fn()+Send+Sync>)->Option<crate::remote_control::Permit>{
        if b.stopping(){return None;}
        if b.remote_claim.as_ref().and_then(|t|t.join.as_ref()).is_some_and(|j|j.is_finished()){
            let mut t=b.remote_claim.take()?;let result=t.join.take()?.join().unwrap_or(Err(Error::HaStopUnverified));
            match result{
                Ok(p) if self.session.as_ref().is_some_and(|s|b.ha.matches(&self.instance,s)&&p.valid_for(s,&self.instance,now_ms()))=>return Some(p),
                Err(Error::Auth(auth::Error::Network|auth::Error::Http(408|429|500..=599)))=>b.remote_inbox.transient(&t.hint),
                _=>{}
            }
        }
        if b.remote_claim.is_some()||!b.sync.as_ref().is_some_and(|l|l.connected()){return None;}
        let s=self.session.as_ref()?.clone();
        if !b.ha.matches(&self.instance,&s)||auth::privileged_login(&s.login_name).is_none(){return None;}
        let hint=b.remote_inbox.next(now_ms())?;
        let instance=self.instance.clone();let cancel=Arc::new(AtomicBool::new(false));let flag=cancel.clone();let h=hint.clone();
        let join=std::thread::Builder::new().name("supra-remote-claim".into()).spawn(move||{
            let mut store=FirestoreStore::new(WindowsSessionTransport);
            let result=if flag.load(Ordering::Acquire)||s.expires_at_ms<=now_ms()||session_lifecycle::require_current(&mut store,&s,&instance).is_err()||flag.load(Ordering::Acquire){Err(Error::VerificationDenied)}
                else{auth::claim_remote(&mut WindowsAuthTransport::new("",""),&s,&instance,&h,now_ms()).map_err(Error::Auth)};
            wake();result
        }).ok()?;
        b.remote_claim=Some(RemoteClaimTask{cancel,hint,join:Some(join)});None
    }
    pub fn start_bulk_preview(&mut self,b:&mut NativeBusiness,wake:Arc<dyn Fn()+Send+Sync>)->Result<(),Error>{
        if b.stopping()||b.kick_busy(){return Err(Error::VerificationDenied);}
        self.refresh_if_needed()?;let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        if !b.ha.matches(&self.instance,&s)||!crate::picker_admin::bulk_privileged(&s){return Err(Error::VerificationDenied);}
        b.bulk_preview=None;
        let targets=b.picker.rows.keys().filter_map(|id|b.picker.target(id)).collect();
        b.bulk_task=Some(launch_bulk(s,self.instance.clone(),self.auth.gateway_url().to_owned(),BulkCommand{id:None,targets,refreshed:false},wake)?);Ok(())
    }
    pub fn start_bulk_apply(&mut self,b:&mut NativeBusiness,count:usize,password:&str,wake:Arc<dyn Fn()+Send+Sync>)->Result<(),Error>{
        let now=now_ms();let preview=b.bulk_preview.take();
        if b.stopping()||b.kick_busy()||!current_bulk_preview(preview,count,now){return Err(Error::VerificationDenied);}
        if !self.session.as_ref().is_some_and(|s|b.ha.matches(&self.instance,s)&&crate::picker_admin::bulk_privileged(s)){return Err(Error::VerificationDenied);}
        self.verify_action(password)?;
        let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        if !b.ha.matches(&self.instance,&s)||!crate::picker_admin::bulk_privileged(&s)||!current_bulk_preview(preview,count,now_ms()){return Err(Error::VerificationDenied);}
        let id=format!("bulk-{}",windows_session::fresh_guid().map_err(|_|Error::LocalStorage)?.replace("-",""));
        if !crate::picker_admin::bulk_id(&id){return Err(Error::LocalStorage);}
        let targets=b.picker.rows.keys().filter_map(|id|b.picker.target(id)).collect();
        b.bulk_task=Some(launch_bulk(s,self.instance.clone(),self.auth.gateway_url().to_owned(),BulkCommand{id:Some(id),targets,refreshed:false},wake)?);Ok(())
    }
    pub fn reap_bulk(&mut self,b:&mut NativeBusiness,wake:Arc<dyn Fn()+Send+Sync>)->Option<Result<crate::picker_admin::BulkOutcome,Error>>{
        use crate::picker_admin::BulkOutcome;
        if !b.bulk_task.as_ref()?.join.as_ref()?.is_finished(){return None;}
        let mut task=b.bulk_task.take()?;let result=task.join.take()?.join().unwrap_or(Err(Error::HaStopUnverified));
        if !b.ha.matches(&self.instance,self.session.as_ref()?)||b.stopping(){return Some(Err(Error::IdentityChanged));}
        match result{
            Ok(v)=>{
                match &v{
                    BulkOutcome::Preview(n) if *n>0&&!task.cancel.load(Ordering::Acquire)=>{b.bulk_preview=Some((now_ms(),*n));},
                    BulkOutcome::Preview(0)|BulkOutcome::Applied{..}=>{
                        for t in &task.command.targets{b.picker.revoke(t,t.generation);}
                        b.picker_serial=b.picker_serial.wrapping_add(1);
                    },
                    _=>return Some(Err(Error::VerificationDenied)),
                }
                Some(Ok(v))
            },
            Err(Error::Auth(auth::Error::Http(401))) if !task.command.refreshed&&!task.cancel.load(Ordering::Acquire)=>{
                let retry=(||{self.refresh_session(true)?;let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
                    if !b.ha.matches(&self.instance,&s)||!crate::picker_admin::bulk_privileged(&s){return Err(Error::IdentityChanged);}
                    let mut command=task.command.clone();command.refreshed=true;
                    b.bulk_task=Some(launch_bulk(s,self.instance.clone(),self.auth.gateway_url().to_owned(),command,wake)?);Ok(())})();
                match retry{Ok(())=>None,Err(e)=>Some(Err(e))}
            },
            Err(e)=>Some(Err(e)),
        }
    }
    pub fn start_call_close(&mut self,b:&mut NativeBusiness,one:Option<crate::picker_admin::CallRef>,wake:Arc<dyn Fn()+Send+Sync>)->Result<(),Error>{
        if b.stopping()||b.kick_busy()||one.as_ref().is_some_and(|c|!b.own_calls().contains(c)){return Err(Error::VerificationDenied);}
        self.refresh_if_needed()?;let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        if !b.ha.matches(&self.instance,&s){return Err(Error::IdentityChanged);}
        let instance=self.instance.clone();let cancel=Arc::new(AtomicBool::new(false));let flag=cancel.clone();
        if !crate::picker_admin::contact_authorized(&s.gate_session()){return Err(Error::VerificationDenied);}
        let join=std::thread::Builder::new().name("supra-picker-call-close".into()).spawn(move||{
            let mut store=FirestoreStore::new(WindowsSessionTransport);
            let current=||!flag.load(Ordering::Acquire)&&s.expires_at_ms>now_ms()&&session_lifecycle::require_current(&mut store,&s,&instance).is_ok()&&!flag.load(Ordering::Acquire);
            let result=match one{
                Some(c)=>crate::picker_admin::resolve_one_call(&mut WindowsSessionTransport,&s.gate_session(),&instance,&c,now_ms,current),
                None=>crate::picker_admin::close_active_calls(&mut WindowsSessionTransport,&s.gate_session(),&instance,now_ms,current,||std::thread::sleep(std::time::Duration::from_millis(100)))
            }.map_err(Error::Ha);
            wake();result
        }).map_err(|_|Error::LocalStorage)?;
        b.call_close_task=Some(CallCloseTask{cancel,join:Some(join)});Ok(())
    }
    pub fn reap_call_close(&mut self,b:&mut NativeBusiness)->Option<Result<crate::picker_admin::CallCloseResult,Error>>{
        if !b.call_close_task.as_ref()?.join.as_ref()?.is_finished(){return None;}
        let mut task=b.call_close_task.take()?;let result=task.join.take()?.join().unwrap_or(Err(Error::HaStopUnverified));
        if !b.ha.matches(&self.instance,self.session.as_ref()?)||b.stopping(){return Some(Err(Error::IdentityChanged));}Some(result)
    }
    pub fn start_roster_refresh(&mut self,b:&mut NativeBusiness,wake:Arc<dyn Fn()+Send+Sync>)->Result<(),Error>{
        let now=now_ms();if b.stopping()||b.roster_busy()||b.reporter_task.is_some()||(b.roster_last>0&&now.saturating_sub(b.roster_last)<10_000){return Err(Error::VerificationDenied);}
        self.refresh_if_needed()?;let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        if !b.ha.matches(&self.instance,&s){return Err(Error::IdentityChanged);}
        let instance=self.instance.clone();let cancel=Arc::new(AtomicBool::new(false));let flag=cancel.clone();
        let actor=s.clone();let join=std::thread::Builder::new().name("supra-roster-refresh".into()).spawn(move||{let rows=roster_snapshot(&s,&instance,&flag);wake();rows}).map_err(|_|Error::LocalStorage)?;
        b.roster_last=now;b.reporter_last=now;b.reporter_at=0;b.reporter_rows=None;b.roster_snapshot.clear();b.manual_fleet=None;b.manual_picker_at=0;b.manual_sync_at=0;b.roster_task=Some(RosterTask{cancel,actor,picker_serial:b.picker_serial,picker_revision:b.picker.revision,fleet_serial:b.fleet_serial,join:Some(join)});Ok(())
    }
    // v195 existing five-minute Reporter cadence; no new timer, fleet or
    // Firestore query. Manual refresh shares the attempt throttle.
    pub fn reporter_cycle(&mut self,b:&mut NativeBusiness,wake:Arc<dyn Fn()+Send+Sync>){
        if b.reporter_task.as_ref().and_then(|t|t.join.as_ref()).is_some_and(|j|j.is_finished()){
            if let Some(mut t)=b.reporter_task.take(){
                let rows=t.join.take().and_then(|j|j.join().ok()).flatten();
                if !t.cancel.load(Ordering::Acquire)&&self.session.as_ref().is_some_and(|s|s.id_token==t.actor.id_token&&b.ha.matches(&self.instance,s)){
                    b.reporter_at=now_ms();b.reporter_rows=rows;
                }else{b.reporter_at=0;b.reporter_rows=None;}
            }
        }
        let now=now_ms();
        if b.stopping()||b.roster_task.is_some()||b.reporter_task.is_some()||(b.reporter_last>0&&now>=b.reporter_last&&now-b.reporter_last<300_000){return;}
        b.reporter_last=now;
        if self.refresh_if_needed().is_err(){b.reporter_at=0;b.reporter_rows=None;return;}
        let Some(s)=self.session.as_ref().filter(|s|b.ha.matches(&self.instance,s)).cloned()else{return;};
        let actor=s.clone();let cancel=Arc::new(AtomicBool::new(false));let flag=cancel.clone();
        match std::thread::Builder::new().name("supra-reporter-roster".into()).spawn(move||{
            let rows=if flag.load(Ordering::Acquire){None}else{crate::windows_http::fetch_reporter_roster(&s)};
            wake();rows
        }){
            Ok(join)=>b.reporter_task=Some(ReporterTask{cancel,actor,join:Some(join)}),
            Err(_)=>{b.reporter_at=0;b.reporter_rows=None;}
        }
    }
    pub fn business_sync_cycle(&mut self,b:&mut NativeBusiness,wake:std::sync::Arc<dyn Fn()+Send+Sync>,office_fallback:bool)->Result<(),Error>{
        if b.stopping()||!self.session.as_ref().is_some_and(|s|b.ha.matches(&self.instance,s)){return Err(Error::IdentityChanged);}
        let mut reclaim_event=None;
        let batch=b.sync.as_mut().and_then(|p|p.drain());
        if let Some(batch)=batch{
            if batch.invalidated{b.synced_fleet=None;b.own_calls.clear();b.bulk_preview=None;b.direct_seen=false;b.manual_picker_at=0;b.manual_sync_at=0;b.picker_serial=b.picker_serial.wrapping_add(1);b.sku_terminal=None;b.activity.invalidate();b.handoff=None;b.handoff_receipt=None;b.support_request=None;if b.consent_stream{b.consent=None;}b.ha.coordinator.request_refresh();}
            if let Some(h)=batch.handoff{b.handoff=h;}
            for r in batch.drive{b.log_receipts.push(r);}
            if let Some(r)=batch.support{b.support_request=r.filter(|r|r.id!=b.support_seen&&r.fresh(now_ms(),b.support_started));}
            reclaim_event=batch.reclaim;
            // Shared kicks and delta first, direct authority last.
            if let Some(doc)=batch.agent{b.apply_sync_doc(doc);}
            if let Some(f)=batch.picker{b.direct_seen=b.picker.apply_direct(&f);b.picker_serial=b.picker_serial.wrapping_add(1);}
        }
        if b.sync.as_ref().is_some_and(|p|p.connected()){b.sync_backoff=2000;}
        if let Some(code)=b.sync.as_ref().and_then(|p|p.finished()){
            reclaim_event=None;b.stop_sync()?;
            let (wait,next)=crate::windows_realtime::sync_retry(code,b.sync_backoff);
            b.sync_next=now_ms().saturating_add(wait);b.sync_backoff=next;
            if code==tonic::Code::Unauthenticated&&claim_realtime_refresh(&mut b.realtime_refresh_at,std::time::Instant::now()){self.refresh_session(true)?;}
        }
        let owner=self.session.as_ref().is_some_and(|s|crate::vps_reclaim::is_owner(&s.login_name,&s.role,&s.base_role));
        if owner{
            if let Some(record)=reclaim_event{b.observe_consent(record.as_ref(),true);}
            // v195 Owner-only exact-document fallback once per minute for
            // non-Internet routes; no additional REST read on Internet.
            let now=now_ms();
            if office_fallback&&(b.consent_poll==0||now<b.consent_poll||now.saturating_sub(b.consent_poll)>=60_000){
                b.consent_poll=now;
                self.refresh_if_needed()?;
                if let Some(s)=self.session.as_ref().filter(|s|b.ha.matches(&self.instance,s)){
                    if let Ok(record)=crate::vps_wire::get_request(&mut WindowsSessionTransport,s){
                        b.observe_consent(record.as_ref(),false);
                    }
                }
            }
        }else{b.stop_consent();}
        if b.sync.is_none()&&now_ms()>=b.sync_next{
            self.require_current()?;
            let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
            if !b.ha.matches(&self.instance,&s){return Err(Error::IdentityChanged);}
            match crate::windows_realtime::SyncListener::start(s,self.instance.clone(),wake){
                Ok(l)=>b.sync=Some(l),
                Err(_)=>{let(wait,next)=crate::windows_realtime::sync_retry(tonic::Code::Unavailable,b.sync_backoff);
                    b.sync_next=now_ms().saturating_add(wait);b.sync_backoff=next;}
            }
        }
        Ok(())
    }
    pub fn business_lock_cycle(&mut self,b:&mut NativeBusiness,wake:Arc<dyn Fn()+Send+Sync>)->Result<(),Error>{
        if b.stopping()||!self.session.as_ref().is_some_and(|s|b.ha.matches(&self.instance,s)){return Err(Error::IdentityChanged);}
        if let Some(l)=b.locks.as_ref(){
            if l.ready(){b.lock_backoff=2000;}
            if let Some(code)=l.finished(){
                b.locks=None;let(wait,next)=crate::windows_realtime::sync_retry(code,b.lock_backoff);
                b.lock_next=now_ms().saturating_add(wait);b.lock_backoff=next;
                if code==tonic::Code::Unauthenticated&&claim_realtime_refresh(&mut b.realtime_refresh_at,std::time::Instant::now()){self.refresh_session(true)?;}
            }
        }
        if b.locks.is_none()&&now_ms()>=b.lock_next{
            self.require_current()?;let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
            if !b.ha.matches(&self.instance,&s){return Err(Error::IdentityChanged);}
            match crate::windows_realtime::LockListener::start(s,b.rate_epoch.clone(),wake){
                Ok(l)=>b.locks=Some(l),
                Err(_)=>{let(wait,next)=crate::windows_realtime::sync_retry(tonic::Code::Unavailable,b.lock_backoff);b.lock_next=now_ms().saturating_add(wait);b.lock_backoff=next;}
            }
        }Ok(())
    }
    pub fn start_unlock(&mut self,b:&mut NativeBusiness,key:&str,wake:Arc<dyn Fn()+Send+Sync>)->Result<bool,Error>{
        if b.stopping()||b.unlock_task.is_some()||!b.lock_view(now_ms()).iter().any(|v|v.key==key){return Ok(false);}
        self.refresh_if_needed()?;let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        if !b.ha.matches(&self.instance,&s){return Err(Error::IdentityChanged);}
        let instance=self.instance.clone();let key=key.to_owned();let id=key.clone();
        let epoch=b.rate_epoch.clone();let cancel=Arc::new(AtomicBool::new(false));let flag=cancel.clone();
        let join=std::thread::Builder::new().name("supra-picker-unlock".into()).spawn(move||{
            let result=(||{
                if flag.load(Ordering::Acquire){return Ok(false);}
                let mut store=FirestoreStore::new(WindowsSessionTransport);
                session_lifecycle::require_current(&mut store,&s,&instance).map_err(Error::Shared)?;
                let ok=crate::rate_wire::Limiter::default().unlock_guarded(&mut WindowsSessionTransport,&s,&key,now_ms,
                    ||!flag.load(Ordering::Acquire)&&epoch.load(Ordering::Acquire)%2==1).map_err(Error::Ha)?;
                if ok{epoch.fetch_add(2,Ordering::AcqRel);}Ok(ok)
            })();wake();result
        }).map_err(|_|Error::HaStopUnverified)?;
        b.unlock_task=Some(ConsentTask{id,cancel,join:Some(join)});Ok(true)
    }
    pub fn discover_handoff(&mut self,b:&NativeBusiness,local:crate::ha_runtime::Local)->Result<Vec<crate::presence::View>,Error>{
        self.require_current()?;let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
        if !b.healthy()||!b.ha.matches(&self.instance,s)||!crate::handoff::owner(s)||!local.relay(b.ha.coordinator.snapshot()){return Err(Error::VerificationDenied);}
        let mut rows=crate::presence::query_fresh(&mut WindowsSessionTransport,&s.gate_session(),b.ha.coordinator.snapshot(),now_ms(),50,"D157_HANDOFF_DISCOVERY").map_err(Error::Ha)?;
        rows.retain(|v|v.presence.wms_ready);rows.sort_by(|a,b|a.machine.cmp(&b.machine).then(a.user.cmp(&b.user)));Ok(rows)
    }
    pub fn request_handoff(&mut self,b:&mut NativeBusiness,target:&str,local:crate::ha_runtime::Local,id:&str)->Result<(),Error>{
        let rows=self.discover_handoff(b,local)?;
        let row=rows.iter().find(|v|v.presence.instance==target).ok_or(Error::BrowserUnavailable)?;
        let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
        if !crate::handoff::create(&mut WindowsSessionTransport,s,&self.instance,id,row,now_ms).map_err(Error::Ha)?{return Err(Error::VerificationDenied);}
        b.handoff_sent=Some((id.into(),now_ms().saturating_add(crate::handoff::TTL)));Ok(())
    }
    pub fn handoff_status(&self,b:&mut NativeBusiness)->Option<&'static str>{
        let (id,deadline)=b.handoff_sent.as_ref()?;
        if let Some(h)=b.handoff.as_ref().filter(|h|&h.id==id&&h.requester==self.instance){
            let message=match h.status.as_str(){"SUCCESS" if !h.generation.is_empty()=>Some("Đã nhận xác nhận chuyển Agent chính."),"FAILED"=>Some("Máy đích chưa chuyển được Agent chính."),_=>None};
            if message.is_some(){b.handoff_sent=None;return message;}
        }
        if now_ms()>=*deadline{b.handoff_sent=None;return Some("Chưa nhận được kết quả chuyển Agent chính.");}None
    }
    pub fn target_handoff_cycle(&mut self,b:&mut NativeBusiness,mut local:impl FnMut()->crate::ha_runtime::Local,
        mut preflight:impl FnMut()->bool,generation:impl FnMut()->String)->Result<(),Error>{
        use crate::handoff;
        if let Some((r,g))=b.handoff_receipt.clone(){
            let l=local();
            if !r.pending(l.now)||b.handoff.as_ref().is_none_or(|h|!h.same_request(&r)||h.status!="PENDING"){b.handoff_receipt=None;return Ok(());}
            if !l.wms_ready||!l.owned_browser||!l.safe_handoff||b.ha.proof(&g,l.now).is_none(){return Ok(());}
            self.require_current()?;let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
            if !b.ha.matches(&self.instance,s){return Err(Error::IdentityChanged);}
            b.handoff_receipt=None;
            let _=handoff::complete(&mut WindowsSessionTransport,s,&r,&self.instance,Some(&g),"PRIMARY_TRANSFERRED",now_ms).map_err(Error::Ha)?;return Ok(());
        }
        let Some(r)=b.handoff.clone().filter(|r|r.target==self.instance&&r.pending(now_ms())&&r.id!=b.handoff_seen)else{return Ok(());};
        if !local().safe_handoff||b.pending_confirm(){return Ok(());}
        self.require_current()?;let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        if !b.ha.matches(&self.instance,&s){return Err(Error::IdentityChanged);}
        b.handoff_seen=r.id.clone();
        match b.ha.coordinator.targeted(&mut WindowsSessionTransport,&s,&r,&mut local,&mut preflight,generation){
            Ok(Some(g))=>{b.ha.coordinator.update_lease_lane(&b.ha.lease,s.clone(),local());b.handoff_receipt=Some((r,g));Ok(())},
            Ok(None)=>{let _=handoff::complete(&mut WindowsSessionTransport,&s,&r,&self.instance,None,"TARGET_NOT_READY",now_ms).map_err(Error::Ha)?;Ok(())},
            Err(e)=>{b.ha.coordinator.mark_failure();b.ha.lease.clear();Err(Error::Ha(e))}
        }
    }
    /// A modeless consent is a one-shot independent task, not a PRIMARY
    /// transition. Recheck the shared Agent session and existing exact CAS.
    /// No thread runs while there is no explicit Owner click.
    pub fn start_consent_decision(&mut self,b:&mut NativeBusiness,id:&str,decision:crate::vps_wire::Decision,
        wake:Arc<dyn Fn()+Send+Sync>)->Result<bool,Error>{
        if b.stopping()||b.consent_task.is_some()||!b.consent_notice().is_some_and(|n|n.request_id==id){return Ok(false);}
        self.refresh_if_needed()?;
        let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        if !b.ha.matches(&self.instance,&s){return Err(Error::IdentityChanged);}
        if !crate::vps_reclaim::is_owner(&s.login_name,&s.role,&s.base_role){return Ok(false);}
        let instance=self.instance.clone();let request_id=id.to_owned();let task_id=request_id.clone();
        let cancel=Arc::new(AtomicBool::new(false));let flag=cancel.clone();
        let join=std::thread::Builder::new().name("supra-owner-consent".into()).spawn(move||{
            let result=(||{
                if flag.load(Ordering::Acquire){return Ok(false);}
                let mut store=FirestoreStore::new(WindowsSessionTransport);
                session_lifecycle::require_current(&mut store,&s,&instance).map_err(Error::Shared)?;
                crate::vps_wire::decide_with_clock(&mut WindowsSessionTransport,&s,&request_id,decision,
                    ||if flag.load(Ordering::Acquire){0}else{now_ms()}).map_err(Error::Ha)
            })();
            wake();result
        }).map_err(|_|Error::HaStopUnverified)?;
        b.consent_task=Some(ConsentTask{id:task_id,cancel,join:Some(join)});Ok(true)
    }
    /// Source v195 D129/D149/D161: any current authenticated Agent can
    /// choose the schedule; no click can directly seize PRIMARY.
    pub fn schedule_action(&mut self,b:&mut NativeBusiness,action:crate::shared_schedule::Action,
        mut local:crate::ha_runtime::Local,generation:impl FnMut()->String)->Result<bool,Error>{
        use crate::shared_schedule as s;
        self.require_current()?;
        let session=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        if b.stopping()||!b.ha.matches(&self.instance,&session){return Err(Error::IdentityChanged);}
        local.now=now_ms();let mut wire=WindowsSessionTransport;
        let outcome=s::execute(&mut wire,&session.gate_session(),&self.instance,action,local.now,
            local.wms_ready&&local.owned_browser,now_ms).map_err(Error::Ha)?;
        if !outcome.accepted{b.ha.coordinator.request_refresh();return Ok(false);}
        // Refresh authority after the canonical write; no stale lease is
        // usable by the Confirm/SKU lanes while the result is uncertain.
        b.ha.lease.clear();b.stop_pending()?;b.ha.coordinator.request_refresh();
        let sample=||crate::ha_runtime::Local{now:now_ms(),..local};
        b.ha.coordinator.refresh_role(&mut wire,&session,sample,generation).map_err(Error::Ha)?;
        b.ha.coordinator.update_lease_lane(&b.ha.lease,session.clone(),sample());
        let snap=b.ha.coordinator.snapshot().ok_or(Error::BrowserUnavailable)?;
        if snap.schedule_key!=outcome.state.key||snap.relay_override_until_ms!=outcome.state.until||
            (outcome.changed&&(snap.schedule_decision!=outcome.state.decision||snap.decision_boundary_ms!=outcome.state.boundary)){
            return Ok(false);
        }
        s::project(&mut wire,&session.gate_session(),&self.instance,&outcome,now_ms()).map_err(Error::Ha)?;
        // An optional hint is never the authority. If it fails, current
        // canonical schedule and Android projection remain committed.
        let _=s::signal(&mut wire,&session.gate_session(),&outcome,action,now_ms);
        Ok(true)
    }
    /// Activity delivery is independent of Confirm/ACK and starts only for
    /// pending local events. The worker re-verifies the current shared session.
    pub fn record_manual_activity(&self,b:&mut NativeBusiness,confirm:bool){
        if !b.stopping(){
            if let Some(s)=self.session.as_ref().filter(|s|b.ha.matches(&self.instance,s)&&s.expires_at_ms>now_ms()){
                b.activity.record_agent(s,&self.instance,confirm,now_ms());
            }
        }
    }
    pub fn business_activity_cycle(&self,b:&mut NativeBusiness,wake:std::sync::Arc<dyn Fn()+Send+Sync>){
        if !b.stopping(){
            if let Some(s)=self.session.as_ref().filter(|s|b.ha.matches(&self.instance,s)){
                b.activity.tick(s.clone(),self.instance.clone(),wake,now_ms());
            }
        }
    }
    pub fn business_summary_cycle(&self,b:&mut NativeBusiness,local:crate::ha_runtime::Local,wake:std::sync::Arc<dyn Fn()+Send+Sync>){
        let generation=self.pending_owner(b,local).map(|o|o.generation);
        if let Some(s)=self.session.as_ref().filter(|s|b.ha.matches(&self.instance,s)){
            let _=b.history.load_day(local.now);
            let fleet=b.fleet_observed.as_ref().filter(|(g,at)|generation.as_ref()==Some(g)&&(0..=330_000).contains(&local.now.saturating_sub(*at))).map(|_|b.fleet.as_slice());
            if let Some((day,n))=b.summary.tick(s.clone(),self.instance.clone(),generation,fleet,b.picker.publication_epoch,b.sync.as_ref().and_then(|s|s.picker_projection()),||b.picker.fallback_snapshot(),||b.history.compact_snapshot(),wake,local.now){let _=b.counter_floor.observe(local.now,&day,n);}
        }
    }
    pub fn business_ha_cycle(&mut self,b:&mut NativeBusiness,local:impl FnMut()->crate::ha_runtime::Local,
        office:bool,probe:impl FnMut()->bool,generation:impl FnMut()->String)
        ->Result<Option<Vec<crate::presence::View>>,Error>{
        let result=self.ha_cycle(&mut b.ha,local,office,probe,generation);
        match &result{
            Ok(Some(rows))=>{b.fleet=rows.clone();b.fleet_observed=b.ha.coordinator.snapshot().filter(|s|s.primary==b.ha.instance).map(|s|(s.generation.clone(),now_ms()));b.fleet_serial=b.fleet_serial.wrapping_add(1);b.manual_fleet=None;},
            Err(_)=>{b.fleet.clear();b.fleet_observed=None;b.fleet_serial=b.fleet_serial.wrapping_add(1);b.manual_fleet=None;b.stop_pending()?;},
            _=>{},
        }
        result
    }
    /// Determine ingress identity from actual session/role/lease; a UI flag
    /// or an open socket alone cannot make a stream owner.
    fn pending_owner(&self,b:&NativeBusiness,local:crate::ha_runtime::Local)->Option<crate::confirm_queue::Owner>{
        let s=self.session.as_ref()?;
        let snapshot=b.ha.coordinator.snapshot()?;
        if b.ha.stopping||!b.ha.matches(&self.instance,s)||s.expires_at_ms<=local.now||
            !b.ha.coordinator.coordination_healthy()||b.ha.coordinator.role()!=crate::ha_wire::Role::Primary||
            snapshot.primary!=self.instance||!local.relay(Some(snapshot))||
            b.ha.proof(&snapshot.generation,local.now).is_none(){return None;}
        Some(crate::confirm_queue::Owner{firebase_uid:s.firebase_uid.clone(),app_user:s.app_user_id.clone(),
            generation:snapshot.generation.clone(),instance:self.instance.clone()})
    }
    /// Wake the single application worker for actual pending work, owner
    /// changes, completed REST or a due watchdog/reconnect; no network I/O.
    pub fn confirm_incident_cycle(&mut self,b:&mut NativeBusiness,local:crate::ha_runtime::Local,allow_worker:bool,wake:Arc<dyn Fn()+Send+Sync>)->Option<bool>{
        let mut result=None;
        if b.incident_task.as_ref().and_then(|t|t.join.as_ref()).is_some_and(|j|j.is_finished()){
            if let Some(mut task)=b.incident_task.take(){
                let ok=task.join.take().is_some_and(|j|j.join().unwrap_or(false));
                b.incident.complete(&task.report,ok);result=Some(ok);
            }
        }
        if !allow_worker||b.stopping()||b.incident_task.is_some(){return result;}
        let Some(owner)=self.pending_owner(b,local)else{return result;};
        let Some(s)=self.session.as_ref().cloned()else{return result;};
        let standby=b.ready_standby(local.now);
        let Some(report)=b.incident.begin(local.now,local.wms_ready,||windows_session::fresh_guid().ok())else{return result;};
        let sent=report.clone();let instance=self.instance.clone();let machine=self.machine.clone();
        let cancel=Arc::new(AtomicBool::new(false));let flag=cancel.clone();
        match std::thread::Builder::new().name("supra-confirm-incident".into()).spawn(move||{
            let current=||!flag.load(Ordering::Acquire)&&s.expires_at_ms>now_ms();
            let accepted=current()&&session_lifecycle::require_current(&mut FirestoreStore::new(WindowsSessionTransport),&s,&instance).is_ok()&&current()&&
                crate::windows_http::confirm_incident(&s,&instance,&owner.generation,&machine,standby,&sent);
            wake();accepted
        }){
            Ok(join)=>b.incident_task=Some(IncidentTask{cancel,report,join:Some(join)}),
            Err(_)=>{b.incident.complete(&report,false);result=Some(false);}
        }
        result
    }
    pub fn business_confirm_due(&self,b:&mut NativeBusiness,local:crate::ha_runtime::Local)->bool{
        if b.ha.stopping{return false;}
        let owner=self.pending_owner(b,local);
        let fast=crate::usage_guard::allow_fast_path();
        if let Some(p)=b.pending.as_ref(){
            if owner.as_ref()!=Some(p.owner())||!fast||p.has_pending()||p.finished().is_some(){return true;}
        }else if fast&&owner.as_ref().is_some_and(|o|b.reconnect.due(o,local.now)){return true;}
        let poll=crate::confirm_runtime::PollState{
            listener_connected:b.pending.as_ref().is_some_and(|p|p.connected()),
            active_pda:b.active_pda_count()>0,
            resilience:crate::usage_guard::counts().is_some_and(|c|c.resilience<2000),
        };
        b.confirm.needs_cycle(owner.as_ref(),local.now,poll)
    }
    fn reconcile_pending(&mut self,b:&mut NativeBusiness,local:&impl Fn()->crate::ha_runtime::Local,
        wake:std::sync::Arc<dyn Fn()+Send+Sync>)->Result<(Option<crate::confirm_runtime::ListenerBatch>,bool),Error>{
        let sample=||{let mut l=local();l.now=now_ms();l};
        let Some(owner)=self.pending_owner(b,sample())else{b.stop_pending()?;return Ok((None,false));};
        if b.pending.as_ref().is_some_and(|p|p.owner()!=&owner){b.stop_pending()?;}
        let batch=b.pending.as_mut().and_then(|p|p.drain());
        if !crate::usage_guard::allow_fast_path(){b.stop_pending()?;return Ok((batch,false));}
        // Deliver already queued work before terminal stream handling,
        // forced refresh or new network admission. The existing Confirm
        // authority still verifies the current owner before any mutation.
        if batch.is_some(){
            let connected=b.pending.as_ref().is_some_and(|p|p.connected());
            if connected{b.reconnect.accepted();}
            if b.pending.as_ref().is_some_and(|p|p.finished().is_some()){
                // After the last batch, process terminal state promptly.
                // This is a local signal, not another provider query.
                wake();
            }
            return Ok((batch,connected));
        }
        if let Some(p)=b.pending.as_ref(){
            if p.connected(){b.reconnect.accepted();}
            if let Some(code)=p.finished(){
                if !p.has_pending(){
                    b.stop_pending()?;
                    b.reconnect.failed(code,now_ms());
                    if code==tonic::Code::Unauthenticated&&claim_realtime_refresh(&mut b.realtime_refresh_at,std::time::Instant::now()){self.refresh_session(true)?;}
                }
            }
        }
        if b.pending.is_none()&&b.reconnect.due(&owner,now_ms()){
            self.require_current()?;
            let session=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
            let l=sample();
            let proof=b.ha.proof(&owner.generation,l.now);
            let allowed=self.pending_owner(b,l).as_ref()==Some(&owner)&&
                b.ha.coordinator.verify_ingress(&mut WindowsSessionTransport,&session,l,proof.as_ref()).map_err(Error::Ha)?;
            if !allowed||self.pending_owner(b,sample()).as_ref()!=Some(&owner){
                return Ok((None,false));
            }
            match crate::windows_realtime::PendingListener::start(session,owner,wake){
                Ok(listener)=>b.pending=Some(listener),
                Err(_)=>b.reconnect.failed(tonic::Code::Unavailable,now_ms()),
            }
        }
        let connected=b.pending.as_ref().is_some_and(|p|p.connected());
        Ok((batch,connected))
    }
    /// Bind native Confirm to the real protected browser and accepted HA
    /// generation; only durable ACK outcomes enter isolated local history.
    pub fn business_confirm_cycle(&mut self,b:&mut NativeBusiness,web:Option<&mut crate::windows_browser_runtime::WebSession>,
        local:impl Fn()->crate::ha_runtime::Local,
        wake:std::sync::Arc<dyn Fn()+Send+Sync>,network:&str,token:impl FnMut()->String,sku_cancel:Option<&AtomicBool>)
        ->Result<crate::confirm_runtime::CycleResult,Error>{
        self.refresh_if_needed()?;
        let session=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
        if b.ha.stopping||!b.ha.matches(&self.instance,session){return Err(Error::IdentityChanged);}
        let agent=session.login_name.clone();
        let (listener,connected)=self.reconcile_pending(b,&local,wake)?;
        let poll=crate::confirm_runtime::PollState{listener_connected:connected,active_pda:b.active_pda_count()>0,
            resilience:crate::usage_guard::counts().is_some_and(|c|c.resilience<2000)};
        let generation=b.ha.coordinator.snapshot().map(|s|s.generation.clone()).unwrap_or_default();
        let instance=b.ha.instance.clone();
        let standby=b.ready_standby(now_ms());
        let lease=&b.ha.lease;
        let mut unavailable=crate::confirm_pipeline::UnavailableWeb;
        let (browser,mut ready):(&mut dyn crate::confirm_pipeline::Web,crate::confirm_pipeline::Readiness)=
            match web.and_then(|w|w.prepare_confirm().ok()){
                Some((browser,ready))=>(browser,ready),
                None=>(&mut unavailable,crate::confirm_pipeline::Readiness{ready:false,login_required:false,
                    ready_standby:false,recent_populated_view:false,degraded:true}),
            };
        ready.ready_standby=standby;
        ready.recent_populated_view|=b.incident.recent_populated(now_ms());
        ready.degraded|=b.incident.degraded();
        let sample_ready=local();
        ready.ready=ready.ready&&!b.incident.degraded()&&sample_ready.owned_browser&&sample_ready.wms_ready;
        ready.degraded|=!ready.ready;
        let wms_ready=ready.ready;
        let proof=||lease.proof(&instance,&generation,now_ms());
        // Losing WMS revokes mutation readiness, not the independent
        // verified ingress lease. Keep the v195 not-ready ACK path alive.
        // HA role/presence refresh remains on its existing cadence.
        let sample=||{let mut l=local();l.now=now_ms();
            if !wms_ready{l.wms_ready=false;l.owned_browser=false;}l};
        let history_error=std::cell::Cell::new(false);
        let contractors=if b.sync.as_ref().is_some_and(|l|l.connected())||crate::roster_view::manual_fresh(b.manual_sync_at,now_ms()){b.picker.contractor_snapshot()}else{Default::default()};
        b.confirm.set_contractors(contractors.clone());
        let history=std::cell::RefCell::new(&mut b.history);
        let summary=&mut b.summary;
        let counter_floor=std::cell::RefCell::new(&mut b.counter_floor);
        let picker=std::cell::RefCell::new(&mut b.picker);
        let activity=std::cell::RefCell::new(&mut b.activity);
        let was_degraded=b.incident.degraded();
        let mut browser=crate::confirm_incident::ObservedWeb{inner:browser,health:&mut b.incident,now:now_ms};
        let mut durable=|doc:&crate::confirm_wire::Pending,out:&crate::confirm_wire::Outcome|{
            if let Some(w)=doc.work(){
                summary.ack(w.created_ms);
                counter_floor.borrow_mut().ack(now_ms(),matches!(out.result.as_str(),"CONFIRMED"|"ALREADY_CONFIRMED"));
                if picker.borrow().accepts_activity(w){activity.borrow_mut().observe(w,Some(&out.result),now_ms());}
                picker.borrow_mut().observe(w);
            }
            if history.borrow_mut().record_ack(now_ms(),&agent,doc,out).is_err(){history_error.set(true);}
        };
        self.refresh_if_needed()?;
        let before=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        let mut result=self.confirm_cycle(&mut b.confirm,&mut b.ha.coordinator,&mut WindowsSessionTransport,
            &sample,&proof,&mut browser,ready,poll,listener,network,token,crate::usage_guard::reserve_resilience,
            |fields|picker.borrow_mut().apply(fields),|w|{
                counter_floor.borrow_mut().received(now_ms());
                if let Some(cancel)=sku_cancel{cancel.store(true,Ordering::Release);}
                if picker.borrow().accepts_activity(w){activity.borrow_mut().observe(w,None,now_ms());}
                picker.borrow_mut().observe(w);
                let contractor=contractors.get(&(w.picker_user_id.clone(),w.picker_uid.clone(),w.session_generation)).map(String::as_str).unwrap_or("");
                if history.borrow_mut().record_pending_with_contractor(now_ms(),&agent,w,contractor).is_err(){history_error.set(true);}
            },&mut durable)?;
        let observed_now=now_ms();
        for (at,confirmed) in result.stats.local_outcomes.drain(..){
            counter_floor.borrow_mut().outcome(observed_now,at,confirmed);
        }
        // The rejected token never reaches a verification read. Refresh on
        // the existing coalesced owner lane, then rebind authority and resume
        // only the exact interrupted ACK before this business cycle returns.
        let refresh_needed=result.stats.ack_auth_failed||matches!(result.rest_error,Some(StoreError::Http(401|403)));
        if refresh_needed&&claim_realtime_refresh(&mut b.realtime_refresh_at,std::time::Instant::now()){
            self.refresh_session(true)?;
            let next=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
            if result.stats.ack_auth_failed&&next.id_token!=before.id_token&&b.ha.matches(&self.instance,&next){
                let context=crate::confirm_wire::AckContext{instance:&self.instance,machine:&self.machine,network};
                let mut roles=WindowsSessionTransport;
                let mut authority=crate::confirm_authority::Bound::new(&next,&self.instance,&mut self.store,&mut roles,&mut b.ha.coordinator,&sample,&proof);
                b.confirm.recover_rejected(&next,&context,&mut authority,&mut WindowsSessionTransport,&mut result.stats,now_ms(),
                    |ms|std::thread::sleep(std::time::Duration::from_millis(ms)),&mut durable);
            }
            b.ha.coordinator.request_refresh();
        }
        drop(durable);drop(activity);drop(picker);drop(history);drop(browser);
        if b.incident.degraded()!=was_degraded{b.ha.coordinator.request_refresh();}
        b.activity.flush();
        if !b.ha.coordinator.coordination_healthy(){lease.clear();b.stop_pending()?;}
        if history_error.get(){return Err(Error::HistoryStorage);}
        Ok(result)
    }
    /// Caller stops ingress before joining REST, lease and shared role.
    pub fn stop_business(&mut self,b:&mut NativeBusiness,generation:impl FnMut()->String)->Result<(),Error>{
        b.ha.stopping=true;b.ha.lease.clear();
        b.roster_task=None;b.roster_snapshot.clear();b.manual_fleet=None;b.reporter_task=None;b.reporter_rows=None;b.reporter_at=0;b.kick_task=None;b.call_close_task=None;b.contact_task=None;b.bulk_task=None;b.bulk_preview=None;b.remote_issue=None;b.remote_claim=None;b.incident_task=None;b.stop_consent();b.stop_locks();
        let pending=b.stop_pending();let sync=b.stop_sync();b.activity.stop();b.summary.stop();b.confirm.stop();
        let ha=self.stop_ha(&mut b.ha,generation);pending.and(sync).and(ha)
    }
    /// Serialized session worker only. Refresh before borrowing session and
    /// bind the production Firestore store to the Confirm authority adapter.
    /// No scheduler is started by this operation.
    pub fn with_confirm_authority<T:crate::firestore_session::Transport,L:Fn()->crate::ha_runtime::Local,
        A:Fn()->Option<crate::ha_lease::AckProof>,R>(&mut self,roles:&mut T,coordinator:&mut crate::ha_runtime::Coordinator,
        local:L,ack:A,run:impl FnOnce(&AuthenticatedSession,&mut crate::confirm_authority::Bound<'_,FirestoreStore<WindowsSessionTransport>,T,L,A>)->R)->Result<R,Error>{
        self.refresh_if_needed()?;
        let session=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
        let mut bound=crate::confirm_authority::Bound::new(session,&self.instance,&mut self.store,roles,coordinator,local,ack);
        Ok(run(session,&mut bound))
    }
    /// Compose the existing native session, HA authority, Firestore adapters,
    /// shared rate limiter and serialized browser owner. The caller must
    /// supply real readiness, listener and lease proof, never UI flags.
    pub fn confirm_cycle<T:crate::firestore_session::Transport,L:Fn()->crate::ha_runtime::Local,
        A:Fn()->Option<crate::ha_lease::AckProof>>(&mut self,confirm:&mut crate::confirm_runtime::ConfirmRuntime,
        coordinator:&mut crate::ha_runtime::Coordinator,roles:&mut T,local:L,ack:A,
        web:&mut dyn crate::confirm_pipeline::Web,ready:crate::confirm_pipeline::Readiness,
        poll:crate::confirm_runtime::PollState,listener:Option<crate::confirm_runtime::ListenerBatch>,
        network:&str,token:impl FnMut()->String,reserve:impl FnMut()->bool,
        presence:impl FnMut(&serde_json::Value)->Option<i64>,observed:impl FnMut(&crate::confirm_wire::Work),
        durable:impl FnMut(&crate::confirm_wire::Pending,&crate::confirm_wire::Outcome))
        ->Result<crate::confirm_runtime::CycleResult,Error>{
        self.refresh_if_needed()?;
        let session=self.session.as_ref().ok_or(Error::NotAuthenticated)?.clone();
        let context=crate::confirm_wire::AckContext{instance:&self.instance,machine:&self.machine,network};
        let mut authority=crate::confirm_authority::Bound::new(&session,&self.instance,&mut self.store,roles,coordinator,local,ack);
        Ok(confirm.cycle(session.clone(),&context,&mut authority,&mut WindowsSessionTransport,
            &mut WindowsSessionTransport,WindowsSessionTransport,web,ready,poll,listener,
            now_ms,token,|ms|std::thread::sleep(std::time::Duration::from_millis(ms)),reserve,presence,observed,durable))
    }
    /// For logout, protected exit, and protected Web unlock. Ordinary
    /// accounts verify locally; privileged accounts use the existing server
    /// proof route. No UI-only bypass and no cached success across actions.
    pub fn verify_action(&mut self,password:&str)->Result<(),Error>{
        let privileged=auth::privileged_login(&self.session.as_ref().ok_or(Error::NotAuthenticated)?.login_name).is_some();
        let verified=if privileged{
            self.require_current()?;
            auth::reauth_privileged(&mut self.auth,self.session.as_ref().ok_or(Error::NotAuthenticated)?,password)
                .map_err(Error::Auth)?
        }else{
            let s=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
            windows_session::verify_exit_password(&self.paths.exit_verifier,&s.app_user_id,password)
        };
        if verified{Ok(())}else{Err(Error::VerificationDenied)}
    }
    /// Definitive replacement/identity change is not explicit logout:
    /// never delete another version's shared record. Only clear local proof.
    pub fn expire_local(&mut self)->Result<(),Error>{
        self.session=None;
        let cleared=windows_session::clear_session(&self.paths.session).is_ok();
        let verifier=windows_session::clear_session(&self.paths.exit_verifier).is_ok();
        if cleared&&verifier{Ok(())}else{Err(Error::LocalStorage)}
    }
    pub(crate) fn start_owned_host(&mut self)->Result<OwnedHost,Error>{
        self.require_current()?;
        let base=self.paths.install.parent().and_then(|p|p.parent()).ok_or(Error::LocalStorage)?;
        OwnedHost::start(base,&self.paths.runtime).map_err(|_|Error::BrowserUnavailable)
    }
    pub(crate) fn unlock_owned_host(&mut self,window:&HostWindow,password:&str)->Result<(),Error>{
        let session=self.session.as_ref().ok_or(Error::NotAuthenticated)?;
        if auth::privileged_login(&session.login_name).is_none(){self.require_current()?;}
        self.verify_action(password)?;
        window.unlock().map_err(|_|Error::BrowserUnavailable)
    }
    /// Caller must first stop business work and release HA/presence resources
    /// using the existing coordinator. This method requires fresh proof itself.
    pub fn logout(&mut self,password:&str)->Result<(),Error>{
        self.logout_after(password,|_|Ok(()))
    }
    /// A single successful password/OTP proof, then stop owned runtime before
    /// releasing the shared session. Do not consume privileged OTP twice.
    pub fn logout_after(&mut self,password:&str,stop:impl FnOnce(&mut Self)->Result<(),Error>)->Result<(),Error>{
        self.verify_action(password)?;
        self.finish_logout(stop)
    }
    pub fn execute_remote(&mut self,permit:crate::remote_control::Permit,stop:impl FnOnce(&mut Self)->Result<(),Error>)->Result<bool,Error>{
        self.require_current()?;
        if !self.session.as_ref().is_some_and(|s|permit.valid_for(s,&self.instance,now_ms())){return Err(Error::VerificationDenied);}
        match permit.action(){crate::remote_control::Action::Logout=>{self.finish_logout(stop)?;Ok(false)},crate::remote_control::Action::Exit=>{stop(self)?;Ok(true)}}
    }
    fn finish_logout(&mut self,stop:impl FnOnce(&mut Self)->Result<(),Error>)->Result<(),Error>{
        stop(self)?;
        let s=self.session.take().ok_or(Error::NotAuthenticated)?;
        let released=session_gate::release(&mut self.store,&s.gate_session(),&self.instance).is_ok();
        let cleared=windows_session::clear_session(&self.paths.session).is_ok();
        let verifier_cleared=windows_session::clear_session(&self.paths.exit_verifier).is_ok();
        if !cleared||!verifier_cleared{return Err(Error::LocalStorage);}
        if !released{return Err(Error::ReleaseDeferred);}
        Ok(())
    }
}

pub struct SkuProof<'r,'a>{runtime:&'r mut SessionRuntime<'a>,business:Option<&'r NativeBusiness>,local:crate::ha_runtime::Local}
impl crate::sku_worker::SessionProof for SkuProof<'_,'_>{
    fn prepare(&mut self,generation:Option<&str>)->Result<String,crate::sku_publish::Error>{
        use crate::sku_publish::Error as E;
        if let Some(g)=generation{
            self.runtime.require_current().map_err(|_|E::WorkerRejected)?;
            let b=self.business.ok_or(E::WorkerRejected)?;
            let mut local=self.local;local.now=now_ms();
            let s=self.runtime.session().ok_or(E::WorkerRejected)?;
            if !b.ha.matches(&self.runtime.instance,s)||b.sku_generation(local).as_deref()!=Some(g)||b.pending_confirm(){
                return Err(E::WorkerRejected);
            }
        }else{self.runtime.refresh_if_needed().map_err(|_|E::WorkerRejected)?;}
        let s=self.runtime.session().ok_or(E::WorkerRejected)?;
        if s.expires_at_ms<=now_ms(){return Err(E::WorkerRejected);}
        Ok(s.id_token.clone())
    }
}

#[cfg(test)]
mod picker_convergence_tests{
    use super::*;
    #[test]fn single_picker_gateway_reuses_command_and_never_falls_back_on_http_denial(){
        use crate::auth::{Transport,Endpoint,Response,Error};
        use serde_json::{json,Value};
        struct Fixture{responses:std::collections::VecDeque<Result<Response,Error>>,calls:Vec<(Endpoint,Value)>}
        impl Transport for Fixture{
            fn post(&mut self,e:Endpoint,b:&Value,bearer:Option<&str>)->Result<Response,Error>{
                if e==Endpoint::PickerRevoke{assert_eq!(bearer,Some("fixture-token"));}
                if e==Endpoint::Gateway{assert!(bearer.is_none());assert_eq!(b["id_token"],"fixture-token");}
                self.calls.push((e,b.clone()));self.responses.pop_front().expect("unexpected provider call")
            }
        }
        let s=AuthenticatedSession{id_token:"fixture-token".into(),refresh_token:"fixture-refresh".into(),
            firebase_uid:"fixture".into(),app_user_id:"fixture".into(),login_name:"fixture".into(),
            role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:i64::MAX};
        let target=crate::picker_admin::Target{user:"picker".into(),uid:"uid".into(),generation:2,label:"fixture".into()};
        let id="single-0123456789abcdef0123456789abcdef";
        let body=json!({"ok":true,"status":"android_session_revoked","session_signal":"PUBLISHED_AFTER_AUTHORITY",
            "request_id":id,"user_id":"picker","firebase_uid":"uid","revoked_generation":3});
        let mut f=Fixture{responses:[Err(Error::Network),Ok(Response{status:200,body:body.clone()})].into(),calls:vec![]};
        assert_eq!(auth::revoke_picker(&mut f,&s,&target,"rust",id),Ok(3));
        assert_eq!(f.calls.len(),2);assert_eq!(f.calls[1].0,Endpoint::Gateway);
        assert_eq!(f.calls[1].1["action"],"agent_picker_revoke_one");
        for key in ["request_id","user_id","firebase_uid","revoked_generation","agent_instance_id"]{assert_eq!(f.calls[0].1[key],f.calls[1].1[key]);}
        for status in [401,403,404,500]{
            let mut f=Fixture{responses:[Ok(Response{status,body:Value::Null})].into(),calls:vec![]};
            assert_eq!(auth::revoke_picker(&mut f,&s,&target,"rust",id),Err(Error::Http(status)));assert_eq!(f.calls.len(),1);
        }
        let mut wrong=body;wrong["request_id"]=json!("single-ffffffffffffffffffffffffffffffff");
        let mut f=Fixture{responses:[Err(Error::Network),Ok(Response{status:200,body:wrong})].into(),calls:vec![]};
        assert_eq!(auth::revoke_picker(&mut f,&s,&target,"rust",id),Err(Error::InvalidResponse));
    }
    #[test]fn bulk_preview_matches_count_and_expires_without_clock_wrap(){
        assert!(current_bulk_preview(Some((1000,3)),3,1000));
        assert!(current_bulk_preview(Some((1000,3)),3,61000));
        assert!(!current_bulk_preview(Some((1000,3)),3,61001));
        assert!(!current_bulk_preview(Some((1000,3)),3,999));
        assert!(!current_bulk_preview(Some((1000,3)),2,1001));
        assert!(!current_bulk_preview(Some((1000,0)),0,1001));
        assert!(!current_bulk_preview(None,3,1001));
        assert!(!current_bulk_preview(Some((i64::MIN,3)),3,i64::MAX));
    }use serde_json::json;
    fn direct(g:i64)->serde_json::Value{json!({"schema_version":{"integerValue":"4"},"presence_source":{"stringValue":"ANDROID_SESSION_AUTHORITY"},"pickers":{"arrayValue":{"values":[{"mapValue":{"fields":{"user_id":{"stringValue":"p"},"status":{"stringValue":"PDA_READY"},"session_generation":{"integerValue":g.to_string()}}}}]}}})}
    fn shared(rows:serde_json::Value,kicks:serde_json::Value)->serde_json::Value{json!({"schema_version":{"integerValue":"4"},"version":{"integerValue":"1"},"pickers_json":{"stringValue":rows.to_string()},"kicks_json":{"stringValue":kicks.to_string()}})}
    #[test]fn realtime_refresh_is_shared_and_bounded_to_five_seconds(){
        let t=std::time::Instant::now();let mut last=None;
        assert!(claim_realtime_refresh(&mut last,t));
        assert!(!claim_realtime_refresh(&mut last,t));
        assert!(!claim_realtime_refresh(&mut last,t+std::time::Duration::from_millis(4999)));
        assert!(claim_realtime_refresh(&mut last,t+std::time::Duration::from_secs(5)));
        assert!(!claim_realtime_refresh(&mut last,t+std::time::Duration::from_millis(5001)));
        let mut new_actor=None;assert!(claim_realtime_refresh(&mut new_actor,t));
    }
    #[test]fn contractor_snapshot_prefers_direct_and_ignores_revoked_generation(){
        let mut r=PickerRoster::default();
        let mut f=direct(9);let item=&mut f["pickers"]["arrayValue"]["values"][0]["mapValue"]["fields"];
        item["firebase_uid"]=json!({"stringValue":"fixture"});
        item["contractor_name"]=json!({"stringValue":"direct contractor"});
        assert!(r.apply_direct(&f));
        let old=shared(json!([{"user_id":"p","firebase_uid":"fixture","session_generation":9,"contractor_name":"shared contractor"}]),json!([]));
        r.apply_shared(&old,true).unwrap();
        assert_eq!(r.contractor_snapshot().get(&("p".into(),"fixture".into(),9)).map(String::as_str),Some("direct contractor"));
        r.removed.insert("p".into(),9);assert!(r.contractor_snapshot().is_empty());
        let mut next=direct(10);
        let item=&mut next["pickers"]["arrayValue"]["values"][0]["mapValue"]["fields"];
        item["firebase_uid"]=json!({"stringValue":"fixture"});
        item["contractor_name"]=json!({"stringValue":"new contractor"});
        assert!(r.apply_direct(&next));r.apply_shared(&old,true).unwrap();
        let names=r.contractor_snapshot();
        assert_eq!(names.get(&("p".into(),"fixture".into(),10)).map(String::as_str),Some("new contractor"));
    }
    #[test]fn shared_kick_and_delta_fence_newer_direct_generation(){
        let mut r=PickerRoster::default();
        let old=shared(json!([{"user_id":"p","session_generation":10}]),json!([]));
        assert!(r.apply_shared(&old,false).is_some());assert_eq!(r.rows["p"].generation,10);
        assert!(r.apply_direct(&direct(11)));
        assert!(r.apply_shared(&shared(json!([]),json!([{"user_id":"p","revoked_generation":10}])),true).is_some());
        assert_eq!(r.rows["p"].generation,11);
        assert!(r.apply_shared(&shared(json!([]),json!([{"user_id":"p","revoked_generation":11}])),true).is_some());
        assert!(r.rows.is_empty());assert!(r.apply_direct(&direct(11)));assert!(r.rows.is_empty());
        assert!(r.apply_direct(&direct(12)));assert_eq!(r.rows["p"].generation,12);
        assert!(r.apply_shared(&old,true).is_some());assert_eq!(r.rows["p"].generation,12);
    }
    #[test]fn direct_presence_accepts_only_ready_authority_and_keeps_device_id(){
        let mut r=PickerRoster::default();let mut f=direct(9);
        let item=&mut f["pickers"]["arrayValue"]["values"][0]["mapValue"]["fields"];
        item["device_id"]=json!({"stringValue":"synthetic-device"});
        item["source"]=json!({"stringValue":"PICKLIST"});
        item["firebase_uid"]=json!({"stringValue":"fixture"});
        assert!(r.apply_direct(&f));assert_eq!(r.rows["p"].metadata[4],"synthetic-device");
        assert!(r.rows["p"].picklist);
        let mut stale=f.clone();stale["presence_source"]=json!({"stringValue":"LEGACY"});
        assert!(!r.apply_direct(&stale));assert_eq!(r.rows["p"].generation,9);
        let mut empty=f;empty["pickers"]["arrayValue"]["values"][0]["mapValue"]["fields"]["status"]=json!({"stringValue":"OFFLINE"});
        assert!(r.apply_direct(&empty));assert!(r.rows.is_empty());assert!(r.target("p").is_none());
    }
    #[test]fn exact_sync_revision_rejects_delayed_equal_version(){
        let a="2026-12-09T01:00:00.123456789Z";let b="2026-12-09T01:00:00.123456790Z";
        assert!(sync_admissible(9,b,9,a));assert!(!sync_admissible(9,a,9,b));
        assert!(!sync_admissible(8,b,9,a));assert!(sync_admissible(9,b,9,b));
        assert!(!sync_admissible(10,"malformed",9,b));assert!(!sync_admissible(0,b,0,""));
    }
    #[test]fn shared_uid_kicks_survive_missing_user_and_stale_replay(){
        let mut r=PickerRoster::default();let mut f=direct(10);
        f["pickers"]["arrayValue"]["values"][0]["mapValue"]["fields"]["firebase_uid"]=json!({"stringValue":"fixture-uid"});
        assert!(r.apply_direct(&f));let before=r.revision;
        let kick=shared(json!([]),json!([{"firebase_uid":"fixture-uid","revoked_generation":10}]));
        assert!(r.apply_shared(&kick,true).is_some());assert!(r.rows.is_empty());assert_ne!(r.revision,before);
        let empty=shared(json!([]),json!([]));r.apply_shared(&empty,true).unwrap();
        assert!(r.apply_direct(&f));assert!(r.rows.is_empty());
        f["pickers"]["arrayValue"]["values"][0]["mapValue"]["fields"]["session_generation"]=json!({"integerValue":"11"});
        assert!(r.apply_direct(&f));assert_eq!(r.rows["p"].generation,11);
        r.apply_shared(&kick,true).unwrap();assert_eq!(r.rows["p"].generation,11);
    }
    #[test]fn unchanged_shared_and_malformed_direct_do_not_erase_live_rows(){
        let mut r=PickerRoster::default();
        let empty=shared(json!([]),json!([]));r.apply_shared(&empty,false).unwrap();
        assert!(r.apply_direct(&direct(9)));r.apply_shared(&empty,true).unwrap();
        assert_eq!(r.rows["p"].generation,9);
        let mut bad=direct(9);bad["pickers"]["arrayValue"]["values"]=json!("invalid");
        assert!(!r.apply_direct(&bad));assert_eq!(r.rows["p"].generation,9);
        assert!(r.apply_shared(&json!({}),true).is_none());assert_eq!(r.rows["p"].generation,9);
    }
}
