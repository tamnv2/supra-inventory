//! D173-E185/E196/E202: server-authorized Web and Agent control.
//! Firestore hints never authorize destructive actions.
use serde_json::Value;
use std::collections::{HashMap,VecDeque};
use crate::auth::{self,AuthenticatedSession};
fn identity(s:&str,min:usize,max:usize)->bool{(min..=max).contains(&s.len())&&s.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'_'|b':'|b'-'))}
pub fn command_id(s:&str)->bool{s.len()==36&&s.bytes().enumerate().all(|(i,b)|if matches!(i,8|13|18|23){b==b'-'}else{b.is_ascii_digit()||matches!(b,b'a'..=b'f')})}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Action{Logout,Exit}
impl Action{pub fn wire(self)->&'static str{match self{Self::Logout=>"LOGOUT_USER",Self::Exit=>"EXIT_AGENT"}}fn parse(s:&str)->Option<Self>{match s{"LOGOUT_USER"=>Some(Self::Logout),"EXIT_AGENT"=>Some(Self::Exit),_=>None}}}
#[derive(Clone,Debug,PartialEq,Eq)]
pub enum Target{Web{user:String,generation:i64},Agent{instance:String,login:String}}
impl Target{
    pub fn web(user:&str,generation:i64)->Option<Self>{(identity(user,1,128)&&(1..=9_007_199_254_740_991).contains(&generation)).then(||Self::Web{user:user.into(),generation})}
    pub fn agent(instance:&str,login:&str)->Option<Self>{let login=auth::privileged_login(login)?;identity(instance,8,160).then(||Self::Agent{instance:instance.into(),login})}
    pub fn valid(&self)->bool{match self{Self::Web{user,generation}=>Self::web(user,*generation).as_ref()==Some(self),Self::Agent{instance,login}=>Self::agent(instance,login).as_ref()==Some(self)}}
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Hint{pub id:String,pub target:String,pub action:Action,pub expires:i64}
fn hints(raw:&str,instance:&str,now:i64)->Option<Vec<Hint>>{
    let rows:Vec<Value>=serde_json::from_str(raw).ok()?;if rows.len()>20{return None;}
    let mut out=vec![];
    for v in rows{
        let g=|k|v.get(k).and_then(Value::as_str).unwrap_or("");
        let (id,target)=(g("command_id"),g("target_agent_id"));
        let expires=v.get("expires_at_ms").and_then(|x|x.as_i64().or_else(||x.as_str()?.parse().ok())).unwrap_or(0);
        let Some(action)=Action::parse(g("action"))else{continue;};
        if command_id(id)&&target==instance&&identity(target,8,160)&&expires>now&&expires<=now.saturating_add(150_000){
            out.push(Hint{id:id.into(),target:target.into(),action,expires});
        }
    }Some(out)
}
#[derive(Default)]
pub struct Inbox{seen:HashMap<String,(i64,u8)>,pending:VecDeque<Hint>}
impl Inbox{
    pub fn observe(&mut self,raw:&str,instance:&str,now:i64){
        self.seen.retain(|_,(expires,_)|*expires>now);self.pending.retain(|h|h.expires>now);
        let Some(rows)=hints(raw,instance,now)else{return;};
        for h in rows{
            if self.pending.len()>=20||self.seen.len()>=128{break;}
            match self.seen.get(&h.id).copied(){
                None=>{self.seen.insert(h.id.clone(),(h.expires,1));self.pending.push_back(h);},
                Some((expires,2)) if expires==h.expires=>{self.seen.insert(h.id.clone(),(expires,3));self.pending.push_back(h);},
                _=>{}
            }
        }
    }
    pub fn next(&mut self,now:i64)->Option<Hint>{while let Some(h)=self.pending.pop_front(){if h.expires>now{return Some(h);}}None}
    pub fn transient(&mut self,h:&Hint){if let Some((_,n))=self.seen.get_mut(&h.id){if *n==1{*n=2;}}}
}
/// A non-cloneable permit can only be constructed from an exact server receipt.
pub struct Permit{action:Action,instance:String,uid:String,user:String,login:String,expires:i64}
impl Permit{
    pub(crate) fn from_receipt(v:&Value,h:&Hint,s:&AuthenticatedSession,instance:&str,now:i64)->Option<Self>{
        if h.target!=instance||h.expires<=now||!command_id(&h.id)||v.get("status")?.as_str()?!="authorized"||v.get("command_id")?.as_str()?!=h.id||
            v.get("action")?.as_str()?!=h.action.wire(){return None;}
        Some(Self{action:h.action,instance:instance.into(),uid:s.firebase_uid.clone(),user:s.app_user_id.clone(),login:s.login_name.clone(),expires:h.expires})
    }
    pub fn action(&self)->Action{self.action}
    pub fn valid_for(&self,s:&AuthenticatedSession,instance:&str,now:i64)->bool{self.instance==instance&&self.uid==s.firebase_uid&&self.user==s.app_user_id&&self.login==s.login_name&&self.expires>now}
}
pub fn issue_receipt(v:&Value,target:&Target)->bool{
    match target{
        Target::Web{user,generation}=>v.get("status").and_then(Value::as_str)==Some("web_session_revoked")&&v.get("user_id").and_then(Value::as_str)==Some(user.as_str())&&v.get("session_generation").and_then(Value::as_i64)==Some(*generation),
        Target::Agent{..}=>v.get("status").and_then(Value::as_str)==Some("dispatched")&&v.get("command_id").and_then(Value::as_str).is_some_and(command_id),
    }
}
#[cfg(test)]mod tests{
    use super::*;use serde_json::json;
    #[test]fn hints_are_exact_bounded_and_retry_only_on_next_hint(){
        let id="01234567-0123-0123-0123-0123456789ab";
        let raw=json!([{"command_id":id,"target_agent_id":"rust-fixture","action":"EXIT_AGENT","expires_at_ms":90000}]).to_string();
        let mut q=Inbox::default();q.observe(&raw,"other-agent",1);assert!(q.next(1).is_none());
        q.observe(&raw,"rust-fixture",1);let h=q.next(1).unwrap();q.observe(&raw,"rust-fixture",1);assert!(q.next(1).is_none());
        q.transient(&h);assert!(q.next(1).is_none());q.observe(&raw,"rust-fixture",1);assert_eq!(q.next(1),Some(h.clone()));
        q.transient(&h);q.observe(&raw,"rust-fixture",1);assert!(q.next(1).is_none());
        let v=json!({"status":"dispatched","command_id":id});let t=Target::agent("other-agent","admin").unwrap();assert!(issue_receipt(&v,&t));
        assert!(Target::agent("other-agent","ordinary").is_none());
        let w=Target::web("web-fixture",4).unwrap();assert!(!issue_receipt(&json!({"status":"web_session_revoked","user_id":"web-fixture","session_generation":5}),&w));
    }
}
