//! Port of the active v195 D167SkuCoordinator.EvaluateOnce scheduling decisions.
//! The server owns the actual persisted slot targets, receipt and job grant.
//! Six-slot service profile E140_6 is separate from older shared UI projections.
//! No provider polling or local mutation is performed here.

pub const SERVICE_PROFILE:&str="E140_6";
pub const SERVICE_SLOTS:[&str;6]=["INITIAL_05","DELTA_07","DELTA_10","DELTA_13","DELTA_16","DELTA_19"];
pub const ATTEMPT_COOLDOWN_MS:i64=15*60*1000;
pub const NOT_READY_RECHECK_MS:i64=5*60*1000;
pub const AFTER_DONE_RECHECK_MS:i64=2000;
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Slot {
    pub slot:String,pub state:String,pub scheduled_at_ms:i64,
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum ScheduleDecision<'a>{
    Run(&'a Slot),WakeAfterMs(i64),WakeNextDay05,
}
/// Equivalent to stable LINQ ordering on the source list: the first slot
/// wins ties. Unfinished initial FULL always precedes DELTAs.
pub fn choose(slots:&[Slot],now_ms:i64)->ScheduleDecision<'_>{
    let done_full=slots.iter().any(|s|s.slot=="INITIAL_05"&&s.state=="DONE");
    let evening_due=slots.iter().any(|s|s.slot=="DELTA_19"&&s.scheduled_at_ms<=now_ms);
    let open=|s:&Slot|s.state!="DONE"&&s.state!="SKIPPED";
    let due=|s:&Slot|open(s)&&s.scheduled_at_ms<=now_ms&&(s.slot!="DELTA_12"||!evening_due);
    let mut eligible:Option<&Slot>=None;
    for s in slots.iter().filter(|s|due(s)){
        if !done_full && s.slot!="INITIAL_05"{continue;}
        let replace=eligible.map(|old|if done_full{s.scheduled_at_ms>old.scheduled_at_ms}
            else{s.scheduled_at_ms<old.scheduled_at_ms}).unwrap_or(true);
        if replace{eligible=Some(s);}
    }
    if let Some(s)=eligible{return ScheduleDecision::Run(s);}
    if let Some(next)=slots.iter().filter(|s|open(s)&&s.scheduled_at_ms>now_ms).min_by_key(|s|s.scheduled_at_ms){
        return ScheduleDecision::WakeAfterMs(next.scheduled_at_ms.saturating_sub(now_ms).max(5000));
    }
    ScheduleDecision::WakeNextDay05
}
/// Cooldown key is VN day + slot, never HA generation.
pub fn on_attempt_cooldown(last_key:&str,last_attempt_ms:i64,day:&str,slot:&str,now_ms:i64)->bool{
    last_key==format!("{day}/{slot}")&&now_ms.saturating_sub(last_attempt_ms)<ATTEMPT_COOLDOWN_MS
}
/// v195 Schedule accepts exactly six rows and only these slot names.
pub fn valid_service_slots(slots:&[Slot])->bool{
    slots.len()==SERVICE_SLOTS.len()&&SERVICE_SLOTS.iter().all(|k|slots.iter().filter(|s|s.slot==*k).count()==1)
}
#[cfg(test)]
mod tests{
    use super::*;
    fn s(slot:&str,state:&str,t:i64)->Slot{Slot{slot:slot.into(),state:state.into(),scheduled_at_ms:t}}
    #[test]
    fn full_first_and_newest_delta_only(){
        let mut slots=vec![s("INITIAL_05","PENDING",100),s("DELTA_07","PENDING",200),
            s("DELTA_10","PENDING",300),s("DELTA_13","PENDING",400),
            s("DELTA_16","PENDING",500),s("DELTA_19","PENDING",600)];
        assert!(valid_service_slots(&slots));
        assert_eq!(choose(&slots,450),ScheduleDecision::Run(&slots[0]));
        slots[0].state="DONE".into();
        assert_eq!(choose(&slots,450),ScheduleDecision::Run(&slots[3]));
        slots[3].state="SKIPPED".into();
        assert_eq!(choose(&slots,450),ScheduleDecision::Run(&slots[2]));
    }
    #[test]
    fn no_provider_minute_poll_and_noon_coalescing(){
        let slots=vec![s("INITIAL_05","DONE",100),s("DELTA_12","PENDING",200),s("DELTA_19","DONE",500)];
        assert_eq!(choose(&slots,600),ScheduleDecision::WakeNextDay05);
        let slots=vec![s("INITIAL_05","DONE",100),s("DELTA_07","PENDING",10_000)];
        assert_eq!(choose(&slots,1000),ScheduleDecision::WakeAfterMs(9000));
        assert_eq!(choose(&slots,9999),ScheduleDecision::WakeAfterMs(5000));
        assert!(!valid_service_slots(&slots));
    }
    #[test]
    fn same_slot_cooldown_survives_generation_change(){
        let key="2026-12-06/INITIAL_05";
        assert!(on_attempt_cooldown(key,1000,"2026-12-06","INITIAL_05",1000+ATTEMPT_COOLDOWN_MS-1));
        assert!(!on_attempt_cooldown(key,1000,"2026-12-06","INITIAL_05",1000+ATTEMPT_COOLDOWN_MS));
        assert!(!on_attempt_cooldown(key,1000,"2026-12-06","DELTA_07",1001));
    }
}

