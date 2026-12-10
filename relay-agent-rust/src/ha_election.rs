//! v195 FirestoreAgentLeaderCoordinator.RefreshRole and
//! PromoteStandbyForTakeover. All generation mutations use the existing roles
//! document and updateTime CAS. This candidate is not yet started by the UI:
//! session, schedule, WMS, presence and VPS integration must all be complete.
use crate::{firestore_session::{Transport,Error},ha_wire::{self,Role,RoleRead,Snapshot,LeaseRead},
    session_gate::Session};

#[derive(Clone,Copy,Debug)]
pub struct Inputs{
    pub now_ms:i64,pub allowed:bool,pub wms_ready:bool,
    pub urgent_wms_failure:bool,pub safe_handoff:bool,
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Presence{pub instance:String,pub heartbeat_ms:i64,pub wms_ready:bool}
impl Presence{
    fn ready(&self,now:i64)->bool{
        self.wms_ready&&!self.instance.trim().is_empty()&&self.heartbeat_ms>0&&
            (-60_000..=ha_wire::PRESENCE_FRESH_MS).contains(&now.saturating_sub(self.heartbeat_ms))
    }
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Applied{
    pub role:Role,pub snapshot:Option<Snapshot>,pub reason:&'static str,
    pub renew_lease:bool,pub recovery_authorized:bool,
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub enum Plan{
    Observe(Applied),
    NeedPresence,
    Cas{applied:Applied,wms_handoff:bool},
}
#[derive(Default)]
pub struct Election{
    suspect_generation:String,suspect_since:Option<i64>,last_sample:Option<i64>,samples:u32,
    previous:Option<Applied>,
}
fn valid(read:&RoleRead,instance:&str)->Result<(),Error>{
    if instance.trim().is_empty()||read.exists&&read.revision.trim().is_empty()||
        read.exists&&read.snapshot.is_none(){return Err(Error::InvalidDocument);}
    if let Some(s)=&read.snapshot{
        let ids=[s.primary.as_str(),s.standby.as_str(),s.next_b.as_str()];
        if ids.iter().any(|id|!id.is_empty())&&s.generation.trim().is_empty(){return Err(Error::InvalidDocument);}
        for (i,id) in ids.iter().enumerate(){
            if !id.is_empty()&&ids[..i].contains(id){return Err(Error::InvalidDocument);}
        }
    }
    Ok(())
}
fn make(s:Option<Snapshot>,role:Role,reason:&'static str,renew:bool,recovery:bool)->Applied{
    Applied{role,snapshot:s,reason,renew_lease:renew,recovery_authorized:recovery}
}
fn observed(read:&RoleRead,role:Role,reason:&'static str)->Plan{
    Plan::Observe(make(read.snapshot.clone(),role,reason,false,false))
}
fn next_roles(read:&RoleRead,primary:String,standby:String,next_b:String,
    generation:String,now:i64,wms_handoff:bool)->Result<Snapshot,Error>{
    if generation.trim().is_empty(){return Err(Error::InvalidDocument);}
    let mut s=read.snapshot.clone().unwrap_or_default();
    let new_generation=s.generation!=generation;
    s.primary=primary;s.standby=standby;s.next_b=next_b;s.generation=generation;s.updated_at_ms=now;
    if new_generation{s.manual_holder.clear();s.wms_handoff_generation.clear();}
    if wms_handoff{s.wms_handoff_generation=s.generation.clone();}
    Ok(s)
}
fn new_generation(read:&RoleRead,new:impl FnOnce()->String)->Result<String,Error>{
    let g=new();
    if g.trim().is_empty()||read.snapshot.as_ref().is_some_and(|s|s.generation==g){Err(Error::InvalidDocument)}
    else{Ok(g)}
}
fn ready_replacement(s:&Snapshot,instance:&str,now:i64,people:&[Presence])->Option<String>{
    [&s.standby,&s.next_b].into_iter().map(String::as_str)
        .chain(people.iter().map(|p|p.instance.as_str()))
        .find(|id|!id.is_empty()&&*id!=instance&&people.iter().any(|p|p.instance==*id&&p.ready(now)))
        .map(str::to_owned)
}
impl Election{
    fn clear_suspect(&mut self){self.suspect_generation.clear();self.suspect_since=None;self.last_sample=None;self.samples=0;}
    fn suspect_ready(&mut self,generation:&str,now:i64,urgent:bool)->bool{
        if self.suspect_generation!=generation||self.suspect_since.is_some_and(|t|now<t){
            self.clear_suspect();self.suspect_generation=generation.into();
        }
        let since=*self.suspect_since.get_or_insert(now);
        if self.last_sample!=Some(now){self.last_sample=Some(now);self.samples=self.samples.saturating_add(1);}
        urgent||(self.samples>=2&&now.saturating_sub(since)>=15_000)
    }
    pub(crate) fn verified_wms_handoff(&self,read:&RoleRead,instance:&str,now:i64)->bool{
        let Some(s)=&read.snapshot else{return false;};
        self.previous.as_ref().is_some_and(|prev|
            prev.role==Role::NextA&&prev.snapshot.as_ref().is_some_and(|p|p.standby==instance))&&
            s.primary==instance&&!s.generation.is_empty()&&s.wms_handoff_generation==s.generation&&
            ha_wire::utc_ms(&read.revision).is_some_and(|ts|(0..=30_000).contains(&now.saturating_sub(ts)))
    }
    /// No provider I/O; fresh presence is supplied only when actually needed.
    pub fn plan(&mut self,read:&RoleRead,instance:&str,input:Inputs,presence:Option<&[Presence]>,
        mut generation:impl FnMut()->String)->Result<Plan,Error>{
        valid(read,instance)?;
        let s=read.snapshot.as_ref();
        let role=ha_wire::role_from_snapshot(s,instance);
        if role!=Role::Primary||!input.allowed||input.wms_ready{self.clear_suspect();}
        let cas=|next:Snapshot,role:Role,reason,renew,wms_handoff|{
            Plan::Cas{applied:make(Some(next),role,reason,renew,false),wms_handoff}
        };
        if !input.allowed{
            if role==Role::Primary{
                let next=next_roles(read,String::new(),String::new(),String::new(),
                    new_generation(read,&mut generation)?,input.now_ms,false)?;
                return Ok(cas(next,Role::DeepHibernate,"RELAY_SCHEDULE_SLEEP",false,false));
            }
            return Ok(observed(read,Role::DeepHibernate,"RELAY_SCHEDULE_SLEEP"));
        }
        let Some(s)=s else{
            let next=next_roles(read,instance.into(),String::new(),String::new(),
                new_generation(read,&mut generation)?,input.now_ms,false)?;
            return Ok(cas(next,Role::Primary,if input.wms_ready{"ACTIVE_FIRST"}else{"DEGRADED_RECEIVER_FIRST"},true,false));
        };
        match role{
            Role::Primary=>{
                if input.wms_ready{
                    if self.verified_wms_handoff(read,instance,input.now_ms){
                        return Ok(Plan::Observe(make(read.snapshot.clone(),Role::Primary,"WMS_HANDOFF_RECEIVED",true,true)));
                    }
                    // Owner/VPS safe-return evaluation is separate from the
                    // ordinary role transition; do not infer consent here.
                    return Ok(observed(read,Role::Primary,"ACTIVE"));
                }
                if !self.suspect_ready(&s.generation,input.now_ms,input.urgent_wms_failure){
                    return Ok(observed(read,Role::Primary,"PRIMARY_WMS_SUSPECT"));
                }
                let Some(people)=presence else{return Ok(Plan::NeedPresence);};
                let Some(target)=ready_replacement(s,instance,input.now_ms,people)else{
                    return Ok(observed(read,Role::Primary,"PRIMARY_DEGRADED_RECEIVER"));
                };
                if !input.safe_handoff{return Ok(observed(read,Role::Primary,"PRIMARY_WMS_HANDOFF_WAIT_INFLIGHT"));}
                let standby=if target==s.standby{s.next_b.clone()}else{s.standby.clone()};
                let next=next_roles(read,target,standby,String::new(),new_generation(read,&mut generation)?,input.now_ms,true)?;
                return Ok(cas(next,Role::DeepHibernate,"PRIMARY_WMS_NOT_READY",false,true));
            },
            Role::NextA=>{
                if input.wms_ready{return Ok(observed(read,role,"NEXT_A"));}
                let next=next_roles(read,s.primary.clone(),s.next_b.clone(),String::new(),
                    s.generation.clone(),input.now_ms,false)?;
                return Ok(cas(next,Role::DeepHibernate,"NEXT_A_WMS_NOT_READY",false,false));
            },
            Role::NextB=>{
                if input.wms_ready{return Ok(observed(read,role,"NEXT_B"));}
                let next=next_roles(read,s.primary.clone(),s.standby.clone(),String::new(),
                    s.generation.clone(),input.now_ms,false)?;
                return Ok(cas(next,Role::DeepHibernate,"NEXT_B_WMS_NOT_READY",false,false));
            },
            Role::DeepHibernate=>{},
        }
        if s.primary.is_empty(){
            let next=next_roles(read,instance.into(),s.standby.clone(),s.next_b.clone(),
                new_generation(read,&mut generation)?,input.now_ms,false)?;
            Ok(cas(next,Role::Primary,if input.wms_ready{"ACTIVE_VACANT"}else{"DEGRADED_RECEIVER_VACANT"},true,false))
        }else if s.standby.is_empty()&&input.wms_ready{
            let next=next_roles(read,s.primary.clone(),instance.into(),s.next_b.clone(),s.generation.clone(),input.now_ms,false)?;
            Ok(cas(next,Role::NextA,"STANDBY_SELECTED",false,false))
        }else if s.next_b.is_empty()&&input.wms_ready{
            let next=next_roles(read,s.primary.clone(),s.standby.clone(),instance.into(),s.generation.clone(),input.now_ms,false)?;
            Ok(cas(next,Role::NextB,"NEXT_B_SELECTED",false,false))
        }else{Ok(observed(read,Role::DeepHibernate,"DEEP_HIBERNATE"))}
    }
    pub fn previous(&self)->Option<&Applied>{self.previous.as_ref()}
    pub(crate) fn accept(&mut self,applied:Applied){self.previous=Some(applied);}
    /// Read and recompute on every CAS conflict, at most four attempts.
    /// inspect applies the actual shared schedule and checks live WMS state.
    /// query_presence is called only on the legacy WMS handoff branch.
    pub fn refresh<T:Transport>(&mut self,t:&mut T,session:&Session<'_>,instance:&str,
        mut inspect:impl FnMut(&RoleRead)->Result<Inputs,Error>,
        mut query_presence:impl FnMut(&mut T,&Session<'_>,i64)->Result<Vec<Presence>,Error>,
        mut generation:impl FnMut()->String)->Result<Applied,Error>{
        for _ in 0..4{
            let read=ha_wire::read_roles(t,session)?;
            let input=inspect(&read)?;
            let mut plan=self.plan(&read,instance,input,None,&mut generation)?;
            if plan==Plan::NeedPresence{
                let people=query_presence(t,session,input.now_ms)?;
                // Re-evaluate local safe-handoff admission after the query.
                let after=inspect(&read)?;
                plan=self.plan(&read,instance,after,Some(&people),&mut generation)?;
            }
            let result=match plan{
                Plan::Observe(applied)=>applied,
                Plan::NeedPresence=>return Err(Error::InvalidDocument),
                Plan::Cas{applied,wms_handoff}=>{
                    if !ha_wire::write_roles(t,session,applied.snapshot.as_ref().ok_or(Error::InvalidDocument)?,&read,false,wms_handoff)?{
                        continue;
                    }
                    applied
                }
            };
            self.previous=Some(result.clone());
            return Ok(result);
        }
        Err(Error::InvalidRevision)
    }
}
/// Only a designated ready NEXT_A with an expired, common-channel lease for
/// the matching generation can try a takeover. No action based on missing
/// lease, legacy heartbeat, cached UI state or mere network failure.
pub fn takeover_plan(read:&RoleRead,instance:&str,expected_generation:&str,
    local_role:Role,input:Inputs,lease:&LeaseRead,wms_probe_pass:bool,
    generation:impl FnOnce()->String)->Result<Option<Applied>,Error>{
    valid(read,instance)?;
    let Some(s)=&read.snapshot else{return Ok(None);};
    if local_role!=Role::NextA||!input.allowed||!input.wms_ready||!wms_probe_pass||
        s.standby!=instance||s.generation!=expected_generation||!lease.common_protocol||
        lease.primary!=s.primary||lease.generation!=s.generation||s.primary.is_empty()||
        lease.updated_at_ms<=0||input.now_ms.saturating_sub(lease.updated_at_ms)<ha_wire::FAILOVER_MS{return Ok(None);}
    let next=next_roles(read,instance.into(),s.next_b.clone(),String::new(),
        new_generation(read,generation)?,input.now_ms,false)?;
    Ok(Some(make(Some(next),Role::Primary,"ACTIVE_FAILOVER_LEASE",true,true)))
}

/// v195 TrySelectReplacementStandby, reusing the caller's existing fresh fleet read.
/// Keep an already assigned NEXT_B rather than duplicating it into NEXT_A.
pub(crate) fn replacement_plan(read:&RoleRead,instance:&str,generation:&str,excluded:&str,
    now:i64,people:&[Presence])->Result<Option<Snapshot>,Error>{
    valid(read,instance)?;
    let Some(s)=read.snapshot.as_ref()else{return Ok(None);};
    if s.primary!=instance||s.generation!=generation||generation.is_empty(){return Ok(None);}
    let mut candidates=people.iter().filter(|p|p.ready(now)&&p.instance!=instance&&p.instance!=excluded)
        .map(|p|p.instance.as_str()).collect::<Vec<_>>();
    candidates.sort_unstable();candidates.dedup();
    let mut next=s.clone();
    for id in candidates{
        if id==next.standby||id==next.next_b{continue;}
        if next.standby.is_empty(){next.standby=id.into();}
        else if next.next_b.is_empty(){next.next_b=id.into();break;}
        else{break;}
    }
    if next.standby==s.standby&&next.next_b==s.next_b{return Ok(None);}
    next.updated_at_ms=now;
    Ok(Some(next))
}

/// v195 ReleaseRole, with bounded CAS retry on conflict. Preserve the
/// current PRIMARY when releasing a standby; never overwrite foreign roles.
pub fn release_role(t:&mut impl Transport,session:&Session<'_>,instance:&str,now:i64,
    mut generation:impl FnMut()->String)->Result<(),Error>{
    for _ in 0..4{
        let read=ha_wire::read_roles(t,session)?;
        valid(&read,instance)?;
        let Some(s)=read.snapshot.as_ref()else{return Ok(());};
        let (primary,standby,next_b,g)=match ha_wire::role_from_snapshot(Some(s),instance){
            Role::Primary=>(s.standby.clone(),s.next_b.clone(),String::new(),new_generation(&read,&mut generation)?),
            Role::NextA=>(s.primary.clone(),s.next_b.clone(),String::new(),s.generation.clone()),
            Role::NextB=>(s.primary.clone(),s.standby.clone(),String::new(),s.generation.clone()),
            Role::DeepHibernate=>return Ok(()),
        };
        let next=next_roles(&read,primary,standby,next_b,g,now,false)?;
        if ha_wire::write_roles(t,session,&next,&read,false,false)?{return Ok(());}
    }
    Err(Error::InvalidRevision)
}

#[cfg(test)]
mod tests{
    use super::*;
    use crate::firestore_session::{Request,Response};
    use serde_json::json;
    fn read()->RoleRead{RoleRead{exists:true,revision:"2026-12-06T00:00:00Z".into(),
        snapshot:Some(Snapshot{primary:"p".into(),standby:"a".into(),next_b:"b".into(),generation:"g".into(),
            manual_holder:"p".into(),..Snapshot::default()})}}
    fn input(now:i64)->Inputs{Inputs{now_ms:now,allowed:true,wms_ready:true,urgent_wms_failure:false,safe_handoff:true}}
    fn gen()->String{"new".into()}
    fn assigned(plan:Plan)->(Applied,bool){match plan{Plan::Cas{applied,wms_handoff}=>(applied,wms_handoff),_=>panic!("CAS required")}}
    #[test]fn vacant_primary_retained_even_if_browser_not_ready(){
        let mut e=Election::default();let mut i=input(1000);i.wms_ready=false;
        let(a,w)=assigned(e.plan(&RoleRead::default(),"p",i,None,gen).unwrap());
        assert_eq!(a.role,Role::Primary);assert!(a.renew_lease);assert!(!w);
        assert_eq!(a.reason,"DEGRADED_RECEIVER_FIRST");
    }
    #[test]fn no_primary_or_standby_claim_outside_shared_schedule(){
        let mut e=Election::default();let mut i=input(1000);i.allowed=false;
        assert!(matches!(e.plan(&RoleRead::default(),"x",i,None,gen).unwrap(),Plan::Observe(Applied{role:Role::DeepHibernate,..})));
        let(a,_)=assigned(e.plan(&read(),"p",i,None,gen).unwrap());
        let s=a.snapshot.unwrap();assert!(s.primary.is_empty()&&s.standby.is_empty()&&s.next_b.is_empty());
    }
    #[test]fn standby_and_next_b_use_same_generation_and_never_unready(){
        let mut e=Election::default();let mut r=read();r.snapshot.as_mut().unwrap().standby.clear();
        let(a,_)=assigned(e.plan(&r,"x",input(1000),None,gen).unwrap());
        assert_eq!(a.role,Role::NextA);assert_eq!(a.snapshot.unwrap().generation,"g");
        let mut i=input(1000);i.wms_ready=false;
        assert!(matches!(e.plan(&r,"x",i,None,gen).unwrap(),Plan::Observe(Applied{role:Role::DeepHibernate,..})));
        let(a,_)=assigned(e.plan(&read(),"a",i,None,gen).unwrap());
        assert_eq!(a.snapshot.unwrap().standby,"b");
    }
    #[test]fn transient_wms_failure_retains_primary_then_requires_fresh_ready_presence(){
        let mut e=Election::default();let mut i=input(1000);i.wms_ready=false;
        assert!(matches!(e.plan(&read(),"p",i,None,gen).unwrap(),Plan::Observe(Applied{reason:"PRIMARY_WMS_SUSPECT",..})));
        i.now_ms=15_999;
        assert!(matches!(e.plan(&read(),"p",i,None,gen).unwrap(),Plan::Observe(Applied{reason:"PRIMARY_WMS_SUSPECT",..})));
        i.now_ms=16_000;
        assert_eq!(e.plan(&read(),"p",i,None,gen).unwrap(),Plan::NeedPresence);
        assert!(matches!(e.plan(&read(),"p",i,Some(&[]),gen).unwrap(),Plan::Observe(Applied{reason:"PRIMARY_DEGRADED_RECEIVER",..})));
        let people=[Presence{instance:"b".into(),heartbeat_ms:15000,wms_ready:true},Presence{instance:"a".into(),heartbeat_ms:15000,wms_ready:true}];
        let(a,w)=assigned(e.plan(&read(),"p",i,Some(&people),gen).unwrap());
        assert!(w);let s=a.snapshot.unwrap();assert_eq!(s.primary,"a");assert_eq!(s.standby,"b");
        assert_eq!(s.wms_handoff_generation,"new");assert!(s.manual_holder.is_empty());
    }
    #[test]fn hard_wms_failure_still_waits_for_inflight_work(){
        let mut e=Election::default();let mut i=input(1000);i.wms_ready=false;i.urgent_wms_failure=true;i.safe_handoff=false;
        let people=[Presence{instance:"a".into(),heartbeat_ms:1000,wms_ready:true}];
        assert!(matches!(e.plan(&read(),"p",i,Some(&people),gen).unwrap(),Plan::Observe(Applied{reason:"PRIMARY_WMS_HANDOFF_WAIT_INFLIGHT",..})));
        i.safe_handoff=true;assert!(matches!(e.plan(&read(),"p",i,Some(&people),gen).unwrap(),Plan::Cas{wms_handoff:true,..}));
    }
    #[test]fn takeover_requires_matching_expired_common_lease_and_wms_probe(){
        let mut l=LeaseRead{updated_at_ms:1000,common_protocol:true,primary:"p".into(),generation:"g".into(),
            schedule_key:String::new(),schedule_decision:String::new(),boundary_ms:0,override_until_ms:0};
        let r=read();
        assert!(takeover_plan(&r,"a","g",Role::NextA,input(15999),&l,true,gen).unwrap().is_none());
        assert!(takeover_plan(&r,"a","g",Role::NextA,input(16000),&l,false,gen).unwrap().is_none());
        assert!(takeover_plan(&r,"b","g",Role::NextB,input(16000),&l,true,gen).unwrap().is_none());
        let a=takeover_plan(&r,"a","g",Role::NextA,input(16000),&l,true,gen).unwrap().unwrap();
        assert!(a.recovery_authorized&&a.renew_lease);assert_eq!(a.snapshot.unwrap().primary,"a");
        l.generation="old".into();
        assert!(takeover_plan(&r,"a","g",Role::NextA,input(16000),&l,true,gen).unwrap().is_none());
    }
    struct Wire{calls:Vec<&'static str>,reads:usize}
    impl Transport for Wire{
        fn send(&mut self,r:Request<'_>)->Result<Response,Error>{
            self.calls.push(r.method);
            if r.method=="PATCH"{
                assert!(r.url.contains("currentDocument.exists=false"));return Ok(Response{status:409,body:vec![]});
            }
            self.reads+=1;
            if self.reads==1{return Ok(Response{status:404,body:vec![]});}
            let value=json!({"updateTime":"2026-12-06T00:00:00Z","fields":{
                "primary_agent_instance_id":{"stringValue":"other"},
                "standby_agent_instance_id":{"stringValue":"other-a"},
                "next_b_agent_instance_id":{"stringValue":"other-b"},"generation":{"stringValue":"g"}}});
            Ok(Response{status:200,body:serde_json::to_vec(&value).unwrap()})
        }
    }
    #[test]fn cas_loser_rereads_and_never_publishes_primary(){
        let mut wire=Wire{calls:vec![],reads:0};let mut e=Election::default();
        let session=Session{firebase_uid:"u",app_user_id:"u",role:"ADMIN",base_role:"ADMIN",id_token:"synthetic"};
        let a=e.refresh(&mut wire,&session,"x",|_|Ok(input(1000)),|_,_,_|panic!("no presence query"),gen).unwrap();
        assert_eq!(a.role,Role::DeepHibernate);assert_eq!(wire.calls,["GET","PATCH","GET"]);
        assert_eq!(e.previous().unwrap().role,Role::DeepHibernate);
    }
    #[test]fn replacement_preserves_generation_excludes_old_primary_and_fills_in_order(){
        let mut r=read();let s=r.snapshot.as_mut().unwrap();s.standby.clear();s.next_b="b".into();
        let person=|id:&str,at:i64,ready:bool|Presence{instance:id.into(),heartbeat_ms:at,wms_ready:ready};
        let people=[person("z",1000,true),person("a",1000,true),person("a",1000,true),
            person("b",1000,true),person("old",1000,true),person("0",1000,false),person("p",1000,true)];
        let n=replacement_plan(&r,"p","g","old",1000,&people).unwrap().unwrap();
        assert_eq!((n.primary.as_str(),n.standby.as_str(),n.next_b.as_str(),n.generation.as_str()),("p","a","b","g"));
        assert_eq!(n.manual_holder,"p");
        assert!(replacement_plan(&r,"p","wrong","old",1000,&people).unwrap().is_none());
        assert!(replacement_plan(&r,"old","g","p",1000,&people).unwrap().is_none());
        let s=r.snapshot.as_mut().unwrap();s.next_b.clear();
        let n=replacement_plan(&r,"p","g","old",1000,&people).unwrap().unwrap();
        assert_eq!((n.standby.as_str(),n.next_b.as_str()),("a","b"));
    }
    #[test]fn missing_revision_and_duplicate_roles_fail_closed(){
        let mut e=Election::default();let mut r=read();r.revision.clear();
        assert!(e.plan(&r,"p",input(1000),None,gen).is_err());
        let mut r=read();r.snapshot.as_mut().unwrap().next_b="a".into();
        assert!(e.plan(&r,"p",input(1000),None,gen).is_err());
    }
}
