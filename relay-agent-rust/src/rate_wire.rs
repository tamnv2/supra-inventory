//! v195 FirestorePickerRateLimiter: same SHA-256 key, document and fields.
//! Only a truthful NOT_FOUND may increment; all transport errors fail closed.
//! The serialized authenticated caller owns the role/session admission gate.
use crate::{auth::AuthenticatedSession,firestore_session::{Transport,Request,Response,Error},ha_wire,
    rate_limit::{self,State,Decision,RecordNotFound}};
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use std::{collections::HashMap,sync::{Arc,atomic::{AtomicU64,Ordering}}};
const HOST:&str="https://firestore.googleapis.com";
const PATH:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_rate_limits/";
const STRS:&[&str]=&["picker_user_id","picker_uid","last_request_id"];
const INTS:&[&str]=&["strike_count","strike_window_started_ms","lock_level","locked_until_ms","last_lock_at_ms","last_not_found_at_ms","updated_at_ms"];
fn key_ok(k:&str)->bool{k.len()==32&&k.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))}
pub fn key(uid:&str)->Result<String,Error>{
    if uid.trim().is_empty(){return Err(Error::InvalidDocument);}
    let h=Sha256::digest(uid.as_bytes());Ok(h[..16].iter().map(|b|format!("{b:02x}")).collect())
}
fn send(t:&mut impl Transport,s:&AuthenticatedSession,method:&'static str,path:&str,body:Option<&[u8]>,safe:bool,component:&'static str)->Result<Response,Error>{
    if s.id_token.trim().is_empty()||s.firebase_uid.trim().is_empty()||
        !matches!(s.role.as_str(),"ADMIN"|"PICKPACK_ADMIN")||s.role!=s.base_role{return Err(Error::InvalidDocument);}
    let url=format!("{HOST}{path}");
    t.send(Request{method,url:&url,token:&s.id_token,body,user_agent:"Agent-Auto-Confirm-Pick-Pack/D097",timeout_ms:8000,safe_read_retry:safe,component})
}
fn success(code:u16)->bool{(200..300).contains(&code)}
#[derive(Clone)]
struct Read{state:State,revision:Option<String>}
fn parse(b:&[u8])->Result<Read,Error>{
    let v:Value=serde_json::from_slice(b).map_err(|_|Error::InvalidDocument)?;
    let rev=v.get("updateTime").and_then(Value::as_str).filter(|r|ha_wire::utc_ms(r).is_some()).ok_or(Error::InvalidRevision)?;
    let f=v.get("fields").filter(|x|x.is_object()).ok_or(Error::InvalidDocument)?;
    // Older records may omit optional fields; a present malformed value
    // must not be interpreted as an unlocked Picker or a zero strike.
    let string=|k:&str|->Result<String,Error>{match f.get(k){
        None=>Ok(String::new()),
        Some(v)=>v.get("stringValue").and_then(Value::as_str).map(str::to_owned).ok_or(Error::InvalidDocument),
    }};
    let num=|k:&str|->Result<i64,Error>{match f.get(k){
        None=>Ok(0),
        Some(v)=>v.get("integerValue").and_then(|x|x.as_i64().or_else(||x.as_str()?.parse::<i64>().ok()))
            .filter(|n|*n>=0).ok_or(Error::InvalidDocument),
    }};
    Ok(Read{state:State{picker_user_id:string("picker_user_id")?,picker_uid:string("picker_uid")?,strike_count:num("strike_count")?.min(i32::MAX as i64) as i32,
        strike_window_started_ms:num("strike_window_started_ms")?,lock_level:num("lock_level")?.min(3) as i32,
        locked_until_ms:num("locked_until_ms")?,last_lock_at_ms:num("last_lock_at_ms")?,last_not_found_at_ms:num("last_not_found_at_ms")?,
        updated_at_ms:num("updated_at_ms")?,last_request_id:string("last_request_id")?},revision:Some(rev.into())})
}
fn parse_for_key(b:&[u8],k:&str)->Result<Read,Error>{
    let r=parse(b)?;
    if !r.state.picker_uid.is_empty()&&key(&r.state.picker_uid).ok().as_deref()!=Some(k){return Err(Error::InvalidDocument);}
    Ok(r)
}
fn read(t:&mut impl Transport,s:&AuthenticatedSession,k:&str)->Result<Read,Error>{
    if !key_ok(k){return Err(Error::InvalidDocument);}
    let r=send(t,s,"GET",&format!("{PATH}{k}"),None,true,"RATE_READ")?;
    if r.status==404{return Ok(Read{state:State::default(),revision:None});}
    if !success(r.status){return Err(Error::Http(r.status));}parse_for_key(&r.body,k)
}
fn fields(s:&State)->Value{
    let sf=ha_wire::string_field;let n=ha_wire::int_field;
    json!({"picker_user_id":sf(&s.picker_user_id),"picker_uid":sf(&s.picker_uid),"last_request_id":sf(&s.last_request_id),
        "strike_count":n(i64::from(s.strike_count.max(0))),"strike_window_started_ms":n(s.strike_window_started_ms.max(0)),
        "lock_level":n(i64::from(s.lock_level.clamp(0,3))),"locked_until_ms":n(s.locked_until_ms.max(0)),
        "last_lock_at_ms":n(s.last_lock_at_ms.max(0)),"last_not_found_at_ms":n(s.last_not_found_at_ms.max(0)),"updated_at_ms":n(s.updated_at_ms.max(0))})
}
fn suffix(revision:Option<&str>)->String{
    revision.map(|r|format!("&currentDocument.updateTime={}",ha_wire::escape(r))).unwrap_or_else(||"&currentDocument.exists=false".into())
}
fn reset(now:i64)->Value{
    let n=ha_wire::int_field;
    json!({"strike_count":n(0),"strike_window_started_ms":n(0),"lock_level":n(0),"locked_until_ms":n(0),"last_lock_at_ms":n(0),
        "last_not_found_at_ms":n(0),"last_request_id":ha_wire::string_field(""),"updated_at_ms":n(now)})
}
fn rev_ok(encoded:&str)->bool{
    let rev=encoded.replace("%3A",":");
    ha_wire::utc_ms(&rev).is_some()&&encoded==ha_wire::escape(&rev)
}
pub fn valid_path(p:&str,m:&str)->bool{
    let Some(t)=p.strip_prefix(PATH)else{return false;};let k=t.split('?').next().unwrap_or("");
    key_ok(k)&&match m{"GET"=>t==k,"PATCH"=>t.contains("?updateMask.fieldPaths="),
        "DELETE"=>t.strip_prefix(&format!("{k}?currentDocument.updateTime=")).is_some_and(rev_ok),_=>false}
}
pub fn valid_patch(p:&str,b:&[u8])->bool{
    if !valid_path(p,"PATCH"){return false;}
    let k=p.strip_prefix(PATH).unwrap().split('?').next().unwrap();
    let Ok(v)=serde_json::from_slice::<Value>(b)else{return false;};
    let Some(f)=v.get("fields").and_then(Value::as_object)else{return false;};
    if v!=json!({"fields":f}){return false;}
    let fv=Value::Object(f.clone());
    let is_reset=fv==reset(ha_wire::get_int(&fv,"updated_at_ms"))&&ha_wire::get_int(&fv,"updated_at_ms")>0;
    let typed=f.len()==STRS.len()+INTS.len()&&STRS.iter().all(|k|f.get(*k).is_some_and(|v|
        v.as_object().is_some_and(|m|m.len()==1)&&v.get("stringValue").is_some_and(Value::is_string)))&&
        INTS.iter().all(|k|f.get(*k).is_some_and(|v|v.as_object().is_some_and(|m|m.len()==1)&&
            v.get("integerValue").and_then(Value::as_str).and_then(|x|x.parse::<i64>().ok()).is_some_and(|n|n>=0)));
    if !is_reset&&(!typed||key(ha_wire::get_string(&fv,"picker_uid")).ok().as_deref()!=Some(k)||ha_wire::get_int(&fv,"lock_level")>3){return false;}
    let prefix=format!("{PATH}{k}{}",ha_wire::mask(f));
    p.strip_prefix(&prefix).is_some_and(|s|(!is_reset&&s=="&currentDocument.exists=false")||
        s.strip_prefix("&currentDocument.updateTime=").is_some_and(rev_ok))
}
fn write(t:&mut impl Transport,s:&AuthenticatedSession,k:&str,f:Value,rev:Option<&str>,component:&'static str)->Result<Option<Read>,Error>{
    let path=format!("{PATH}{k}{}{}",ha_wire::mask(f.as_object().ok_or(Error::InvalidDocument)?),suffix(rev));
    let b=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
    if !valid_patch(&path,&b){return Err(Error::InvalidDocument);}
    let r=send(t,s,"PATCH",&path,Some(&b),false,component)?;
    if matches!(r.status,409|412){return Ok(None);}if !success(r.status){return Err(Error::Http(r.status));}
    parse_for_key(&r.body,k).map(Some)
}
#[derive(Default)]
pub struct Limiter{cache:HashMap<String,Read>,revision:Option<Arc<AtomicU64>>,seen:u64}
impl Limiter{
    pub fn invalidate_all(&mut self){self.cache.clear();}
    pub fn attach_revision(&mut self,revision:Arc<AtomicU64>){self.revision=Some(revision);self.invalidate_all();}
    fn get(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,k:&str,fresh:bool)->Result<Read,Error>{
        // Even epoch means no current listener: use the authoritative exact document.
        let mut fresh=fresh;
        if let Some(revision)=self.revision.as_ref(){let v=revision.load(Ordering::Acquire);if v!=self.seen{self.cache.clear();self.seen=v;}fresh|=v%2==0;}
        if !fresh{if let Some(v)=self.cache.get(k){return Ok(v.clone());}}
        let r=read(t,s,k)?;self.cache.insert(k.into(),r.clone());Ok(r)
    }
    pub fn check(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,uid:&str,user:&str,now:i64)->Result<Decision,Error>{
        let k=key(uid)?;let r=self.get(t,s,&k,false)?;let mut state=r.state.clone();
        if !state.picker_uid.is_empty()&&state.picker_uid!=uid{return Err(Error::InvalidDocument);}
        rate_limit::normalize(&mut state,now);
        // E140 backfill only for an older locked record without its UID.
        if state.locked_until_ms>now&&state.picker_uid.is_empty()&&r.revision.is_some(){
            state.picker_uid=uid.into();state.picker_user_id=user.into();state.updated_at_ms=now;
            match write(t,s,&k,fields(&state),r.revision.as_deref(),"RATE_WRITE"){
                Ok(Some(next))=>{self.cache.insert(k,next);},_=>{self.cache.remove(&k);}
            }
        }
        Ok(rate_limit::decision(&state,false,now))
    }
    /// Invoke only after unique, authoritative NOT_FOUND classification.
    pub fn not_found(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,uid:&str,user:&str,request:&str,mut clock:impl FnMut()->i64)->Result<Decision,Error>{
        if request.trim().is_empty(){return Err(Error::InvalidDocument);}
        let k=key(uid)?;
        for attempt in 0..5{
            let r=self.get(t,s,&k,attempt>0)?;
            if !r.state.picker_uid.is_empty()&&r.state.picker_uid!=uid{return Err(Error::InvalidDocument);}
            let now=clock();
            match rate_limit::record_not_found(r.state,uid,user,request,now){
                RecordNotFound::NoWrite(d)=>return Ok(d),
                RecordNotFound::Proposed{state,newly_locked}=>{
                    self.cache.remove(&k);
                    if let Some(next)=write(t,s,&k,fields(&state),r.revision.as_deref(),"RATE_WRITE")?{
                        let d=rate_limit::decision(&next.state,newly_locked,now);self.cache.insert(k,next);return Ok(d);
                    }
                }
            }
        }
        Err(Error::InvalidRevision)
    }
    /// Preserve a newer concurrent lock/strike instead of unconditionally
    /// deleting it. Caller must block mutation when this clear is not proven.
    pub fn clear_found(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,uid:&str)->Result<(),Error>{
        let k=key(uid)?;let r=self.get(t,s,&k,false)?;self.cache.remove(&k);
        if !rate_limit::should_clear_found(r.revision.is_some(),Some(&r.state)){return Ok(());}
        let rev=r.revision.as_deref().ok_or(Error::InvalidRevision)?;
        let path=format!("{PATH}{k}?currentDocument.updateTime={}",ha_wire::escape(rev));
        let resp=send(t,s,"DELETE",&path,None,false,"RATE_CLEAR_FOUND")?;
        if resp.status==404||success(resp.status){Ok(())}else{Err(Error::Http(resp.status))}
    }
    /// Existing authenticated, explicit unlock action only. No new history.
    pub fn unlock(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,k:&str,clock:impl FnMut()->i64)->Result<bool,Error>{self.unlock_guarded(t,s,k,clock,||true)}
    pub fn unlock_guarded(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,k:&str,mut clock:impl FnMut()->i64,mut allowed:impl FnMut()->bool)->Result<bool,Error>{
        if !key_ok(k){return Err(Error::InvalidDocument);}
        self.invalidate_all();
        for _ in 0..4{
            if !allowed(){return Ok(false);}let r=read(t,s,k)?;let now=clock();
            if !allowed(){return Ok(false);}
            if r.revision.is_none()||r.state.locked_until_ms<=now{return Ok(true);}
            if write(t,s,k,reset(now),r.revision.as_deref(),"PICKER_LOCK_RESET_CAS")?.is_some(){return Ok(true);}
        }
        Ok(false)
    }
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct LockView{pub key:String,pub user:String,pub level:i64,pub until:i64}
pub fn lock_grid_cells(v:&LockView,now:i64)->Option<[String;4]>{
    if v.until<=now{return None;}
    let s=crate::confirm_wire::utc_stamp(v.until.checked_add(7*3_600_000)?)?;
    let minutes=v.until.saturating_sub(now).saturating_add(59_999)/60_000;
    Some([v.user.clone(),v.level.to_string(),format!("{}/{}/{} {}",&s[8..10],&s[5..7],&s[..4],&s[11..16]),
        format!("{} phút",minutes.max(1))])
}
pub fn parse_lock(name:&str,fields:&Value)->Option<LockView>{
    let k=name.strip_prefix("projects/supra-inventory-beta/databases/(default)/documents/relay_poc_rate_limits/")?;
    if !key_ok(k){return None;}
    let user=ha_wire::get_string(fields,"picker_user_id");
    let uid=ha_wire::get_string(fields,"picker_uid");
    let level=ha_wire::get_int(fields,"lock_level");let until=ha_wire::get_int(fields,"locked_until_ms");
    if user.is_empty()||(!uid.is_empty()&&key(uid).ok().as_deref()!=Some(k))||!(1..=3).contains(&level)||until<=0{return None;}
    Some(LockView{key:k.into(),user:user.into(),level,until})
}
#[cfg(test)]
mod tests{
    use super::*;use std::collections::VecDeque;
    fn session()->AuthenticatedSession{AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"test".into(),firebase_uid:"u".into(),
        app_user_id:"u".into(),login_name:"agent".into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:i64::MAX}}
    fn now()->i64{ha_wire::utc_ms("2026-12-07T02:00:00Z").unwrap()}
    fn state(n:i32,last:&str)->State{State{picker_uid:"abc".into(),picker_user_id:"p".into(),strike_count:n,
        strike_window_started_ms:now()-100,last_request_id:last.into(),updated_at_ms:now(),..State::default()}}
    fn document(s:&State)->Response{Response{status:200,body:serde_json::to_vec(&json!({"updateTime":"2026-12-07T02:00:00.001Z","fields":fields(s)})).unwrap()}}
    struct Wire{r:VecDeque<Response>,calls:Vec<(&'static str,String,Vec<u8>)>}
    impl Transport for Wire{fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
        self.calls.push((r.method,r.url.into(),r.body.unwrap_or(&[]).to_vec()));self.r.pop_front().ok_or(Error::Transport)
    }}
    fn wire(r:impl IntoIterator<Item=Response>)->Wire{Wire{r:r.into_iter().collect(),calls:vec![]}}
    fn status(n:u16)->Response{Response{status:n,body:vec![]}}
    #[test]fn lock_grid_vn_date_rounds_minutes_and_omits_expired(){
        let boundary=ha_wire::utc_ms("2026-12-07T17:00:00Z").unwrap();
        let v=LockView{key:"fixture".into(),user:"Picker fixture".into(),level:2,until:boundary+60_001};
        let cells=lock_grid_cells(&v,boundary).unwrap();
        assert_eq!(cells[2],"08/12/2026 00:01");assert_eq!(cells[3],"2 phút");
        assert_eq!(lock_grid_cells(&v,v.until-1).unwrap()[3],"1 phút");
        assert!(lock_grid_cells(&v,v.until).is_none());
        assert!(lock_grid_cells(&LockView{until:i64::MAX,..v},boundary).is_none());
    }
    #[test]fn exact_legacy_hash_and_cas_retry_dedup(){
        assert_eq!(key("abc").unwrap(),"ba7816bf8f01cfea414140de5dae2223");
        let mut w=wire([document(&state(1,"older")),status(412),document(&state(2,"req"))]);let mut l=Limiter::default();let s=session();
        let d=l.not_found(&mut w,&s,"abc","p","req",now).unwrap();assert_eq!(d.strike_count,2);assert_eq!(w.calls.len(),3);
        assert!(valid_patch(w.calls[1].1.strip_prefix(HOST).unwrap(),&w.calls[1].2));
        assert_eq!(l.not_found(&mut w,&s,"abc","p","req",now).unwrap().strike_count,2);assert_eq!(w.calls.len(),3);
    }
    #[test]fn malformed_or_foreign_rate_record_never_grants_clear_or_unlock(){
        let s=session();let mut l=Limiter::default();
        let mut foreign=state(1,"old");foreign.picker_uid="foreign".into();
        let mut w=wire([document(&foreign)]);
        assert_eq!(l.clear_found(&mut w,&s,"abc"),Err(Error::InvalidDocument));assert_eq!(w.calls.len(),1);
        let mut w=wire([document(&foreign)]);
        assert_eq!(l.unlock(&mut w,&s,&key("abc").unwrap(),now),Err(Error::InvalidDocument));assert_eq!(w.calls.len(),1);
        let mut raw:Value=serde_json::from_slice(&document(&state(1,"old")).body).unwrap();
        raw["fields"]["locked_until_ms"]=ha_wire::string_field("0");
        let mut w=wire([Response{status:200,body:serde_json::to_vec(&raw).unwrap()}]);
        assert_eq!(l.check(&mut w,&s,"abc","p",now()),Err(Error::InvalidDocument));assert_eq!(w.calls.len(),1);
        raw["fields"]["locked_until_ms"]=ha_wire::int_field(-1);
        assert!(parse_for_key(&serde_json::to_vec(&raw).unwrap(),&key("abc").unwrap()).is_err());
        raw["fields"]["locked_until_ms"]=ha_wire::int_field(now()+5000);
        raw["fields"].as_object_mut().unwrap().remove("picker_uid");
        assert!(parse_for_key(&serde_json::to_vec(&raw).unwrap(),&key("abc").unwrap()).is_ok());
    }
    #[test]fn clear_requires_revision_and_preserves_newer_state(){
        let mut w=wire([document(&state(1,"old")),status(412)]);let mut l=Limiter::default();
        assert_eq!(l.clear_found(&mut w,&session(),"abc"),Err(Error::Http(412)));
        assert!(valid_path(w.calls[1].1.strip_prefix(HOST).unwrap(),"DELETE"));
        assert!(!valid_path(&format!("{PATH}{}",key("abc").unwrap()),"DELETE"));
    }
    #[test]fn listener_revision_invalidates_and_guard_prevents_write(){
        let mut w=wire([document(&state(1,"old")),document(&state(2,"other"))]);let mut l=Limiter::default();
        let revision=Arc::new(AtomicU64::new(1));l.attach_revision(revision.clone());
        assert_eq!(l.check(&mut w,&session(),"abc","p",now()).unwrap().strike_count,1);
        revision.store(3,Ordering::Release);
        assert_eq!(l.check(&mut w,&session(),"abc","p",now()).unwrap().strike_count,2);
        let mut locked=state(0,"old");locked.lock_level=1;locked.locked_until_ms=now()+5000;
        let mut w=wire([document(&locked)]);let mut checks=0;
        assert!(!l.unlock_guarded(&mut w,&session(),&key("abc").unwrap(),now,||{checks+=1;checks==1}).unwrap());
        assert_eq!(w.calls.len(),1);
    }
    #[test]fn explicit_unlock_resets_only_registered_fields(){
        let mut locked=state(0,"old");locked.locked_until_ms=now()+5000;locked.lock_level=1;
        let mut w=wire([document(&locked),document(&state(0,""))]);let mut l=Limiter::default();
        assert!(l.unlock(&mut w,&session(),&key("abc").unwrap(),now).unwrap());
        assert!(valid_patch(w.calls[1].1.strip_prefix(HOST).unwrap(),&w.calls[1].2));
        let v:Value=serde_json::from_slice(&w.calls[1].2).unwrap();assert_eq!(v["fields"].as_object().unwrap().len(),8);
    }
}