// Real D167 transaction orchestration. The authenticated Windows adapter
// owns session/lease proof; the same service grant fences all upload stages.
use crate::{sku_publish::{self,Error,Worker},sku_workbook::Workbook,shared_schedule};
use serde_json::{json,Value};
const DAY:i64=86_400_000;
/// D167 RequestStatus and EvaluateOnce use the VN calendar date.
/// The automatic caller already defers until 05:00.
pub fn day(now:i64)->Result<String,Error>{
    let civil=now.checked_add(7*3_600_000).ok_or(Error::WorkerRejected)?;
    let stamp=crate::confirm_wire::utc_stamp(civil).ok_or(Error::WorkerRejected)?;
    Ok(stamp[..10].to_owned())
}
/// D167 RunManual uses VNNow().AddHours(-5), already implemented by
/// the shared HA business-day key. Do not subtract five hours twice.
pub fn manual_day(now:i64)->Result<String,Error>{
    let key=shared_schedule::key(now).ok_or(Error::WorkerRejected)?;
    Ok(format!("{}-{}-{}",&key[..4],&key[4..6],&key[6..]))
}
fn text<'a>(v:&'a Value,k:&str)->&'a str{v[k].as_str().unwrap_or("")}
fn number(v:&Value,k:&str)->Option<i64>{v[k].as_i64().or_else(||v[k].as_str()?.parse().ok())}
fn display_state(s:&str)->&str{match s{
    "READY"=>"Chưa đến lượt","RESERVED"=>"Đã giữ lượt · đang chờ tải WMS",
    "CLAIMED"=>"Đang chuẩn bị cập nhật","STAGING"=>"Đang gửi danh sách SKU",
    "DONE"=>"Đã cập nhật","SKIPPED"=>"Đã gộp vào lượt tối","FAILED"=>"Cập nhật chưa thành công",
    "PENDING"=>"Chờ cập nhật","RUNNING"=>"Đang cập nhật",_=>"Đang kiểm tra"}}
