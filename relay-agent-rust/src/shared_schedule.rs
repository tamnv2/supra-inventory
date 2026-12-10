//! v195 shared operating schedule: roles CAS and explicit D149 projection.
//! Caller owns authentication, lease refresh and coordination wake. No timer.
use crate::{firestore_session::{Transport,Error},ha_wire::{self,RoleRead,Snapshot},schedule,session_gate::Session};
use serde_json::{json,Value};
const BASE:&str="https://firestore.googleapis.com";
const ROLES:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination/roles";
pub const PROJECTION_PATH:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination/operating_schedule";
const OFFSET:i64=7*3600*1000;
const HOUR:i64=3600*1000;
fn civil(ms:i64)->Option<i64>{if ms<=0{return None;}Some(ms.checked_add(OFFSET)?.div_euclid(1000))}
fn utc(s:i64)->Option<i64>{s.checked_mul(1000)?.checked_sub(OFFSET)}
fn leap(y:i64)->bool{y%4==0&&(y%100!=0||y%400==0)}
pub fn key(ms:i64)->Option<String>{
    let mut days=schedule::business_day(civil(ms)?);
    if !(0..=2_932_896).contains(&days){return None;}
    let mut y=1970+days/146097*400;days%=146097;
    loop{let n=if leap(y){366}else{365};if days<n{break;}days-=n;y+=1;}
    if y>9999{return None;}
    for (m,n) in [31,if leap(y){29}else{28},31,30,31,30,31,31,30,31,30,31].into_iter().enumerate(){
        if days<n{return Some(format!("{y:04}{:02}{:02}",m+1,days+1));}days-=n;
    }
    None
}
pub fn allowed(s:Option<&Snapshot>,ms:i64)->bool{
    civil(ms).is_some_and(schedule::default_relay_allowed)||key(ms).is_some_and(|k|
        s.is_some_and(|s|s.schedule_key==k&&s.relay_override_until_ms>ms))
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct State{pub key:String,pub decision:String,pub boundary:i64,pub until:i64}
impl State{
    fn new(k:&str,d:&str,b:i64,u:i64)->Self{Self{key:k.into(),decision:d.into(),boundary:b,until:u}}
    fn from(s:&Snapshot)->Self{Self::new(&s.schedule_key,&s.schedule_decision,s.decision_boundary_ms.max(0),s.relay_override_until_ms.max(0))}
    fn valid(&self)->bool{
        self.key.len()==8&&self.key.bytes().all(|b|b.is_ascii_digit())&&
        matches!(self.decision.as_str(),"CONTINUE"|"STOP"|"MANUAL_ADJUST"|"CANCEL_OVERTIME"|"EARLY_START")&&self.boundary>=0&&self.until>0
    }
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Action{Prompt{extend:bool,boundary:i64},Extend,Cancel,EarlyStart,ManualAdjust{until:i64}}
#[derive(Clone,Debug,PartialEq,Eq)]
pub enum Plan{Existing{state:State,accepted:bool,reproject:bool},Write(State)}
pub fn plan(read:&RoleRead,action:Action,ms:i64,wms_ready:bool)->Result<Plan,Error>{
    let s=read.snapshot.as_ref().filter(|_|read.exists&&!read.revision.trim().is_empty()).ok_or(Error::InvalidRevision)?;
    let local=civil(ms).ok_or(Error::InvalidDocument)?;
    let k=key(ms).ok_or(Error::InvalidDocument)?;
    let state=State::from(s);let same=state.key==k;
    let old=|accepted,reproject|Plan::Existing{state:state.clone(),accepted,reproject};
    let write=|d:&str,b,u|Plan::Write(State::new(&k,d,b,u));
    let cutoff=utc(schedule::next_overtime_cutoff(local)).ok_or(Error::InvalidDocument)?;
    match action{
        Action::Prompt{extend,boundary}=>{
            let d=if extend{"CONTINUE"}else{"STOP"};
            if same&&state.boundary==boundary&&!state.decision.is_empty(){return Ok(old(state.decision==d,false));}
            let active=if same&&state.until>ms{civil(state.until)}else{None};
            if schedule::prompt_boundary(local,active).and_then(utc)!=Some(boundary)||boundary<=ms{return Err(Error::InvalidDocument);}
            let until=if extend{utc(schedule::extension_until(civil(boundary).ok_or(Error::InvalidDocument)?)).ok_or(Error::InvalidDocument)?}else{boundary};
            Ok(write(d,boundary,until))
        },
        Action::Extend=>{
            if !schedule::overtime_sleep_window(local){return Err(Error::InvalidDocument);}
            let basis=if same{state.until.max(ms)}else{ms};
            if basis>=cutoff{return Ok(old(true,true));}
            Ok(write("MANUAL_ADJUST",ms,basis.saturating_add(HOUR).min(cutoff)))
        },
        Action::ManualAdjust{until}=>{
            if !schedule::overtime_sleep_window(local)||until<=ms||until>cutoff{return Err(Error::InvalidDocument);}
            if same&&state.until>=until{return Ok(old(true,true));}Ok(write("MANUAL_ADJUST",ms,until))
        },
        Action::Cancel=>{
            if schedule::default_relay_allowed(local)||!same||state.until<=ms{return Ok(old(false,false));}
            Ok(write("CANCEL_OVERTIME",ms,ms))
        },
        Action::EarlyStart=>{
            if !wms_ready||!schedule::early_start_window(local){return Err(Error::InvalidDocument);}
            let until=utc(schedule::next_regular_start(local)).ok_or(Error::InvalidDocument)?;
            if same&&state.decision=="EARLY_START"&&state.until>=until{return Ok(old(true,false));}
            Ok(write("EARLY_START",0,until))
        },
    }
}
fn fields(s:&State,instance:&str,now:i64)->Value{
    json!({"schedule_key":ha_wire::string_field(&s.key),"schedule_decision":ha_wire::string_field(&s.decision),
        "decision_boundary_ms":ha_wire::int_field(s.boundary),"relay_override_until_ms":ha_wire::int_field(s.until),
        "schedule_updated_by_agent_instance_id":ha_wire::string_field(instance),"schedule_updated_at_ms":ha_wire::int_field(now)})
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Outcome{pub state:State,pub accepted:bool,pub changed:bool,pub projection_due:bool}
/// No role IDs, generation or lease fields written by a schedule action.
pub fn execute(t:&mut impl Transport,session:&Session<'_>,instance:&str,action:Action,ms:i64,wms_ready:bool,
    mut clock:impl FnMut()->i64)->Result<Outcome,Error>{
    if instance.trim().is_empty(){return Err(Error::InvalidDocument);}
    for _ in 0..4{
        let read=ha_wire::read_roles(t,session)?;
        match plan(&read,action,ms,wms_ready)?{
            Plan::Existing{mut state,accepted,reproject}=>{
                if reproject{
                    if matches!(action,Action::Extend)||state.decision.is_empty(){state.decision="MANUAL_ADJUST".into();}
                    if state.boundary<=0{state.boundary=ms;}
                }
                return Ok(Outcome{state,accepted,changed:false,projection_due:reproject});
            },
            Plan::Write(state)=>{
                let now=clock();if now<=0||!state.valid(){return Err(Error::InvalidDocument);}
                let f=fields(&state,instance,now);
                let url=format!("{BASE}{ROLES}{}&currentDocument.updateTime={}",ha_wire::mask(f.as_object().unwrap()),ha_wire::escape(&read.revision));
                let body=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
                let r=ha_wire::send(t,session,"PATCH",&url,Some(&body),7000,false,"SCHEDULE_WRITE")?;
                match r.status{409|412=>continue,c if (200..300).contains(&c)=>return Ok(Outcome{state,accepted:true,changed:true,projection_due:true}),c=>return Err(Error::Http(c))}
            },
        }
    }
    Err(Error::InvalidRevision)
}
fn projection(s:&State,instance:&str,now:i64)->Value{
    json!({"schedule_key":ha_wire::string_field(&s.key),"version":ha_wire::int_field(now),"decision":ha_wire::string_field(&s.decision),
        "decision_boundary_ms":ha_wire::int_field(s.boundary),"open_until_ms":ha_wire::int_field(s.until),
        "normal_start_minutes":ha_wire::int_field(345),"normal_end_minutes":ha_wire::int_field(1335),"overtime_cutoff_minutes":ha_wire::int_field(300),
        "updated_at_ms":ha_wire::int_field(now),"updated_by_agent_instance_id":ha_wire::string_field(instance)})
}
/// One explicit projection, after caller's PRIMARY lease refresh if applicable.
pub fn project(t:&mut impl Transport,session:&Session<'_>,instance:&str,out:&Outcome,now:i64)->Result<bool,Error>{
    if !out.accepted||!out.projection_due{return Ok(false);}
    if !out.state.valid()||instance.trim().is_empty()||now<=0{return Err(Error::InvalidDocument);}
    let f=projection(&out.state,instance,now);
    let url=format!("{BASE}{PROJECTION_PATH}{}",ha_wire::mask(f.as_object().unwrap()));
    let body=serde_json::to_vec(&json!({"fields":f})).map_err(|_|Error::InvalidDocument)?;
    let r=ha_wire::send(t,session,"PATCH",&url,Some(&body),7000,false,"OPERATING_SCHEDULE_PROJECTION")?;
    if (200..300).contains(&r.status){Ok(true)}else{Err(Error::Http(r.status))}
}
pub fn valid_projection_request(path:&str,body:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(body)else{return false;};
    let Some(f)=v.get("fields").filter(|x|x.is_object())else{return false;};
    let s=State::new(ha_wire::get_string(f,"schedule_key"),ha_wire::get_string(f,"decision"),
        ha_wire::get_int(f,"decision_boundary_ms"),ha_wire::get_int(f,"open_until_ms"));
    let instance=ha_wire::get_string(f,"updated_by_agent_instance_id");let now=ha_wire::get_int(f,"updated_at_ms");
    if !s.valid()||instance.trim().is_empty()||now<=0{return false;}
    let expected=projection(&s,instance,now);
    path==format!("{PROJECTION_PATH}{}",ha_wire::mask(expected.as_object().unwrap()))&&v==json!({"fields":expected})
}
/// Modeless operator presentation, derived only from the canonical role
/// snapshot and VN business clock. No parallel Firestore schedule poll.
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct View{
    pub status:String,pub prompt:Option<i64>,pub extend:bool,pub cancel:bool,pub early:bool,
}
impl Default for View{
    fn default()->Self{Self{status:"Chưa xác minh lịch vận hành.".into(),prompt:None,extend:false,cancel:false,early:false}}
}
pub fn hhmm(ms:i64)->String{
    let m=ms.saturating_add(OFFSET).div_euclid(60000).rem_euclid(1440);
    format!("{:02}:{:02}",m/60,m%60)
}
pub fn view(s:Option<&Snapshot>,ms:i64,wms_ready:bool)->View{
    let Some(s)=s else{return View::default();};
    let Some(local)=civil(ms)else{return View::default();};
    let Some(k)=key(ms)else{return View::default();};
    let same=s.schedule_key==k;
    let active=(!schedule::default_relay_allowed(local))&&same&&s.relay_override_until_ms>ms;
    let running=allowed(Some(s),ms);
    let until=(same&&s.relay_override_until_ms>ms).then(||civil(s.relay_override_until_ms)).flatten();
    let prompt=schedule::prompt_boundary(local,until).and_then(utc)
        .filter(|b|!(same&&s.decision_boundary_ms==*b&&!s.schedule_decision.is_empty()));
    let early=!running&&schedule::early_start_window(local);
    let asleep=!running&&schedule::overtime_sleep_window(local);
    let status=if let Some(b)=prompt{
        format!("Ca sẽ kết thúc lúc {}. Có tiếp tục tăng ca không? Không trả lời: tự OFF đúng hạn.",hhmm(b))
    }else if active{
        format!("Đang tăng ca toàn hệ thống đến {}.{}",hhmm(s.relay_override_until_ms),
            if s.relay_override_until_ms-ms<=15*60*1000{" Cảnh báo: sắp quay lại trạng thái ngủ."}else{""})
    }else if asleep{"Relay đang ngủ. Có thể gia hạn thêm 1 giờ.".into()}
    else if early{"Relay PDA đang ngủ. Có thể bật sớm trước 05:45 khi Web Agent sẵn sàng.".into()}
    else{schedule::status_text(local).into()};
    View{status,prompt,extend:active||asleep,cancel:active,early:early&&wms_ready}
}

// The existing D173 E117 coordination hint must follow an accepted canonical
// schedule CAS. Update only these three fields, never replace other Agents'
// roster/history/activity/SKU state. No document creation or arbitrary path.
pub const SIGNAL_PATH:&str="/v1/projects/supra-inventory-beta/databases/(default)/documents/relay_poc_coordination/agent_sync";
fn signal_ok(s:&str)->bool{
    let v:Vec<_>=s.split('|').collect();
    v.len()==4&&v[0]=="SCHEDULE"&&v[1].len()==8&&v[1].bytes().all(|b|b.is_ascii_digit())&&
        v[2].parse::<i64>().is_ok_and(|n|n>0)&&matches!(v[3],"CONTINUE"|"STOP"|"EXTEND"|"CANCEL"|"EARLY_START")
}
fn signal_fields(signal:&str,version:i64,now:i64)->Value{
    json!({"coordination_signal":ha_wire::string_field(signal),"version":ha_wire::int_field(version),
        "updated_at_ms":ha_wire::int_field(now)})
}
pub fn valid_signal_request(path:&str,body:&[u8])->bool{
    let Ok(v)=serde_json::from_slice::<Value>(body)else{return false;};
    let Some(f)=v.get("fields").and_then(Value::as_object)else{return false;};
    let f=Value::Object(f.clone());let signal=ha_wire::get_string(&f,"coordination_signal");
    let version=ha_wire::get_int(&f,"version");let now=ha_wire::get_int(&f,"updated_at_ms");
    if !signal_ok(signal)||now<=0||version<now{return false;}
    let expected=signal_fields(signal,version,now);
    let prefix=format!("{SIGNAL_PATH}{}&currentDocument.updateTime=",ha_wire::mask(expected.as_object().unwrap()));
    let Some(revision)=path.strip_prefix(&prefix)else{return false;};
    !revision.is_empty()&&revision.len()<=100&&revision.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'.'|b'%'))&&
        v==json!({"fields":expected})
}
pub fn signal(t:&mut impl Transport,session:&Session<'_>,out:&Outcome,action:Action,clock:impl Fn()->i64)->Result<bool,Error>{
    if !out.accepted||!out.changed{return Ok(false);}
    let (key,kind)=match action{
        Action::Prompt{extend,boundary}=>(boundary,if extend{"CONTINUE"}else{"STOP"}),
        Action::Extend|Action::ManualAdjust{..}=>(out.state.boundary,"EXTEND"),
        Action::Cancel=>(out.state.boundary,"CANCEL"),
        Action::EarlyStart=>(out.state.until,"EARLY_START"),
    };
    let signal=format!("SCHEDULE|{}|{key}|{kind}",out.state.key);
    if !signal_ok(&signal){return Err(Error::InvalidDocument);}
    for _ in 0..4{
        let r=ha_wire::send(t,session,"GET",&format!("{BASE}{SIGNAL_PATH}"),None,7000,true,"AGENT_SYNC_COORDINATION_READ")?;
        if r.status!=200{return Err(Error::Http(r.status));}
        let v:Value=serde_json::from_slice(&r.body).map_err(|_|Error::InvalidDocument)?;
        let rev=v["updateTime"].as_str().filter(|s|ha_wire::utc_ms(s).is_some()).ok_or(Error::InvalidRevision)?;
        let f=&v["fields"];
        if ha_wire::get_int(f,"schema_version")!=4{return Err(Error::InvalidDocument);}
        if ha_wire::get_string(f,"coordination_signal")==signal{return Ok(false);}
        let prior=ha_wire::get_int(f,"version");
        if prior<=0{return Err(Error::InvalidDocument);}
        let now=clock();
        let fields=signal_fields(&signal,prior.checked_add(1).ok_or(Error::InvalidDocument)?.max(now),now);
        let path=format!("{SIGNAL_PATH}{}&currentDocument.updateTime={}",ha_wire::mask(fields.as_object().unwrap()),ha_wire::escape(rev));
        let body=serde_json::to_vec(&json!({"fields":fields})).map_err(|_|Error::InvalidDocument)?;
        if !valid_signal_request(&path,&body){return Err(Error::InvalidDocument);}
        let response=ha_wire::send(t,session,"PATCH",&format!("{BASE}{path}"),Some(&body),7000,false,"AGENT_SYNC_COORDINATION_SIGNAL")?;
        match response.status{200..=299=>return Ok(true),409|412=>continue,c=>return Err(Error::Http(c))}
    }
    Err(Error::InvalidRevision)
}
#[cfg(test)]
mod tests{
    #[test]fn operator_view_uses_shared_boundary_and_does_not_infer_authority(){
        let ms=ts("2026-12-07T14:50:00Z");
        assert!(view(None,ms,true).prompt.is_none());
        let mut s=Snapshot::default();
        assert_eq!(view(Some(&s),ms,true).prompt,Some(ts("2026-12-07T15:15:00Z")));
        s.schedule_key="20261207".into();s.decision_boundary_ms=ts("2026-12-07T15:15:00Z");
        s.schedule_decision="CONTINUE".into();s.relay_override_until_ms=ts("2026-12-07T17:00:00Z");
        assert!(view(Some(&s),ms,true).prompt.is_none());
        let after=ts("2026-12-07T16:00:00Z");
        assert!(view(Some(&s),after,true).cancel&&view(Some(&s),after,true).extend);
    }
    #[test]fn schedule_signal_mask_rejects_unrelated_fields(){
        let f=signal_fields("SCHEDULE|20261207|1796656500000|EXTEND",1796656500001,1796656500000);
        let path=format!("{SIGNAL_PATH}{}&currentDocument.updateTime=2026-12-07T15%3A15%3A00Z",ha_wire::mask(f.as_object().unwrap()));
        assert!(valid_signal_request(&path,&serde_json::to_vec(&json!({"fields":f})).unwrap()));
        let mut b=f;b["activity_json"]=ha_wire::string_field("[]");
        assert!(!valid_signal_request(&path,&serde_json::to_vec(&json!({"fields":b})).unwrap()));
    }

    use super::*;
    use crate::firestore_session::{Request,Response};
    use std::collections::VecDeque;
    fn ts(s:&str)->i64{ha_wire::utc_ms(s).unwrap()}
    fn read(k:&str,d:&str,b:i64,u:i64)->RoleRead{
        RoleRead{exists:true,revision:"2026-12-06T16:00:00Z".into(),snapshot:Some(Snapshot{
            primary:"legacy".into(),generation:"g".into(),schedule_key:k.into(),schedule_decision:d.into(),
            decision_boundary_ms:b,relay_override_until_ms:u,..Snapshot::default()})}
    }
    #[test]fn vietnam_key_and_first_writer(){
        let before=ts("2026-12-06T21:59:59Z");let after=ts("2026-12-06T22:00:00Z");
        assert_eq!(key(before).as_deref(),Some("20261206"));assert_eq!(key(after).as_deref(),Some("20261207"));
        assert_eq!(key(ts("2028-02-29T10:00:00Z")).as_deref(),Some("20280229"));
        let r=read("20261206","CONTINUE",before-1000,after+1000);
        assert!(allowed(r.snapshot.as_ref(),before));assert!(!allowed(r.snapshot.as_ref(),after));
        let now=ts("2026-12-06T14:50:00Z");let b=ts("2026-12-06T15:15:00Z");
        assert_eq!(plan(&read("","",0,0),Action::Prompt{extend:true,boundary:b},now,true).unwrap(),
            Plan::Write(State::new("20261206","CONTINUE",b,ts("2026-12-06T17:00:00Z"))));
        assert!(matches!(plan(&read("20261206","STOP",b,b),Action::Prompt{extend:true,boundary:b},now,true).unwrap(),Plan::Existing{accepted:false,..}));
    }
    #[test]fn early_start_cutoff_cancel(){
        let early=ts("2026-12-06T22:10:00Z");let r=read("","",0,0);
        assert!(plan(&r,Action::EarlyStart,early,false).is_err());
        assert_eq!(plan(&r,Action::EarlyStart,early,true).unwrap(),Plan::Write(State::new("20261207","EARLY_START",0,ts("2026-12-06T22:45:00Z"))));
        let now=ts("2026-12-06T21:30:00Z");let cutoff=ts("2026-12-06T22:00:00Z");
        let r=read("20261206","MANUAL_ADJUST",now-1000,now+1000);
        assert_eq!(plan(&r,Action::Extend,now,false).unwrap(),Plan::Write(State::new("20261206","MANUAL_ADJUST",now,cutoff)));
        assert_eq!(plan(&r,Action::Cancel,now,false).unwrap(),Plan::Write(State::new("20261206","CANCEL_OVERTIME",now,now)));
    }
    struct Wire{replies:VecDeque<Response>,calls:Vec<(String,Value)>}
    impl Transport for Wire{
        fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
            self.calls.push((r.url.into(),r.body.map(|b|serde_json::from_slice(b).unwrap()).unwrap_or(Value::Null)));
            self.replies.pop_front().ok_or(Error::Transport)
        }
    }
    fn roles(u:i64)->Response{Response{status:200,body:serde_json::to_vec(&json!({"updateTime":"2026-12-06T16:00:00Z","fields":{
        "primary_agent_instance_id":ha_wire::string_field("legacy"),"generation":ha_wire::string_field("g"),
        "schedule_key":ha_wire::string_field("20261206"),"schedule_decision":ha_wire::string_field("MANUAL_ADJUST"),
        "relay_override_until_ms":ha_wire::int_field(u)}})).unwrap()}}
    fn status(s:u16)->Response{Response{status:s,body:vec![]}}
    #[test]fn signal_cas_conflict_preserves_unrelated_fields(){
        let now=ts("2026-12-07T16:00:00Z");
        let read=|v:i64|Response{status:200,body:serde_json::to_vec(&json!({"updateTime":"2026-12-07T16:00:00Z","fields":{
            "schema_version":ha_wire::int_field(4),"version":ha_wire::int_field(v),"activity_json":ha_wire::string_field("[]"),
            "coordination_signal":ha_wire::string_field("old")}})).unwrap()};
        let out=Outcome{state:State::new("20261207","MANUAL_ADJUST",now,now+HOUR),accepted:true,changed:true,projection_due:true};
        let mut w=Wire{replies:[read(now),status(412),read(now+100),status(200)].into(),calls:vec![]};
        let s=Session{id_token:"synthetic",firebase_uid:"uid",app_user_id:"user",role:"ADMIN",base_role:"ADMIN"};
        assert_eq!(signal(&mut w,&s,&out,Action::Extend,||now),Ok(true));
        assert_eq!(w.calls.len(),4);
        assert_eq!(w.calls[3].1["fields"]["version"]["integerValue"],(now+101).to_string());
        assert!(w.calls[3].1["fields"].get("activity_json").is_none());
        assert!(w.calls[3].0.contains("currentDocument.updateTime="));
    }
    #[test]fn cas_retry_recomputes_and_projection_separate(){
        let now=ts("2026-12-06T16:00:00Z");
        let mut w=Wire{replies:[roles(now+HOUR),status(412),roles(now+2*HOUR),status(200),status(503)].into(),calls:vec![]};
        let s=Session{id_token:"synthetic",firebase_uid:"uid",app_user_id:"user",role:"ADMIN",base_role:"ADMIN"};
        let out=execute(&mut w,&s,"rust",Action::Extend,now,false,||now).unwrap();
        assert_eq!(out.state.until,now+3*HOUR);assert!(out.changed&&out.projection_due);
        assert_eq!(w.calls.len(),4);
        assert_eq!(w.calls[1].1["fields"]["relay_override_until_ms"]["integerValue"],(now+2*HOUR).to_string());
        assert!(w.calls[3].1["fields"].get("primary_agent_instance_id").is_none());
        assert!(w.calls[3].0.contains("currentDocument.updateTime="));
        assert_eq!(project(&mut w,&s,"rust",&out,now),Err(Error::Http(503)));
        assert_eq!(w.calls.len(),5);
        let path=w.calls[4].0.strip_prefix(BASE).unwrap();let body=serde_json::to_vec(&w.calls[4].1).unwrap();
        assert!(valid_projection_request(path,&body));assert!(!valid_projection_request(ROLES,&body));
    }
}
