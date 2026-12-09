//! Local diagnostic stream. v195 uses agent-complete.log, 2 MiB and four rolled files.
//! Only fixed event codes and numeric counters cross this boundary: no account,
//! WMS payload, token, password, raw error, or browser content is accepted.
use std::{fs::{self,OpenOptions},io::{self,Write},path::{Path,PathBuf},sync::{Arc,mpsc::{self,SyncSender,TrySendError},atomic::{AtomicBool,AtomicU64,Ordering}},thread};
pub(crate) const LIMIT:u64=2*1024*1024;
pub(crate) const ROLLED:usize=4;
#[derive(Clone,Copy,Debug)]
pub enum Code{Start,StartupFailed,Stop,Restore,CodeRequest,Login,Logout,Exit,WebOpen,WebCheck,WebProtect,WebUnlock,WebStop,ManualSearch,ManualConfirm,SkuRefresh,SkuManual,NetworkRefresh,Schedule,RosterRefresh,PickerKick,HandoffRefresh,HandoffSend,PickerUnlock,HaTransition,NetworkTransition,ConfirmPending,ConfirmAcked,ConfirmDeferred,ConfirmForeignTerminal,ConfirmControlAck,ConfirmRestError,ConfirmIncident,ConfirmDegraded,D157PrimaryHealth,D157SecondaryHealth,SessionRevoked,ActionFailed,LogDropped,LogPruned,LogPruneDeferred,SupportRequest,WebMonitorMode,WebMonitorHealth,WebMonitorPicklists,WebMonitorTables,WebMonitorChecks,WebMonitorFrames,WebMonitorRole,WebMonitorResourceAvailable,WebMonitorCpuTenths,WebMonitorRamMiB,WebMonitorProcesses,WebVisualClass,WebVisualWhite,WebVisualDark,WebVisualDominant,WebVisualDomReady,WebVisualSkipped,UsageExport,ConnectionStarted,ConnectionChanged,ConnectionOngoing,ConnectionRecovered,ConnectionDuration,ConnectionRepeats,ConnectionHttpStatus,ConnectionCanonicalStatus,WmsEpoch,WmsDirty,WmsReloadReason,WmsReloadIssuedAge,WmsReloadPassAge,WmsReloadResult,WmsSearchInitialHash,WmsSearchFinalHash,WmsSearchFlags,WmsSearchCodes,WmsStepFlags,WmsSelected,WmsBaseline,WmsTerminalBudget,WmsTerminalElapsed,WmsTerminalSamples,WmsTerminalExceptions,WmsTerminalSignal,WmsFreshSuccess,WmsFreshError,WmsVisibleTerminal,WmsSameBaseline,WmsMutatedBaseline,WmsNewTerminal,WmsConfirmedMarkers,WmsTargetStage,WmsTargetCount,WmsTargetState,WmsPageStage,WmsPageSize,WmsPageCountsA,WmsPageCountsB,WmsDropped,QuotaWarning,QuotaReads,QuotaWrites,QuotaDeletes}
pub(crate) fn name(i:usize)->String{if i==0{"agent-complete.log".into()}else{format!("agent-complete.log.{i}")}}
struct Writer{dir:PathBuf,limit:u64}
impl Writer{
    fn append(&self,bytes:&[u8])->io::Result<()>{
        fs::create_dir_all(&self.dir)?;
        let p=self.dir.join(name(0));
        let len=match fs::metadata(&p){Ok(m)=>m.len(),Err(e) if e.kind()==io::ErrorKind::NotFound=>0,Err(e)=>return Err(e)};
        if len.saturating_add(bytes.len() as u64)>self.limit&&len>0{
            for i in (0..ROLLED).rev(){
                let a=self.dir.join(name(i));let b=self.dir.join(name(i+1));
                if a.exists(){
                    match fs::remove_file(&b){Ok(())=>{},Err(e) if e.kind()==io::ErrorKind::NotFound=>{},Err(e)=>return Err(e)}
                    fs::rename(a,b)?;
                }
            }
        }
        let mut f=OpenOptions::new().create(true).append(true).open(p)?;
        f.write_all(bytes)?;f.flush()
    }
}
type Record=(i64,Code,u64);
type Snapshot=Box<dyn FnOnce(&Path)+Send+'static>;
enum Message{Record(Record),Quota(i64,crate::usage_guard::Warning),Snapshot(Snapshot)}
fn line(out:&mut Vec<u8>,(at,code,count):Record){
    let stamp=crate::confirm_wire::utc_stamp(at).unwrap_or_else(||at.to_string());
    let _=writeln!(out,"{} RUST {:?} count={}",stamp,code,count);
}
/// One bounded local diagnostic for failures before the normal worker log
/// exists, or after it has joined. No provider operation and no raw error.
pub fn record_startup_failure(dir:&Path,kind:u64)->io::Result<()>{
    if !matches!(kind,1|2){return Err(io::Error::new(io::ErrorKind::InvalidInput,"STARTUP_FAILURE_CODE"));}
    let mut bytes=Vec::with_capacity(128);
    line(&mut bytes,(crate::usage_guard::now_ms(),Code::StartupFailed,kind));
    Writer{dir:dir.to_path_buf(),limit:LIMIT}.append(&bytes)
}
// One message writes the complete warning as contiguous, typed numeric lines.
fn quota_lines(out:&mut Vec<u8>,at:i64,w:crate::usage_guard::Warning){
    line(out,(at,Code::QuotaWarning,u64::from(w.level)*10+if w.document_aware{1}else{0}));
    line(out,(at,Code::QuotaReads,w.counts.reads));
    line(out,(at,Code::QuotaWrites,w.counts.writes));
    line(out,(at,Code::QuotaDeletes,w.counts.deletes));
}
pub struct Log{sender:Option<SyncSender<Message>>,join:Option<thread::JoinHandle<()>>,dropped:Arc<AtomicU64>,failed:Arc<AtomicBool>}
impl Log{
    pub fn start(dir:PathBuf)->Self{
        let(tx,rx)=mpsc::sync_channel::<Message>(256);
        let dropped=Arc::new(AtomicU64::new(0));let failed=Arc::new(AtomicBool::new(false));
        let d=dropped.clone();let f=failed.clone();
        let join=thread::Builder::new().name("supra-rust-diagnostics".into()).spawn(move||{
            let writer=Writer{dir,limit:LIMIT};
            let mut batch=Vec::with_capacity(16*1024);
            let mut last_record_at=0;
            while let Ok(first)=rx.recv(){
                batch.clear();
                for message in std::iter::once(first).chain(rx.try_iter().take(127)){
                    match message{
                        Message::Record(r)=>{last_record_at=r.0;line(&mut batch,r);},
                        Message::Quota(at,w)=>{last_record_at=at;quota_lines(&mut batch,at,w);},
                        Message::Snapshot(seal)=>{
                            if !batch.is_empty(){
                                let wrote=writer.append(&batch).is_ok();batch.clear();
                                if !wrote{f.store(true,Ordering::Release);continue;}
                            }
                            seal(&writer.dir);
                        }
                    }
                }
                let lost=d.swap(0,Ordering::AcqRel);
                // Use the last dequeued timestamp, not the wall clock after a potentially slow seal.
                if lost>0&&last_record_at>0{line(&mut batch,(last_record_at,Code::LogDropped,lost));}
                else if lost>0{d.fetch_add(lost,Ordering::Relaxed);}
                if !batch.is_empty()&&writer.append(&batch).is_err(){f.store(true,Ordering::Release);}
            }
        }).ok();
        if join.is_none(){failed.store(true,Ordering::Release);}
        let x=Self{sender:Some(tx),join,dropped,failed};x.record(Code::Start,1);x
    }
    pub fn record(&self,code:Code,count:u64){
        if let Some(tx)=&self.sender{
            match tx.try_send(Message::Record((crate::usage_guard::now_ms(),code,count))){
                Ok(())=>{},Err(TrySendError::Full(_))=>{self.dropped.fetch_add(1,Ordering::Relaxed);},
                Err(TrySendError::Disconnected(_))=>{self.failed.store(true,Ordering::Release);}
            }
        }
    }
    pub(crate) fn quota_warning(&self,warning:crate::usage_guard::Warning){
        if let Some(tx)=&self.sender{
            match tx.try_send(Message::Quota(crate::usage_guard::now_ms(),warning)){
                Ok(())=>{},Err(TrySendError::Full(_))=>{self.dropped.fetch_add(1,Ordering::Relaxed);},
                Err(TrySendError::Disconnected(_))=>{self.failed.store(true,Ordering::Release);}
            }
        }
    }
    pub(crate) fn snapshot(&self,seal:impl FnOnce(&Path)+Send+'static)->bool{
        self.sender.as_ref().is_some_and(|tx|tx.try_send(Message::Snapshot(Box::new(seal))).is_ok())
    }
    pub(crate) fn snapshot_checked(&self,seal:impl FnOnce(&Path)->io::Result<()>+Send+'static)->bool{
        let failed=self.failed.clone();
        let queued=self.snapshot(move|dir|{if seal(dir).is_err(){failed.store(true,Ordering::Release);}});
        if !queued{self.failed.store(true,Ordering::Release);}
        queued
    }
    /// Shutdown-only ordered barrier: no new producers and no dropped seal on a full queue.
    pub(crate) fn snapshot_final_checked(&self,seal:impl FnOnce(&Path)->io::Result<()>+Send+'static)->bool{
        let failed=self.failed.clone();
        let queued=self.sender.as_ref().is_some_and(|tx|tx.send(Message::Snapshot(Box::new(move|dir|{if seal(dir).is_err(){failed.store(true,Ordering::Release);}}))).is_ok());
        if !queued{self.failed.store(true,Ordering::Release);}
        queued
    }
    pub fn finish(mut self)->io::Result<()>{
        if let Some(tx)=self.sender.take(){if tx.send(Message::Record((crate::usage_guard::now_ms(),Code::Stop,1))).is_err(){self.failed.store(true,Ordering::Release);}}
        if self.join.take().is_some_and(|j|j.join().is_err()){self.failed.store(true,Ordering::Release);}
        if self.failed(){Err(io::Error::other("LOG_FLUSH_UNVERIFIED"))}else{Ok(())}
    }
    pub fn failed(&self)->bool{self.failed.load(Ordering::Acquire)}
}
impl Drop for Log{
    fn drop(&mut self){self.record(Code::Stop,1);self.sender.take();if let Some(j)=self.join.take(){let _=j.join();}}
}
/// Open the fixed current local log, not an arbitrary command or a provider URL.
#[cfg(windows)]
pub fn open_current(dir:&Path)->io::Result<()>{
    use std::os::windows::ffi::OsStrExt;
    #[link(name="shell32")]
    extern "system"{fn ShellExecuteW(hwnd:*mut std::ffi::c_void,verb:*const u16,file:*const u16,
        parameters:*const u16,directory:*const u16,show:i32)->isize;}
    let path=dir.join(name(0));
    if !path.is_file(){return open_folder(dir);}
    let file:Vec<u16>=path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let verb:Vec<u16>="open".encode_utf16().chain(std::iter::once(0)).collect();
    if unsafe{ShellExecuteW(std::ptr::null_mut(),verb.as_ptr(),file.as_ptr(),std::ptr::null(),std::ptr::null(),1)}>32{Ok(())}
    else{Err(io::Error::other("LOG_OPEN_FAILED"))}
}
pub fn open_folder(dir:&Path)->io::Result<()>{
    fs::create_dir_all(dir)?;
    std::process::Command::new("explorer.exe").arg(dir).spawn().map(|_|())
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn startup_failure_is_fixed_numeric_only(){
        let dir=std::env::temp_dir().join(format!("supra-startup-log-{}-{}",std::process::id(),crate::usage_guard::now_ms()));
        assert!(record_startup_failure(&dir,999).is_err());assert!(!dir.exists());
        record_startup_failure(&dir,1).expect("synthetic startup log");
        let result=fs::read_to_string(dir.join(name(0))).expect("synthetic startup record");
        assert!(result.trim_end().ends_with(" RUST StartupFailed count=1"));
        let _=fs::remove_dir_all(dir);
    }
    #[test]fn checked_snapshot_reports_failed_local_seal(){
        let dir=std::env::temp_dir().join(format!("supra-log-checked-{}-{}",std::process::id(),crate::usage_guard::now_ms()));
        let log=Log::start(dir.clone());
        assert!(log.snapshot_checked(|_|Err(io::Error::other("fixture"))));
        let(tx,rx)=mpsc::channel();
        assert!(log.snapshot(move|_|{let _=tx.send(());}));
        rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        assert!(log.failed());drop(log);let _=fs::remove_dir_all(dir);
    }
    #[test]
    fn quota_warning_is_contiguous_numeric_only(){
        let mut out=Vec::new();quota_lines(&mut out,1700000000000,crate::usage_guard::Warning{counts:crate::usage_guard::Counts{reads:31500,writes:4,deletes:2,resilience:0},level:70,document_aware:true});
        let text=String::from_utf8(out).unwrap();let codes=text.lines().map(|s|s.split_once(" RUST ").unwrap().1).collect::<Vec<_>>();
        assert_eq!(codes,vec!["QuotaWarning count=701","QuotaReads count=31500","QuotaWrites count=4","QuotaDeletes count=2"]);
    }
    #[test]
    fn bounded_roll_and_only_typed_records(){
        let dir=std::env::temp_dir().join(format!("supra-rust-log-{}-{}",std::process::id(),crate::usage_guard::now_ms()));
        let w=Writer{dir:dir.clone(),limit:64};
        for _ in 0..8{w.append(&[b'x';48]).unwrap();}
        assert_eq!(fs::read_dir(&dir).unwrap().count(),5);
        assert!(fs::metadata(dir.join(name(0))).unwrap().len()<=64);
        let mut b=Vec::new();line(&mut b,(1700000000000,Code::Login,1));
        assert!(String::from_utf8(b).unwrap().contains("RUST Login count=1"));
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn event_lane_flushes_on_shutdown(){
        let dir=std::env::temp_dir().join(format!("supra-rust-log-lane-{}",std::process::id()));
        let _=fs::remove_dir_all(&dir);
        {let log=Log::start(dir.clone());log.record(Code::ConfirmAcked,3);}
        let out=fs::read_to_string(dir.join(name(0))).unwrap();
        assert!(out.contains("ConfirmAcked count=3"));assert!(out.contains("Stop count=1"));
        fs::remove_dir_all(dir).unwrap();
    }
}
