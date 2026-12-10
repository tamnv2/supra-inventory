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
pub type Row=(String,Option<Target>,Option<crate::remote_control::Target>,Option<crate::roster_view::Detail>);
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
// v195 FirestorePickerContact.ResolveAllActiveCalls: query only live locks,
// then close each original document with its snapshot revision. No deletion.
const CALL_PREFIX:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents/picker_active_calls/";
fn call_query(now:i64)->Value{json!({"structuredQuery":{"from":[{"collectionId":"picker_active_calls"}],"where":{"fieldFilter":{"field":{"fieldPath":"lock_until_ms"},"op":"GREATER_THAN","value":h::int_field(now)}},"orderBy":[{"field":{"fieldPath":"lock_until_ms"},"direction":"ASCENDING"}],"limit":500}})}
pub fn valid_call_query(body:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(body)else{return false;};
    let now=v.pointer("/structuredQuery/where/fieldFilter/value/integerValue").and_then(Value::as_str).and_then(|s|s.parse::<i64>().ok()).unwrap_or(0);
    now>0&&v==call_query(now)
}
fn revision(s:&str)->bool{!s.is_empty()&&s.len()<=100&&s.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b':'|b'-'|b'+'))}
fn resolve_fields(user:&str,instance:&str,now:i64)->Value{json!({"status":h::string_field("RESOLVED"),"resolved_by_user_id":h::string_field(user),"resolved_by_agent_id":h::string_field(instance),"resolved_at_ms":h::int_field(now)})}
pub fn call_path(path:&str,method:&str)->bool{
    if method!="PATCH"{return false;}
    let Some(tail)=path.strip_prefix(CALL_PREFIX)else{return false;};
    let Some((id,query))=tail.split_once('?')else{return false;};
    if !identity(id)||id=="."||id==".."{return false;}
    let f=resolve_fields("fixture","fixture-agent",1);
    let mask=h::mask(f.as_object().unwrap());
    let prefix=format!("{}&currentDocument.updateTime=",&mask[1..]);
    query.strip_prefix(&prefix).is_some_and(|v|!v.is_empty()&&v.len()<=300&&v.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'-'|b'%')))
}
pub fn valid_call_patch(path:&str,body:&[u8])->bool{
    if !call_path(path,"PATCH"){return false;}
    let Ok(v)=serde_json::from_slice::<Value>(body)else{return false;};
    let Some(f)=v.get("fields")else{return false;};
    let (user,agent,now)=(h::get_string(f,"resolved_by_user_id"),h::get_string(f,"resolved_by_agent_id"),h::get_int(f,"resolved_at_ms"));
    identity(user)&&identity(agent)&&(8..=160).contains(&agent.len())&&now>0&&v==json!({"fields":resolve_fields(user,agent,now)})
}
#[derive(Debug,Default,PartialEq,Eq)]
pub struct CallCloseResult{pub resolved:usize,pub failed:usize,pub skipped:usize,pub interrupted:bool,pub secondary_deferred:usize}
struct ActiveCall{target:String,revision:String,until:i64}
fn active_calls(body:&[u8],now:i64)->Result<Vec<ActiveCall>,Error>{
    let rows:Vec<Value>=serde_json::from_slice(body).map_err(|_|Error::InvalidDocument)?;
    let _=crate::usage_guard::record_query_rows_component(rows.iter().filter(|r|r.get("document").is_some()).count(),"PICKER_CALL_QUERY");
    if rows.len()>501{return Err(Error::InvalidDocument);}
    let mut seen=std::collections::HashSet::new();let mut result=Vec::new();
    for row in rows{
        let Some(doc)=row.get("document")else{continue;};
        let f=doc.get("fields").ok_or(Error::InvalidDocument)?;
        if h::get_string(f,"status")!="ACTIVE"||h::get_int(f,"lock_until_ms")<=now{continue;}
        let target=h::get_string(f,"target_user_id");let rev=doc.get("updateTime").and_then(Value::as_str).unwrap_or("");
        let name=format!("projects/supra-inventory-beta/databases/(default)/documents/picker_active_calls/{target}");
        if !identity(target)||target=="."||target==".."||h::get_string(f,"call_id").is_empty()||!revision(rev)||doc.get("name").and_then(Value::as_str)!=Some(name.as_str())||!seen.insert(target.to_owned()){return Err(Error::InvalidDocument);}
        result.push(ActiveCall{target:target.into(),revision:rev.into(),until:h::get_int(f,"lock_until_ms")});
    }
    if result.len()>500{return Err(Error::InvalidDocument);}Ok(result)
}
pub fn close_active_calls(w:&mut impl Transport,s:&Session<'_>,instance:&str,clock:impl Fn()->i64,mut current:impl FnMut()->bool,mut pace:impl FnMut())->Result<CallCloseResult,Error>{
    if !contact_authorized(s)||!identity(s.app_user_id)||!identity(instance)||!(8..=160).contains(&instance.len())||!current(){return Err(Error::InvalidDocument);}
    let now=clock();let query=serde_json::to_vec(&call_query(now)).map_err(|_|Error::InvalidDocument)?;
    if !valid_call_query(&query){return Err(Error::InvalidDocument);}
    let r=h::send(w,s,"POST",&format!("{HOST}{}",crate::presence::QUERY_PATH),Some(&query),10000,true,"PICKER_CALL_QUERY")?;
    if r.status!=200{return Err(Error::Http(r.status));}
    let calls=active_calls(&r.body,now)?;let mut result=CallCloseResult::default();
    for (i,c) in calls.iter().enumerate(){
        if !current(){result.interrupted=true;result.skipped+=calls.len()-i;break;}
        let now=clock();if c.until<=now{result.skipped+=1;continue;}
        let f=resolve_fields(s.app_user_id,instance,now);
        let path=format!("{CALL_PREFIX}{}{}&currentDocument.updateTime={}",c.target,h::mask(f.as_object().ok_or(Error::InvalidDocument)?),h::escape(&c.revision));
        let body=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
        if !valid_call_patch(&path,&body){return Err(Error::InvalidDocument);}
        match h::send(w,s,"PATCH",&format!("{HOST}{path}"),Some(&body),10000,false,"PICKER_CALL_RESOLVE"){
            Ok(r) if (200..300).contains(&r.status)=>result.resolved+=1,
            _=>result.failed+=1,
        }
        if i+1<calls.len(){pace();}
    }
    Ok(result)
}
// D144/D168 v195 contact: exact existing document contracts, no new route,
// no background queries; direct delivery is distinct from secondary projection.
const CHAT_PREFIX:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents/picker_session_controls/";
const ALERT_PREFIX:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents/picker_alerts/";
#[derive(Clone,Debug,PartialEq,Eq)]
pub enum ContactKind{Call,Chat(String)}
#[derive(Default,Debug)]
pub struct ContactResult{pub sent:usize,pub secondary_deferred:usize,pub skipped:usize,pub failed:usize,pub interrupted:bool}
fn segment(s:&str)->bool{identity(s)&&s!="."&&s!=".."}
fn command_id(s:&str,prefix:&str)->bool{s.strip_prefix(prefix).is_some_and(|v|v.len()==32&&v.bytes().all(|b|b.is_ascii_hexdigit()))}
fn actor(user:&str,instance:&str)->bool{segment(user)&&segment(instance)&&(8..=160).contains(&instance.len())}
fn sender_role(s:&Session<'_>)->Option<&'static str>{match (s.role,s.base_role){("ADMIN","ADMIN")=>Some("INVENTORY"),("PICKPACK_ADMIN","PICKPACK_ADMIN")=>Some("PICK_PACK"),_=>None}}
pub(crate) fn contact_authorized(s:&Session<'_>)->bool{
    !s.firebase_uid.trim().is_empty()&&!s.id_token.trim().is_empty()&&!s.app_user_id.trim().is_empty()&&sender_role(s).is_some()
}
fn call_message(role:&str)->&'static str{if role=="PICK_PACK"{"Vui lòng di chuyển về bàn chuyên viên Pick Pack để phối hợp xử lý công việc."}else{"Vui lòng di chuyển về bàn chuyên viên Inventory để phối hợp xử lý công việc."}}
pub fn valid_message(s:&str)->bool{!s.trim().is_empty()&&s.trim()==s&&s.encode_utf16().count()<=200&&!s.contains('\0')}
fn call_fields(user:&str,instance:&str,role:&str,target:&str,id:&str,now:i64)->Value{json!({
    "call_id":h::string_field(id),"target_user_id":h::string_field(target),"command_type":h::string_field("CALL_SPECIALIST"),
    "message":h::string_field(call_message(role)),"status":h::string_field("ACTIVE"),"source":h::string_field("AGENT_PICKER_ACTIVE_CALL_V2"),
    "sender_user_id":h::string_field(user),"sender_agent_id":h::string_field(instance),"sender_role":h::string_field(role),
    "created_at_ms":h::int_field(now),"lock_until_ms":h::int_field(now.saturating_add(60_000))})}
fn chat_fields(user:&str,instance:&str,role:&str,target:&str,uid:&str,id:&str,msg:&str,now:i64)->Value{json!({
    "firebase_uid":h::string_field(uid),"user_id":h::string_field(target),"chat_id":h::string_field(id),"chat_command_type":h::string_field("CHAT_MESSAGE"),
    "chat_message":h::string_field(msg),"chat_sender_user_id":h::string_field(user),"chat_sender_agent_id":h::string_field(instance),
    "chat_sender_role":h::string_field(role),"chat_created_at_ms":h::int_field(now),"chat_expires_at_ms":h::int_field(now.saturating_add(1_800_000))})}
fn alert_fields(user:&str,instance:&str,target:&str,id:&str,msg:&str,expires:i64)->Value{json!({
    "alert_id":h::string_field(id),"target_user_id":h::string_field(target),"command_type":h::string_field("CHAT_MESSAGE"),
    "message":h::string_field(msg),"status":h::string_field("PENDING"),"source":h::string_field("AGENT_PICKER_CONTACT_V1"),
    "sender_user_id":h::string_field(user),"sender_agent_id":h::string_field(instance),"expires_at_ms":h::int_field(expires)})}
fn rev_suffix(s:&str)->bool{s.strip_prefix("&currentDocument.updateTime=").is_some_and(|v|!v.is_empty()&&v.len()<=300&&v.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'-'|b'%')))}
fn mask_tail<'a>(query:&'a str,f:&Value)->Option<&'a str>{let mask=h::mask(f.as_object()?);query.strip_prefix(mask.as_str())}
pub fn contact_path(path:&str,method:&str)->bool{
    if method=="GET"{return path.strip_prefix(CALL_PREFIX).is_some_and(segment);}
    if method!="PATCH"{return false;}
    let Some((doc,query))=path.split_once('?')else{return false;};
    if query.is_empty()||query.bytes().any(|b|b<=32||b>=127||matches!(b,b'#'|b'\\')){return false;}
    if let Some(id)=doc.strip_prefix(CALL_PREFIX){return segment(id);}
    if let Some(uid)=doc.strip_prefix(CHAT_PREFIX){return segment(uid);}
    if let Some(id)=doc.strip_prefix(ALERT_PREFIX){return command_id(id,"alert-");}
    false
}
pub fn valid_contact_patch(path:&str,body:&[u8])->bool{
    if !contact_path(path,"PATCH"){return false;}
    let Some((doc,query))=path.split_once('?')else{return false;};
    let query=format!("?{query}");
    let Ok(v)=serde_json::from_slice::<Value>(body)else{return false;};
    let Some(f)=v.get("fields")else{return false;};
    let g=|k|h::get_string(f,k);let n=|k|h::get_int(f,k);
    if let Some(target)=doc.strip_prefix(CALL_PREFIX){
        let (user,instance,role,id,now)=(g("sender_user_id"),g("sender_agent_id"),g("sender_role"),g("call_id"),n("created_at_ms"));
        return actor(user,instance)&&matches!(role,"INVENTORY"|"PICK_PACK")&&command_id(id,"call-")&&now>0&&
            v==json!({"fields":call_fields(user,instance,role,target,id,now)})&&mask_tail(&query,f).is_some_and(|s|s=="&currentDocument.exists=false"||rev_suffix(s));
    }
    if let Some(uid)=doc.strip_prefix(CHAT_PREFIX){
        let (user,instance,role,target,id,msg,now)=(g("chat_sender_user_id"),g("chat_sender_agent_id"),g("chat_sender_role"),g("user_id"),g("chat_id"),g("chat_message"),n("chat_created_at_ms"));
        return actor(user,instance)&&segment(target)&&matches!(role,"INVENTORY"|"PICK_PACK")&&command_id(id,"alert-")&&valid_message(msg)&&now>0&&
            v==json!({"fields":chat_fields(user,instance,role,target,uid,id,msg,now)})&&mask_tail(&query,f)==Some("");
    }
    if let Some(id)=doc.strip_prefix(ALERT_PREFIX){
        let (user,instance,target,msg,expires)=(g("sender_user_id"),g("sender_agent_id"),g("target_user_id"),g("message"),n("expires_at_ms"));
        return actor(user,instance)&&segment(target)&&valid_message(msg)&&expires>0&&query=="?currentDocument.exists=false"&&
            v==json!({"fields":alert_fields(user,instance,target,id,msg,expires)});
    }
    false
}
// v195 PRIMARY periodically repairs shared call visibility from the exact
// bounded active-call query. Never treat a failed/truncated query as empty.
fn reconcile_call_fields(f:&Value,rows:&[Value],now:i64)->Option<Option<Value>>{
    if h::get_int(f,"schema_version")!=4||h::get_int(f,"version")<=0||now<=0||rows.len()>501{return None;}
    let previous=array(f,"calls_json",500)?;
    let mut calls=std::collections::BTreeMap::<String,Value>::new();
    for mut row in previous.iter().cloned(){
        if num(&row,"lock_until_ms")<=now{continue;}
        let user=row.get("target_user_id")?.as_str()?.to_owned();
        if !segment(&user)||calls.contains_key(&user){return None;}
        row["active"]=json!(false);calls.insert(user,row);
    }
    let mut seen=std::collections::HashSet::new();
    let mut docs=0usize;
    for row in rows{
        let Some(doc)=row.get("document")else{continue;};
        docs+=1;if docs>=500{return None;} // limit reached: absence is not evidence
        let fields=doc.get("fields")?;
        let user=h::get_string(fields,"target_user_id");
        let id=h::get_string(fields,"call_id");
        let sender=h::get_string(fields,"sender_agent_id");
        let role=h::get_string(fields,"sender_role");
        let until=h::get_int(fields,"lock_until_ms");
        if !segment(user)||!seen.insert(user)||doc.get("name").and_then(Value::as_str)!=Some(format!("projects/supra-inventory-beta/databases/(default)/documents/picker_active_calls/{user}").as_str())||
            !command_id(id,"call-")||!identity(sender)||!matches!(role,"INVENTORY"|"PICK_PACK")||!matches!(h::get_string(fields,"status"),"ACTIVE"|"RESOLVED"){return None;}
        if until<=now{continue;}
        if calls.get(user).is_some_and(|x|num(x,"lock_until_ms")>until){continue;}
        calls.insert(user.into(),json!({"target_user_id":user,"call_id":id,"sender_agent_id":sender,"sender_role":role,"active":h::get_string(fields,"status")=="ACTIVE","lock_until_ms":until}));
    }
    if calls.len()>500{return None;}
    let repaired:Vec<Value>=calls.into_values().collect();
    if repaired==previous{return Some(None);}
    Some(Some(json!({"version":h::int_field(h::get_int(f,"version").checked_add(1)?.max(now)),"updated_at_ms":h::int_field(now),"calls_json":h::string_field(&serde_json::to_string(&repaired).ok()?)})))
}
fn merge_fleet_projection(f:&Value,next:Option<Value>,fleet:Option<&[crate::presence::View]>,now:i64)->Option<Option<Value>>{
    let Some(rows)=fleet else{return Some(next);};
    if !rows.is_empty()&&!rows.iter().any(|r|(-60_000..=crate::ha_wire::PRESENCE_FRESH_MS).contains(&now.saturating_sub(r.presence.heartbeat_ms))){return Some(next);}
    let Some(raw)=crate::presence::fleet_projection(rows,now)else{return Some(next);};
    if crate::presence::parse_fleet_json(h::get_string(f,"fleet_json"))==crate::presence::parse_fleet_json(&raw){return Some(next);}
    let mut next=match next{Some(v)=>v,None=>json!({"version":h::int_field(h::get_int(f,"version").checked_add(1)?.max(now)),"updated_at_ms":h::int_field(now)})};
    next.as_object_mut()?.insert("fleet_json".into(),h::string_field(&raw));Some(Some(next))
}
// Keep the v195 fallback rows, but never use shared rows as session authority.
// A direct snapshot must be complete and authenticated before replacing LOGIN rows.
fn direct_picker_rows(f:&Value)->Option<Vec<Value>>{
    if h::get_int(f,"schema_version")!=4||h::get_string(f,"presence_source")!="ANDROID_SESSION_AUTHORITY"{return None;}
    let array=f.pointer("/pickers/arrayValue")?.as_object()?;
    let empty=Vec::new();
    let rows=match array.get("values"){Some(v)=>v.as_array()?,None=>&empty};
    if rows.len()>500{return None;}
    let mut out=Vec::new();let mut users=std::collections::HashSet::new();
    for row in rows{
        let p=row.pointer("/mapValue/fields")?;
        let status=h::get_string(p,"status");
        if status!="PDA_READY"{if status.is_empty(){return None;}continue;}
        let user=h::get_string(p,"user_id");let uid=h::get_string(p,"firebase_uid");
        let generation=h::get_int(p,"session_generation");
        if !segment(user)||!identity(uid)||!(1..=9_007_199_254_740_991).contains(&generation)||!users.insert(user.to_owned()){return None;}
        out.push(json!({"user_id":user,"firebase_uid":uid,"employee_code":h::get_string(p,"employee_code"),
            "display_name":h::get_string(p,"display_name"),"contractor_name":h::get_string(p,"contractor_name"),
            "device_id":h::get_string(p,"device_id"),"app_version":h::get_string(p,"app_version"),
            "login_at":h::get_string(p,"login_at"),"source":"LOGIN","session_generation":generation}));
    }
    Some(out)
}
/// Owned, bounded local PICKLIST evidence; never a session authority.
pub(crate) struct FallbackSnapshot{
    rows:Vec<Value>,epoch:std::sync::Arc<std::sync::atomic::AtomicU64>,version:u64,
}
impl FallbackSnapshot{
    pub(crate) fn new(rows:Vec<Value>,epoch:std::sync::Arc<std::sync::atomic::AtomicU64>,version:u64)->Self{Self{rows,epoch,version}}
    fn current(&self)->bool{self.epoch.load(std::sync::atomic::Ordering::Acquire)==self.version}
}
fn merge_picker_projection(f:&Value,next:Option<Value>,direct:Option<&Value>,fallback:&[Value],now:i64)->Option<Option<Value>>{
    let direct=direct.and_then(direct_picker_rows);
    if direct.is_none()&&fallback.is_empty(){return Some(next);}
    if fallback.len()>500{return Some(next);}
    let authoritative=direct.is_some();
    let rows=direct.unwrap_or_default();
    // Only newer authoritative LOGIN evidence may retire a revocation.
    let mut direct_generations=std::collections::HashMap::<String,i64>::new();
    for row in &rows{let uid=row["firebase_uid"].as_str()?;let g=num(row,"session_generation");direct_generations.entry(uid.into()).and_modify(|old|*old=(*old).max(g)).or_insert(g);}
    let old=array(f,"pickers_json",500)?;let kicks=array(f,"kicks_json",4000)?;
    let mut by_user=std::collections::BTreeMap::<String,Value>::new();
    for row in rows{by_user.insert(row["user_id"].as_str()?.to_owned(),row);}
    for row in &old{
        let user=row["user_id"].as_str()?;
        if !segment(user){return None;}
        let source=row["source"].as_str()?;
        if !matches!(source,"PICKLIST"|"LOGIN"){return None;}
        if let Some(current)=by_user.get(user){
            if num(row,"session_generation")>num(current,"session_generation"){return Some(next);}
        }else if !authoritative||source=="PICKLIST"{by_user.insert(user.to_owned(),row.clone());}
    }
    // Port v195 UpsertPicker: same/older fallback never downgrades LOGIN.
    // Only actual locally accepted work can contribute a new fallback row.
    for row in fallback{
        let user=row["user_id"].as_str()?;let uid=row["firebase_uid"].as_str()?;
        let generation=num(row,"session_generation");
        if !segment(user)||!identity(uid)||row["source"]!="PICKLIST"||!(1..=9_007_199_254_740_991).contains(&generation){return None;}
        if by_user.get(user).is_none_or(|old|num(old,"session_generation")<generation){
            by_user.insert(user.to_owned(),row.clone());
        }
    }
    let mut revoked=std::collections::HashMap::<String,i64>::new();
    for kick in &kicks{
        let uid=kick["firebase_uid"].as_str()?;let generation=num(kick,"revoked_generation");
        if !identity(uid)||generation<=0{return None;}
        revoked.entry(uid.to_owned()).and_modify(|g|*g=(*g).max(generation)).or_insert(generation);
    }
    let mut repaired:Vec<Value>=by_user.into_values().filter(|row|row["firebase_uid"].as_str()
        .is_some_and(|uid|revoked.get(uid).is_none_or(|g|num(row,"session_generation")>*g))).collect();
    if repaired.len()>500{return Some(next);}
    fn order(v:&Value)->(String,String){let user=v["user_id"].as_str().unwrap_or("");
        let code=v["employee_code"].as_str().filter(|x|!x.is_empty()).unwrap_or(user);(code.to_lowercase(),user.to_owned())}
    repaired.sort_by_key(order);
    let mut normalized_kicks=kicks.clone();
    normalized_kicks.retain(|k|!k["firebase_uid"].as_str().and_then(|uid|direct_generations.get(uid)).is_some_and(|g|*g>num(k,"revoked_generation")));
    if repaired==old&&normalized_kicks==kicks{return Some(next);}
    let mut next=match next{Some(v)=>v,None=>json!({"version":h::int_field(h::get_int(f,"version").checked_add(1)?.max(now)),"updated_at_ms":h::int_field(now)})};
    if repaired!=old{next.as_object_mut()?.insert("pickers_json".into(),h::string_field(&serde_json::to_string(&repaired).ok()?));}
    if normalized_kicks!=kicks{next.as_object_mut()?.insert("kicks_json".into(),h::string_field(&serde_json::to_string(&normalized_kicks).ok()?));}
    Some(Some(next))
}
// v195 SerializeFields default snapshot; only the explicit 404 branch may use
// this base. Existing documents always keep their exact revision and narrow mask.
fn initial_sync_fields()->Value{
    json!({"schema_version":h::int_field(4),"version":h::int_field(1),"updated_at_ms":h::int_field(0),
        "pickers_json":h::string_field("[]"),"calls_json":h::string_field("[]"),"kicks_json":h::string_field("[]"),
        "fleet_json":h::string_field("[]"),"counter_business_day":h::string_field(""),
        "received_total":h::int_field(0),"confirmed_total":h::int_field(0),"error_total":h::int_field(0),
        "picker_history_json":h::string_field(""),"sku_status_json":h::string_field(""),
        "activity_json":h::string_field(""),"activity_quota_day":h::string_field(""),
        "activity_daily_patches":h::int_field(0),"coordination_signal":h::string_field("")})
}
fn initial_reconcile_fields(next:&Value,now:i64)->Option<Value>{
    if now<=0{return None;}
    let mut fields=initial_sync_fields();
    for (k,v) in next.as_object()?{
        if !matches!(k.as_str(),"version"|"updated_at_ms"|"calls_json"|"fleet_json"|"pickers_json"|"kicks_json"){return None;}
        fields.as_object_mut()?.insert(k.clone(),v.clone());
    }
    fields["version"]=h::int_field(now);
    fields["updated_at_ms"]=h::int_field(now);
    Some(fields)
}
pub(crate) fn reconcile_calls(w:&mut impl Transport,s:&Session<'_>,calls_due:bool,cached:Option<&(Value,String)>,fleet:Option<&[crate::presence::View]>,direct:Option<&Value>,mut direct_current:impl FnMut()->bool,fallback:Option<&FallbackSnapshot>,clock:impl Fn()->i64,mut primary:impl FnMut()->bool)->Result<bool,Error>{
    // v195 Mutate: at most four CAS attempts; only conflicts retry.
    // Re-read both the shared base and live calls after each conflict.
    // Never reuse a rejected body or broaden the existing write mask.
    let mut first=cached;
    reconcile_retry(||{
    if !primary(){return Err(Error::InvalidDocument);}
    let (fields,rev)=if let Some((f,r))=first.take().filter(|(f,r)|h::get_int(f,"schema_version")==4&&h::get_int(f,"version")>0&&revision(r)){(f.clone(),Some(r.clone()))}else{
        let r=h::send(w,s,"GET",&format!("{HOST}{PATH}"),None,7000,true,"AGENT_SYNC_CALL_RECONCILE_READ")?;
        match r.status{
            404=>(initial_sync_fields(),None),
            200=>{
                let doc:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
                (doc.get("fields").ok_or(Error::InvalidDocument)?.clone(),Some(doc.get("updateTime").and_then(Value::as_str).filter(|x|revision(x)).ok_or(Error::InvalidRevision)?.to_owned()))
            },
            n=>return Err(Error::Http(n)),
        }
    };
    let f=&fields;
    if h::get_int(f,"schema_version")!=4||h::get_int(f,"version")<=0{return Err(Error::InvalidDocument);}
    let rows=if calls_due{
        let q=serde_json::to_vec(&call_query(clock())).map_err(|_|Error::InvalidDocument)?;
        if !valid_call_query(&q)||!primary(){return Err(Error::InvalidDocument);}
        let r=h::send(w,s,"POST",&format!("{HOST}{}",crate::presence::QUERY_PATH),Some(&q),10000,true,"PICKER_CALL_QUERY")?;
        if r.status!=200{return Err(Error::Http(r.status));}
        let rows:Vec<Value>=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
        let _=crate::usage_guard::record_query_rows_component(rows.iter().filter(|r|r.get("document").is_some()).count(),"PICKER_CALL_QUERY");
        Some(rows)
    }else{None};
    let now=clock();
    let next=if let Some(rows)=rows{reconcile_call_fields(f,&rows,now).ok_or(Error::InvalidDocument)?}else{None};
    let next=merge_fleet_projection(f,next,fleet,now).ok_or(Error::InvalidDocument)?;
    let direct=direct.filter(|_|direct_current());
    let fallback=fallback.filter(|v|v.current());
    let Some(next)=merge_picker_projection(f,next,direct,fallback.map_or(&[],|v|v.rows.as_slice()),now).ok_or(Error::InvalidDocument)?else{return Ok(false);};
    let next=if rev.is_none(){initial_reconcile_fields(&next,now).ok_or(Error::InvalidDocument)?}else{next};
    let condition=rev.as_ref().map_or_else(||"&currentDocument.exists=false".to_owned(),|r|format!("&currentDocument.updateTime={}",h::escape(r)));
    let path=format!("{PATH}{}{condition}",h::mask(next.as_object().ok_or(Error::InvalidDocument)?));
    let bytes=serde_json::to_vec(&json!({"fields":next})).map_err(|_|Error::InvalidDocument)?;
    if !valid_reconcile_projection(&path,&bytes)||!primary()||((next.get("pickers_json").is_some()||next.get("kicks_json").is_some())&&(direct.is_some()&&!direct_current()||fallback.is_some_and(|v|!v.current()))){return Err(Error::InvalidDocument);}
    let r=h::send(w,s,"PATCH",&format!("{HOST}{path}"),Some(&bytes),7000,false,"AGENT_SYNC_CALL_RECONCILE")?;
    if (200..300).contains(&r.status){Ok(true)}else{Err(Error::Http(r.status))}
    })
}
fn reconcile_retry(mut attempt:impl FnMut()->Result<bool,Error>)->Result<bool,Error>{
    for _ in 0..4{
        match attempt(){Err(Error::Http(409|412))=>continue,result=>return result}
    }
    Err(Error::InvalidRevision)
}
fn call_projection(f:&Value,t:&Target,id:&str,instance:&str,role:&str,until:i64,now:i64)->Option<Value>{
    if h::get_int(f,"schema_version")!=4||h::get_int(f,"version")<=0||until<=now{return None;}
    let mut calls=array(f,"calls_json",500)?;
    if calls.iter().any(|v|matches_str(v,"target_user_id",&t.user)&&
        num(v,"lock_until_ms")>until){return None;}
    calls.retain(|v|!matches_str(v,"target_user_id",&t.user));
    if calls.len()>=500{return None;}
    calls.push(json!({"target_user_id":t.user,"call_id":id,"sender_agent_id":instance,"sender_role":role,"active":true,"lock_until_ms":until}));
    calls.sort_by(|a,b|a["target_user_id"].as_str().cmp(&b["target_user_id"].as_str()));
    Some(json!({"version":h::int_field(h::get_int(f,"version").checked_add(1)?.max(now)),"updated_at_ms":h::int_field(now),"calls_json":h::string_field(&serde_json::to_string(&calls).ok()?)}))
}
fn valid_initial_reconcile(path:&str,body:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(body)else{return false;};
    let Some(f)=v.get("fields")else{return false;};
    let Some(o)=f.as_object()else{return false;};
    let now=h::get_int(f,"updated_at_ms");
    if now<=0||h::get_int(f,"version")!=now||v.as_object().is_none_or(|m|m.len()!=1){return false;}
    let base=initial_sync_fields();
    let mut delta=json!({"version":h::int_field(now),"updated_at_ms":h::int_field(now)});
    for k in ["calls_json","fleet_json","pickers_json","kicks_json"]{
        let Some(value)=o.get(k)else{return false;};
        if base.get(k)!=Some(value){delta[k]=value.clone();}
    }
    if delta.as_object().is_none_or(|m|m.len()<=2)||initial_reconcile_fields(&delta,now).as_ref()!=Some(f){return false;}
    // Reuse the exact existing projection validation with a synthetic revision;
    // the real creation request must have only the nonexistence precondition.
    let narrow=format!("{PATH}{}&currentDocument.updateTime=fixture",h::mask(delta.as_object().unwrap()));
    let narrow_body=json!({"fields":delta}).to_string();
    let expected=format!("{PATH}{}&currentDocument.exists=false",h::mask(o));
    path==expected&&valid_reconcile_projection(&narrow,narrow_body.as_bytes())
}
pub fn valid_reconcile_projection(path:&str,body:&[u8])->bool{
    if path.ends_with("&currentDocument.exists=false"){return valid_initial_reconcile(path,body);}
    if valid_call_projection(path,body){return true;}
    let Ok(v)=serde_json::from_slice::<Value>(body)else{return false;};
    let Some(f)=v.get("fields")else{return false;};let Some(o)=f.as_object()else{return false;};
    if v.as_object().is_none_or(|m|m.len()!=1)||!(3..=6).contains(&o.len())||
        o.keys().any(|k|!matches!(k.as_str(),"version"|"updated_at_ms"|"calls_json"|"fleet_json"|"pickers_json"|"kicks_json"))||
        (o.contains_key("kicks_json")&&array(f,"kicks_json",4000).is_none_or(|rows|rows.iter().any(|row|!row["firebase_uid"].as_str().is_some_and(identity)||num(row,"revoked_generation")<=0)))||
        h::get_int(f,"updated_at_ms")<=0||h::get_int(f,"version")<h::get_int(f,"updated_at_ms")||
        (o.contains_key("fleet_json")&&crate::presence::parse_fleet_json(h::get_string(f,"fleet_json")).is_none())||
        (o.contains_key("pickers_json")&&array(f,"pickers_json",500).is_none_or(|rows|rows.iter().any(|row|!row["user_id"].as_str().is_some_and(segment)||!matches!(row["source"].as_str(),Some("LOGIN"|"PICKLIST")))))||
        (o.contains_key("calls_json")&&array(f,"calls_json",500).is_none()){return false;}
    let prefix=format!("{PATH}{}",h::mask(o));path.strip_prefix(&prefix).is_some_and(rev_suffix)
}
pub fn valid_call_projection(path:&str,body:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(body)else{return false;};
    let Some(f)=v.get("fields")else{return false;};
    let Some(o)=f.as_object()else{return false;};
    if v.as_object().is_none_or(|m|m.len()!=1)||o.len()!=3||h::get_int(f,"updated_at_ms")<=0||h::get_int(f,"version")<h::get_int(f,"updated_at_ms")||array(f,"calls_json",500).is_none(){return false;}
    let prefix=format!("{PATH}{}",h::mask(o));path.strip_prefix(&prefix).is_some_and(rev_suffix)
}
fn publish_call(w:&mut impl Transport,s:&Session<'_>,t:&Target,id:&str,instance:&str,role:&str,until:i64,clock:&impl Fn()->i64,current:&mut impl FnMut()->bool)->Result<(),Error>{
    for _ in 0..4{
        if !current(){return Err(Error::InvalidDocument);}
        let r=h::send(w,s,"GET",&format!("{HOST}{PATH}"),None,7000,true,"AGENT_SYNC_CALL_READ")?;
        if r.status!=200{return Err(Error::Http(r.status));}
        let doc:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
        let rev=doc.get("updateTime").and_then(Value::as_str).filter(|x|revision(x)).ok_or(Error::InvalidRevision)?;
        let f=call_projection(doc.get("fields").ok_or(Error::InvalidDocument)?,t,id,instance,role,until,clock()).ok_or(Error::InvalidDocument)?;
        let path=format!("{PATH}{}&currentDocument.updateTime={}",h::mask(f.as_object().ok_or(Error::InvalidDocument)?),h::escape(rev));
        let bytes=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
        if !valid_call_projection(&path,&bytes)||!current(){return Err(Error::InvalidDocument);}
        let r=h::send(w,s,"PATCH",&format!("{HOST}{path}"),Some(&bytes),7000,false,"AGENT_SYNC_CALL")?;
        match r.status{200..=299=>return Ok(()),409|412=>continue,n=>return Err(Error::Http(n))}
    }
    Err(Error::InvalidRevision)
}
fn contact_write(w:&mut impl Transport,s:&Session<'_>,path:&str,f:Value,component:&'static str)->Result<(),Error>{
    let bytes=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
    if !valid_contact_patch(path,&bytes){return Err(Error::InvalidDocument);}
    let r=h::send(w,s,"PATCH",&format!("{HOST}{path}"),Some(&bytes),10000,false,component)?;
    if (200..300).contains(&r.status){Ok(())}else{Err(Error::Http(r.status))}
}
// v195 retains the original lock even after RESOLVED.
fn call_locked(fields:&Value,now:i64)->bool{h::get_int(fields,"lock_until_ms")>now}
pub fn contact_batch(w:&mut impl Transport,s:&Session<'_>,instance:&str,targets:&[Target],kind:&ContactKind,clock:impl Fn()->i64,mut current:impl FnMut()->bool,mut guid:impl FnMut()->Option<String>,mut pace:impl FnMut())->Result<ContactResult,Error>{
    let role=sender_role(s).ok_or(Error::InvalidDocument)?;
    if !contact_authorized(s)||!actor(s.app_user_id,instance)||targets.is_empty()||targets.len()>500||
        matches!(kind,ContactKind::Chat(msg) if !valid_message(msg))||!current(){return Err(Error::InvalidDocument);}
    let mut seen=std::collections::HashSet::new();
    if targets.iter().any(|t|!t.valid()||!segment(&t.user)||!segment(&t.uid)||!seen.insert(t.user.as_str())){return Err(Error::InvalidDocument);}
    let mut result=ContactResult::default();
    for (i,t) in targets.iter().enumerate(){
        if !current(){result.interrupted=true;result.skipped+=targets.len()-i;break;}
        let one=(||->Result<Option<bool>,Error>{
            let r=h::send(w,s,"GET",&format!("{HOST}{}",crate::roster_view::PICKER_PATH),None,7000,false,"PICKER_CONTACT_PREFLIGHT")?;
            if r.status!=200{return Err(Error::Http(r.status));}
            let d:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
            if !d.get("fields").is_some_and(|f|present(f,t)){return Ok(None);}
            let g=guid().ok_or(Error::InvalidDocument)?;
            match kind{
                ContactKind::Call=>{
                    let url=format!("{CALL_PREFIX}{}",t.user);
                    let r=h::send(w,s,"GET",&format!("{HOST}{url}"),None,7000,true,"PICKER_CALL_READ")?;
                    let now=clock();let suffix=match r.status{
                        404=>"&currentDocument.exists=false".to_owned(),
                        200=>{let d:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
                            let f=d.get("fields").ok_or(Error::InvalidDocument)?;
                            if h::get_string(f,"target_user_id")!=t.user{return Err(Error::InvalidDocument);}
                            if call_locked(f,now){return Ok(None);}
                            let rev=d.get("updateTime").and_then(Value::as_str).filter(|x|revision(x)).ok_or(Error::InvalidRevision)?;
                            format!("&currentDocument.updateTime={}",h::escape(rev))
                        },n=>return Err(Error::Http(n))};
                    let id=format!("call-{g}");let fields=call_fields(s.app_user_id,instance,role,&t.user,&id,now);
                    let path=format!("{url}{}{suffix}",h::mask(fields.as_object().ok_or(Error::InvalidDocument)?));
                    if !current(){return Err(Error::InvalidDocument);}
                    contact_write(w,s,&path,fields,"PICKER_CALL_UPSERT")?;
                    Ok(Some(publish_call(w,s,t,&id,instance,role,now.saturating_add(60_000),&clock,&mut current).is_ok()))
                },
                ContactKind::Chat(msg)=>{
                    let id=format!("alert-{g}");let now=clock();
                    let fields=chat_fields(s.app_user_id,instance,role,&t.user,&t.uid,&id,msg,now);
                    let path=format!("{CHAT_PREFIX}{}{}",t.uid,h::mask(fields.as_object().ok_or(Error::InvalidDocument)?));
                    if !current(){return Err(Error::InvalidDocument);}
                    contact_write(w,s,&path,fields,"PICKER_CHAT_DIRECT")?;
                    let legacy=current()&&contact_write(w,s,&format!("{ALERT_PREFIX}{id}?currentDocument.exists=false"),
                        alert_fields(s.app_user_id,instance,&t.user,&id,msg,now.saturating_add(1_800_000)),"PICKER_CHAT_FCM").is_ok();
                    Ok(Some(legacy))
                }
            }
        })();
        match one{Ok(Some(secondary))=>{result.sent+=1;if !secondary{result.secondary_deferred+=1;}},Ok(None)=>result.skipped+=1,Err(_)=>result.failed+=1}
        if i+1<targets.len(){pace();}
    }
    Ok(result)
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct CallRef{pub user:String,pub id:String,pub sender:String,pub until:i64}
pub fn own_calls(f:&Value,instance:&str,now:i64)->Option<Vec<CallRef>>{
    let mut out=vec![];
    for c in array(f,"calls_json",500)?{
        let g=|k|c.get(k).and_then(Value::as_str).unwrap_or("");
        let (user,id,sender,until)=(g("target_user_id"),g("call_id"),g("sender_agent_id"),num(&c,"lock_until_ms"));
        if sender==instance&&c.get("active").and_then(Value::as_bool)==Some(true)&&until>now&&segment(user)&&command_id(id,"call-"){
            out.push(CallRef{user:user.into(),id:id.into(),sender:sender.into(),until});
        }
    }
    out.sort_by(|a,b|a.user.cmp(&b.user));Some(out)
}
fn resolved_projection(f:&Value,c:&CallRef,now:i64)->Option<Option<Value>>{
    if h::get_int(f,"schema_version")!=4||h::get_int(f,"version")<=0{return None;}
    let mut calls=array(f,"calls_json",500)?;
    let Some(v)=calls.iter_mut().find(|v|matches_str(v,"target_user_id",&c.user)&&matches_str(v,"call_id",&c.id))else{return Some(None);};
    if v.get("active").and_then(Value::as_bool)==Some(false){return Some(None);}
    v["active"]=json!(false);
    Some(Some(json!({"version":h::int_field(h::get_int(f,"version").checked_add(1)?.max(now)),"updated_at_ms":h::int_field(now),"calls_json":h::string_field(&serde_json::to_string(&calls).ok()?)})))
}
// Resolve only the observed call, never a newer call or another sender.
pub fn resolve_one_call(w:&mut impl Transport,s:&Session<'_>,instance:&str,c:&CallRef,clock:impl Fn()->i64,mut current:impl FnMut()->bool)->Result<CallCloseResult,Error>{
    if !contact_authorized(s)||!actor(s.app_user_id,instance)||!segment(&c.user)||!command_id(&c.id,"call-")||c.sender!=instance||c.until<=clock()||!current(){return Err(Error::InvalidDocument);}
    let path=format!("{CALL_PREFIX}{}",c.user);
    let r=h::send(w,s,"GET",&format!("{HOST}{path}"),None,7000,true,"PICKER_CALL_RESOLVE_READ")?;
    if r.status!=200{return Err(Error::Http(r.status));}
    let doc:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
    let f=doc.get("fields").ok_or(Error::InvalidDocument)?;let now=clock();
    if h::get_string(f,"call_id")!=c.id||h::get_string(f,"target_user_id")!=c.user||h::get_string(f,"sender_agent_id")!=instance||
        h::get_string(f,"status")!="ACTIVE"||h::get_int(f,"lock_until_ms")!=c.until||c.until<=now{return Err(Error::InvalidDocument);}
    let rev=doc.get("updateTime").and_then(Value::as_str).filter(|v|revision(v)).ok_or(Error::InvalidRevision)?;
    let fields=resolve_fields(s.app_user_id,instance,now);
    let path=format!("{path}{}&currentDocument.updateTime={}",h::mask(fields.as_object().ok_or(Error::InvalidDocument)?),h::escape(rev));
    let body=serde_json::to_vec(&json!({"fields":fields})).map_err(|_|Error::InvalidDocument)?;
    if !valid_call_patch(&path,&body)||!current(){return Err(Error::InvalidDocument);}
    let r=h::send(w,s,"PATCH",&format!("{HOST}{path}"),Some(&body),10000,false,"PICKER_CALL_RESOLVE")?;
    if !(200..300).contains(&r.status){return Err(Error::Http(r.status));}
    let shared=(||->Result<(),Error>{
        for _ in 0..4{
            if !current(){return Err(Error::InvalidDocument);}
            let r=h::send(w,s,"GET",&format!("{HOST}{PATH}"),None,7000,true,"AGENT_SYNC_CALL_RESOLVE_READ")?;
            if r.status!=200{return Err(Error::Http(r.status));}
            let doc:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
            let rev=doc.get("updateTime").and_then(Value::as_str).filter(|v|revision(v)).ok_or(Error::InvalidRevision)?;
            let Some(f)=resolved_projection(doc.get("fields").ok_or(Error::InvalidDocument)?,c,clock()).ok_or(Error::InvalidDocument)?else{return Ok(());};
            let path=format!("{PATH}{}&currentDocument.updateTime={}",h::mask(f.as_object().ok_or(Error::InvalidDocument)?),h::escape(rev));
            let body=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
            if !valid_call_projection(&path,&body)||!current(){return Err(Error::InvalidDocument);}
            let r=h::send(w,s,"PATCH",&format!("{HOST}{path}"),Some(&body),7000,false,"AGENT_SYNC_CALL_RESOLVE")?;
            match r.status{200..=299=>return Ok(()),409|412=>continue,n=>return Err(Error::Http(n))}
        }
        Err(Error::InvalidRevision)
    })();
    Ok(CallCloseResult{resolved:1,secondary_deferred:usize::from(shared.is_err()),..Default::default()})
}
pub fn bulk_privileged(s:&crate::auth::AuthenticatedSession)->bool{
    crate::auth::privileged_login(&s.login_name).is_some()&&sender_role(&s.gate_session()).is_some()
}
pub fn bulk_id(id:&str)->bool{command_id(id,"bulk-")}
pub fn bulk_preview(body:&[u8])->Option<usize>{
    let v:Value=serde_json::from_slice(body).ok()?;
    let n=v.get("authenticated_picker_android_sessions")?.as_u64()?;
    (n<=2000).then_some(n as usize)
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub enum BulkOutcome{Preview(usize),Applied{affected:usize,replay:bool}}
pub fn bulk_receipt(body:&[u8],id:&str)->Option<BulkOutcome>{
    let v:Value=serde_json::from_slice(body).ok()?;
    if !bulk_id(id)||v.get("status")?.as_str()?!="bulk_picker_android_sessions_revoked"||v.get("request_id")?.as_str()?!=id{return None;}
    let n=v.get("affected")?.as_u64()?;let replay=v.get("idempotent_replay")?.as_bool()?;
    (n<=2000).then_some(BulkOutcome::Applied{affected:n as usize,replay})
}
#[cfg(test)]
mod tests{
    #[test]fn local_fallback_upsert_never_replaces_equal_login_or_revoked_generation(){
        let login=json!({"user_id":"u","firebase_uid":"uid","source":"LOGIN","session_generation":8});
        let candidate=|g|json!({"user_id":"u","firebase_uid":"uid","source":"PICKLIST","session_generation":g});
        let f=json!({"version":h::int_field(10),"pickers_json":h::string_field(&json!([login]).to_string()),
            "kicks_json":h::string_field("[]")});
        assert!(merge_picker_projection(&f,None,None,&[candidate(8)],11).unwrap().is_none());
        let next=merge_picker_projection(&f,None,None,&[candidate(9)],11).unwrap().unwrap();
        assert_eq!(array(&next,"pickers_json",500).unwrap(),vec![candidate(9)]);
        let mut kicked=f.clone();kicked["kicks_json"]=h::string_field(&json!([{"firebase_uid":"uid","revoked_generation":9}]).to_string());
        let next=merge_picker_projection(&kicked,None,None,&[candidate(9)],11).unwrap().unwrap();
        assert!(array(&next,"pickers_json",500).unwrap().is_empty());
        let epoch=std::sync::Arc::new(std::sync::atomic::AtomicU64::new(7));
        let snap=FallbackSnapshot::new(vec![candidate(9)],epoch.clone(),7);assert!(snap.current());
        epoch.store(8,std::sync::atomic::Ordering::Release);assert!(!snap.current());
    }
    #[test]fn direct_picker_projection_fences_kicks_and_preserves_fallback(){
        let direct=json!({"schema_version":{"integerValue":"4"},"presence_source":{"stringValue":"ANDROID_SESSION_AUTHORITY"},
            "pickers":{"arrayValue":{"values":[{"mapValue":{"fields":{"user_id":{"stringValue":"u"},"firebase_uid":{"stringValue":"uid"},"status":{"stringValue":"PDA_READY"},"session_generation":{"integerValue":"7"}}}}]}}});
        let fallback=json!({"user_id":"p","firebase_uid":"","source":"PICKLIST","session_generation":0});
        let shared=json!({"version":{"integerValue":"10"},"pickers_json":h::string_field(&json!([fallback.clone()]).to_string()),"kicks_json":h::string_field(&json!([{"firebase_uid":"uid","revoked_generation":7}]).to_string())});
        assert!(merge_picker_projection(&shared,None,Some(&direct),&[],11).unwrap().is_none());
        let mut live=direct.clone();live["pickers"]["arrayValue"]["values"][0]["mapValue"]["fields"]["session_generation"]=json!({"integerValue":"8"});
        let patch=merge_picker_projection(&shared,None,Some(&live),&[],11).unwrap().unwrap();
        let rows=array(&patch,"pickers_json",500).unwrap();assert_eq!(rows.len(),2);assert!(rows.contains(&fallback));
        assert!(rows.iter().any(|r|r["source"]=="LOGIN"&&num(r,"session_generation")==8));
        assert!(merge_picker_projection(&shared,None,Some(&json!({})),&[],11).unwrap().is_none());
        let mut newer=shared.clone();newer["pickers_json"]=h::string_field(&json!([{"user_id":"u","firebase_uid":"uid","source":"LOGIN","session_generation":9}]).to_string());
        assert!(merge_picker_projection(&newer,None,Some(&live),&[],11).unwrap().is_none());
    }
    use super::*;
    #[test]fn contact_resolution_requires_real_admin_and_nonempty_session(){
        let mut s=Session{firebase_uid:"fixture",app_user_id:"fixture",role:"ADMIN",base_role:"ADMIN",id_token:"synthetic"};
        assert!(contact_authorized(&s));
        s.base_role="PICKPACK_ADMIN";assert!(!contact_authorized(&s));
        s.role="PICKPACK_ADMIN";assert!(contact_authorized(&s));
        s.role="PICKER";s.base_role="PICKER";assert!(!contact_authorized(&s));
        s.role="ADMIN";s.base_role="ADMIN";s.id_token="";assert!(!contact_authorized(&s));
    }
    #[test]fn active_call_close_contract_is_cas_only(){
        let f=json!({"status":h::string_field("ACTIVE"),"lock_until_ms":h::int_field(200),"target_user_id":h::string_field("picker-fixture"),"call_id":h::string_field("call-fixture")});
        let doc=json!([{"document":{"name":"projects/supra-inventory-beta/databases/(default)/documents/picker_active_calls/picker-fixture","fields":f,"updateTime":"2026-12-07T01:00:00Z"}}]);
        assert_eq!(active_calls(doc.to_string().as_bytes(),100).unwrap().len(),1);
        assert!(active_calls(doc.to_string().as_bytes(),200).unwrap().is_empty());
        let mut bad=doc.clone();bad[0]["document"]["updateTime"]=json!("");assert!(active_calls(bad.to_string().as_bytes(),100).is_err());
        let fields=resolve_fields("operator","agent-fixture",100);
        let path=format!("{CALL_PREFIX}picker-fixture{}&currentDocument.updateTime=2026-12-07T01%3A00%3A00Z",h::mask(fields.as_object().unwrap()));
        let body=json!({"fields":fields});assert!(valid_call_patch(&path,body.to_string().as_bytes()));
        assert!(!valid_call_patch(path.split("&currentDocument").next().unwrap(),body.to_string().as_bytes()));
        let mut bad=body;bad["fields"]["status"]=h::string_field("ACTIVE");assert!(!valid_call_patch(&path,bad.to_string().as_bytes()));
        let q=call_query(100);assert!(valid_call_query(q.to_string().as_bytes()));
        let mut q=q;q["structuredQuery"]["limit"]=json!(501);assert!(!valid_call_query(q.to_string().as_bytes()));
    }
    #[test]fn contact_paths_are_exact_and_never_allow_kick_fields(){
        let t=target();let id="alert-0123456789abcdef0123456789abcdef";let f=chat_fields("operator","agent-fixture","INVENTORY",&t.user,&t.uid,id,"Tin nhắn",100);
        let path=format!("{CHAT_PREFIX}{}{}",t.uid,h::mask(f.as_object().unwrap()));
        let body=json!({"fields":f});assert!(valid_contact_patch(&path,body.to_string().as_bytes()));
        let mut bad=body.clone();bad["fields"]["revoked_generation"]=h::int_field(5);assert!(!valid_contact_patch(&path,bad.to_string().as_bytes()));
        assert!(!valid_contact_patch(&path.replace("uid-fixture","other"),body.to_string().as_bytes()));
        assert!(!contact_path(&path,"DELETE"));
        let f=call_fields("operator","agent-fixture","PICK_PACK",&t.user,"call-0123456789abcdef0123456789abcdef",100);
        let path=format!("{CALL_PREFIX}{}{}&currentDocument.exists=false",t.user,h::mask(f.as_object().unwrap()));
        let body=json!({"fields":f});assert!(valid_contact_patch(&path,body.to_string().as_bytes()));assert!(!valid_contact_patch(path.split("&currentDocument").next().unwrap(),body.to_string().as_bytes()));
        assert!(valid_message("Tiếng Việt"));assert!(!valid_message(&"x".repeat(201)));
    }
    #[test]fn call_projection_never_overwrites_newer_lock(){
        let t=target();let f=json!({"schema_version":h::int_field(4),"version":h::int_field(7),"calls_json":h::string_field(r#"[{"target_user_id":"picker-fixture","active":true,"lock_until_ms":1000},{"target_user_id":"other"}]"#)});
        assert!(call_projection(&f,&t,"call-id","agent-fixture","INVENTORY",999,100).is_none());
        let f=call_projection(&f,&t,"call-id","agent-fixture","INVENTORY",1001,100).unwrap();
        assert_eq!(array(&f,"calls_json",500).unwrap().len(),2);assert_eq!(f.as_object().unwrap().len(),3);
    }
    #[test]fn reconcile_cas_retries_only_conflict_and_stops_after_four(){
        let mut attempts=0;
        assert!(reconcile_retry(||{attempts+=1;match attempts{1=>Err(Error::Http(409)),2=>Err(Error::Http(412)),_=>Ok(true)}}).unwrap());
        assert_eq!(attempts,3);
        attempts=0;assert_eq!(reconcile_retry(||{attempts+=1;Err(Error::Http(412))}),Err(Error::InvalidRevision));assert_eq!(attempts,4);
        attempts=0;assert_eq!(reconcile_retry(||{attempts+=1;Err(Error::Transport)}),Err(Error::Transport));assert_eq!(attempts,1);
        attempts=0;assert!(!reconcile_retry(||{attempts+=1;Ok(false)}).unwrap());assert_eq!(attempts,1);
    }
    #[test]fn primary_reconcile_preserves_cooldown_and_ignores_noop(){
        let id="call-0123456789abcdef0123456789abcdef";
        let row=json!({"target_user_id":"picker-fixture","call_id":id,"sender_agent_id":"agent-fixture","sender_role":"INVENTORY","active":true,"lock_until_ms":1000});
        let f=json!({"schema_version":h::int_field(4),"version":h::int_field(7),"calls_json":h::string_field(&json!([row]).to_string())});
        let next=reconcile_call_fields(&f,&[],100).unwrap().unwrap();let rows=array(&next,"calls_json",500).unwrap();
        assert_eq!(rows[0]["active"],false);assert_eq!(rows[0]["lock_until_ms"],1000);
        let mut f=f;f["calls_json"]=next["calls_json"].clone();assert!(reconcile_call_fields(&f,&[],101).unwrap().is_none());
        let fields=json!({"target_user_id":h::string_field("picker-fixture"),"call_id":h::string_field(id),"sender_agent_id":h::string_field("agent-fixture"),"sender_role":h::string_field("INVENTORY"),"status":h::string_field("ACTIVE"),"lock_until_ms":h::int_field(1000)});
        let doc=json!({"document":{"name":"projects/supra-inventory-beta/databases/(default)/documents/picker_active_calls/picker-fixture","fields":fields}});
        assert_eq!(array(&reconcile_call_fields(&f,&[doc.clone()],102).unwrap().unwrap(),"calls_json",500).unwrap()[0]["active"],true);
        assert!(reconcile_call_fields(&f,&[doc.clone(),doc],102).is_none());
    }
    #[test]fn resolved_call_retains_original_cooldown(){
        let f=json!({"status":h::string_field("RESOLVED"),"lock_until_ms":h::int_field(1000)});
        assert!(call_locked(&f,999));assert!(!call_locked(&f,1000));
    }
    #[test]fn exact_resolve_and_bulk_receipt(){
        let f=json!({"schema_version":h::int_field(4),"version":h::int_field(7),"calls_json":h::string_field(r#"[{"target_user_id":"picker-fixture","call_id":"call-0123456789abcdef0123456789abcdef","sender_agent_id":"agent-fixture","active":true,"lock_until_ms":1000}]"#)});
        let c=own_calls(&f,"agent-fixture",100).unwrap().pop().unwrap();
        assert!(own_calls(&f,"other-agent",100).unwrap().is_empty());
        let v=resolved_projection(&f,&c,101).unwrap().unwrap();
        assert_eq!(array(&v,"calls_json",500).unwrap()[0]["lock_until_ms"],1000);
        assert_eq!(array(&v,"calls_json",500).unwrap()[0]["active"],false);
        let mut stale=c.clone();stale.id="other".into();assert!(resolved_projection(&f,&stale,101).unwrap().is_none());
        let id="bulk-0123456789abcdef0123456789abcdef";
        assert_eq!(bulk_preview(br#"{"authenticated_picker_android_sessions":0}"#),Some(0));
        assert!(bulk_preview(br#"{"authenticated_picker_android_sessions":2001}"#).is_none());
        let v=json!({"status":"bulk_picker_android_sessions_revoked","request_id":id,"affected":5,"idempotent_replay":false});
        assert_eq!(bulk_receipt(v.to_string().as_bytes(),id),Some(BulkOutcome::Applied{affected:5,replay:false}));
        assert!(bulk_receipt(v.to_string().as_bytes(),"bulk-ffffffffffffffffffffffffffffffff").is_none());
    }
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

#[cfg(test)]mod fleet_reconcile_tests{
    use super::*;
    use crate::firestore_session::{Request,Response};
    struct CreateWire{step:usize,conflict:bool,existing:Value}
    impl Transport for CreateWire{
        fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
            self.step+=1;
            match self.step{
                1=>{assert_eq!(r.method,"GET");Ok(Response{status:404,body:vec![]})},
                2=>{
                    assert_eq!(r.method,"PATCH");assert!(r.url.ends_with("&currentDocument.exists=false"));
                    assert!(!r.safe_read_retry);
                    let path=r.url.strip_prefix(HOST).unwrap();let body=r.body.unwrap();
                    assert!(valid_initial_reconcile(path,body));
                    let v:Value=serde_json::from_slice(body).unwrap();
                    assert_eq!(h::get_int(&v["fields"],"schema_version"),4);
                    assert_eq!(h::get_int(&v["fields"],"version"),100);
                    assert_eq!(crate::presence::parse_fleet_json(h::get_string(&v["fields"],"fleet_json")).unwrap().len(),1);
                    assert!(!valid_initial_reconcile(&path.replace("exists=false","exists=true"),body));
                    Ok(Response{status:if self.conflict{409}else{200},body:vec![]})
                },
                3 if self.conflict=>{assert_eq!(r.method,"GET");Ok(Response{status:200,body:self.existing.to_string().into_bytes()})},
                4 if self.conflict=>{
                    assert_eq!(r.method,"PATCH");assert!(r.url.contains("&currentDocument.updateTime="));
                    let v:Value=serde_json::from_slice(r.body.unwrap()).unwrap();
                    assert_eq!(v["fields"].as_object().unwrap().len(),3);
                    assert!(v["fields"].get("received_total").is_none());
                    Ok(Response{status:200,body:vec![]})
                },
                _=>panic!("unexpected reconcile request")
            }
        }
    }
    #[test]fn fleet_initial_create_and_conflict_preserve_existing_fields(){
        let s=Session{firebase_uid:"fixture",app_user_id:"fixture",role:"ADMIN",base_role:"ADMIN",id_token:"synthetic"};
        let fleet=[crate::presence::View{presence:crate::ha_election::Presence{instance:"fixture-agent".into(),heartbeat_ms:99,wms_ready:true},user:"fixture".into(),machine:"fixture".into(),build:195,role:h::Role::Primary}];
        for conflict in [false,true]{
            let mut existing=initial_sync_fields();existing["received_total"]=h::int_field(12);
            let mut w=CreateWire{step:0,conflict,existing:json!({"fields":existing,"updateTime":"2026-12-10T00:00:00Z"})};
            assert_eq!(reconcile_calls(&mut w,&s,false,None,Some(&fleet),None,||false,None,||100,||true),Ok(true));
            assert_eq!(w.step,if conflict{4}else{2});
        }
        let mut w=CreateWire{step:0,conflict:false,existing:json!({})};
        assert_eq!(reconcile_calls(&mut w,&s,false,None,Some(&[]),None,||false,None,||100,||true),Ok(false));
        assert_eq!(w.step,1);
        let mut w=CreateWire{step:0,conflict:false,existing:json!({})};
        assert_eq!(reconcile_calls(&mut w,&s,false,None,Some(&fleet),None,||false,None,||100,||false),Err(Error::InvalidDocument));
        assert_eq!(w.step,0);
    }
    #[test]fn fleet_patch_noop_and_exact_mask(){
        let f=json!({"version":h::int_field(7),"fleet_json":h::string_field("[]")});
        assert_eq!(merge_fleet_projection(&f,None,Some(&[]),8),Some(None));
        assert_eq!(merge_fleet_projection(&f,None,None,8),Some(None));
        let f=json!({"version":h::int_field(7)});
        let next=merge_fleet_projection(&f,None,Some(&[]),8).unwrap().unwrap();
        let path=format!("{PATH}{}&currentDocument.updateTime=2026-12-10T00%3A00%3A00Z",h::mask(next.as_object().unwrap()));
        let bytes=serde_json::to_vec(&json!({"fields":next})).unwrap();assert!(valid_reconcile_projection(&path,&bytes));
        assert!(!valid_reconcile_projection(&(path+"&updateMask.fieldPaths=roles"),&bytes));
    }
}