fn clean(s:&str)->String{s.chars().filter(|c|!c.is_control()).take(120).collect()}
fn scheduled(ms:i64)->String{
    if ms<=0{return "—".into();}
    ms.checked_add(7*3_600_000).and_then(crate::confirm_wire::utc_stamp)
        .map(|s|format!("{}/{} {}",&s[8..10],&s[5..7],&s[11..19])).unwrap_or_else(||"—".into())
}
fn receipt_value(receipt:&Value,key:&str)->String{
    match receipt.get(key){
        Some(Value::String(s)) if !s.trim().is_empty()=>clean(s),
        Some(Value::Number(n))=>n.to_string(),
        _=>"—".into()
    }
}
fn receipt_line(state:&str,receipt:&Value)->String{
    if state!="DONE"{return if state=="SKIPPED"{"Gộp vào lượt tối"}else{"Chưa có biên nhận"}.into();}
    format!("SKU {} · mới {} · sửa {} · ẩn {} · giữ nguyên {}",
        receipt_value(receipt,"source_rows"),receipt_value(receipt,"created"),receipt_value(receipt,"updated"),
        receipt_value(receipt,"hidden"),receipt_value(receipt,"unchanged"))
}
fn row_cells(v:&Value,manual:bool)->[String;6]{
    let slot=text(v,"slot");
    let title=if manual{"Thủ công".into()}else if slot=="INITIAL_05"{"FULL 05:00".into()}else{format!("DELTA {}",slot.strip_prefix("DELTA_").unwrap_or(""))};
    let at=number(v,if manual{"authorized_at_ms"}else{"scheduled_at_ms"}).unwrap_or(0);
    let complete=crate::roster_view::session_ms(text(v,"complete_at")).map(scheduled).unwrap_or_else(||"—".into());
    let receipt=serde_json::from_str::<Value>(text(v,"receipt_json")).unwrap_or(Value::Null);
    let state=text(v,"state");
    [title,scheduled(at),display_state(state).into(),complete,receipt_value(&receipt,"actor_display"),receipt_line(state,&receipt)]
}
#[cfg(test)]
fn row(v:&Value,manual:bool)->String{row_cells(v,manual).join(" · ")}
/// Source-derived presentation, not a second schedule or authority.
#[derive(Clone,Debug,Default,PartialEq,Eq)]
pub struct DisplayView{pub summary:Vec<String>,pub rows:Vec<[String;6]>,pub manual:Vec<[String;5]>}
impl DisplayView{
    pub fn message(s:&str)->Self{Self{summary:vec![s.into()],rows:vec![],manual:vec![]}}
    fn lines(&self)->Vec<String>{let mut out=self.summary.clone();out.extend(self.rows.iter().map(|r|r.join(" · ")));out.extend(self.manual.iter().map(|r|format!("Thủ công · {}",r.join(" · "))));out}
}
// Existing v195 D168SkuSharedState / FirestoreAgentSync.SetSkuStatus.
// E140_6 is the Worker schedule, not the mixed-fleet projection schema:
// the pinned C# reader accepts only INITIAL_05, DELTA_12, DELTA_19.
// Keep exactly this subset and never use shared DONE as scheduling authority.
const SHARED_SLOTS:[&str;3]=["DELTA_12","DELTA_19","INITIAL_05"];
const SHARED_MAX:usize=3500;
const RECEIPT_MAX:usize=750;
fn fits(s:&str,max:usize)->bool{s.encode_utf16().count()<=max}
fn prefix_units(s:&str,max:usize)->String{
    let mut n=0; s.chars().take_while(|c|{n+=c.len_utf16();n<=max}).collect()
}
fn day_ok(day:&str)->bool{
    day.len()==10&&day.is_ascii()&&crate::ha_wire::utc_ms(&format!("{day}T00:00:00Z")).is_some()
}
fn shared_record(v:&Value)->Option<Value>{
    let slot=text(v,"slot");let at=number(v,"scheduled_at_ms")?;
    let complete=v.get("complete_at")?.as_str()?;let receipt=v.get("receipt_json")?.as_str()?;
    if !SHARED_SLOTS.contains(&slot)||text(v,"state")!="DONE"||at<=0||
        !fits(complete,64)||!fits(receipt,RECEIPT_MAX){return None;}
    Some(json!({"slot":slot,"state":"DONE","scheduled_at_ms":at,"complete_at":complete,"receipt_json":receipt}))
}
fn parse_terminal(raw:&str)->Option<(String,std::collections::BTreeMap<String,Value>)>{
    if raw.is_empty()||!fits(raw,SHARED_MAX){return None;}
    let v:Value=serde_json::from_str(raw).ok()?;
    let day=v.get("day_vn")?.as_str()?;let slots=v.get("slots")?.as_array()?;
    if !day_ok(day)||slots.is_empty()||slots.len()>3||v.as_object()?.len()!=2{return None;}
    let mut out=std::collections::BTreeMap::new();
    for r in slots{
        let record=shared_record(r)?;
        if r.as_object()?.len()!=5||out.insert(text(&record,"slot").to_owned(),record).is_some(){return None;}
    }
    Some((day.into(),out))
}
fn encode_terminal(day:&str,rows:&std::collections::BTreeMap<String,Value>)->Option<String>{
    if !day_ok(day)||rows.is_empty()||rows.len()>3{return None;}
    let raw=json!({"day_vn":day,"slots":rows.values().cloned().collect::<Vec<_>>()}).to_string();
    fits(&raw,SHARED_MAX).then_some(raw)
}
fn terminal_from_worker(day:&str,rows:&[Value])->Option<String>{
    let mut done=std::collections::BTreeMap::new();
    for v in rows{
        let slot=text(v,"slot");
        if text(v,"day_vn")!=day||text(v,"state")!="DONE"||!SHARED_SLOTS.contains(&slot){continue;}
        let receipt=text(v,"receipt_json");let receipt=if fits(receipt,RECEIPT_MAX){receipt}else{"{}"};
        let row=json!({"slot":slot,"state":"DONE","scheduled_at_ms":number(v,"scheduled_at_ms")?,
            "complete_at":prefix_units(text(v,"complete_at"),64),"receipt_json":receipt});
        let row=shared_record(&row)?;done.insert(slot.to_owned(),row);
    }
    encode_terminal(day,&done)
}
fn merge_terminal(previous:&str,incoming:&str)->Option<String>{
    let (day,mut next)=parse_terminal(incoming)?;
    if !previous.is_empty(){
        let (old_day,old)=parse_terminal(previous)?;
        if old_day>day{return Some(previous.to_owned());}
        if old_day==day{
            // The first verified DONE receipt for a date/slot is immutable.
            for (slot,row) in old{next.insert(slot,row);}
            let (_,before)=parse_terminal(previous)?;
            if next==before{return Some(previous.to_owned());}
        }
    }
    encode_terminal(&day,&next)
}
fn terminal_display(raw:&str,now:i64)->Option<DisplayView>{
    let (d,rows)=parse_terminal(raw)?;
    if day(now).ok().as_deref()!=Some(d.as_str()){return None;}
    let mut view=DisplayView::message(&format!("Ngày {d} · Trạng thái hoàn tất đồng bộ từ Agent"));
    for k in SHARED_SLOTS.iter().rev(){if let Some(v)=rows.get(*k){view.rows.push(row_cells(v,false));}}
    Some(view)
}
pub fn terminal_lines(raw:&str,now:i64)->Option<Vec<String>>{terminal_display(raw,now).map(|v|v.lines())}
#[derive(Clone)]
pub struct TerminalSnapshot{version:i64,revision:String,raw:String}
impl TerminalSnapshot{
    pub fn from_fields(f:&Value,revision:&str)->Option<Self>{
        use crate::ha_wire as h;
        let version=h::get_int(f,"version");
        if h::get_int(f,"schema_version")!=4||version<=0||h::utc_ms(revision).is_none(){return None;}
        let raw=match f.get("sku_status_json"){None=>"",Some(v)=>v.get("stringValue")?.as_str()?};
        if !raw.is_empty(){parse_terminal(raw)?;}
        Some(Self{version,revision:revision.into(),raw:raw.into()})
    }
    pub fn lines(&self,now:i64)->Option<Vec<String>>{terminal_lines(&self.raw,now)}
    pub fn display(&self,now:i64)->Option<DisplayView>{terminal_display(&self.raw,now)}
}
fn terminal_fields(raw:&str,version:i64,now:i64)->Value{
    use crate::ha_wire as h;
    json!({"sku_status_json":h::string_field(raw),"version":h::int_field(version),"updated_at_ms":h::int_field(now)})
}
fn terminal_path(f:&Value,revision:&str)->String{
    use crate::ha_wire as h;
    format!("{}{}&currentDocument.updateTime={}",shared_schedule::SIGNAL_PATH,h::mask(f.as_object().unwrap()),h::escape(revision))
}
pub fn valid_terminal_patch(path:&str,body:&[u8])->bool{
    use crate::ha_wire as h;
    let Ok(v)=serde_json::from_slice::<Value>(body)else{return false;};
    let f=&v["fields"];let raw=h::get_string(f,"sku_status_json");let now=h::get_int(f,"updated_at_ms");let ver=h::get_int(f,"version");
    let Some((d,rows))=parse_terminal(raw)else{return false;};
    if now<=0||ver<now||day(now).ok().as_deref()!=Some(d.as_str())||encode_terminal(&d,&rows).as_deref()!=Some(raw){return false;}
    let expected=terminal_fields(raw,ver,now);
    let Some(rev)=path.strip_prefix(&format!("{}{}&currentDocument.updateTime=",shared_schedule::SIGNAL_PATH,h::mask(expected.as_object().unwrap())))else{return false;};
    let decoded=rev.replace("%3A",":");
    h::utc_ms(&decoded).is_some()&&rev==h::escape(&decoded)&&v==json!({"fields":expected})
}
fn read_terminal(t:&mut impl crate::firestore_session::Transport,s:&crate::session_gate::Session<'_>)->Result<TerminalSnapshot,crate::firestore_session::Error>{
    use crate::{ha_wire as h,firestore_session::Error as E};
    let r=h::send(t,s,"GET",&format!("https://firestore.googleapis.com{}",shared_schedule::SIGNAL_PATH),None,7000,true,"AGENT_SYNC_SKU_TERMINAL")?;
    if r.status!=200{return Err(E::Http(r.status));}
    let v:Value=serde_json::from_slice(&r.body).map_err(|_|E::InvalidDocument)?;
    TerminalSnapshot::from_fields(&v["fields"],v["updateTime"].as_str().ok_or(E::InvalidRevision)?).ok_or(E::InvalidDocument)
}
/// Reuse existing listener snapshot, write only three fields with CAS.
/// No new listener, polling, collection, document creation or Worker read.
/// A projection failure cannot turn the authoritative Worker DONE into FAIL.
pub fn publish_terminal(t:&mut impl crate::firestore_session::Transport,s:&crate::session_gate::Session<'_>,
    cache:&mut Option<TerminalSnapshot>,incoming:&str,clock:impl Fn()->i64,mut current:impl FnMut()->bool)
    ->Result<(),crate::firestore_session::Error>{
    use crate::{ha_wire as h,firestore_session::Error as E};
    let (d,_)=parse_terminal(incoming).ok_or(E::InvalidDocument)?;
    for _ in 0..4{
        let now=clock();if day(now).ok().as_deref()!=Some(d.as_str()){return Ok(());}
        if cache.is_none(){if !current(){return Err(E::InvalidDocument);}*cache=Some(read_terminal(t,s)?);}
        let old=cache.as_ref().ok_or(E::InvalidDocument)?;
        let raw=merge_terminal(&old.raw,incoming).ok_or(E::InvalidDocument)?;
        if raw==old.raw{return Ok(());}
        let now=clock();if day(now).ok().as_deref()!=Some(d.as_str()){return Ok(());}
        let ver=old.version.checked_add(1).ok_or(E::InvalidDocument)?.max(now);
        let f=terminal_fields(&raw,ver,now);let path=terminal_path(&f,&old.revision);
        let body=serde_json::to_vec(&json!({"fields":f})).map_err(|_|E::InvalidDocument)?;
        if !valid_terminal_patch(&path,&body)||!current(){return Err(E::InvalidDocument);}
        if day(clock()).ok().as_deref()!=Some(d.as_str()){return Ok(());}
        let result=h::send(t,s,"PATCH",&format!("https://firestore.googleapis.com{path}"),Some(&body),7000,false,"AGENT_SYNC_SKU_TERMINAL");
        // Discard potentially stale CAS data on any uncertain outcome.
        *cache=None;
        let r=result?;
        match r.status{
            200..=299=>{
                let v:Value=serde_json::from_slice(&r.body).map_err(|_|E::InvalidDocument)?;
                let receipt=TerminalSnapshot::from_fields(&v["fields"],v["updateTime"].as_str().ok_or(E::InvalidRevision)?).ok_or(E::InvalidDocument)?;
                if receipt.version<ver||receipt.raw!=raw{return Err(E::InvalidDocument);}
                *cache=Some(receipt);return Ok(());
            },
            409|412=>continue,
            400 if serde_json::from_slice::<Value>(&r.body).ok().is_some_and(|v|v.pointer("/error/status").and_then(Value::as_str)==Some("FAILED_PRECONDITION"))=>continue,
            n=>return Err(E::Http(n)),
        }
    }
    Err(E::InvalidRevision)
}
fn full_summary(day:&str,rows:&[Value])->Vec<String>{
    let full=rows.iter().find(|r|text(r,"slot")=="INITIAL_05");let state=full.map(|r|text(r,"state")).unwrap_or("");
    let receipt=full.and_then(|r|serde_json::from_str::<Value>(text(r,"receipt_json")).ok()).unwrap_or(Value::Null);
    let completed=full.and_then(|r|crate::roster_view::session_ms(text(r,"complete_at"))).map(scheduled).unwrap_or_else(||"—".into());
    vec![format!("Ngày {day} · {}",if state=="DONE"{"Danh sách SKU hôm nay đã cập nhật"}else{"Danh sách SKU hôm nay chưa được xác nhận"}),
        format!("Biên nhận FULL: {} · Hoàn thành: {} · Người cập nhật: {}",if full.is_some(){receipt_line(state,&receipt)}else{"—".into()},completed,receipt_value(&receipt,"actor_display")),
        "Đường gửi SKU: Agent → Cloudflare Worker → InventoryCore (không dùng Google Script)".into(),
        "Trạng thái DONE chỉ xác nhận từ Worker, không dùng dữ liệu máy cục bộ.".into()]
}
pub struct ScheduleView{pub slots:Vec<Slot>,pub lines:Vec<String>,pub terminal:Option<String>,pub display:DisplayView}
pub fn load(worker:&mut impl Worker,day:&str)->Result<ScheduleView,Error>{
    let v=worker.send("schedule",&json!({"day_vn":day}))?;
    let rows=v["slots"].as_array().ok_or(Error::WorkerRejected)?;
    let slots=rows.iter().map(|v|{
        let scheduled_at_ms=number(v,"scheduled_at_ms").filter(|n|*n>0).ok_or(Error::WorkerRejected)?;
        if text(v,"day_vn")!=day||text(v,"state").is_empty(){return Err(Error::WorkerRejected);}
        Ok(Slot{slot:text(v,"slot").into(),state:text(v,"state").into(),scheduled_at_ms})
    }).collect::<Result<Vec<_>,Error>>()?;
    if !valid_service_slots(&slots){return Err(Error::WorkerRejected);}
    let mut display=DisplayView{summary:full_summary(day,rows),rows:vec![],manual:vec![]};
    for k in SERVICE_SLOTS{if let Some(v)=rows.iter().find(|v|text(v,"slot")==k){display.rows.push(row_cells(v,false));}}
    if let Some(recent)=v["recent_manual"].as_array(){for v in recent.iter().take(5){let [_,a,b,c,d,e]=row_cells(v,true);display.manual.push([a,b,c,d,e]);}}
    let lines=display.lines();
    Ok(ScheduleView{slots,lines,terminal:terminal_from_worker(day,rows),display})
}
pub fn manual_slot(worker:&mut impl Worker,day:&str,instance:&str,generation:&str,run_id:&str,credential:&str)->Result<String,Error>{
    if credential.is_empty()||credential.encode_utf16().count()>128||run_id.len()!=32||
        !run_id.bytes().all(|b|b.is_ascii_hexdigit()){return Err(Error::WorkerRejected);}
    let v=worker.send("manual-start",&json!({"day_vn":day,"instance_id":instance,"generation":generation,"run_id":run_id,"proof":credential}))?;
    let slot=text(&v,"slot");
    let valid=slot=="INITIAL_05"||slot.strip_prefix("MANUAL_DELTA_").is_some_and(|s|s.len()==32&&s.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)));
    if text(&v,"status")!="AUTHORIZED"||!valid{return Err(Error::WorkerRejected);}
    Ok(slot.into())
}
/// Validate the actual D168 reservation response before any export.
/// This validates a job receipt only; it does not grant PRIMARY authority
/// or relax any runtime session, browser, network, or HA cancellation.
fn reservation_grant<'a>(reply:&'a Value,day:&str,slot:&str)->Option<&'a str>{
    let grant=text(reply,"job_grant");
    (text(reply,"status")=="RESERVED"&&text(reply,"day_vn")==day&&text(reply,"slot")==slot&&
        reply.get("lease_expires_in_ms").and_then(Value::as_i64).is_some_and(|ms|(1..=900_000).contains(&ms))&&
        grant.len()==64&&grant.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))).then_some(grant)
}
/// In-memory capability for one server-reserved SKU job, never a PRIMARY lease.
/// Keep only the digest, immutable request identity and a conservative monotonic TTL.
pub struct ReservedJob{
    day:String,slot:String,instance:String,generation:String,
    digest:[u8;32],until:std::time::Instant,
}
impl ReservedJob{
    pub fn from_reply(request:&Value,reply:&Value,started:std::time::Instant)->Option<Self>{
        use sha2::{Digest,Sha256};
        let day=text(request,"day_vn");let slot=text(request,"slot");
        let instance=text(request,"instance_id");let generation=text(request,"generation");
        if [day,slot,instance,generation].iter().any(|s|s.is_empty()){return None;}
        let grant=reservation_grant(reply,day,slot)?;
        let ttl=reply["lease_expires_in_ms"].as_u64()?;
        Some(Self{day:day.into(),slot:slot.into(),instance:instance.into(),generation:generation.into(),
            digest:Sha256::digest(grant.as_bytes()).into(),until:started.checked_add(std::time::Duration::from_millis(ttl))?})
    }
    pub fn active(&self,now:std::time::Instant)->bool{now<self.until}
    pub fn permits(&self,op:&str,v:&Value,now:std::time::Instant)->bool{
        use sha2::{Digest,Sha256};
        if !self.active(now)||text(v,"day_vn")!=self.day||text(v,"slot")!=self.slot{return false;}
        if op=="status"{return true;}
        if !matches!(op,"claim"|"stage"|"preview"|"publish"|"abort")||
            text(v,"instance_id")!=self.instance||text(v,"generation")!=self.generation{return false;}
        let digest:[u8;32]=Sha256::digest(text(v,"job_grant").as_bytes()).into();
        digest==self.digest
    }
    pub fn renew_claim(&mut self,reply:&Value,started:std::time::Instant){
        if text(reply,"status")!="CLAIMED"||text(reply,"day_vn")!=self.day||text(reply,"slot")!=self.slot{return;}
        if let Some(ttl)=reply["lease_expires_in_ms"].as_u64().filter(|n|(1..=900_000).contains(n)){
            if let Some(until)=started.checked_add(std::time::Duration::from_millis(ttl)){self.until=until;}
        }
    }
}
pub fn run_job(worker:&mut impl Worker,day:&str,slot:&str,instance:&str,generation:&str,
    export:impl FnOnce()->Result<Workbook,Error>,approve:impl FnMut(&str)->bool)->Result<Workbook,Error>{
    let base=json!({"day_vn":day,"slot":slot,"instance_id":instance,"generation":generation});
    let reserve=worker.send("reserve",&base)?;
    let grant=reservation_grant(&reserve,day,slot).ok_or(Error::InvalidGrant)?;
    let result=(||{
        let workbook=export()?;
        sku_publish::upload_and_publish(worker,&sku_publish::Job{day,slot,instance,generation,grant},&workbook,approve)?;
        Ok(workbook)
    })();
    if result.is_err(){
        let mut abort=base;abort["job_grant"]=json!(grant);
        let _=worker.send("abort",&abort);
    }
    result
}
#[derive(Default)]
pub struct Runtime{pub next:i64,last_key:String,last_attempt:i64,last_terminal:String,last_auto_error:Option<&'static str>}
impl Runtime{
    pub fn reset_wake(&mut self){self.next=0;}
    pub fn terminal_due(&self,raw:&str)->bool{self.last_terminal!=raw}
    pub fn terminal_sent(&mut self,raw:&str){self.last_terminal=raw.into();}
    pub fn remember_auto_error(&mut self,error:Option<&'static str>){self.last_auto_error=error;}
    pub fn auto_error(&self)->Option<&'static str>{self.last_auto_error}
    pub fn defer(&mut self,now:i64,delay:i64){self.next=now.saturating_add(delay.max(1000));}
    pub fn until_next_05(now:i64)->i64{DAY-(now.saturating_add(2*3600000)).rem_euclid(DAY)}
    pub fn due(&self,now:i64)->bool{now>=self.next}
    pub fn select(&mut self,slots:&[Slot],day:&str,now:i64)->Option<String>{
        match choose(slots,now){
            ScheduleDecision::WakeAfterMs(ms)=>{self.defer(now,ms);None},
            ScheduleDecision::WakeNextDay05=>{self.defer(now,Self::until_next_05(now));None},
            ScheduleDecision::Run(s)=>{
                if on_attempt_cooldown(&self.last_key,self.last_attempt,day,&s.slot,now){
                    self.defer(now,ATTEMPT_COOLDOWN_MS);return None;
                }
                self.last_key=format!("{day}/{}",s.slot);self.last_attempt=now;
                self.defer(now,ATTEMPT_COOLDOWN_MS);Some(s.slot.clone())
            }
        }
    }
}
#[cfg(test)]
mod transaction_tests{
    use super::*;
    use std::collections::VecDeque;
    struct Fake{responses:VecDeque<Value>,calls:Vec<&'static str>}
    impl Worker for Fake{
        fn send(&mut self,op:&'static str,_:&Value)->Result<Value,Error>{
            self.calls.push(op);self.responses.pop_front().ok_or(Error::WorkerTransport)
        }
    }
    fn done_row(day:&str,slot:&str,receipt:&str)->Value{
        json!({"day_vn":day,"slot":slot,"state":"DONE","scheduled_at_ms":100,"complete_at":"2026-12-09T00:00:00Z","receipt_json":receipt})
    }
    #[test]fn terminal_projection_preserves_v195_subset_immutable_slots_and_day(){
        let d="2026-12-09";let old=terminal_from_worker(d,&[done_row(d,"INITIAL_05","old")]).unwrap();
        let incoming=terminal_from_worker(d,&[done_row(d,"INITIAL_05","replacement"),done_row(d,"DELTA_19","new"),done_row(d,"DELTA_07","excluded")]).unwrap();
        let merged=merge_terminal(&old,&incoming).unwrap();let (_,rows)=parse_terminal(&merged).unwrap();
        assert_eq!(rows.len(),2);assert_eq!(rows["INITIAL_05"]["receipt_json"],"old");
        assert_eq!(merge_terminal(&merged,&incoming).unwrap(),merged);
        let earlier=terminal_from_worker("2026-12-08",&[done_row("2026-12-08","DELTA_19","prior")]).unwrap();
        assert_eq!(merge_terminal(&merged,&earlier).unwrap(),merged);
        let t=crate::ha_wire::utc_ms("2026-12-09T02:00:00Z").unwrap();
        assert_eq!(terminal_lines(&merged,t).unwrap().len(),3);
        assert!(terminal_lines(&merged,t+86_400_000).is_none());
        assert!(parse_terminal(&merged.replace("DELTA_19","DELTA_07")).is_none());
        assert!(terminal_from_worker(d,&[done_row(d,"DELTA_07","x")]).is_none());
        let large=terminal_from_worker(d,&[done_row(d,"INITIAL_05",&"x".repeat(751))]).unwrap();
        assert_eq!(parse_terminal(&large).unwrap().1["INITIAL_05"]["receipt_json"],"{}");
    }
    #[test]fn terminal_cas_mask_and_cached_noop_never_touch_other_fields(){
        use crate::{ha_wire as h,firestore_session::{Transport,Request,Response,Error as E},session_gate::Session};
        let now=h::utc_ms("2026-12-09T02:00:00Z").unwrap();
        let d="2026-12-09";let raw=terminal_from_worker(d,&[done_row(d,"INITIAL_05","{}")]).unwrap();
        let rev="2026-12-09T02:00:00.001Z";
        let old=json!({"schema_version":h::int_field(4),"version":h::int_field(now-1),"sku_status_json":h::string_field("")});
        let mut cache=TerminalSnapshot::from_fields(&old,rev);
        let f=terminal_fields(&raw,now,now);let path=terminal_path(&f,rev);
        let body=json!({"fields":f});
        assert!(valid_terminal_patch(&path,body.to_string().as_bytes()));
        let mut bad=body.clone();bad["fields"]["picker_history_json"]=h::string_field("[]");
        assert!(!valid_terminal_patch(&path,bad.to_string().as_bytes()));
        assert!(!valid_terminal_patch(&path.replace("currentDocument.updateTime","currentDocument.exists"),body.to_string().as_bytes()));
        let mut fields=f;fields["schema_version"]=h::int_field(4);
        let reply=json!({"fields":fields,"updateTime":"2026-12-09T02:00:00.002Z"});
        struct Wire{calls:usize,reply:Vec<u8>}
        impl Transport for Wire{fn send(&mut self,r:Request<'_>)->Result<Response,E>{
            self.calls+=1;assert_eq!(r.method,"PATCH");assert!(!r.safe_read_retry);
            assert!(valid_terminal_patch(r.url.strip_prefix("https://firestore.googleapis.com").unwrap(),r.body.unwrap()));
            Ok(Response{status:200,body:self.reply.clone()})
        }}
        let mut w=Wire{calls:0,reply:reply.to_string().into_bytes()};
        let s=Session{firebase_uid:"fixture",app_user_id:"fixture",role:"ADMIN",base_role:"ADMIN",id_token:"synthetic"};
        publish_terminal(&mut w,&s,&mut cache,&raw,||now,||true).unwrap();
        assert_eq!(w.calls,1);
        publish_terminal(&mut w,&s,&mut cache,&raw,||now,||panic!("cached noop")).unwrap();
        assert_eq!(w.calls,1);
    }
    #[test]fn sku_status_renders_v195_receipt_counts_vn_seconds_and_missing_values(){
        let now=crate::ha_wire::utc_ms("2026-12-08T17:01:02Z").unwrap();
        let receipt=json!({"actor_display":"Fixture","source_rows":100,"created":2,"updated":3,"hidden":0,"unchanged":95});
        let v=json!({"slot":"INITIAL_05","state":"DONE","scheduled_at_ms":now,"complete_at":"2026-12-08T17:01:03Z","receipt_json":receipt.to_string()});
        let line=row(&v,false);
        assert!(line.contains("09/12 00:01:02")&&line.contains("09/12 00:01:03")&&line.contains("Fixture"));
        assert!(line.contains("SKU 100 · mới 2 · sửa 3 · ẩn 0 · giữ nguyên 95"));
        assert_eq!(receipt_line("DONE",&Value::Null),"SKU — · mới — · sửa — · ẩn — · giữ nguyên —");
        assert_eq!(receipt_line("SKIPPED",&receipt),"Gộp vào lượt tối");
        assert_eq!(display_state("CLAIMED"),"Đang chuẩn bị cập nhật");
        assert_eq!(display_state("STAGING"),"Đang gửi danh sách SKU");
        assert_eq!(scheduled(0),"—");
    }
    #[test]fn typed_sku_grid_preserves_actor_and_receipt_as_distinct_cells(){
        let row=json!({"slot":"INITIAL_05","state":"DONE","scheduled_at_ms":1760000000000i64,
            "receipt_json":"{\"actor_display\":\"Fixture · A\",\"source_rows\":12,\"created\":3}"});
        let cells=row_cells(&row,false);
        assert_eq!(cells[0],"FULL 05:00");assert_eq!(cells[4],"Fixture · A");
        assert!(cells[5].contains("SKU 12"));assert!(cells[5].contains("mới 3"));
        let view=DisplayView{summary:vec!["Fixture".into()],rows:vec![cells.clone()],manual:vec![]};
        assert_eq!(view.lines()[1],cells.join(" · "));assert_eq!(view.rows[0].len(),6);
        assert!(DisplayView::message("Chưa xác minh").rows.is_empty());
    }
    #[test]fn full_summary_uses_worker_state_and_receipt_not_local_export(){
        let day="2026-12-09";let receipt=json!({"actor_display":"Fixture","source_rows":100,"created":2,"updated":3,"hidden":0,"unchanged":95});
        let mut row=done_row(day,"INITIAL_05",&receipt.to_string());let ready=full_summary(day,&[row.clone()]);
        assert!(ready[0].contains("hôm nay đã cập nhật"));assert!(ready[1].contains("SKU 100 · mới 2 · sửa 3 · ẩn 0 · giữ nguyên 95")&&ready[1].contains("Fixture"));
        row["state"]=json!("STAGING");let pending=full_summary(day,&[row]);
        assert!(pending[0].contains("chưa được xác nhận"));assert!(pending[1].contains("Chưa có biên nhận"));
        assert!(full_summary(day,&[])[0].contains("chưa được xác nhận"));
    }
    #[test]fn automatic_error_survives_status_refresh_until_success(){
        let mut r=Runtime::default();r.remember_auto_error(Some("fixture"));
        r.reset_wake();assert_eq!(r.auto_error(),Some("fixture"));
        r.remember_auto_error(None);assert_eq!(r.auto_error(),None);
    }
    #[test]fn failed_export_aborts_reserved_job_and_never_stages(){
        let mut f=Fake{responses:[json!({"status":"RESERVED","day_vn":"2026-12-07","slot":"INITIAL_05","lease_expires_in_ms":900000,"job_grant":"a".repeat(64)}),json!({})].into(),calls:vec![]};
        let result=run_job(&mut f,"2026-12-07","INITIAL_05","agent","g",||Err(Error::InvalidWorkbook),|_|panic!("no preview"));
        assert!(matches!(result,Err(Error::InvalidWorkbook)));assert_eq!(f.calls,vec!["reserve","abort"]);
    }
    #[test]fn mismatched_or_expired_reservation_receipt_never_exports(){
        let valid=json!({"status":"RESERVED","day_vn":"2026-12-07","slot":"INITIAL_05","lease_expires_in_ms":900000,"job_grant":"a".repeat(64)});
        assert!(reservation_grant(&valid,"2026-12-07","INITIAL_05").is_some());
        for (key,value) in [("day_vn",json!("2026-12-08")),("slot",json!("DELTA_07")),("lease_expires_in_ms",json!(0)),("lease_expires_in_ms",json!(900001)),("job_grant",json!("bad"))]{
            let mut bad=valid.clone();bad[key]=value;
            let mut f=Fake{responses:[bad].into(),calls:vec![]};
            let result=run_job(&mut f,"2026-12-07","INITIAL_05","agent","g",||panic!("invalid reservation cannot export"),|_|panic!("invalid reservation cannot approve"));
            assert!(matches!(result,Err(Error::InvalidGrant)));assert_eq!(f.calls,vec!["reserve"]);
        }
    }
    #[test]fn invalid_manual_authority_never_reserves(){
        let mut f=Fake{responses:[json!({"status":"AUTHORIZED","slot":"DELTA_07"})].into(),calls:vec![]};
        assert!(manual_slot(&mut f,"2026-12-07","agent","g",&"a".repeat(32),"synthetic").is_err());
        assert_eq!(f.calls,vec!["manual-start"]);
    }
    #[test]fn manual_sku_day_changes_at_05_vn_not_midnight(){
        let before=crate::ha_wire::utc_ms("2026-12-06T21:59:59Z").unwrap();
        let after=crate::ha_wire::utc_ms("2026-12-06T22:00:00Z").unwrap();
        assert_eq!(day(before).unwrap(),"2026-12-07");
        assert_eq!(manual_day(before).unwrap(),"2026-12-06");
        assert_eq!(manual_day(after).unwrap(),"2026-12-07");
        let midnight=crate::ha_wire::utc_ms("2026-12-06T17:00:00Z").unwrap();
        assert_eq!(day(midnight-1).unwrap(),"2026-12-06");
        assert_eq!(day(midnight).unwrap(),"2026-12-07");
        assert_eq!(manual_day(midnight).unwrap(),"2026-12-06");
    }
    #[test]fn duplicates_rejected_and_wake_is_next_boundary(){
        let s=Slot{slot:"INITIAL_05".into(),state:"DONE".into(),scheduled_at_ms:1};
        assert!(!valid_service_slots(&vec![s;6]));
        let now=crate::ha_wire::utc_ms("2026-12-06T21:00:00Z").unwrap();
        assert_eq!(Runtime::until_next_05(now),3600000);
        assert_eq!(day(now).unwrap(),"2026-12-07");
        assert_eq!(manual_day(now).unwrap(),"2026-12-06");
    }
}

