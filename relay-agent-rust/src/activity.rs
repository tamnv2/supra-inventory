//! D173 E103/E150 shared latest activity. Exact existing AgentSync schema,
//! bounded latest-per-actor merge, Pacific quota pacing and CAS. Optional
//! activity never participates in WMS authority or the latency-critical ACK.
use crate::{ha_wire,shared_schedule::SIGNAL_PATH,session_gate::Session,firestore_session::{Transport,Error},usage_guard};
use serde_json::{json,Value};
use std::collections::BTreeMap;
pub const LIMIT:usize=64;
pub const MAX_BYTES:usize=128*1024;
const BASE:&str="https://firestore.googleapis.com";
#[derive(Clone,PartialEq,Eq)]
pub struct Entry{
    pub kind:String,pub id:String,pub owner:String,pub generation:i64,pub at:i64,
    pub request:String,pub label:String,pub terminal:bool,
}
fn bounded(s:&str,n:usize)->bool{!s.trim().is_empty()&&s.encode_utf16().count()<=n}
impl Entry{
    pub fn valid(&self)->bool{
        matches!(self.kind.as_str(),"P"|"A")&&bounded(&self.id,128)&&bounded(&self.owner,128)&&
        self.at>0&&bounded(&self.label,120)&&self.request.encode_utf16().count()<=128&&
        (self.kind!="P"||self.generation>0&&!self.request.trim().is_empty())
    }
    pub fn key(&self)->(String,String){(self.kind.clone(),self.id.clone())}
    pub fn newer(&self,old:Option<&Self>)->bool{
        let Some(old)=old else{return true;};
        if self.kind=="P"{
            if self.generation!=old.generation{return self.generation>old.generation;}
            if self.request==old.request{return !old.terminal&&self.terminal&&self.at>=old.at;}
        }
        self.at>old.at
    }
    fn value(&self)->Value{json!({"kind":self.kind,"id":self.id,"owner":self.owner,"generation":self.generation,
        "at_ms":self.at,"request_id":self.request,"label":self.label,"terminal":self.terminal})}
    fn parse(v:&Value)->Option<Self>{
        let s=|k:&str|v.get(k)?.as_str().map(str::to_owned);
        let n=|k:&str|v.get(k)?.as_i64().or_else(||v.get(k)?.as_str()?.parse().ok());
        let a=Self{kind:s("kind")?,id:s("id")?,owner:s("owner")?,generation:n("generation")?,at:n("at_ms")?,
            request:s("request_id")?,label:s("label")?,terminal:v.get("terminal")?.as_bool()?};
        a.valid().then_some(a)
    }
    /// E103 local Agent observations use the same owner display-login as
    /// relay_poc_agents. Never store PickList codes or credential material.
    pub fn agent(instance:&str,login:&str,user:&str,confirm:bool,now:i64)->Option<Self>{
        let display=if login.trim().is_empty(){user.trim()}else{login.trim()};
        let owner=display.rsplit_once(':').filter(|(_,tail)|!tail.is_empty()).map(|(_,tail)|tail.trim()).unwrap_or(display);
        let e=Self{kind:"A".into(),id:instance.into(),owner:owner.into(),generation:0,at:now,
            request:String::new(),label:if confirm{"Xử lý xác nhận PickList thủ công"}else{"Tìm kiếm PickList"}.into(),terminal:true};
        e.valid().then_some(e)
    }
    pub fn picker(w:&crate::confirm_wire::Work,result:Option<&str>,now:i64,previous:Option<&Self>)->Option<Self>{
        if w.session_generation<=0||w.created_ms<=0||w.created_ms>now.saturating_add(5000){return None;}
        let terminal=result.is_some();
        let seen=previous.is_some_and(|a|a.request==w.id&&a.generation==w.session_generation);
        if (!terminal||!seen)&&now.saturating_sub(w.created_ms)>crate::confirm_wire::MAX_PENDING_MS{return None;}
        let label=picker_label(result);
        let e=Self{kind:"P".into(),id:w.picker_user_id.clone(),owner:w.picker_user_id.clone(),generation:w.session_generation,
            at:if terminal{now}else{now.min(w.created_ms)},request:w.id.clone(),label:label.into(),terminal};
        (e.valid()&&e.newer(previous)).then_some(e)
    }
}
fn picker_label(result:Option<&str>)->&'static str{
    match result{
        None=>"Gửi yêu cầu PickList",
        Some(s) if s.eq_ignore_ascii_case("CONFIRMED")=>"PickList: xác nhận thành công",
        Some(s) if s.eq_ignore_ascii_case("ALREADY_CONFIRMED")=>"PickList: đã xác nhận trước đó",
        Some(s) if s.eq_ignore_ascii_case("NOT_FOUND")=>"PickList: không tìm thấy",
        Some(s) if s.eq_ignore_ascii_case("AMBIGUOUS_PICKLIST")=>"PickList: nhiều kết quả",
        Some(s) if s.eq_ignore_ascii_case("PICKER_LOCKED")=>"PickList: tạm khóa",
        Some(_)=>"PickList: có kết quả xử lý",
    }
}
pub type Rows=BTreeMap<(String,String),Entry>;
/// The visible local projection is not the 64-row shared delivery buffer.
/// Match the legacy 500-Picker retention; keep the Agent side bounded too.
pub fn trim_visible(rows:&mut Rows){
    for (kind,limit) in [("P",500usize),("A",LIMIT)]{
        let mut entries:Vec<_>=rows.iter().filter(|(_,e)|e.kind==kind)
            .map(|(k,e)|(e.at,k.clone())).collect();
        if entries.len()>limit{
            entries.sort_unstable();
            let excess=entries.len()-limit;
            for (_,key) in entries.into_iter().take(excess){rows.remove(&key);}
        }
    }
}
/// An existing local file must contain an explicit JSON array. The shared
/// document may omit activity_json, but an empty disk file is corruption.
pub fn parse_outbox(raw:&str)->Result<Rows,Error>{
    let raw=raw.strip_prefix('\u{feff}').unwrap_or(raw);
    if raw.trim().is_empty(){return Err(Error::InvalidDocument);}
    parse(raw)
}
pub fn agent_for<'a>(rows:&'a Rows,instance:&str,owner:&str)->Option<&'a Entry>{
    rows.get(&("A".into(),instance.into())).filter(|e|e.owner==owner)
}
pub fn display_time(at:i64)->String{
    at.checked_add(7*3_600_000).and_then(crate::confirm_wire::utc_stamp)
        .map(|s|format!("{} {}/{}/{}",&s[11..19],&s[8..10],&s[5..7],&s[..4])).unwrap_or_else(||"—".into())
}
pub fn ordered(rows:&Rows)->Vec<Entry>{
    let mut v=rows.values().cloned().collect::<Vec<_>>();
    v.sort_by(|a,b|b.at.cmp(&a.at).then_with(||a.kind.cmp(&b.kind)).then_with(||a.id.cmp(&b.id)));
    v.truncate(LIMIT);v
}
pub fn merge(rows:&mut Rows,e:Entry)->bool{
    if !e.valid()||!e.newer(rows.get(&e.key())){return false;}
    rows.insert(e.key(),e);true
}
pub fn trim(rows:&mut Rows){
    if rows.len()>LIMIT{*rows=ordered(rows).into_iter().map(|x|(x.key(),x)).collect();}
}
pub fn parse(raw:&str)->Result<Rows,Error>{
    if raw.trim().is_empty(){return Ok(Rows::new());}
    if raw.len()>MAX_BYTES{return Err(Error::InvalidDocument);}
    let v:Value=serde_json::from_str(raw).map_err(|_|Error::InvalidDocument)?;
    let a=v.as_array().filter(|a|a.len()<=LIMIT).ok_or(Error::InvalidDocument)?;
    let mut rows=Rows::new();
    for item in a{let e=Entry::parse(item).ok_or(Error::InvalidDocument)?;merge(&mut rows,e);}
    Ok(rows)
}
pub fn encode(rows:&Rows)->String{
    Value::Array(ordered(rows).iter().map(Entry::value).collect()).to_string()
}
pub fn delivered(rows:&Rows,e:&Entry)->bool{
    rows.get(&e.key()).is_some_and(|old|old.owner==e.owner&&!e.newer(Some(old)))
}
pub fn can_prune(rows:&Rows,sent:&Entry,latest:&Entry)->bool{
    latest.kind==sent.kind&&latest.id==sent.id&&latest.owner==sent.owner&&
        !latest.newer(Some(sent))&&delivered(rows,sent)
}
#[derive(Clone)]
pub struct Snapshot{pub rows:Rows,revision:String,version:i64,quota_day:String,patches:i64}
impl Snapshot{
    pub fn new(fields:&Value,revision:&str)->Result<Self,Error>{
        if ha_wire::utc_ms(revision).is_none()||ha_wire::get_int(fields,"schema_version")!=4||
            ha_wire::get_int(fields,"version")<=0{return Err(Error::InvalidDocument);}
        // Missing fields are permitted only for the legacy uninitialized
        // activity budget. A malformed existing counter cannot authorize a
        // new write by silently resetting the shared Pacific-day quota.
        let quota_day=match fields.get("activity_quota_day"){
            None=>String::new(),
            Some(v)=>v.get("stringValue").and_then(Value::as_str).ok_or(Error::InvalidDocument)?.to_owned(),
        };
        let patches=match fields.get("activity_daily_patches"){
            None if quota_day.is_empty()=>0,
            None=>return Err(Error::InvalidDocument),
            Some(v)=>v.get("integerValue").and_then(|x|x.as_i64().or_else(||x.as_str()?.parse().ok())).ok_or(Error::InvalidDocument)?,
        };
        if !(0..=1500).contains(&patches)||quota_day.is_empty()&&patches!=0||
            !quota_day.is_empty()&&(quota_day.len()!=8||!quota_day.bytes().all(|b|b.is_ascii_digit())||
                ha_wire::utc_ms(&format!("{}-{}-{}T00:00:00Z",&quota_day[..4],&quota_day[4..6],&quota_day[6..])).is_none()){
            return Err(Error::InvalidDocument);
        }
        Ok(Self{rows:parse(ha_wire::get_string(fields,"activity_json"))?,revision:revision.into(),
            version:ha_wire::get_int(fields,"version"),quota_day,patches})
    }
    pub fn version(&self)->i64{self.version}
    fn response(body:&[u8])->Result<Self,Error>{
        let v:Value=serde_json::from_slice(body).map_err(|_|Error::InvalidDocument)?;
        Self::new(&v["fields"],v["updateTime"].as_str().ok_or(Error::InvalidRevision)?)
    }
}
fn fields(rows:&Rows,day:&str,patches:i64,version:i64,now:i64)->Value{
    json!({"activity_json":ha_wire::string_field(&encode(rows)),"activity_quota_day":ha_wire::string_field(day),
        "activity_daily_patches":ha_wire::int_field(patches),"version":ha_wire::int_field(version),"updated_at_ms":ha_wire::int_field(now)})
}
fn path(f:&Value,revision:&str)->String{
    format!("{SIGNAL_PATH}{}&currentDocument.updateTime={}",ha_wire::mask(f.as_object().unwrap()),ha_wire::escape(revision))
}
pub fn valid_patch(p:&str,body:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(body)else{return false;};
    let Some(f)=v.get("fields").filter(|x|x.is_object())else{return false;};
    let raw=ha_wire::get_string(f,"activity_json");
    let Ok(rows)=parse(raw)else{return false;};
    let version=ha_wire::get_int(f,"version");let now=ha_wire::get_int(f,"updated_at_ms");
    let count=ha_wire::get_int(f,"activity_daily_patches");
    let Some((day,budget))=usage_guard::activity_budget(now)else{return false;};
    if rows.is_empty()||now<=0||version<now||!(1..=budget).contains(&count){return false;}
    let expected=fields(&rows,&day,count,version,now);
    let prefix=format!("{SIGNAL_PATH}{}&currentDocument.updateTime=",ha_wire::mask(expected.as_object().unwrap()));
    let Some(rev)=p.strip_prefix(&prefix)else{return false;};
    !rev.is_empty()&&rev.len()<=100&&rev.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'.'|b'%'))&&v==json!({"fields":expected})
}
pub struct Published{pub snapshot:Snapshot,pub retry_ms:i64}
/// No provider read on the normal cached-CAS path. A conflict discards the
/// stale snapshot and recomputes, preserving unrelated agent_sync fields.
pub fn publish(t:&mut impl Transport,s:&Session<'_>,cached:Option<Snapshot>,batch:&Rows,
    clock:impl Fn()->i64,mut verify:impl FnMut()->bool)->Result<Published,Error>{
    let mut current=cached;
    for _ in 0..4{
        let old=match current.take(){
            Some(v)=>v,
            None=>{
                let r=ha_wire::send(t,s,"GET",&format!("{BASE}{SIGNAL_PATH}"),None,7000,true,"AGENT_SYNC_ACTIVITY_READ")?;
                if r.status!=200{return Err(Error::Http(r.status));}
                Snapshot::response(&r.body)?
            }
        };
        let mut next=old.rows.clone();
        for e in batch.values(){merge(&mut next,e.clone());}trim(&mut next);
        if next==old.rows{return Ok(Published{snapshot:old,retry_ms:30_000});}
        let now=clock();let (day,budget)=usage_guard::activity_budget(now).ok_or(Error::InvalidDocument)?;
        let used=if old.quota_day==day{old.patches}else{0};
        if used>=budget{return Ok(Published{snapshot:old,retry_ms:if used>=1500{600_000}else{60_000}});}
        let f=fields(&next,&day,used+1,old.version.checked_add(1).ok_or(Error::InvalidDocument)?.max(now),now);
        let p=path(&f,&old.revision);let b=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
        if !valid_patch(&p,&b)||!verify(){return Err(Error::InvalidDocument);}
        let r=ha_wire::send(t,s,"PATCH",&format!("{BASE}{p}"),Some(&b),7000,false,"AGENT_SYNC_ACTIVITY_BATCH")?;
        match r.status{
            409|412=>continue,
            200..=299=>return Ok(Published{snapshot:Snapshot::response(&r.body)?,retry_ms:10_000}),
            n=>return Err(Error::Http(n)),
        }
    }
    Err(Error::InvalidRevision)
}
#[cfg(test)]
mod tests{
    use super::*;use crate::firestore_session::{Request,Response};use std::collections::VecDeque;
    fn at(s:&str)->i64{ha_wire::utc_ms(s).unwrap()}
    fn entry(id:&str,g:i64,t:i64,terminal:bool)->Entry{Entry{kind:"P".into(),id:id.into(),owner:id.into(),generation:g,at:t,
        request:"r".into(),label:"synthetic".into(),terminal}}
    #[test]fn generation_terminal_and_bound(){
        let mut rows=Rows::new();
        assert!(merge(&mut rows,entry("p",3,100,false)));assert!(!merge(&mut rows,entry("p",2,200,true)));
        assert!(merge(&mut rows,entry("p",3,100,true)));assert!(!merge(&mut rows,entry("p",3,200,true)));
        assert!(merge(&mut rows,entry("p",4,50,false)));
        for n in 0..80{merge(&mut rows,entry(&format!("p{n}"),1,n+1000,true));}trim(&mut rows);
        assert_eq!(rows.len(),64);assert!(parse(&encode(&rows)).unwrap()==rows);
        assert!(parse("[{}]").is_err());
    }
    #[test]fn agent_activity_exact_owner_and_vietnam_timestamp(){
        let at=ha_wire::utc_ms("2026-12-08T17:30:45Z").unwrap();
        let e=Entry::agent("instance","ADMIN:operator","app-id",false,at).unwrap();
        assert_eq!(e.owner,"operator");assert_eq!(e.label,"Tìm kiếm PickList");assert!(e.terminal);
        assert_eq!(display_time(at),"00:30:45 09/12/2026");
        let mut rows=Rows::new();assert!(merge(&mut rows,e));
        assert!(agent_for(&rows,"instance","operator").is_some());
        assert!(agent_for(&rows,"instance","other").is_none());
        assert!(agent_for(&rows,"other","operator").is_none());
        let e=Entry::agent("instance","","app-id",true,at+1).unwrap();
        assert_eq!(e.owner,"app-id");assert_eq!(e.label,"Xử lý xác nhận PickList thủ công");
        assert!(merge(&mut rows,e));assert!(agent_for(&rows,"instance","operator").is_none());
        assert!(Entry::agent("","","",false,at).is_none());
    }
    #[test]fn local_projection_keeps_500_pickers_without_expanding_shared_outbox(){
        let mut rows=Rows::new();
        for n in 0..501{assert!(merge(&mut rows,entry(&format!("p{n}"),1,n+1,true)));}
        let mut agent=entry("agent",1,1,true);agent.kind="A".into();assert!(merge(&mut rows,agent));
        trim_visible(&mut rows);
        assert_eq!(rows.len(),501);
        assert!(!rows.contains_key(&("P".into(),"p0".into())));
        assert!(rows.contains_key(&("P".into(),"p1".into())));
        assert!(rows.contains_key(&("A".into(),"agent".into())));
        assert_eq!(ordered(&rows).len(),LIMIT);
    }
    #[test]fn activity_outcome_labels_match_legacy_case_and_request_admission(){
        assert_eq!(picker_label(None),"Gửi yêu cầu PickList");
        for (raw,expected) in [("confirmed","PickList: xác nhận thành công"),
            ("already_confirmed","PickList: đã xác nhận trước đó"),("not_found","PickList: không tìm thấy"),
            ("ambiguous_picklist","PickList: nhiều kết quả"),("picker_locked","PickList: tạm khóa"),
            ("unknown","PickList: có kết quả xử lý")]{assert_eq!(picker_label(Some(raw)),expected);}
        let mut e=entry("p",1,1,false);e.request="  ".into();assert!(!e.valid());
    }
    #[test]fn existing_blank_outbox_fails_closed_and_receipt_cannot_prune_other_owner(){
        assert!(parse("").unwrap().is_empty());assert!(parse_outbox("").is_err());
        assert!(parse_outbox(" \n").is_err());assert!(parse_outbox("[]").unwrap().is_empty());
        let sent=entry("p",1,100,true);let mut receipt=Rows::new();merge(&mut receipt,sent.clone());
        assert!(can_prune(&receipt,&sent,&sent));
        let newer=entry("p",2,101,false);assert!(!can_prune(&receipt,&sent,&newer));
        let mut other=sent.clone();other.owner="other".into();
        assert!(!can_prune(&receipt,&sent,&other));
        assert!(!can_prune(&Rows::new(),&sent,&sent));
    }
    #[test]fn pacific_pacing_not_vietnam_business_day(){
        assert_eq!(usage_guard::activity_budget(at("2026-12-07T08:00:00Z")),Some(("20261207".into(),75)));
        assert_eq!(usage_guard::activity_budget(at("2026-12-07T20:00:00Z")),Some(("20261207".into(),825)));
        assert_eq!(usage_guard::activity_budget(at("2026-07-01T07:00:00Z")),Some(("20260701".into(),75)));
    }
    struct Wire{r:VecDeque<Response>,calls:Vec<(String,Value)>}
    impl Transport for Wire{fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
        self.calls.push((r.url.into(),r.body.map(|b|serde_json::from_slice(b).unwrap()).unwrap_or(Value::Null)));
        self.r.pop_front().ok_or(Error::Transport)
    }}
    fn snap(rows:&Rows,n:i64,day:&str,used:i64)->Value{let mut f=fields(rows,day,used,n,n);f["schema_version"]=ha_wire::int_field(4);
        f["counter_business_day"]=ha_wire::string_field("20261207");f}
    fn response(f:Value)->Response{Response{status:200,body:serde_json::to_vec(&json!({"fields":f,"updateTime":"2026-12-07T20:00:00Z"})).unwrap()}}
    #[test]fn conflict_reloads_and_keeps_other_actor(){
        let now=at("2026-12-07T20:00:00Z");let rev="2026-12-07T19:00:00Z";let empty=Rows::new();
        let old=Snapshot::new(&snap(&empty,now-1,"20261207",1),rev).unwrap();
        let mut batch=Rows::new();merge(&mut batch,entry("rust",2,now,true));
        let mut foreign=Rows::new();merge(&mut foreign,entry("legacy",1,now,true));let mut both=foreign.clone();
        merge(&mut both,batch.values().next().unwrap().clone());
        let mut w=Wire{r:[Response{status:412,body:vec![]},response(snap(&foreign,now,"20261207",2)),response(snap(&both,now+1,"20261207",3))].into(),calls:vec![]};
        let s=Session{id_token:"synthetic",firebase_uid:"u",app_user_id:"a",role:"ADMIN",base_role:"ADMIN"};
        let result=publish(&mut w,&s,Some(old),&batch,||now,||true).unwrap();
        assert_eq!(w.calls.len(),3);assert_eq!(result.snapshot.rows.len(),2);
        assert!(w.calls[2].1["fields"].get("counter_business_day").is_none());
        assert_eq!(w.calls[2].1["fields"]["activity_daily_patches"]["integerValue"],"3");
        let mut malicious=w.calls[2].1.clone();malicious["fields"]["counter_business_day"]=ha_wire::string_field("bad");
        assert!(!valid_patch(w.calls[2].0.strip_prefix(BASE).unwrap(),&serde_json::to_vec(&malicious).unwrap()));
    }
    #[test]fn malformed_activity_budget_does_not_reset_shared_quota(){
        let revision="2026-12-09T00:00:00Z";
        let mut f=snap(&Rows::new(),100,"20261209",1499);
        assert!(Snapshot::new(&f,revision).is_ok());
        f["activity_daily_patches"]=ha_wire::string_field("0");assert!(Snapshot::new(&f,revision).is_err());
        f.as_object_mut().unwrap().remove("activity_daily_patches");assert!(Snapshot::new(&f,revision).is_err());
        f["activity_daily_patches"]=ha_wire::int_field(1499);
        f["activity_quota_day"]=ha_wire::string_field("20260230");assert!(Snapshot::new(&f,revision).is_err());
        f["activity_quota_day"]=ha_wire::string_field("");assert!(Snapshot::new(&f,revision).is_err());
        f.as_object_mut().unwrap().remove("activity_quota_day");
        f.as_object_mut().unwrap().remove("activity_daily_patches");
        assert!(Snapshot::new(&f,revision).is_ok());
    }
    #[test]fn budget_does_not_write_or_poll(){
        let now=at("2026-12-07T08:00:00Z");let old=Snapshot::new(&snap(&Rows::new(),now,"20261207",75),"2026-12-07T08:00:00Z").unwrap();
        let mut batch=Rows::new();merge(&mut batch,entry("p",1,now,true));
        let mut w=Wire{r:VecDeque::new(),calls:vec![]};
        let s=Session{id_token:"synthetic",firebase_uid:"u",app_user_id:"a",role:"ADMIN",base_role:"ADMIN"};
        assert_eq!(publish(&mut w,&s,Some(old),&batch,||now,||true).unwrap().retry_ms,60_000);
        assert!(w.calls.is_empty());
    }
}
