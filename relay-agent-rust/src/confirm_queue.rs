//! Serialized D160 queue owner, listener/REST arbitration and conditional ACK.
//! Provider I/O is explicit; no polling thread or live startup in this module.
use crate::{auth::AuthenticatedSession,firestore_session::{Transport,Error},
    confirm_wire::{self,Pending,Outcome,Ack,AckContext,Kind,Cycle,MAX_BATCH},
    confirm_pipeline::{self,Job,Rate,Web,Readiness}};
use std::collections::HashMap;
#[derive(Clone,PartialEq,Eq)]
pub struct Owner{pub firebase_uid:String,pub app_user:String,pub generation:String,pub instance:String}
impl Owner{
    pub fn valid_for(&self,s:&AuthenticatedSession,c:&AckContext<'_>)->bool{
        !self.generation.is_empty()&&!self.instance.is_empty()&&self.instance==c.instance&&
            self.firebase_uid==s.firebase_uid&&self.app_user==s.app_user_id
    }
}
pub trait Authority{
    fn owner(&self)->Option<Owner>;
    fn verify_ingress(&mut self)->bool;
    fn verify_mutation(&mut self)->bool;
    fn may_recover(&self,created:i64)->bool;
}
pub struct RestResult{pub owner:Owner,pub docs:Vec<Pending>}
#[derive(Default)]
pub struct Cadence{last_rest:i64,last_owner:Option<Owner>,inflight:Option<Owner>,hot_until:i64}
impl Cadence{
    pub fn interval(&self,now:i64,listener:bool,active_pda:bool,resilience:bool)->i64{
        if listener{if active_pda{10_000}else{30_000}}
        else if now<self.hot_until{1000}else if !active_pda{15_000}else if resilience{2000}else{3000}
    }
    pub fn due(&self,owner:&Owner,now:i64,listener:bool,active_pda:bool,resilience:bool)->bool{
        self.inflight.is_none()&&(self.last_owner.as_ref()!=Some(owner)||self.last_rest==0||
            now<self.last_rest||now.saturating_sub(self.last_rest)>=self.interval(now,listener,active_pda,resilience))
    }
    pub fn begin_rest(&mut self,owner:Owner,now:i64,listener:bool,active_pda:bool,resilience:bool,
        mut reserve:impl FnMut()->bool)->bool{
        if self.inflight.is_some(){return false;}
        // v195 uses an attempt clock; errors must not spin the REST watchdog.
        if self.last_owner.as_ref()!=Some(&owner){
            self.last_rest=0;self.hot_until=0;self.last_owner=Some(owner.clone());
        }
        let mut interval=self.interval(now,listener,active_pda,resilience);
        if self.last_rest>0&&now>=self.last_rest&&now-self.last_rest<interval{return false;}
        if interval==2000&&!reserve(){interval=3000;}
        if self.last_rest>0&&now>=self.last_rest&&now-self.last_rest<interval{return false;}
        self.last_rest=now;self.inflight=Some(owner);true
    }
    /// A result from a different account, generation or instance is dropped.
    pub fn complete(&mut self,owner:&Owner,current:Option<&Owner>,_now:i64,docs:Result<Vec<Pending>,Error>)->Result<Option<RestResult>,Error>{
        if self.inflight.as_ref()!=Some(owner){return Ok(None);}
        self.inflight=None;
        if current!=Some(owner){return Ok(None);}
        let docs=docs?;Ok(Some(RestResult{owner:owner.clone(),docs}))
    }
    pub fn note_processed(&mut self,now:i64,acked:usize,pending:usize){
        if acked>0{self.hot_until=if pending>=2{now.saturating_add(15_000)}else{0};}
    }
}
struct Terminal{owner:Owner,doc:Pending,outcome:Outcome,at:i64,durable:bool}
#[derive(Default)]
pub struct Queue{terminal:HashMap<String,Terminal>,pub cadence:Cadence,contractors:HashMap<(String,String,i64),String>,rejected:Option<(String,confirm_wire::RejectedAck)>}
#[derive(Default,Debug,PartialEq,Eq)]
pub struct Stats{pub accepted:usize,pub pending:usize,pub acked:usize,pub foreign_terminal:usize,pub deferred:usize,pub control_acked:usize,pub ack_auth_failed:bool,
    pub(crate) local_outcomes:Vec<(i64,bool)>}