#[cfg(test)]
#[test]
fn e505_reserved_job_scope_and_monotonic_expiry(){
    use std::time::{Instant,Duration};
    let start=Instant::now();let grant="a".repeat(64);
    let base=json!({"day_vn":"2026-12-10","slot":"INITIAL_05","instance_id":"old","generation":"g1"});
    let reply=json!({"status":"RESERVED","day_vn":"2026-12-10","slot":"INITIAL_05","job_grant":grant,"lease_expires_in_ms":1000});
    let mut job=ReservedJob::from_reply(&base,&reply,start).unwrap();
    let mut body=base.clone();body["job_grant"]=reply["job_grant"].clone();
    for op in ["claim","stage","preview","publish","abort","status"]{assert!(job.permits(op,&body,start));}
    for op in ["reserve","manual-start","schedule"]{assert!(!job.permits(op,&body,start));}
    for k in ["day_vn","slot","instance_id","generation","job_grant"]{let mut wrong=body.clone();wrong[k]=json!("wrong");assert!(!job.permits("publish",&wrong,start));}
    assert!(!job.permits("publish",&body,start+Duration::from_secs(1)));
    job.renew_claim(&json!({"status":"CLAIMED","day_vn":"2026-12-10","slot":"INITIAL_05","lease_expires_in_ms":900000}),start);
    assert!(job.permits("stage",&body,start+Duration::from_secs(1)));
    assert!(!job.permits("stage",&body,start+Duration::from_secs(900)));
}
