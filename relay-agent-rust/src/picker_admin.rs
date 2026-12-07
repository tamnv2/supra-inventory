//! Exact v195 D161 single Picker revocation and shared AgentSync SetKick.
//! The Worker owns session authority; Firestore projection is secondary.
use crate::{ha_wire as h,firestore_session::{Transport,Error},session_gate::Session};
use serde_json::{json,Value};
const HOST:&str="https://firestore.googleapis.com";
const PATH:&str=crate::shared_schedule::SIGNAL_PATH;
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Target{pub user:String,pub uid:String,pub generation:i64,pub label:String}
fn identity(s:&str)->bool{!s.is_empty()&&s.len()<=180&&s.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'_'|b':'|b'-'))}
impl Target{
    pub fn valid(&self)->bool{identity(&self.user)&&identity(&self.uid)&&(1..=9_007_199_254_740_991).contains(&self.generation)}
    pub fn same(&self,other:&Self)->bool{self.user==other.user&&self.uid==other.uid&&self.generation==other.generation}
}
pub type Row=(String,Option<Target>);
pub fn request_id(s:&str)->bool{s.len()==39&&s.starts_with("single-")&&s[7..].bytes().all(|b|b.is_ascii_hexdigit())}
pub fn body(t:&Target,instance:&str,id:&str)->Option<Value>{
    if !t.valid()||!identity(instance)||!request_id(id){return None;}
    Some(json!({"user_id":t.user,"firebase_uid":t.uid,"revoked_generation":t.generation,"request_id":id,"agent_instance_id":instance}))
}
pub fn receipt(v:&Value,t:&Target,id:&str)->Option<i64>{
    let s=|k:&str|v.get(k).and_then(Value::as_str).unwrap_or("");
    let g=v.get("revoked_generation").and_then(|v|v.as_i64().or_else(||v.as_str()?.parse().ok()))?;
    if !t.valid()||!request_id(id)||v.get("ok").is_some_and(|x|x.as_bool()!=Some(true))||
        !matches!(s("status"),"android_session_revoked"|"android_session_already_superseded")||
        s("session_signal")!="PUBLISHED_AFTER_AUTHORITY"||s("user_id")!=t.user||s("firebase_uid")!=t.uid||
        s("request_id")!=id||g<t.generation||g>9_007_199_254_740_991{return None;}Some(g)
}
pub fn present(f:&Value,t:&Target)->bool{
    t.valid()&&h::get_int(f,"schema_version")==4&&h::get_string(f,"presence_source")=="ANDROID_SESSION_AUTHORITY"&&
        f.pointer("/pickers/arrayValue/values").and_then(Value::as_array).is_some_and(|rows|rows.len()<=2000&&rows.iter().any(|r|
            r.pointer("/mapValue/fields").is_some_and(|p|h::get_string(p,"user_id")==t.user&&h::get_string(p,"firebase_uid")==t.uid&&
            h::get_int(p,"session_generation")==t.generation&&h::get_string(p,"status")=="PDA_READY")))
}
fn array(f:&Value,k:&str,limit:usize)->Option<Vec<Value>>{
    let v=serde_json::from_str::<Vec<Value>>(h::get_string(f,k)).ok()?;
    (v.len()<=limit&&v.iter().all(Value::is_object)).then_some(v)
}
fn num(v:&Value,k:&str)->i64{v.get(k).and_then(|x|x.as_i64().or_else(||x.as_str()?.parse().ok())).unwrap_or(0)}
fn matches_str(v:&Value,k:&str,s:&str)->bool{v.get(k).and_then(Value::as_str)==Some(s)}
fn patch(f:&Value,t:&Target,g:i64,now:i64)->Option<Value>{
    if h::get_int(f,"schema_version")!=4||h::get_int(f,"version")<=0||!t.valid()||g<t.generation||now<=0{return None;}
    let mut pickers=array(f,"pickers_json",500)?;
    let mut kicks=array(f,"kicks_json",4000)?;
    let mut calls=array(f,"calls_json",500)?;
    let newer=pickers.iter().any(|v|(matches_str(v,"user_id",&t.user)||matches_str(v,"firebase_uid",&t.uid))&&num(v,"session_generation")>g);
    pickers.retain(|v|!((matches_str(v,"user_id",&t.user)||matches_str(v,"firebase_uid",&t.uid))&&num(v,"session_generation")<=g));
    let old=kicks.iter().filter(|v|matches_str(v,"firebase_uid",&t.uid)).map(|v|num(v,"revoked_generation")).max().unwrap_or(0);
    if old<g{
        kicks.retain(|v|!matches_str(v,"firebase_uid",&t.uid));
        if kicks.len()>=4000{return None;}
        kicks.push(json!({"user_id":t.user,"firebase_uid":t.uid,"revoked_generation":g,"kicked_at_ms":now}));
    }
    if !newer{calls.retain(|v|!matches_str(v,"target_user_id",&t.user));}
    kicks.sort_by(|a,b|a["firebase_uid"].as_str().cmp(&b["firebase_uid"].as_str()));
    Some(json!({"version":h::int_field(h::get_int(f,"version").checked_add(1)?.max(now)),
        "updated_at_ms":h::int_field(now),"pickers_json":h::string_field(&serde_json::to_string(&pickers).ok()?),
        "kicks_json":h::string_field(&serde_json::to_string(&kicks).ok()?),"calls_json":h::string_field(&serde_json::to_string(&calls).ok()?)}))
}
pub fn valid_patch(path:&str,body:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(body)else{return false;};
    let Some(f)=v.get("fields").filter(|v|v.is_object())else{return false;};
    let Some(o)=f.as_object()else{return false;};
    if v.as_object().is_none_or(|m|m.len()!=1)||o.len()!=5||h::get_int(f,"updated_at_ms")<=0||
        h::get_int(f,"version")<h::get_int(f,"updated_at_ms")||array(f,"pickers_json",500).is_none()||
        array(f,"kicks_json",4000).is_none()||array(f,"calls_json",500).is_none(){return false;}
    let prefix=format!("{PATH}{}&currentDocument.updateTime=",h::mask(o));
    path.strip_prefix(&prefix).is_some_and(|rev|!rev.is_empty()&&rev.len()<=100&&rev.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'-'|b'%')))
}
/// Same shared v195 fields, partial CAS preserves unrelated activity/counters.
/// Worker success is required by the caller before this secondary write.
pub fn publish_kick(w:&mut impl Transport,s:&Session<'_>,t:&Target,g:i64,clock:impl Fn()->i64,mut current:impl FnMut()->bool)->Result<(),Error>{
    let url=format!("{HOST}{PATH}");
    for _ in 0..4{
        if !current(){return Err(Error::InvalidDocument);}
        let r=h::send(w,s,"GET",&url,None,7000,true,"AGENT_SYNC_KICK_READ")?;
        if r.status!=200{return Err(Error::Http(r.status));}
        let doc:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
        let f=doc.get("fields").ok_or(Error::InvalidDocument)?;
        let rev=doc.get("updateTime").and_then(Value::as_str).filter(|s|!s.is_empty()).ok_or(Error::InvalidRevision)?;
        let next=patch(f,t,g,clock()).ok_or(Error::InvalidDocument)?;
        let path=format!("{PATH}{}&currentDocument.updateTime={}",h::mask(next.as_object().ok_or(Error::InvalidDocument)?),h::escape(rev));
        let body=serde_json::to_vec(&json!({"fields":next})).map_err(|_|Error::InvalidDocument)?;
        if !valid_patch(&path,&body)||!current(){return Err(Error::InvalidDocument);}
        let r=h::send(w,s,"PATCH",&format!("{HOST}{path}"),Some(&body),7000,false,"AGENT_SYNC_KICK")?;
        match r.status{200..=299=>return Ok(()),409|412=>continue,n=>return Err(Error::Http(n))}
    }
    Err(Error::InvalidRevision)
}
#[cfg(test)]
mod tests{
    use super::*;
    fn target()->Target{Target{user:"picker-fixture".into(),uid:"uid-fixture".into(),generation:5,label:"Fixture".into()}}
    #[test]fn authority_receipt_binds_request_target_generation_and_signal(){
        let t=target();let id="single-0123456789abcdef0123456789abcdef";
        let mut v=json!({"status":"android_session_revoked","user_id":t.user,"firebase_uid":t.uid,"request_id":id,"revoked_generation":6,"session_signal":"PUBLISHED_AFTER_AUTHORITY"});
        assert_eq!(receipt(&v,&t,id),Some(6));v["request_id"]=json!("other");assert!(receipt(&v,&t,id).is_none());
        v["request_id"]=json!(id);v["revoked_generation"]=json!(4);assert!(receipt(&v,&t,id).is_none());
        v["revoked_generation"]=json!(6);v["session_signal"]=json!("LEGACY_AGENT_DIRECT");assert!(receipt(&v,&t,id).is_none());
        assert!(body(&t,"synthetic-instance",id).is_some());
    }
    #[test]fn shared_kick_preserves_newer_generation_and_unrelated_fields(){
        let t=target();let f=json!({"schema_version":h::int_field(4),"version":h::int_field(7),
            "pickers_json":h::string_field(r#"[{"user_id":"picker-fixture","firebase_uid":"uid-fixture","session_generation":7},{"user_id":"other","session_generation":2}]"#),
            "kicks_json":h::string_field("[]"),"calls_json":h::string_field(r#"[{"target_user_id":"picker-fixture"}]"#),"activity_json":h::string_field("unchanged")});
        let next=patch(&f,&t,6,8).unwrap();assert_eq!(array(&next,"pickers_json",500).unwrap().len(),2);
        assert_eq!(array(&next,"calls_json",500).unwrap().len(),1);assert!(next.get("activity_json").is_none());
        let next=patch(&f,&t,7,8).unwrap();assert_eq!(array(&next,"pickers_json",500).unwrap().len(),1);
        assert!(array(&next,"calls_json",500).unwrap().is_empty());
        let path=format!("{PATH}{}&currentDocument.updateTime=2026-12-07T00%3A00%3A00Z",h::mask(next.as_object().unwrap()));
        assert!(valid_patch(&path,&serde_json::to_vec(&json!({"fields":next})).unwrap()));
    }
}
