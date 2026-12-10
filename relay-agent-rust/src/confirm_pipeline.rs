//! Active v195 E140 D160 fast Confirm pipeline, composed from typed WMS
//! scans, existing rate limiter and generation fence. No persistent
//! full-PickList guard; only transport request identity is deduplicated.
use crate::{auth::AuthenticatedSession,firestore_session::Transport,confirm_wire::{Work,Outcome,MAX_BATCH},
    confirm_search::Search,confirm_policy::{self,RequestTime},rate_limit::{self,Decision},
    rate_wire::Limiter,browser_dom::{Browser,BulkResult,ClickEvidence},cdp};
use std::collections::{BTreeMap,HashSet};
pub trait Rate{
    fn check(&mut self,w:&Work,now:i64)->Result<Decision,()>;
    fn not_found(&mut self,w:&Work,now:i64)->Result<Decision,()>;
    fn clear_found(&mut self,w:&Work)->Result<(),()>;
}
pub struct SharedRate<'a,T>{pub limiter:&'a mut Limiter,pub transport:&'a mut T,pub session:&'a AuthenticatedSession}
impl<T:Transport> Rate for SharedRate<'_,T>{
    fn check(&mut self,w:&Work,now:i64)->Result<Decision,()>{self.limiter.check(self.transport,self.session,&w.picker_uid,&w.picker_user_id,now).map_err(|_|())}
    fn not_found(&mut self,w:&Work,now:i64)->Result<Decision,()>{self.limiter.not_found(self.transport,self.session,&w.picker_uid,&w.picker_user_id,&w.id,||now).map_err(|_|())}
    fn clear_found(&mut self,w:&Work)->Result<(),()>{self.limiter.clear_found(self.transport,self.session,&w.picker_uid).map_err(|_|())}
}
pub trait Web{
    fn search(&mut self,terms:&[String])->Result<Search,()>;
    fn search_exact(&mut self,terms:&[String])->Result<Search,()>{self.search(terms)}
    fn confirm(&mut self,codes:&[String],wait:u64,recover:bool,token:&mut dyn FnMut()->String,fence:&mut dyn FnMut()->bool)->BulkResult;
    fn readback(&mut self,code:&str,suffix:&str)->bool;
}
/// Production degraded receiver: cannot perform any WMS operation.
pub struct UnavailableWeb;
impl Web for UnavailableWeb{
    fn search(&mut self,_:&[String])->Result<Search,()>{Err(())}
    fn confirm(&mut self,_:&[String],_:u64,_:bool,_:&mut dyn FnMut()->String,_:&mut dyn FnMut()->bool)->BulkResult{
        BulkResult{result:"WMS_SESSION_REQUIRED",evidence:ClickEvidence::BeforeFinal,recovery_reloaded:false,should_ack:false}
    }
    fn readback(&mut self,_:&str,_:&str)->bool{false}
}
impl<W:cdp::Wire> Web for Browser<W>{
    fn search(&mut self,terms:&[String])->Result<Search,()>{self.search_many(terms).map_err(|_|())}
    fn search_exact(&mut self,terms:&[String])->Result<Search,()>{self.search_many_exact(terms).map_err(|_|())}
    fn confirm(&mut self,codes:&[String],wait:u64,recover:bool,token:&mut dyn FnMut()->String,fence:&mut dyn FnMut()->bool)->BulkResult{
        self.confirm_exact(codes,wait,recover,token,fence)
    }
    fn readback(&mut self,code:&str,suffix:&str)->bool{self.verify_exact_readback(code,suffix)}
}
#[derive(Clone,Copy)]
pub struct Job<'a>{pub work:&'a Work,pub recovery_authorized:bool}
impl Job<'_>{fn time(self)->RequestTime{RequestTime{created_at_ms:self.work.created_ms,recovery_authorized:self.recovery_authorized}}}
#[derive(Clone,Copy)]
pub struct Readiness{pub ready:bool,pub login_required:bool,pub ready_standby:bool,pub recent_populated_view:bool,pub degraded:bool}
fn out(result:&str,cache:&str,code:&str,count:usize,ms:i64)->Outcome{
    Outcome{result:result.into(),cache_mode:cache.into(),route:"BROWSER_DOM".into(),http:0,operation_ms:ms.max(0),matches:count as i64,
        candidates:vec![],rate:rate_limit::decision(&rate_limit::State::default(),false,0),should_ack:true,
        guard_id:String::new(),resolved_code:code.into(),contractor:String::new(),retire_ms:0}
}
fn defer(result:&str,cache:&str,code:&str,ms:i64)->Outcome{let mut o=out(result,cache,code,usize::from(!code.is_empty()),ms);o.should_ack=false;o}
fn can_mutate(j:Job<'_>,now:i64)->bool{
    j.work.created_ms<=now&&confirm_policy::can_start_mutation(Some(j.time()),now)
}
/// One serialized batch. Caller owns request-ID grant and ACK transport.
/// The fence MUST re-read shared session + PRIMARY generation, not a UI flag.
/// It is called again by the browser for every possible final-click attempt.
pub fn process(jobs:&[Job<'_>],rates:&mut impl Rate,web:&mut dyn Web,ready:Readiness,
    mut clock:impl FnMut()->i64,mut token:impl FnMut()->String,mut fence:impl FnMut()->bool)->BTreeMap<String,Outcome>{
    let mut outcomes=BTreeMap::new();let mut seen=HashSet::new();
    let jobs=jobs.iter().copied().filter(|j|!j.work.id.trim().is_empty()&&seen.insert(j.work.id.clone())).take(MAX_BATCH).collect::<Vec<_>>();
    for j in &jobs{
        let w=j.work;
        match rates.check(w,clock()){
            Ok(d) if d.is_locked=>{let mut o=out("PICKER_LOCKED","RATE_LIMIT","",0,0);o.route="NONE".into();o.rate=d;outcomes.insert(w.id.clone(),o);},
            Ok(_)=>{},
            Err(())=>{outcomes.insert(w.id.clone(),defer("CONFIRM_ERROR","RATE_READ_UNVERIFIED","",0));},
        }
    }
    let eligible=jobs.iter().copied().filter(|j|!outcomes.contains_key(&j.work.id)).collect::<Vec<_>>();
    if eligible.is_empty(){return outcomes;}
    if !ready.ready{
        for j in eligible{
            let mut o=out(if ready.login_required{"WMS_LOGIN_REQUIRED"}else{"WMS_SESSION_REQUIRED"},"WEB_CONFIRM_NOT_READY","",0,0);
            o.should_ack=!ready.ready_standby;outcomes.insert(j.work.id.clone(),o);
        }
        return outcomes;
    }
    let mut terms=Vec::new();
    for j in &eligible{if !terms.contains(&j.work.suffix){terms.push(j.work.suffix.clone());}}
    let search_started=clock();
    let search=match web.search(&terms){
        Ok(s)=>s,Err(())=>{
            for j in eligible{outcomes.insert(j.work.id.clone(),out("LOOKUP_ERROR","BROWSER_DOM_ERROR","",0,clock().saturating_sub(search_started)));}
            return outcomes;
        }
    };
    let search_ms=clock().saturating_sub(search_started);
    let mut targets:BTreeMap<String,Vec<Job<'_>>>=BTreeMap::new();
    for j in eligible{
        let w=j.work;let Some(r)=search.rows.get(&w.suffix)else{
            outcomes.insert(w.id.clone(),out("LOOKUP_ERROR","BROWSER_DOM_ERROR","",0,search_ms));continue;
        };
        let mut o=match r.candidates.len(){
            0 if search.all_codes==0=>{
                let mut o=out("WMS_DATA_UNAVAILABLE","BROWSER_DOM+ZERO_TABLE","",0,search_ms);
                o.should_ack=!(ready.ready_standby&&(ready.degraded||search.clicked&&ready.recent_populated_view));o
            },
            0=>match rates.not_found(w,clock()){
                Ok(d)=>{let mut o=out(if d.is_locked{"PICKER_LOCKED"}else{"NOT_FOUND"},if search.clicked{"BROWSER_DOM+SEARCH_CLICK"}else{"BROWSER_DOM"},"",0,search_ms);o.rate=d;o},
                Err(())=>defer("CONFIRM_ERROR","RATE_WRITE_UNVERIFIED","",search_ms),
            },
            1=>{
                let code=&r.candidates[0];
                if rates.clear_found(w).is_err(){defer("CONFIRM_ERROR","RATE_CLEAR_UNVERIFIED",code,search_ms)}
                else if !can_mutate(j,clock()){out("REQUEST_EXPIRED","BROWSER_DOM+D160_12S_MUTATION_FENCE",code,1,search_ms)}
                else if r.unselectable(){out(if r.already_confirmed(){"ALREADY_CONFIRMED"}else{"PICKLIST_NOT_READY"},
                    "BROWSER_DOM+E140_EXACT_SAME_ROW_CHECKBOX",code,1,search_ms)}
                else{targets.entry(code.to_ascii_uppercase()).or_default().push(j);continue;}
            },
            n=>{let mut o=out("AMBIGUOUS_PICKLIST","BROWSER_DOM","",n,search_ms);o.candidates=r.candidates.clone();o},
        };
        if o.result=="WMS_DATA_UNAVAILABLE"&&ready.ready_standby&&ready.degraded{o.should_ack=false;}
        outcomes.insert(w.id.clone(),o);
    }
    targets.retain(|code,group|{
        if group.iter().any(|j|!can_mutate(*j,clock())){
            for j in group{outcomes.insert(j.work.id.clone(),out("REQUEST_EXPIRED","D160_12S_MUTATION_FENCE",code,1,search_ms));}
            false
        }else{true}
    });
    if targets.is_empty(){return outcomes;}
    let mut admitted=||fence()&&targets.values().flatten().all(|j|can_mutate(*j,clock()));
    if !admitted(){
        for (code,group) in &targets{for j in group{
            let mut o=defer("WMS_SESSION_REQUIRED","PRIMARY_GENERATION_CHANGED",code,search_ms);
            o.route="ROLE_GENERATION_FENCE".into();outcomes.insert(j.work.id.clone(),o);
        }}
        return outcomes;
    }
    drop(admitted);
    let times=targets.values().flatten().map(|j|j.time()).collect::<Vec<_>>();
    let budget=confirm_policy::browser_budget(&times,clock());
    let codes=targets.keys().cloned().collect::<Vec<_>>();
    let mutation_started=clock();
    let b=web.confirm(&codes,budget.terminal_wait_ms as u64,budget.allow_ui_recovery,&mut token,
        &mut ||fence()&&targets.values().flatten().all(|j|can_mutate(*j,clock())));
    let operation_ms=search_ms.saturating_add(clock().saturating_sub(mutation_started).max(0));
    let final_clicked=b.evidence==ClickEvidence::FinalClicked;
    let readback=confirm_policy::missing_result_after_click_requires_readback(final_clicked,b.result,codes.len())&&
        fence()&&web.readback(&codes[0],&targets[&codes[0]][0].work.suffix);
    let result=confirm_policy::classify_browser_result(final_clicked,Some(b.result),codes.len(),readback);
    let cache=format!("BROWSER_DOM+E140_NO_PERSISTENT_GUARD+D160_BULK_FAST{}{}",
        if b.recovery_reloaded{"+UI_RECOVERY_RELOAD"}else{""},if final_clicked{"+FINAL_CLICK"}else{"+PRE_FINAL"});
    for (code,group) in targets{
        for j in group{
            let mut o=out(result,&cache,&code,1,operation_ms);o.should_ack=b.should_ack;
            outcomes.insert(j.work.id.clone(),o);
        }
    }
    outcomes
}
#[cfg(test)]
mod tests{
    use super::*;use crate::confirm_search::Row;
    fn work(id:&str,suffix:&str)->Work{Work{id:id.into(),suffix:suffix.into(),picker_uid:"p".into(),picker_user_id:"u".into(),
        employee_code:"".into(),display_name:"".into(),session_generation:1,client_sent_ms:1000,created_ms:1000,recovery_protocol:1}}
    fn job(w:&Work)->Job<'_>{Job{work:w,recovery_authorized:false}}
    fn row(c:&[&str],s:&[&str],a:&[&str])->Row{let cv=|x:&[&str]|x.iter().map(|s|s.to_string()).collect();Row{candidates:cv(c),selectable:cv(s),confirmed:cv(a)}}
    fn search(rows:Vec<(&str,Row)>,n:usize)->Search{Search{rows:rows.into_iter().map(|(k,v)|(k.into(),v)).collect(),all_codes:n,fingerprint:"synthetic".into(),clicked:true,reloaded:false}}
    fn ready()->Readiness{Readiness{ready:true,login_required:false,ready_standby:false,recent_populated_view:false,degraded:false}}
    #[derive(Default)]struct Rates{miss:usize,clear:usize,fail_clear:bool}
    impl Rate for Rates{
        fn check(&mut self,_:&Work,_:i64)->Result<Decision,()>{Ok(rate_limit::decision(&rate_limit::State::default(),false,0))}
        fn not_found(&mut self,w:&Work,n:i64)->Result<Decision,()>{self.miss+=1;self.check(w,n)}
        fn clear_found(&mut self,_:&Work)->Result<(),()>{self.clear+=1;if self.fail_clear{Err(())}else{Ok(())}}
    }
    struct Mock{search:Option<Search>,calls:Vec<Vec<String>>,result:BulkResult,readback:bool}
    fn mock(s:Search)->Mock{Mock{search:Some(s),calls:vec![],result:BulkResult{result:"CONFIRMED",evidence:ClickEvidence::FinalClicked,recovery_reloaded:false,should_ack:true},readback:false}}
    impl Web for Mock{
        fn search(&mut self,_:&[String])->Result<Search,()>{self.search.take().ok_or(())}
        fn confirm(&mut self,c:&[String],_:u64,_:bool,_:&mut dyn FnMut()->String,f:&mut dyn FnMut()->bool)->BulkResult{
            if !f(){return BulkResult{result:"WMS_SESSION_REQUIRED",evidence:ClickEvidence::BeforeFinal,recovery_reloaded:false,should_ack:false};}
            self.calls.push(c.to_vec());self.result.clone()
        }
        fn readback(&mut self,_:&str,_:&str)->bool{self.readback}
    }
    #[test]fn only_true_not_found_strikes_and_shared_target_click_once(){
        let a=work("a","123");let b=work("b","123");let c=work("c","999");let d=work("d","456");
        let mut r=Rates::default();let mut w=mock(search(vec![("123",row(&["PL123"],&["PL123"],&[])),
            ("999",row(&[],&[],&[])),("456",row(&["PL1456","PL2456"],&[],&[]))],3));
        let o=process(&[job(&a),job(&a),job(&b),job(&c),job(&d)],&mut r,&mut w,ready(),||2000,||"test".into(),||true);
        assert_eq!(o.len(),4);assert_eq!(o["a"].result,"CONFIRMED");assert_eq!(o["b"].result,"CONFIRMED");
        assert_eq!(o["c"].result,"NOT_FOUND");assert_eq!(o["d"].result,"AMBIGUOUS_PICKLIST");
        assert_eq!(r.miss,1);assert_eq!(w.calls,vec![vec!["PL123".to_string()]]);
    }
    #[test]fn same_code_case_variants_share_one_mutation_and_blank_ids_are_ignored(){
        let a=work("a","123");let b=work("b","0123");let blank=work(" ","999");
        let mut r=Rates::default();let mut w=mock(search(vec![
            ("123",row(&["PL0123"],&["PL0123"],&[])),
            ("0123",row(&["pl0123"],&["pl0123"],&[]))],1));
        let o=process(&[job(&a),job(&b),job(&blank)],&mut r,&mut w,ready(),||2000,||"test".into(),||true);
        assert_eq!(o.len(),2);assert_eq!(w.calls,vec![vec!["PL0123".to_string()]]);
        assert_eq!(o["a"].result,"CONFIRMED");assert_eq!(o["b"].result,"CONFIRMED");assert_eq!(r.clear,2);
    }
    #[test]fn active_e140_unselectable_is_terminal_and_never_defers_ready_wave(){
        let a=work("a","123");let b=work("b","456");let c=work("c","789");
        let mut r=Rates::default();let mut w=mock(search(vec![
            ("123",row(&["PL123"],&["PL123"],&[])),
            ("456",row(&["PL456"],&[],&[])),
            ("789",row(&["PL789"],&[],&["PL789"]))],3));
        let o=process(&[job(&a),job(&b),job(&c)],&mut r,&mut w,ready(),||2000,||"test".into(),||true);
        assert_eq!(o["a"].result,"CONFIRMED");
        assert_eq!(o["b"].result,"PICKLIST_NOT_READY");
        assert_eq!(o["c"].result,"ALREADY_CONFIRMED");
        assert_eq!(r.miss,0);assert_eq!(w.calls,vec![vec!["PL123".to_string()]]);
    }
    #[test]fn zero_table_never_strikes_and_preserves_for_ready_standby(){
        let a=work("a","123");let mut r=Rates::default();let mut w=mock(search(vec![("123",row(&[],&[],&[]))],0));
        let o=process(&[job(&a)],&mut r,&mut w,Readiness{ready_standby:true,recent_populated_view:true,..ready()},||2000,||"test".into(),||true);
        assert_eq!(o["a"].result,"WMS_DATA_UNAVAILABLE");assert!(!o["a"].should_ack);assert_eq!(r.miss,0);assert!(w.calls.is_empty());
    }
    #[test]fn stale_generation_or_rate_clear_conflict_blocks_click(){
        let a=work("a","123");let mut r=Rates::default();
        let search=search(vec![("123",row(&["PL123"],&["PL123"],&[]))],1);
        let mut w=mock(search.clone());let o=process(&[job(&a)],&mut r,&mut w,ready(),||2000,||"test".into(),||false);
        assert!(!o["a"].should_ack);assert_eq!(o["a"].route,"ROLE_GENERATION_FENCE");assert!(w.calls.is_empty());
        r.fail_clear=true;let mut w=mock(search);let o=process(&[job(&a)],&mut r,&mut w,ready(),||2000,||"test".into(),||true);
        assert_eq!(o["a"].result,"CONFIRM_ERROR");assert!(!o["a"].should_ack);assert!(w.calls.is_empty());
    }
    #[test]fn missing_final_response_uses_exact_readback_no_replay(){
        let a=work("a","123");let mut r=Rates::default();let mut w=mock(search(vec![("123",row(&["PL123"],&["PL123"],&[]))],1));
        w.result.result="WMS_CONFIRM_RESPONSE_MISSING";w.readback=true;
        let o=process(&[job(&a)],&mut r,&mut w,ready(),||2000,||"test".into(),||true);
        assert_eq!(o["a"].result,"ALREADY_CONFIRMED");assert_eq!(w.calls.len(),1);
    }
    #[test]fn missing_response_after_authority_loss_stays_uncertain(){
        let a=work("a","123");let mut r=Rates::default();
        let mut w=mock(search(vec![("123",row(&["PL123"],&["PL123"],&[]))],1));
        w.result.result="WMS_CONFIRM_RESPONSE_MISSING";w.readback=true;
        let mut checks=0;
        let o=process(&[job(&a)],&mut r,&mut w,ready(),||2000,||"test".into(),||{checks+=1;checks<=2});
        assert_eq!(o["a"].result,"WMS_CONFIRM_RESPONSE_MISSING");assert_eq!(w.calls.len(),1);
    }
}
