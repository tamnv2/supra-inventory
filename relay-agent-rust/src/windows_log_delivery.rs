//! D173: v195 AgentLogUploadBridge scheduled/manual gateway delivery.
//! No extra polling, no credential on disk, no C# log path access. Only
//! the existing typed Rust diagnostic records and confirmed Drive receipts.
#![cfg(windows)]
use crate::{auth::AuthenticatedSession,windows_logs::{self,Log},windows_session,usage_guard};
use serde_json::{Value,json};
use sha2::{Sha256,Digest};
use std::{fs::{self,File},io::{self,BufRead,BufReader,Read},path::{Path,PathBuf},sync::{Arc,mpsc,atomic::{AtomicBool,Ordering}},thread::{self,JoinHandle},time::Duration};
const MAX_CONTENT:usize=512*1024;
const MAX_FILE:u64=MAX_CONTENT as u64*2+4096;
const MAX_PENDING:usize=128;
const SLOTS:[i64;10]=[0,6,8,10,12,14,16,18,20,22];
const RETRY:i64=15*60_000;
const MAX_TIMED_RETRIES:u8=4;
fn retry_due(at:i64,retries:u8,now:i64)->bool{at>0&&now>=at&&retries<MAX_TIMED_RETRIES}
fn invalid()->io::Error{io::Error::other("AGENT_LOG_PENDING_INVALID")}
fn digest(s:&str)->String{format!("{:x}",Sha256::digest(s.as_bytes()))}
fn stamp(ms:i64)->io::Result<String>{crate::confirm_wire::utc_stamp(ms).ok_or_else(invalid)}
fn typed_line(s:&str)->Option<i64>{
    let (at,tail)=s.split_once(" RUST ")?;
    let (code,count)=tail.split_once(" count=")?;
    if !matches!(code,"Start"|"Stop"|"Restore"|"CodeRequest"|"Login"|"Logout"|"Exit"|"WebOpen"|"WebCheck"|"WebProtect"|"WebUnlock"|"WebStop"|
        "ManualSearch"|"ManualConfirm"|"SkuRefresh"|"SkuManual"|"NetworkRefresh"|"Schedule"|"RosterRefresh"|"PickerKick"|"HandoffRefresh"|"HandoffSend"|"PickerUnlock"|
        "HaTransition"|"NetworkTransition"|"ConfirmPending"|"ConfirmAcked"|"ConfirmDeferred"|"ConfirmForeignTerminal"|"ConfirmControlAck"|
        "ConfirmRestError"|"ConfirmIncident"|"ConfirmDegraded"|"WebMonitorMode"|"WebMonitorHealth"|"WebMonitorPicklists"|"WebMonitorTables"|"WebMonitorChecks"|"WebMonitorFrames"|"WebMonitorRole"|"WebMonitorResourceAvailable"|"WebMonitorCpuTenths"|"WebMonitorRamMiB"|"WebMonitorProcesses"|"WebVisualClass"|"WebVisualWhite"|"WebVisualDark"|"WebVisualDominant"|"WebVisualDomReady"|"WebVisualSkipped"|"UsageExport"|"ConnectionStarted"|"ConnectionChanged"|"ConnectionOngoing"|"ConnectionRecovered"|"ConnectionDuration"|"ConnectionRepeats"|"ConnectionHttpStatus"|"ConnectionCanonicalStatus"|"WmsEpoch"|"WmsDirty"|"WmsReloadReason"|"WmsReloadIssuedAge"|"WmsReloadPassAge"|"WmsReloadResult"|"WmsSearchInitialHash"|"WmsSearchFinalHash"|"WmsSearchFlags"|"WmsSearchCodes"|"WmsStepFlags"|"WmsSelected"|"WmsBaseline"|"WmsTerminalBudget"|"WmsTerminalElapsed"|"WmsTerminalSamples"|"WmsTerminalExceptions"|"WmsTerminalSignal"|"WmsFreshSuccess"|"WmsFreshError"|"WmsVisibleTerminal"|"WmsSameBaseline"|"WmsMutatedBaseline"|"WmsNewTerminal"|"WmsConfirmedMarkers"|"WmsTargetStage"|"WmsTargetCount"|"WmsTargetState"|"WmsPageStage"|"WmsPageSize"|"WmsPageCountsA"|"WmsPageCountsB"|"WmsDropped"|"QuotaWarning"|"QuotaReads"|"QuotaWrites"|"QuotaDeletes"|"SessionRevoked"|"ActionFailed"|"LogDropped"|"LogPruned"|"LogPruneDeferred"|"SupportRequest"){return None;}
    if count.is_empty()||!count.bytes().all(|b|b.is_ascii_digit())||count.parse::<u64>().is_err(){return None;}
    crate::ha_wire::utc_ms(at).filter(|v|*v>0)
}
fn due_slot(now:i64,instance:&str)->Option<i64>{
    if now<=0{return None;}
    let local=now.checked_add(7*3600000)?;
    let day=local.div_euclid(86_400_000)*86_400_000;
    let hour=local.rem_euclid(86_400_000)/3_600_000;
    let slot=day+SLOTS.into_iter().filter(|h|*h<=hour).max()?*3_600_000;
    let nominal=slot-7*3_600_000;
    (now>=slot_due_at(nominal,instance)?).then_some(nominal)
}
fn slot_due_at(nominal:i64,instance:&str)->Option<i64>{
    let dt=stamp(nominal.checked_add(7*3_600_000)?).ok()?;
    let id=format!("{}{}{}-{}00|{}", &dt[0..4],&dt[5..7],&dt[8..10],&dt[11..13],instance);
    let mut hash=2166136261u32;for ch in id.encode_utf16(){hash=(hash^u32::from(ch)).wrapping_mul(16777619);}
    nominal.checked_add(i64::from(hash%601)*1000)
}
fn local_wait_ms(now:i64,instance:&str,done:Option<i64>)->Option<u64>{
    if now<=0{return None;}
    if due_slot(now,instance).is_some_and(|slot|done!=Some(slot)){return Some(0);}
    let local=now.checked_add(7*3_600_000)?;
    let day=local.div_euclid(86_400_000).checked_mul(86_400_000)?.checked_sub(7*3_600_000)?;
    for nominal in SLOTS.into_iter().map(|hour|day+hour*3_600_000).chain(std::iter::once(day+86_400_000)){
        let at=slot_due_at(nominal,instance)?;
        if at>now{return Some(at.saturating_sub(now)as u64);}
    }
    None
}
#[derive(Clone)]
struct Identity{dir:PathBuf,instance:String,machine:String}
impl Identity{
    fn pending(&self)->PathBuf{self.dir.join("agent-log-pending")}
    fn checkpoint(&self)->PathBuf{self.dir.join("agent-log-upload-checkpoint.txt")}
    fn clean_exit(&self)->PathBuf{self.dir.join("agent-log-clean-exit.txt")}
    fn valid(&self)->bool{!self.instance.is_empty()&&self.instance.len()<=128&&self.instance.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'))&&
        !self.machine.is_empty()&&self.machine.len()<=128&&!self.machine.chars().any(char::is_control)}
}
// Only the exact server-issued support identifier may enter diagnostic
// content. No arbitrary support text or credential is accepted.
fn support_prefix(id:&str)->String{format!("GLOBAL_SUPPORT_REQUEST_ID={id}\nTRACE_ID={id}\n")}
const CRASH_MARKER:&str="CRASH_MARKER=RUST_PANIC\n";
fn local_payload<'a>(kind:&str,content:&'a str)->io::Result<&'a str>{
    // v195 attaches the audit to the sealed payload, not the local file.
    // Strip only a validated envelope before computing the exact prune hash.
    let content=if content.starts_with("D166_USAGE_AUDIT "){
        let (audit,body)=content.split_once('\n').ok_or_else(invalid)?;
        if !usage_guard::valid_usage_audit(audit){return Err(invalid());}
        body
    }else{content};
    if kind=="crash"{return content.strip_prefix(CRASH_MARKER).ok_or_else(invalid);}
    if !content.starts_with("GLOBAL_SUPPORT_REQUEST_ID="){return Ok(content);}
    if kind!="manual"{return Err(invalid());}
    let (first,rest)=content.split_once('\n').ok_or_else(invalid)?;
    let (second,body)=rest.split_once('\n').ok_or_else(invalid)?;
    let id=first.strip_prefix("GLOBAL_SUPPORT_REQUEST_ID=").ok_or_else(invalid)?;
    if !crate::handoff::support_id(id)||second.strip_prefix("TRACE_ID=")!=Some(id){return Err(invalid());}
    Ok(body)
}
struct Bundle{first:i64,last:i64,id:String,value:Value}
impl Bundle{
    fn new(who:&Identity,kind:&str,first:i64,last:i64,content:&str)->io::Result<Self>{
        if !who.valid()||!matches!(kind,"checkpoint"|"manual"|"session"|"recovery"|"crash")||first<=0||last<=first||
            content.is_empty()||content.len()>MAX_CONTENT{return Err(invalid());}
        for l in local_payload(kind,content)?.lines(){if typed_line(l).is_none_or(|at|at<first||at>=last){return Err(invalid());}}
        let hash=digest(content);let id=digest(&format!("AGENT|{}|{}|{}|{}|{}",who.instance,who.machine,first,last,hash));
        let slug:String=who.machine.chars().map(|ch|if ch.is_ascii_alphanumeric()||matches!(ch,'-'|'_'){ch}else{'-'}).take(48).collect();
        let slug=slug.trim_matches('-');let slug=if slug.is_empty(){"agent"}else{slug};
        let dt=stamp(last.checked_add(7*3_600_000).ok_or_else(invalid)?)?;
        let filename=format!("{kind}_agent_{slug}_{}{}{}_{}{}{}.log",&dt[0..4],&dt[5..7],&dt[8..10],&dt[11..13],&dt[14..16],&dt[17..19]);
        let value=json!({"schema_version":2,"bundle_id":id,"source":"AGENT","kind":kind,"file_name":filename,"machine":who.machine,
            "agent_instance_id":who.instance,"first_at_ms":first,"last_at_ms":last,"content_hash":hash,"content":content});
        Ok(Self{first,last,id,value})
    }
    fn read(who:&Identity,path:&Path)->io::Result<Self>{
        let mut raw=Vec::new();File::open(path)?.take(MAX_FILE+1).read_to_end(&mut raw)?;
        if raw.len()as u64>MAX_FILE{return Err(invalid());}
        let v:Value=serde_json::from_slice(&raw).map_err(|_|invalid())?;
        let get=|k:&str|v.get(k).and_then(Value::as_str).ok_or_else(invalid);
        let time=|k:&str|v.get(k).and_then(Value::as_i64).ok_or_else(invalid);
        let b=Self::new(who,get("kind")?,time("first_at_ms")?,time("last_at_ms")?,get("content")?)?;
        if b.value!=v||path.file_stem().and_then(|s|s.to_str())!=Some(b.id.as_str()){return Err(invalid());}
        Ok(b)
    }
}
fn list(who:&Identity)->io::Result<Vec<(PathBuf,i64,i64)>>{
    fs::create_dir_all(who.pending())?;
    let mut files=Vec::new();
    for e in fs::read_dir(who.pending())?{
        let e=e?;let path=e.path();if path.extension().and_then(|s|s.to_str())!=Some("json"){continue;}
        if !e.file_type()?.is_file()||files.len()>=MAX_PENDING{return Err(invalid());}
        match Bundle::read(who,&path){
            Ok(b)=>files.push((path,b.first,b.last)),
            // The single delivery lane can remove a file after its durable Drive receipt.
            Err(e) if e.kind()==io::ErrorKind::NotFound=>continue,
            Err(e)=>return Err(e),
        }
    }
    files.sort_by_key(|(p,a,b)|(*a,*b,p.clone()));Ok(files)
}
fn checkpoint(who:&Identity)->io::Result<Option<i64>>{
    let f=match File::open(who.checkpoint()){Ok(f)=>f,Err(e)if e.kind()==io::ErrorKind::NotFound=>return Ok(None),Err(e)=>return Err(e)};
    let mut s=String::new();f.take(32).read_to_string(&mut s)?;
    s.trim().parse::<i64>().ok().filter(|v|*v>0).map(Some).ok_or_else(invalid)
}
fn save_checkpoint(who:&Identity,at:i64)->io::Result<()>{windows_session::atomic_write(&who.checkpoint(),at.to_string().as_bytes())}
fn save(who:&Identity,kind:&str,first:i64,last:i64,content:&str,count:&mut usize,audit:Option<&str>)->io::Result<()>{
    if *count>=MAX_PENDING{return Err(io::Error::other("AGENT_LOG_PENDING_FULL"));}
    // Add only to an existing bundle. Do not split another bundle, create an
    // audit-only upload, or increase legacy Firestore staging part count.
    let local=local_payload(kind,content)?;
    let enriched=audit.filter(|a|{
        let size=content.len().saturating_add(a.len()).saturating_add(1);
        !local.is_empty()&&size<=MAX_CONTENT&&
            size.saturating_sub(1)/320_000==content.len().saturating_sub(1)/320_000
    }).map(|a|format!("{a}\n{content}"));
    let b=Bundle::new(who,kind,first,last,enriched.as_deref().unwrap_or(content))?;
    let path=who.pending().join(format!("{}.json",b.id));
    if path.exists(){Bundle::read(who,&path)?;}else{
        windows_session::atomic_write(&path,&serde_json::to_vec(&b.value).map_err(|_|invalid())?)?;*count+=1;
    }
    // Advance only after durable bundle. Pending metadata repairs a torn
    // checkpoint on restart before the next scan; never prune unconfirmed data.
    save_checkpoint(who,last)
}
fn seal(dir:&Path,who:&Identity,kind:&str,cutoff:i64)->io::Result<()>{seal_with_support(dir,who,kind,cutoff,None)}
fn seal_with_support(dir:&Path,who:&Identity,kind:&str,cutoff:i64,support:Option<&crate::handoff::SupportRequest>)->io::Result<()>{
    if !who.valid()||cutoff<=0{return Err(invalid());}
    let files=list(who)?;let mut count=files.len();
    let mut first=checkpoint(who)?.or_else(||files.first().map(|x|x.1));
    if let Some(mut cursor)=first{
        for (_,a,b) in &files{if *a<=cursor&&*b>cursor{cursor=*b;}}
        first=Some(cursor);
    }
    if first.is_some_and(|v|v>=cutoff){return if support.is_some(){Err(invalid())}else{Ok(())};}
    let prefix=if kind=="crash"{if support.is_some(){return Err(invalid());}CRASH_MARKER.to_owned()}else{support.map_or_else(String::new,|r|support_prefix(&r.id))};
    let audit=usage_guard::snapshot_usage_audit().filter(|a|usage_guard::valid_usage_audit(a));
    let mut content=prefix.clone();let mut prior=0i64;
    for i in (0..=windows_logs::ROLLED).rev(){
        let f=match File::open(dir.join(windows_logs::name(i))){Ok(f)=>f,Err(e)if e.kind()==io::ErrorKind::NotFound=>continue,Err(e)=>return Err(e)};
        if f.metadata()?.len()>windows_logs::LIMIT+16*1024{return Err(invalid());}
        for l in BufReader::new(f.take(windows_logs::LIMIT+16*1024)).lines(){
            let l=l?;let at=typed_line(&l).ok_or_else(invalid)?;
            if first.is_some_and(|v|at<v)||at>=cutoff{continue;}
            if prior>at{return Err(invalid());} // a clock reversal cannot silently advance the cursor
            if first.is_none(){first=Some(at);}
            if content.len()+l.len()+1>MAX_CONTENT{
                if prior>=at{return Err(invalid());}
                save(who,kind,first.ok_or_else(invalid)?,at,&content,&mut count,audit.as_deref())?;
                first=Some(at);content.clear();content.push_str(&prefix);
            }
            content.push_str(&l);content.push('\n');prior=at;
        }
    }
    if !content.is_empty(){save(who,kind,first.or_else(||(!prefix.is_empty()).then_some(cutoff.saturating_sub(1))).ok_or_else(invalid)?,cutoff,&content,&mut count,audit.as_deref())?;}
    else{save_checkpoint(who,cutoff)?;}
    Ok(())
}
// A clean marker is tied to the exact durable cursor; stale or missing
// markers cannot authorize deletion of an unconfirmed bundle.
fn recover_previous(dir:&Path,who:&Identity,started:i64)->io::Result<()>{
    let cursor=checkpoint(who)?;
    let marker=match File::open(who.clean_exit()){
        Ok(f)=>{let mut s=String::new();f.take(32).read_to_string(&mut s).ok().and_then(|_|s.trim().parse::<i64>().ok())},
        Err(e) if e.kind()==io::ErrorKind::NotFound=>None,
        Err(e)=>return Err(e),
    };
    match fs::remove_file(who.clean_exit()){Ok(())=>{},Err(e) if e.kind()==io::ErrorKind::NotFound=>{},Err(e)=>return Err(e)}
    if let Some(at)=cursor{
        if marker!=Some(at)&&started.checked_sub(at).is_some_and(|age|age>15_000){seal(dir,who,"recovery",started)?;}
    }
    Ok(())
}
fn crash_seal(dir:&Path,who:&Identity,cutoff:i64)->io::Result<()>{
    match fs::remove_file(who.clean_exit()){Ok(())=>{},Err(e) if e.kind()==io::ErrorKind::NotFound=>{},Err(e)=>return Err(e)}
    seal(dir,who,"crash",cutoff)
}
fn planned_exit(dir:&Path,who:&Identity,cutoff:i64)->io::Result<()>{
    seal(dir,who,"session",cutoff)?;
    if checkpoint(who)?!=Some(cutoff){return Err(invalid());}
    windows_session::atomic_write(&who.clean_exit(),cutoff.to_string().as_bytes())
}
fn queue(log:&Log,who:Identity,kind:&'static str,cutoff:i64)->Option<mpsc::Receiver<io::Result<()>>>{
    let(tx,rx)=mpsc::channel();
    log.snapshot(move|dir|{let _=tx.send(seal(dir,&who,kind,cutoff));}).then_some(rx)
}
// Drive receipts authorize only the exact sealed bytes, not arbitrary records
// older than a timestamp. A late record, clock reversal or partially rolled
// interval must never be pruned. Run on the existing serialized writer lane.
struct Receipt{first:i64,last:i64,hash:String}
#[derive(Clone)]
pub struct DriveReceipt{upload_id:String,instance:String,at:i64}
impl DriveReceipt{pub(crate) fn belongs_to(&self,instance:&str)->bool{self.instance==instance}}
#[derive(Default)]
pub(crate) struct ReceiptQueue{items:std::collections::VecDeque<DriveReceipt>}
impl ReceiptQueue{
    pub(crate) fn push(&mut self,r:DriveReceipt){
        if let Some(old)=self.items.iter_mut().find(|old|old.instance==r.instance&&old.upload_id==r.upload_id){
            if r.at>old.at{*old=r;}return;
        }
        // Bound by the existing max pending bundles. Overflow retains the
        // unconfirmed local file; it can never become an invented receipt.
        if self.items.len()<MAX_PENDING{self.items.push_back(r);}
    }
    pub(crate) fn pop(&mut self)->Option<DriveReceipt>{self.items.pop_front()}
    pub(crate) fn is_empty(&self)->bool{self.items.is_empty()}
    pub(crate) fn drain(&mut self)->Vec<DriveReceipt>{self.items.drain(..).collect()}
    fn clear(&mut self){self.items.clear();}
}
pub(crate) fn parse_drive_receipt(fields:&Value)->Option<DriveReceipt>{
    use crate::ha_wire::{get_int,get_string};
    let id=get_string(fields,"log_drive_synced_upload_id");
    let instance=get_string(fields,"log_drive_synced_agent_instance_id");
    let at=get_int(fields,"log_drive_synced_at_ms");
    if id.len()!=32||!id.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))||
        instance.len()<8||instance.len()>160||!instance.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'))||at<=0{return None;}
    Some(DriveReceipt{upload_id:id.into(),instance:instance.into(),at})
}
fn staged_path(who:&Identity,b:&Bundle)->PathBuf{who.pending().join(format!("{}.staged",b.id))}
fn confirm_fallback(who:&Identity,r:&DriveReceipt,cancel:&AtomicBool,receipts:&mut Vec<Receipt>)->io::Result<bool>{
    if r.instance!=who.instance||cancel.load(Ordering::Acquire){return Ok(false);}
    let mut matches=list(who)?.into_iter().filter(|(p,_,_)|p.file_stem().and_then(|s|s.to_str()).is_some_and(|s|s.starts_with(&r.upload_id)));
    let Some((path,_,_))=matches.next()else{return Ok(true);};
    if matches.next().is_some(){return Err(invalid());}
    let b=Bundle::read(who,&path)?;
    if b.last>r.at||cancel.load(Ordering::Acquire){return Ok(false);}
    let local=local_payload(b.value["kind"].as_str().ok_or_else(invalid)?,b.value["content"].as_str().ok_or_else(invalid)?)?;
    if !local.is_empty(){receipts.push(Receipt{first:b.first,last:b.last,hash:digest(local)});}
    fs::remove_file(path)?;
    let _=fs::remove_file(staged_path(who,&b));
    Ok(true)
}
fn read_log(path:&Path)->io::Result<Option<String>>{
    let f=match File::open(path){Ok(f)=>f,Err(e)if e.kind()==io::ErrorKind::NotFound=>return Ok(None),Err(e)=>return Err(e)};
    let cap=windows_logs::LIMIT+16*1024;
    let mut raw=String::new();f.take(cap+1).read_to_string(&mut raw)?;
    if raw.len()as u64>cap{return Err(invalid());}
    Ok(Some(raw))
}
fn receipt_index(receipts:&[Receipt],at:i64)->Option<usize>{
    let i=receipts.partition_point(|r|r.last<=at);
    receipts.get(i).filter(|r|r.first<=at&&at<r.last).map(|_|i)
}
fn prune(dir:&Path,receipts:&[Receipt])->io::Result<usize>{
    if receipts.is_empty(){return Ok(0);}
    if receipts.iter().any(|r|r.first<=0||r.last<=r.first)||
        receipts.windows(2).any(|r|r[0].last>r[1].first){return Err(invalid());}
    let mut hashes:Vec<Sha256>=(0..receipts.len()).map(|_|Sha256::new()).collect();
    // First pass checks the full sealed interval in original rotation order.
    // Keep bounded memory (one file plus small hashes), no provider reads.
    for i in (0..=windows_logs::ROLLED).rev(){
        let Some(raw)=read_log(&dir.join(windows_logs::name(i)))?else{continue;};
        for line in raw.split_inclusive('\n'){
            let body=line.strip_suffix('\n').ok_or_else(invalid)?;
            let at=typed_line(body).ok_or_else(invalid)?;
            if let Some(n)=receipt_index(receipts,at){hashes[n].update(line.as_bytes());}
        }
    }
    let exact:Vec<bool>=hashes.into_iter().zip(receipts).map(|(h,r)|format!("{:x}",h.finalize())==r.hash).collect();
    if !exact.iter().any(|x|*x){return Ok(0);}
    let mut removed=0;
    // Never delete/recreate all logs as one destructive operation. Replace
    // each changed file atomically, leaving unrelated files and bytes intact.
    // An interrupted partial prune cannot turn another interval into a match.
    for i in (0..=windows_logs::ROLLED).rev(){
        let path=dir.join(windows_logs::name(i));
        let Some(raw)=read_log(&path)?else{continue;};
        let mut keep=String::with_capacity(raw.len());let mut n=0;
        for line in raw.split_inclusive('\n'){
            let at=typed_line(line.strip_suffix('\n').ok_or_else(invalid)?).ok_or_else(invalid)?;
            if receipt_index(receipts,at).is_some_and(|j|exact[j]){n+=1;}else{keep.push_str(line);}
        }
        if n>0{windows_session::atomic_write(&path,keep.as_bytes())?;removed+=n;}
    }
    Ok(removed)
}
fn flush(who:&Identity,s:&AuthenticatedSession,gateway:&str,cancel:&AtomicBool,receipts:&mut Vec<Receipt>)->io::Result<bool>{
    flush_with(who,s,gateway,cancel,receipts,|value|crate::windows_http::stage_agent_log(s,value))
}
fn flush_with(who:&Identity,s:&AuthenticatedSession,gateway:&str,cancel:&AtomicBool,receipts:&mut Vec<Receipt>,mut stage:impl FnMut(&Value)->bool)->io::Result<bool>{
    let files=list(who)?;
    let mut awaiting_drive=false;
    let mut attempts=0;
    for (path,_,_) in &files{
        if cancel.load(Ordering::Acquire)||s.expires_at_ms<=usage_guard::now_ms().saturating_add(60_000){return Ok(false);}
        let b=Bundle::read(who,path)?;
        if gateway.is_empty(){
            // Staging is not a Drive receipt. Keep the exact local bundle,
            // and use the shared handoff receipt; no duplicate staging loop.
            let marker=staged_path(who,&b);
            let staged=match File::open(&marker){
                Ok(f)=>{
                    let mut raw=String::new();f.take(65).read_to_string(&mut raw)?;
                    // A corrupt marker must not silently suppress delivery.
                    if raw!=b.id{return Err(invalid());}true
                },
                Err(e) if e.kind()==io::ErrorKind::NotFound=>false,
                Err(e)=>return Err(e),
            };
            awaiting_drive=true;
            if staged{continue;}
            if attempts>=24{break;}
            attempts+=1;
            if !stage(&b.value){return Ok(false);}
            windows_session::atomic_write(&marker,b.id.as_bytes())?;
            continue;
        }
        if attempts>=24{break;}
        attempts+=1;
        if !crate::windows_http::upload_agent_log(gateway,&s.id_token,&b.value){return Ok(false);}
        let local=local_payload(b.value["kind"].as_str().ok_or_else(invalid)?,b.value["content"].as_str().ok_or_else(invalid)?)?;
        if !local.is_empty(){receipts.push(Receipt{first:b.first,last:b.last,hash:digest(local)});}
        fs::remove_file(path)?; // only after explicit Drive receipt
        let _=fs::remove_file(staged_path(who,&b));
    }
    Ok(!awaiting_drive&&files.len()<=24)
}
struct Task{cancel:Arc<AtomicBool>,join:JoinHandle<(io::Result<bool>,Vec<Receipt>,bool)>,receipt_only:bool,scheduled:Option<i64>}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum ManualSend{Sending,LocalQueued,Unavailable}
struct SupportSend{uid:String,user:String,due:i64,seal:mpsc::Receiver<io::Result<()>>,sealed:bool}
pub struct Delivery{who:Identity,slot:Option<i64>,retry_at:i64,retries:u8,local_pending:bool,local_seal:Option<mpsc::Receiver<io::Result<()>>>,task:Option<Task>,prune_result:Option<mpsc::Receiver<io::Result<usize>>>,support:Option<SupportSend>,fallback_receipts:ReceiptQueue}
impl Delivery{
    pub fn new(data:PathBuf,instance:String,machine:String)->Self{
        Self{who:Identity{dir:data,instance,machine},slot:None,retry_at:0,retries:0,local_pending:false,local_seal:None,task:None,prune_result:None,support:None,fallback_receipts:Default::default()}
    }
    /// Existing two-hour slot boundary, no one-second offline polling.
    pub fn idle_wait(&self,now:i64)->Duration{
        if self.task.is_some()||self.local_seal.is_some(){return Duration::from_millis(RETRY as u64);}
        let boundary=local_wait_ms(now,&self.who.instance,self.slot).unwrap_or(RETRY as u64);
        let retry=if self.retry_at>0&&self.retries<MAX_TIMED_RETRIES&&due_slot(now,&self.who.instance).is_some_and(|slot|self.slot==Some(slot)){self.retry_at.saturating_sub(now).max(0)as u64}else{u64::MAX};
        Duration::from_millis(boundary.min(retry))
    }
    pub fn seal_local(&self,log:&Log,kind:&'static str){
        let who=self.who.clone();let cutoff=usage_guard::now_ms();
        if !log.snapshot_checked(move|dir|seal(dir,&who,kind,cutoff)){log.record(windows_logs::Code::ActionFailed,1);}
    }
    pub fn recover_local(&self,log:&Log,started:i64){
        let who=self.who.clone();
        if !log.snapshot_checked(move|dir|recover_previous(dir,&who,started)){log.record(windows_logs::Code::ActionFailed,1);}
    }
    pub fn seal_crash(&self,log:&Log){
        let who=self.who.clone();let cutoff=usage_guard::now_ms();
        if !log.snapshot_checked(move|dir|crash_seal(dir,&who,cutoff)){log.record(windows_logs::Code::ActionFailed,1);}
    }
    pub fn seal_planned_exit(&self,log:&Log){
        let who=self.who.clone();let cutoff=usage_guard::now_ms();
        if !log.snapshot_final_checked(move|dir|planned_exit(dir,&who,cutoff)){log.record(windows_logs::Code::ActionFailed,1);}
    }
    fn reap(&mut self,log:&Log,now:i64)->Option<bool>{
        if let Some(r)=self.prune_result.as_ref(){
            match r.try_recv(){
                Ok(Ok(n))=>{log.record(windows_logs::Code::LogPruned,n as u64);self.prune_result=None;},
                Ok(Err(_))|Err(mpsc::TryRecvError::Disconnected)=>{log.record(windows_logs::Code::LogPruneDeferred,1);self.prune_result=None;},
                Err(mpsc::TryRecvError::Empty)=>{}
            }
        }
        if !self.task.as_ref().is_some_and(|t|t.join.is_finished()){return None;}
        let t=self.task.take().unwrap();
        let receipt_only=t.receipt_only;
        let scheduled=t.scheduled;
        let ok=match t.join.join(){
            Ok((result,receipts,sealed))=>{
                if scheduled.is_some()&&scheduled==self.slot&&sealed{self.local_pending=true;}
                if !receipts.is_empty(){
                    if self.prune_result.is_none(){
                        let(tx,rx)=mpsc::channel();
                        if log.snapshot(move|dir|{let _=tx.send(prune(dir,&receipts));}){self.prune_result=Some(rx);}
                        else{log.record(windows_logs::Code::LogPruneDeferred,1);}
                    }else{log.record(windows_logs::Code::LogPruneDeferred,1);}
                }
                matches!(result,Ok(true))
            },
            Err(_)=>false
        };
        if !receipt_only{self.retry_at=if ok{0}else{now.saturating_add(RETRY)};Some(ok)}else{None}
    }
    fn start(&mut self,log:&Log,session:Arc<AuthenticatedSession>,gateway:&'static str,wake:Arc<dyn Fn()+Send+Sync>,kind:Option<&'static str>,now:i64,scheduled:Option<i64>)->bool{
        if self.task.is_some()||self.prune_result.is_some()||session.expires_at_ms<=now.saturating_add(60_000){return false;}
        let receipt=if let Some(kind)=kind{let Some(r)=queue(log,self.who.clone(),kind,now)else{return false;};Some(r)}else{None};
        let cancel=Arc::new(AtomicBool::new(false));let stop=cancel.clone();let who=self.who.clone();
        let result=thread::Builder::new().name("supra-agent-log-delivery".into()).spawn(move||{
            let mut receipts=Vec::new();let mut sealed=receipt.is_none();
            let result=(||{
                if let Some(r)=receipt{r.recv_timeout(Duration::from_secs(20)).map_err(|_|invalid())??;sealed=true;}
                if stop.load(Ordering::Acquire){return Ok(false);}
                flush(&who,&session,gateway,&stop,&mut receipts)
            })();
            wake();(result,receipts,sealed)
        });
        match result{Ok(join)=>{self.task=Some(Task{cancel,join,receipt_only:false,scheduled});true},Err(_)=>false}
    }
    pub fn support(&mut self,log:&Log,session:&AuthenticatedSession,request:crate::handoff::SupportRequest,now:i64)->bool{
        if self.support.is_some()||session.expires_at_ms<=now||!crate::handoff::support_id(&request.id)||now>=request.expires{return false;}
        let mut hash=2166136261u32;
        for ch in format!("{}|{}",request.id,self.who.instance).encode_utf16(){hash=(hash^u32::from(ch)).wrapping_mul(16777619);}
        let due=now.saturating_add(i64::from(hash%180001));
        let (tx,rx)=mpsc::channel();let who=self.who.clone();
        if !log.snapshot(move|dir|{let _=tx.send(seal_with_support(dir,&who,"manual",now,Some(&request)));}){return false;}
        self.support=Some(SupportSend{uid:session.firebase_uid.clone(),user:session.app_user_id.clone(),due,seal:rx,sealed:false});true
    }
    pub fn observe_receipt(&mut self,r:DriveReceipt){
        if r.belongs_to(&self.who.instance){self.fallback_receipts.push(r);}
    }
    pub fn tick(&mut self,log:&Log,session:Option<Arc<AuthenticatedSession>>,gateway:&'static str,wake:Arc<dyn Fn()+Send+Sync>)->Option<bool>{
        self.tick_at(log,session,gateway,wake,usage_guard::now_ms())
    }
    fn tick_at(&mut self,log:&Log,session:Option<Arc<AuthenticatedSession>>,gateway:&'static str,wake:Arc<dyn Fn()+Send+Sync>,now:i64)->Option<bool>{
        let result=self.reap(log,now);
        if let Some(r)=self.local_seal.as_ref(){
            match r.try_recv(){
                Ok(Ok(()))=>{self.local_seal=None;self.local_pending=true;},
                Ok(Err(_))|Err(mpsc::TryRecvError::Disconnected)=>{self.local_seal=None;self.retry_at=now.saturating_add(RETRY);log.record(windows_logs::Code::ActionFailed,1);},
                Err(mpsc::TryRecvError::Empty)=>return result,
            }
        }
        let Some(session)=session else{
            self.support=None;self.fallback_receipts.clear();
            if let Some(slot)=due_slot(now,&self.who.instance){
                if self.task.is_none()&&(self.slot!=Some(slot)||retry_due(self.retry_at,self.retries,now)){
                    if self.slot!=Some(slot){self.slot=Some(slot);self.retries=0;self.local_pending=false;}else{self.retries+=1;}
                    // v195: offline retries consume the same bounded slot
                    // budget, but do not seal again after durable local success.
                    self.retry_at=now.saturating_add(RETRY);
                    if !self.local_pending{
                        let (tx,rx)=mpsc::channel();let who=self.who.clone();let notify=wake.clone();
                        self.local_seal=log.snapshot(move|dir|{
                            let _=tx.send(seal(dir,&who,"checkpoint",now));notify();
                        }).then_some(rx);
                        if self.local_seal.is_none(){log.record(windows_logs::Code::ActionFailed,1);}
                    }
                }
            }
            return result;
        };
        if self.task.is_none()&&self.prune_result.is_none(){
            if let Some(r)=self.fallback_receipts.pop(){
                let cancel=Arc::new(AtomicBool::new(false));let stop=cancel.clone();let who=self.who.clone();let notify=wake.clone();
                let retry=r.clone();
                if let Ok(join)=thread::Builder::new().name("supra-log-drive-receipt".into()).spawn(move||{
                    let mut receipts=Vec::new();let result=confirm_fallback(&who,&r,&stop,&mut receipts);notify();(result,receipts,false)
                }){self.task=Some(Task{cancel,join,receipt_only:true,scheduled:None});return result;}
                self.fallback_receipts.push(retry);
            }
        }
        if let Some(mut pending)=self.support.take(){
            if pending.uid==session.firebase_uid&&pending.user==session.app_user_id{
                let keep=if pending.sealed{true}else{match pending.seal.try_recv(){
                    Ok(Ok(()))=>{pending.sealed=true;true},
                    Err(mpsc::TryRecvError::Empty)=>true,
                    _=>{log.record(windows_logs::Code::ActionFailed,1);false}
                }};
                if keep{
                    if pending.sealed&&now>=pending.due&&self.task.is_none()&&self.start(log,session.clone(),gateway,wake.clone(),None,now,None){
                        return result;
                    }
                    self.support=Some(pending);
                }
            }
        }
        if self.task.is_some(){return result;}
        let Some(slot)=due_slot(now,&self.who.instance)else{return result;};
        if self.slot!=Some(slot){
            self.slot=Some(slot);self.retries=0;self.local_pending=false;
            if self.start(log,session,gateway,wake,Some("checkpoint"),now,Some(slot)){self.retry_at=0;}
            else{self.retry_at=now.saturating_add(RETRY);}
        }else if retry_due(self.retry_at,self.retries,now){
            self.retries+=1;self.retry_at=now.saturating_add(RETRY);
            // Restore/login does not bypass the fixed retry boundary.
            // Retry the sealed bundle; reseal only a failed local snapshot.
            let kind=if self.local_pending{None}else{Some("checkpoint")};
            self.start(log,session,gateway,wake,kind,now,Some(slot));
        }
        result
    }
    pub fn manual(&mut self,log:&Log,session:Option<Arc<AuthenticatedSession>>,gateway:&'static str,wake:Arc<dyn Fn()+Send+Sync>)->ManualSend{
        let now=usage_guard::now_ms();let _=self.reap(log,now);
        if self.task.is_some()||self.prune_result.is_some()||self.local_seal.is_some(){return ManualSend::Unavailable;}
        if let Some(s)=session.filter(|s|s.expires_at_ms>now.saturating_add(60_000)){
            if self.start(log,s,gateway,wake,Some("manual"),now,None){ManualSend::Sending}else{ManualSend::Unavailable}
        }else{
            let who=self.who.clone();
            if log.snapshot_checked(move|dir|seal(dir,&who,"manual",now)){ManualSend::LocalQueued}else{ManualSend::Unavailable}
        }
    }
    pub fn cancel(&mut self){self.support=None;self.fallback_receipts.clear();if let Some(t)=self.task.as_ref(){t.cancel.store(true,Ordering::Release);}}
}
impl Drop for Delivery{fn drop(&mut self){self.cancel();if let Some(t)=self.task.take(){let _=t.join.join();}}}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn multiple_receipts_are_not_overwritten_or_duplicated(){
        let mut q=ReceiptQueue::default();
        let r=|id:&str,at|DriveReceipt{upload_id:id.into(),instance:"synthetic-instance".into(),at};
        q.push(r("first",1));q.push(r("second",2));q.push(r("first",3));q.push(r("first",1));
        let a=q.pop().unwrap();assert_eq!(a.upload_id,"first");assert_eq!(a.at,3);
        assert_eq!(q.pop().unwrap().upload_id,"second");assert!(q.is_empty());
    }
    #[test]fn target_diagnostic_records_are_sealable_without_raw_content(){
        let at="2026-12-07T02:00:00Z";
        for code in ["WmsTargetStage","WmsTargetCount","WmsTargetState","WmsPageStage","WmsPageSize","WmsPageCountsA","WmsPageCountsB"]{assert!(typed_line(&format!("{at} RUST {code} count=1")).is_some());}
        assert!(typed_line(&format!("{at} RUST WmsTargetRaw count=1")).is_none());
    }
    #[test]fn timed_retry_is_bounded_and_never_early(){
        assert!(!retry_due(0,0,1));assert!(!retry_due(RETRY,0,RETRY-1));
        for n in 0..MAX_TIMED_RETRIES{assert!(retry_due(RETRY,n,RETRY));}
        assert!(!retry_due(RETRY,MAX_TIMED_RETRIES,RETRY));
    }
    #[test]fn offline_seal_ack_and_retry_follow_writer_result(){
        let root=std::env::temp_dir().join(format!("supra-offline-log-{}-{}",std::process::id(),usage_guard::now_ms()));
        let log=Log::start(root.join("Logs"));let mut d=Delivery::new(root.join("Data"),"fixture".into(),"fixture".into());
        let day=crate::ha_wire::utc_ms("2026-12-07T00:00:00Z").unwrap()-7*3_600_000;
        let now=slot_due_at(day,"fixture").unwrap();
        d.slot=Some(day);let(tx,rx)=mpsc::channel();d.local_seal=Some(rx);
        tx.send(Err(io::Error::other("synthetic disk error"))).unwrap();
        d.tick_at(&log,None,"",Arc::new(||{}),now);
        assert!(!d.local_pending);assert_eq!(d.retry_at,now+RETRY);
        assert_eq!(d.idle_wait(now).as_millis(),RETRY as u128);
        let(tx,rx)=mpsc::channel();d.local_seal=Some(rx);tx.send(Ok(())).unwrap();
        d.tick_at(&log,None,"",Arc::new(||{}),now+1);
        assert!(d.local_pending&&d.local_seal.is_none());assert_eq!(d.retry_at,now+RETRY);
        assert_eq!(d.idle_wait(now+1).as_millis(),(RETRY-1)as u128);
        // No network on login before the retry boundary, nor reseal on
        // the offline retry once a durable local snapshot exists.
        d.tick_at(&log,None,"",Arc::new(||{}),now+RETRY);
        assert!(d.local_pending&&d.local_seal.is_none());assert_eq!(d.retries,1);
        assert_eq!(d.retry_at,now+2*RETRY);
        drop(d);drop(log);let _=fs::remove_dir_all(root);
    }
    #[test]fn offline_wait_targets_exact_slot_without_polling(){
        let day=crate::ha_wire::utc_ms("2026-12-07T00:00:00Z").unwrap()-7*3_600_000;
        let due=slot_due_at(day,"fixture").unwrap();
        assert_eq!(local_wait_ms(due,"fixture",None),Some(0));
        let next=slot_due_at(day+6*3_600_000,"fixture").unwrap();
        assert_eq!(local_wait_ms(due,"fixture",Some(day)),Some((next-due)as u64));
        if next>day+6*3_600_000{assert_eq!(local_wait_ms(next-1,"fixture",Some(day)),Some(1));}
        assert_eq!(local_wait_ms(next,"fixture",Some(day)),Some(0));
    }
    #[test]fn ten_vn_slots_and_stagger(){
        let day=crate::ha_wire::utc_ms("2026-12-07T00:00:00Z").unwrap()-7*3600000;
        for hour in SLOTS{let t=day+hour*3600000;assert_eq!(due_slot(t+601000,"fixture"),Some(t));}
        assert_eq!(due_slot(day+5*3600000,"fixture"),Some(day));
    }
    #[test]fn support_marker_is_bounded_and_survives_local_seal(){
        let root=std::env::temp_dir().join(format!("supra-log-support-{}-{}",std::process::id(),usage_guard::now_ms()));
        let logdir=root.join("Logs");fs::create_dir_all(&logdir).unwrap();
        let who=Identity{dir:root.join("Data"),instance:"fixture".into(),machine:"fixture".into()};
        let at=crate::ha_wire::utc_ms("2026-12-07T02:00:00Z").unwrap();
        let req=crate::handoff::SupportRequest{id:"support-0123456789abcdef".into(),issued:at,expires:at+120000};
        seal_with_support(&logdir,&who,"manual",at+1,Some(&req)).unwrap();
        let files=list(&who).unwrap();assert_eq!(files.len(),1);
        let b=Bundle::read(&who,&files[0].0).unwrap();let body=b.value["content"].as_str().unwrap();
        assert_eq!(body,support_prefix(&req.id));assert_eq!(local_payload("manual",body).unwrap(),"");
        assert!(local_payload("checkpoint",body).is_err());
        assert!(local_payload("manual","GLOBAL_SUPPORT_REQUEST_ID=invalid\nTRACE_ID=invalid\n").is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]fn prune_only_exact_drive_confirmed_bytes_across_rotation(){
        let root=std::env::temp_dir().join(format!("supra-log-prune-{}-{}",std::process::id(),usage_guard::now_ms()));
        fs::create_dir_all(&root).unwrap();
        let at=crate::ha_wire::utc_ms("2026-12-07T02:00:00Z").unwrap();
        let row=|n:i64|format!("{} RUST Login count=1\n",stamp(at+n).unwrap());
        let first=row(0);let second=row(1);let late=row(2);let unconfirmed=row(3);
        let rolled=root.join(windows_logs::name(1));let current=root.join(windows_logs::name(0));
        fs::write(&rolled,&first).unwrap();fs::write(&current,format!("{second}{late}{unconfirmed}")).unwrap();
        let wrong=Receipt{first:at,last:at+3,hash:digest(&format!("{first}{second}"))};
        assert_eq!(prune(&root,&[wrong]).unwrap(),0); // unexpected late record survives
        let exact=Receipt{first:at,last:at+2,hash:digest(&format!("{first}{second}"))};
        assert_eq!(prune(&root,&[exact]).unwrap(),2);
        assert_eq!(fs::read_to_string(&rolled).unwrap(),"");
        assert_eq!(fs::read_to_string(&current).unwrap(),format!("{late}{unconfirmed}"));
        let replay=Receipt{first:at,last:at+2,hash:digest(&format!("{first}{second}"))};
        assert_eq!(prune(&root,&[replay]).unwrap(),0);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]fn fallback_stages_each_pending_bundle_once_without_pruning(){
        let root=std::env::temp_dir().join(format!("supra-log-stage-{}-{}",std::process::id(),usage_guard::now_ms()));
        let who=Identity{dir:root.clone(),instance:"fixture-1234".into(),machine:"fixture".into()};
        fs::create_dir_all(who.pending()).unwrap();
        let at=crate::ha_wire::utc_ms("2026-12-07T02:00:00Z").unwrap();
        for offset in [0,2]{
            let row=format!("{} RUST Login count=1\n",stamp(at+offset).unwrap());
            let b=Bundle::new(&who,"checkpoint",at+offset,at+offset+1,&row).unwrap();
            fs::write(who.pending().join(format!("{}.json",b.id)),serde_json::to_vec(&b.value).unwrap()).unwrap();
        }
        let s=AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"test".into(),firebase_uid:"u".into(),app_user_id:"u".into(),login_name:"fixture".into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:i64::MAX};
        let cancel=AtomicBool::new(false);let mut receipts=Vec::new();let mut calls=0;
        assert!(!flush_with(&who,&s,"",&cancel,&mut receipts,|_|{calls+=1;true}).unwrap());
        assert_eq!(calls,2);assert_eq!(list(&who).unwrap().len(),2);assert!(receipts.is_empty());
        assert!(!flush_with(&who,&s,"",&cancel,&mut receipts,|_|{calls+=1;true}).unwrap());
        assert_eq!(calls,2);assert_eq!(list(&who).unwrap().len(),2);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]fn staged_prefix_does_not_starve_later_pending_bundles(){
        let root=std::env::temp_dir().join(format!("supra-log-staged-prefix-{}",windows_session::fresh_guid().unwrap()));
        let who=Identity{dir:root.clone(),instance:"fixture-1234".into(),machine:"fixture".into()};
        fs::create_dir_all(who.pending()).unwrap();
        let at=crate::ha_wire::utc_ms("2026-12-09T02:00:00Z").unwrap();
        for offset in (0..50).step_by(2){
            let row=format!("{} RUST Login count=1\n",stamp(at+offset).unwrap());
            let b=Bundle::new(&who,"checkpoint",at+offset,at+offset+1,&row).unwrap();
            fs::write(who.pending().join(format!("{}.json",b.id)),serde_json::to_vec(&b.value).unwrap()).unwrap();
        }
        let s=AuthenticatedSession{id_token:"fixture".into(),refresh_token:"fixture".into(),firebase_uid:"u".into(),app_user_id:"u".into(),login_name:"fixture".into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:i64::MAX};
        let cancel=AtomicBool::new(false);let mut receipts=Vec::new();let mut calls=0;
        assert!(!flush_with(&who,&s,"",&cancel,&mut receipts,|_|{calls+=1;true}).unwrap());
        assert_eq!(calls,24);
        assert!(!flush_with(&who,&s,"",&cancel,&mut receipts,|_|{calls+=1;true}).unwrap());
        assert_eq!(calls,25);
        assert!(!flush_with(&who,&s,"",&cancel,&mut receipts,|_|{calls+=1;true}).unwrap());
        assert_eq!(calls,25);assert_eq!(list(&who).unwrap().len(),25);assert!(receipts.is_empty());
        let path=list(&who).unwrap().remove(0).0;let b=Bundle::read(&who,&path).unwrap();
        fs::write(staged_path(&who,&b),b"invalid-marker").unwrap();
        assert!(flush_with(&who,&s,"",&cancel,&mut receipts,|_|panic!("corrupt marker")).is_err());
        assert!(path.exists());fs::remove_dir_all(root).unwrap();
    }
    #[test]fn fallback_receipt_requires_exact_instance_and_bundle(){
        let root=std::env::temp_dir().join(format!("supra-log-fallback-{}-{}",std::process::id(),usage_guard::now_ms()));
        let who=Identity{dir:root.join("Data"),instance:"fixture-1234".into(),machine:"fixture".into()};
        fs::create_dir_all(who.pending()).unwrap();
        let at=crate::ha_wire::utc_ms("2026-12-07T02:00:00Z").unwrap();
        let row=format!("{} RUST Login count=1\n",stamp(at).unwrap());
        let audit=usage_guard::snapshot_usage_audit().unwrap();
        let enriched=format!("{audit}\n{row}");
        let b=Bundle::new(&who,"checkpoint",at,at+1,&enriched).unwrap();
        let path=who.pending().join(format!("{}.json",b.id));fs::write(&path,serde_json::to_vec(&b.value).unwrap()).unwrap();
        let mut r=DriveReceipt{upload_id:b.id[..32].into(),instance:"foreign-1234".into(),at:at+2};
        let mut receipts=Vec::new();let cancel=AtomicBool::new(false);
        assert!(!confirm_fallback(&who,&r,&cancel,&mut receipts).unwrap());assert!(path.exists());
        r.instance=who.instance.clone();r.at=at;
        assert!(!confirm_fallback(&who,&r,&cancel,&mut receipts).unwrap());assert!(path.exists());
        r.at=at+2;assert!(confirm_fallback(&who,&r,&cancel,&mut receipts).unwrap());assert!(!path.exists());
        assert_eq!(receipts.len(),1);assert_eq!(receipts[0].hash,digest(&row));
        fs::remove_dir_all(root).unwrap();
    }
    #[test]fn crash_seal_is_local_and_prunes_only_original_typed_rows(){
        let root=std::env::temp_dir().join(format!("supra-crash-{}-{}",std::process::id(),usage_guard::now_ms()));
        let logdir=root.join("Logs");let who=Identity{dir:root.join("Data"),instance:"fixture-1234".into(),machine:"fixture".into()};
        fs::create_dir_all(&logdir).unwrap();fs::create_dir_all(&who.dir).unwrap();
        let at=crate::ha_wire::utc_ms("2026-12-09T02:00:00Z").unwrap();
        save_checkpoint(&who,at).unwrap();fs::write(who.clean_exit(),at.to_string()).unwrap();
        let row=format!("{} RUST Login count=1\n",stamp(at+1).unwrap());
        fs::write(logdir.join(windows_logs::name(0)),&row).unwrap();
        crash_seal(&logdir,&who,at+2).unwrap();
        assert!(!who.clean_exit().exists());
        let items=list(&who).unwrap();assert_eq!(items.len(),1);
        let b=Bundle::read(&who,&items[0].0).unwrap();
        assert_eq!(b.value["kind"],"crash");assert!(b.value["file_name"].as_str().unwrap().starts_with("crash_agent_"));
        assert_eq!(local_payload("crash",b.value["content"].as_str().unwrap()).unwrap(),row);
        assert!(local_payload("crash","CRASH_MARKER=arbitrary\n").is_err());
        assert_eq!(checkpoint(&who).unwrap(),Some(at+2));
        fs::remove_dir_all(root).unwrap();
    }
    #[test]fn recovery_seals_unclean_tail_and_consumes_exact_clean_marker(){
        let root=std::env::temp_dir().join(format!("supra-log-clean-{}-{}",std::process::id(),usage_guard::now_ms()));
        let logdir=root.join("Logs");fs::create_dir_all(&logdir).unwrap();
        let who=Identity{dir:root.join("Data"),instance:"fixture".into(),machine:"fixture".into()};
        fs::create_dir_all(&who.dir).unwrap();
        let at=crate::ha_wire::utc_ms("2026-12-07T02:00:00Z").unwrap();
        save_checkpoint(&who,at).unwrap();
        let row=format!("{} RUST Login count=1\n",stamp(at+1).unwrap());
        fs::write(logdir.join(windows_logs::name(0)),&row).unwrap();
        recover_previous(&logdir,&who,at+15_000).unwrap();assert!(list(&who).unwrap().is_empty());
        recover_previous(&logdir,&who,at+15_001).unwrap();
        let items=list(&who).unwrap();assert_eq!(items.len(),1);
        let b=Bundle::read(&who,&items[0].0).unwrap();assert_eq!(b.value["kind"],"recovery");
        assert_eq!(local_payload("recovery",b.value["content"].as_str().unwrap()).unwrap(),row);
        planned_exit(&logdir,&who,at+20_000).unwrap();assert!(who.clean_exit().exists());
        recover_previous(&logdir,&who,at+40_000).unwrap();assert!(!who.clean_exit().exists());
        assert_eq!(checkpoint(&who).unwrap(),Some(at+20_000));assert_eq!(list(&who).unwrap().len(),1);
        fs::write(who.clean_exit(),at.to_string()).unwrap();
        recover_previous(&logdir,&who,at+40_000).unwrap();assert_eq!(checkpoint(&who).unwrap(),Some(at+40_000));
        assert_eq!(list(&who).unwrap().len(),1);fs::remove_dir_all(root).unwrap();
    }
    #[test]fn seal_and_recover_without_credentials_or_unconfirmed_deletion(){
        let root=std::env::temp_dir().join(format!("supra-log-delivery-{}-{}",std::process::id(),usage_guard::now_ms()));
        fs::create_dir_all(&root).unwrap();let logdir=root.join("Logs");fs::create_dir_all(&logdir).unwrap();
        let who=Identity{dir:root.join("Data"),instance:"fixture".into(),machine:"fixture".into()};
        let at=crate::ha_wire::utc_ms("2026-12-07T02:00:00Z").unwrap();
        let l=format!("{} RUST Login count=1\n{} RUST ConfirmAcked count=2\n",stamp(at).unwrap(),stamp(at+1).unwrap());
        fs::write(logdir.join(windows_logs::name(0)),&l).unwrap();
        seal(&logdir,&who,"checkpoint",at+2).unwrap();
        let items=list(&who).unwrap();assert_eq!(items.len(),1);
        let b=Bundle::read(&who,&items[0].0).unwrap();
        assert!(b.value.get("id_token").is_none());
        let content=b.value["content"].as_str().unwrap();
        assert!(content.starts_with("D166_USAGE_AUDIT "));
        assert_eq!(local_payload("checkpoint",content).unwrap(),l);
        let bad=content.replace("schema=1","schema=9");
        assert!(Bundle::new(&who,"checkpoint",at,at+2,&bad).is_err());
        assert_eq!(checkpoint(&who).unwrap(),Some(at+2));
        save_checkpoint(&who,at).unwrap();
        seal(&logdir,&who,"checkpoint",at+3).unwrap();assert_eq!(list(&who).unwrap().len(),1);
        fs::write(logdir.join(windows_logs::name(0)),format!("{} RUST unexpected-sensitive-value count=1\n",stamp(at+4).unwrap())).unwrap();
        assert!(seal(&logdir,&who,"checkpoint",at+5).is_err());assert_eq!(list(&who).unwrap().len(),1);
        fs::remove_dir_all(root).unwrap();
    }
}