fn same_request(a:&Pending,b:&Pending)->bool{
    a.work().zip(b.work()).is_some_and(|(x,y)|x.id==y.id&&x.suffix==y.suffix&&x.picker_uid==y.picker_uid&&
        x.picker_user_id==y.picker_user_id&&x.session_generation==y.session_generation&&x.created_ms==y.created_ms&&
        x.client_sent_ms==y.client_sent_ms&&x.recovery_protocol==y.recovery_protocol)
}
impl Queue{
    /// One-cycle read-only metadata, supplied by the already-observed roster.
    /// Exact actor and generation prevent reused user IDs borrowing labels.
    pub(crate) fn set_contractors(&mut self,rows:HashMap<(String,String,i64),String>){self.contractors=rows;}
    /// Listener payload is consumed first; REST is an independent watchdog.
    /// Never replay a WMS action merely because terminal ACK was uncertain.
    /// All mutable provider operations stay on this single authenticated owner.
    pub fn cycle(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,c:&AckContext<'_>,authority:&mut impl Authority,
        rates:&mut impl Rate,web:&mut dyn Web,ready:Readiness,listener:Vec<Pending>,rest:Option<RestResult>,
        mut clock:impl FnMut()->i64,mut token:impl FnMut()->String,mut sleep:impl FnMut(u64),
        mut presence:impl FnMut(&serde_json::Value)->Option<i64>,mut observed:impl FnMut(&confirm_wire::Work),mut durable:impl FnMut(&Pending,&Outcome))->Stats{
        self.rejected=None;
        let mut stats=Stats::default();let now=clock();
        let contractors=std::mem::take(&mut self.contractors);
        self.terminal.retain(|_,x|(0..60_000).contains(&now.saturating_sub(x.at)));
        let Some(owner)=authority.owner().filter(|o|o.valid_for(s,c))else{return stats;};
        let mut cycle=Cycle::default();
        let mut docs=cycle.unique(listener);
        if let Some(rest)=rest.filter(|r|r.owner==owner){docs.extend(cycle.unique(rest.docs));}
        let mut work=Vec::new();
        for d in docs{
            if let Kind::Presence(fields)=&d.kind{
                // Applying a control snapshot is also a state change.
                if authority.owner().as_ref()==Some(&owner)&&authority.verify_ingress(){
                    if let Some(count)=presence(fields){
                        if authority.owner().as_ref()==Some(&owner)&&
                            confirm_wire::ack_presence(t,s,&d,c,count,clock(),||authority.owner().as_ref()==Some(&owner)).unwrap_or(false){
                            stats.control_acked+=1;
                        }
                    }
                }
                continue;
            }
            let Some(w)=d.work()else{continue;};
            // Terminal evidence may be retried within its existing 60s
            // cache even if the fresh mutation window has already closed.
            // Only the same request, actor and generation can use it.
            if let Some(old)=self.terminal.get_mut(d.id()){
                stats.pending+=1;
                if !same_request(&old.doc,&d)||old.owner!=owner||old.durable{continue;}
                if stats.ack_auth_failed{stats.deferred+=1;continue;}
                // Preserve original CAS revision. A conflict is resolved by
                // readback, not a fresh write using a newer revision.
                let mut rejected=None;
                let a=confirm_wire::ack_record(t,s,&old.doc,&old.outcome,c,clock(),
                    ||authority.owner().as_ref()==Some(&owner)&&authority.verify_ingress(),&mut sleep,&mut rejected);
                if let Some(rejected)=rejected{self.rejected=Some((d.id().to_owned(),rejected));}
                match a{
                    Ok(Ack::Durable)=>{old.durable=true;stats.acked+=1;durable(&old.doc,&old.outcome);},
                    Ok(Ack::AlreadyTerminal)=>{old.durable=true;stats.foreign_terminal+=1;},
                    Err(Error::Http(401|403))=>{stats.ack_auth_failed=true;stats.deferred+=1;},
                    _=>stats.deferred+=1,
                }
                continue;
            }
            if !confirm_wire::eligible(w,clock(),authority.may_recover(w.created_ms)){continue;}
            stats.pending+=1;work.push(d);
        }
        for chunk in work.chunks_mut(MAX_BATCH){
            if stats.ack_auth_failed{stats.deferred+=chunk.len();continue;}
            if authority.owner().as_ref()!=Some(&owner)||!authority.verify_ingress(){stats.deferred+=chunk.len();break;}
            let mut accepted=Vec::new();
            for d in chunk{
                let Some(w)=d.work()else{continue;};
                let age=clock().saturating_sub(w.created_ms);
                let recovery=age>=12_000&&w.recovery_protocol==1&&authority.may_recover(w.created_ms);
                if recovery&&!confirm_wire::grant_recovery(t,s,d,c,&owner.generation,clock(),
                    ||authority.owner().as_ref()==Some(&owner)&&authority.verify_ingress()).unwrap_or(false){
                    stats.deferred+=1;continue;
                }
                if let Some(work)=d.work(){stats.accepted+=1;observed(work);}
                accepted.push((d,recovery));
            }
            if accepted.is_empty(){continue;}
            let jobs=accepted.iter().filter_map(|(d,r)|d.work().map(|w|Job{work:w,recovery_authorized:*r})).collect::<Vec<_>>();
            let mut outcomes=confirm_pipeline::process(&jobs,rates,web,ready,&mut clock,&mut token,
                ||authority.owner().as_ref()==Some(&owner)&&authority.verify_mutation());
            drop(jobs);
            // The legacy D160 handler finalizes every accepted work item,
            // independently of the subsequent durable network response.
            let finalized_at=clock();
            for (doc,_) in accepted{
                let success=outcomes.get(doc.id()).is_some_and(|o|matches!(o.result.as_str(),"CONFIRMED"|"ALREADY_CONFIRMED"));
                stats.local_outcomes.push((finalized_at,success));
                let Some(mut out)=outcomes.remove(doc.id())else{stats.deferred+=1;continue;};
                if out.contractor.trim().is_empty(){if let Some(w)=doc.work(){
                    if let Some(name)=contractors.get(&(w.picker_user_id.clone(),w.picker_uid.clone(),w.session_generation)){out.contractor=name.clone();}
                }}
                if !out.should_ack{stats.deferred+=1;continue;}
                let id=doc.id().to_owned();
                // Cache terminal evidence BEFORE trying network ACK. The
                // same request cannot trigger a second WMS action on error.
                let item=Terminal{owner:owner.clone(),doc:doc.clone(),outcome:out,at:clock(),durable:false};
                let old=self.terminal.entry(id).or_insert(item);
                if stats.ack_auth_failed{stats.deferred+=1;continue;}
                let mut rejected=None;
                let result=confirm_wire::ack_record(t,s,&old.doc,&old.outcome,c,clock(),
                    ||authority.owner().as_ref()==Some(&owner)&&authority.verify_ingress(),&mut sleep,&mut rejected);
                if let Some(rejected)=rejected{self.rejected=Some((doc.id().to_owned(),rejected));}
                match result{
                    Ok(Ack::Durable)=>{old.durable=true;stats.acked+=1;durable(&old.doc,&old.outcome);},
                    Ok(Ack::AlreadyTerminal)=>{old.durable=true;stats.foreign_terminal+=1;},
                    Err(Error::Http(401|403))=>{stats.ack_auth_failed=true;stats.deferred+=1;},
                    _=>stats.deferred+=1,
                }
            }
        }
        self.cadence.note_processed(clock(),stats.acked,stats.pending);stats
    }
    /// Same-cycle recovery is ACK-only. Never feed the document through WMS
    /// again or manufacture a new revision after a lost lease or actor.
    pub(crate) fn recover_rejected(&mut self,t:&mut impl Transport,s:&AuthenticatedSession,c:&AckContext<'_>,
        authority:&mut impl Authority,stats:&mut Stats,now:i64,sleep:impl FnMut(u64),
        mut durable:impl FnMut(&Pending,&Outcome)){
        let Some((id,rejected))=self.rejected.take()else{return;};
        let Some(old)=self.terminal.get_mut(&id)else{return;};
        if old.durable||!(0..60_000).contains(&now.saturating_sub(old.at))||
            !old.owner.valid_for(s,c)||authority.owner().as_ref()!=Some(&old.owner){return;}
        let result=confirm_wire::resume_ack(t,s,&old.doc,&old.outcome,c,rejected,
            ||authority.owner().as_ref()==Some(&old.owner)&&authority.verify_ingress(),sleep);
        match result{
            Ok(Ack::Durable)=>{old.durable=true;stats.acked+=1;stats.deferred=stats.deferred.saturating_sub(1);
                stats.ack_auth_failed=false;durable(&old.doc,&old.outcome);},
            Ok(Ack::AlreadyTerminal)=>{old.durable=true;stats.foreign_terminal+=1;stats.deferred=stats.deferred.saturating_sub(1);stats.ack_auth_failed=false;},
            _=>{},
        }
        self.cadence.note_processed(now,stats.acked,stats.pending);
    }
}
#[cfg(test)]
mod tests{
    use super::*;use crate::{firestore_session::{Request,Response},rate_limit::{self,Decision},
        confirm_search::{Search,Row},browser_dom::{BulkResult,ClickEvidence}};
    use serde_json::{json,Value};use std::collections::VecDeque;
    fn session()->AuthenticatedSession{AuthenticatedSession{id_token:"synthetic".into(),refresh_token:"test".into(),firebase_uid:"u".into(),
        app_user_id:"app".into(),login_name:"agent".into(),role:"ADMIN".into(),base_role:"ADMIN".into(),expires_at_ms:i64::MAX}}
    fn owner()->Owner{Owner{firebase_uid:"u".into(),app_user:"app".into(),generation:"g".into(),instance:"rust".into()}}
    fn now()->i64{crate::ha_wire::utc_ms("2026-12-07T02:00:01Z").unwrap()}
    fn pending()->Pending{
        let b=json!([{"document":{"name":"projects/supra-inventory-beta/databases/(default)/documents/relay_poc_jobs/job-a",
            "updateTime":"2026-12-07T02:00:00Z","fields":{"status":{"stringValue":"PENDING"},"request_id":{"stringValue":"job-a"},
            "source":{"stringValue":"ANDROID_CONFIRM_V1"},"created_at":{"timestampValue":"2026-12-07T02:00:00Z"},
            "suffix":{"stringValue":"12345"},"picker_uid":{"stringValue":"picker"},"picker_user_id":{"stringValue":"user"}}}}]);
        confirm_wire::decode_query(&serde_json::to_vec(&b).unwrap()).unwrap().pop().unwrap()
    }
    struct Auth{current:Option<Owner>,allowed:bool}
    impl Authority for Auth{
        fn owner(&self)->Option<Owner>{self.current.clone()}
        fn verify_ingress(&mut self)->bool{self.allowed}
        fn verify_mutation(&mut self)->bool{self.allowed}
        fn may_recover(&self,_:i64)->bool{false}
    }
    struct Rates;
    impl Rate for Rates{
        fn check(&mut self,_:&confirm_wire::Work,_:i64)->Result<Decision,()>{Ok(rate_limit::decision(&rate_limit::State::default(),false,0))}
        fn not_found(&mut self,_:&confirm_wire::Work,_:i64)->Result<Decision,()>{panic!("unexpected miss")}
        fn clear_found(&mut self,_:&confirm_wire::Work)->Result<(),()>{Ok(())}
    }
    #[derive(Default)]struct Browser{clicks:usize}
    impl Web for Browser{
        fn search(&mut self,_:&[String])->Result<Search,()>{
            Ok(Search{rows:[("12345".into(),Row{candidates:vec!["PL12345".into()],selectable:vec!["PL12345".into()],confirmed:vec![]})].into(),
                all_codes:1,fingerprint:"synthetic".into(),clicked:false,reloaded:false})
        }
        fn confirm(&mut self,_:&[String],_:u64,_:bool,_:&mut dyn FnMut()->String,f:&mut dyn FnMut()->bool)->BulkResult{
            assert!(f());self.clicks+=1;BulkResult{result:"CONFIRMED",evidence:ClickEvidence::FinalClicked,recovery_reloaded:false,should_ack:true}
        }
        fn readback(&mut self,_:&str,_:&str)->bool{panic!("no readback")}
    }
    struct Wire{r:VecDeque<Result<Response,Error>>,calls:usize}
    impl Transport for Wire{fn send(&mut self,_:Request<'_>)->Result<Response,Error>{self.calls+=1;self.r.pop_front().unwrap_or(Err(Error::Transport))}}
    fn status(code:u16)->Result<Response,Error>{Ok(Response{status:code,body:vec![]})}
    fn ready()->Readiness{Readiness{ready:true,login_required:false,ready_standby:false,recent_populated_view:false,degraded:false}}
    #[test]fn listener_rest_duplicate_and_unknown_ack_never_reclick(){
        let mut q=Queue::default();let mut auth=Auth{current:Some(owner()),allowed:true};let s=session();
        let c=AckContext{instance:"rust",machine:"pc",network:"OFFICE"};
        let mut rates=Rates;let mut web=Browser::default();
        let mut t=Wire{r:[status(412),status(404),status(200)].into(),calls:0};
        let mut durable=0;let mut observed=0;
        let a=q.cycle(&mut t,&s,&c,&mut auth,&mut rates,&mut web,ready(),vec![pending()],Some(RestResult{owner:owner(),docs:vec![pending()]}),
            now,||"test".into(),|_|{},|_:&Value|None,|_|observed+=1,|_,_|durable+=1);
        assert_eq!(a.pending,1);assert_eq!(a.acked,0);assert_eq!(web.clicks,1);assert_eq!(observed,1);
        assert_eq!(a.accepted,1);assert_eq!(a.local_outcomes,vec![(now(),true)]);
        let b=q.cycle(&mut t,&s,&c,&mut auth,&mut rates,&mut web,ready(),vec![pending()],None,now,||"test".into(),|_|{},|_|None,|_|{},|_,_|durable+=1);
        assert_eq!(b.acked,1);assert_eq!(web.clicks,1);assert_eq!(durable,1);
        assert_eq!(b.accepted,0);assert!(b.local_outcomes.is_empty());
    }
    #[test]fn auth_rejected_terminal_retries_on_refreshed_actor_without_wms_replay(){
        let mut q=Queue::default();let mut auth=Auth{current:Some(owner()),allowed:true};
        let mut s=session();let c=AckContext{instance:"rust",machine:"pc",network:"OFFICE"};
        let mut rates=Rates;let mut web=Browser::default();
        let mut t=Wire{r:[status(401),status(200)].into(),calls:0};
        let first=q.cycle(&mut t,&s,&c,&mut auth,&mut rates,&mut web,ready(),vec![pending()],None,
            now,||"test".into(),|_|panic!("stale retry"),|_|None,|_|{},|_,_|panic!("not durable"));
        assert!(first.ack_auth_failed);assert_eq!(t.calls,1);assert_eq!(web.clicks,1);
        s.id_token="refreshed-fixture".into();
        let second=q.cycle(&mut t,&s,&c,&mut auth,&mut rates,&mut web,ready(),vec![pending()],None,
            ||now()+36_000,||"test".into(),|_|{},|_|None,|_|panic!("no new WMS work"),|_,_|{});
        assert_eq!(second.acked,1);assert!(!second.ack_auth_failed);
        assert_eq!(t.calls,2);assert_eq!(web.clicks,1);
    }
    #[test]fn same_cycle_recovery_is_ack_only_and_generation_fenced(){
        for lost in [false,true]{
            let mut q=Queue::default();let mut auth=Auth{current:Some(owner()),allowed:true};let mut s=session();
            let c=AckContext{instance:"rust",machine:"pc",network:"OFFICE"};
            let mut rates=Rates;let mut web=Browser::default();
            let mut t=Wire{r:[status(401),status(404),status(200)].into(),calls:0};
            let mut stats=q.cycle(&mut t,&s,&c,&mut auth,&mut rates,&mut web,ready(),vec![pending()],None,
                now,||"test".into(),|_|panic!("stale retry"),|_|None,|_|{},|_,_|panic!("not durable"));
            s.id_token="refreshed-fixture".into();
            if lost{let mut next=owner();next.generation="next".into();auth.current=Some(next);}
            let mut count=0;
            q.recover_rejected(&mut t,&s,&c,&mut auth,&mut stats,now()+1,|ms|assert_eq!(ms,150),|_,_|count+=1);
            assert_eq!(count,usize::from(!lost));assert_eq!(stats.acked,usize::from(!lost));
            assert_eq!(t.calls,if lost{1}else{3});assert_eq!(web.clicks,1);
            q.recover_rejected(&mut t,&s,&c,&mut auth,&mut stats,now()+2,|_|panic!(),|_,_|panic!());
            assert_eq!(t.calls,if lost{1}else{3});
        }
    }
    #[test]fn roster_contractor_is_actor_bound_and_captured_in_durable_outcome(){
        for (uid,expected) in [("picker","Fixture contractor"),("foreign","")]{
            let mut q=Queue::default();
            q.set_contractors([(("user".into(),uid.into(),0),"Fixture contractor".into())].into());
            let mut auth=Auth{current:Some(owner()),allowed:true};let s=session();
            let c=AckContext{instance:"rust",machine:"pc",network:"OFFICE"};
            let mut rates=Rates;let mut web=Browser::default();
            let mut t=Wire{r:[status(200)].into(),calls:0};
            let result=q.cycle(&mut t,&s,&c,&mut auth,&mut rates,&mut web,ready(),vec![pending()],None,
                now,||"test".into(),|_|{},|_|None,|_|{},|_,o|assert_eq!(o.contractor,expected));
            assert_eq!(result.acked,1);assert_eq!(web.clicks,1);assert!(q.contractors.is_empty());
        }
    }
    #[test]fn stale_watchdog_and_nonprimary_never_act(){
        let mut q=Queue::default();let mut auth=Auth{current:Some(owner()),allowed:false};let s=session();
        let c=AckContext{instance:"rust",machine:"pc",network:"OFFICE"};
        let mut rates=Rates;let mut web=Browser::default();let mut t=Wire{r:VecDeque::new(),calls:0};
        let mut old=owner();old.generation="old".into();
        let a=q.cycle(&mut t,&s,&c,&mut auth,&mut rates,&mut web,ready(),vec![pending()],Some(RestResult{owner:old,docs:vec![pending()]}),
            now,||"test".into(),|_|{},|_|None,|_|{},|_,_|panic!());
        assert_eq!(a.acked,0);assert_eq!(t.calls,0);assert_eq!(web.clicks,0);
        auth.current=None;
        assert_eq!(q.cycle(&mut t,&s,&c,&mut auth,&mut rates,&mut web,ready(),vec![pending()],None,
            now,||"test".into(),|_|{},|_|None,|_|{},|_,_|panic!()).pending,0);
    }
    #[test]fn failed_rest_attempt_is_throttled_without_losing_new_generation(){
        let mut c=Cadence::default();let a=owner();let n=now();
        assert!(c.begin_rest(a.clone(),n,false,true,false,||false));
        assert!(c.complete(&a,Some(&a),n+1,Err(Error::Transport)).is_err());
        assert!(!c.begin_rest(a.clone(),n+1,false,true,false,||false));
        assert!(!c.begin_rest(a.clone(),n+2999,false,true,false,||false));
        assert!(c.begin_rest(a.clone(),n+3000,false,true,false,||false));
        assert!(c.complete(&a,Some(&a),n+3001,Err(Error::Transport)).is_err());
        let mut b=a.clone();b.generation="next".into();
        assert!(c.begin_rest(b,n+3001,false,true,false,||false));
    }
    #[test]fn presence_callback_cannot_apply_under_replaced_authority(){
        let mut q=Queue::default();let mut auth=Auth{current:Some(owner()),allowed:false};let s=session();
        let c=AckContext{instance:"rust",machine:"pc",network:"OFFICE"};
        let mut rates=Rates;let mut web=Browser::default();let mut t=Wire{r:VecDeque::new(),calls:0};
        let docs=confirm_wire::decode_query(&serde_json::to_vec(&json!([{"document":{
            "name":"projects/supra-inventory-beta/databases/(default)/documents/relay_poc_jobs/picker_presence_current",
            "updateTime":"2026-12-07T02:00:00Z","fields":{"status":{"stringValue":"PENDING"},
            "request_id":{"stringValue":"picker_presence_current"},"source":{"stringValue":"ANDROID_PRESENCE_V1"},
            "created_at":{"timestampValue":"2026-12-07T02:00:00Z"},"schema_version":{"integerValue":"4"}}}}])).unwrap()).unwrap();
        assert_eq!(docs.len(),1);
        let stats=q.cycle(&mut t,&s,&c,&mut auth,&mut rates,&mut web,ready(),docs,None,
            now,||"test".into(),|_|{},|_|panic!("stale presence must not apply"),|_|panic!("stale activity must not apply"),|_,_|panic!());
        assert_eq!(stats.control_acked,0);assert_eq!(t.calls,0);
    }
    #[test]fn watchdog_cadence_and_stale_owner(){
        let mut c=Cadence::default();let a=owner();let n=now();
        assert_eq!(c.interval(n,true,true,false),10_000);assert_eq!(c.interval(n,true,false,false),30_000);
        assert_eq!(c.interval(n,false,false,false),15_000);
        assert!(c.begin_rest(a.clone(),n,false,true,true,||true));
        assert!(!c.begin_rest(a.clone(),n+1000,false,true,true,||true));
        let mut b=a.clone();b.generation="next".into();
        assert!(c.complete(&a,Some(&b),n,Ok(vec![pending()])).unwrap().is_none());
        assert!(c.begin_rest(b.clone(),n,false,true,false,||false));
        assert!(c.complete(&b,Some(&b),n,Ok(vec![pending()])).unwrap().is_some());
        c.note_processed(n,1,2);assert_eq!(c.interval(n+100,false,true,false),1000);
    }
}
