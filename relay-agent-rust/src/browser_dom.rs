//! Native Rust orchestration of source-pinned v195 Web Confirm DOM scripts.
use crate::cdp::{self,Client,Wire,Error};
use serde_json::Value;
use crate::wms_diagnostics::{self as diag,Reload};
use std::{thread,time::{Duration,Instant}};
const READINESS:&str=include_str!("dom/readiness.js");
const PAGE_SIZE:&str=include_str!("dom/page-size.js");
const SCAN:&str=include_str!("dom/scan.js");
const SEARCH:&str=include_str!("dom/search.js");
const BULK:&str=include_str!("dom/bulk.js");
const POST:&str=include_str!("dom/post.js");
const CLEAN:&str=include_str!("dom/clean.js");
const DOM_TIMEOUT:Duration=Duration::from_secs(12);
fn yes(v:&Value,k:&str)->bool{v.get(k).and_then(Value::as_bool)==Some(true)}
fn field<'a>(v:&'a Value,k:&str)->&'a str{v.get(k).and_then(Value::as_str).unwrap_or("")}
fn ready(v:&Value)->bool{yes(v,"ready")&&yes(v,"pageLoaded")&&
    !yes(v,"loginMarker")&&cdp::confirm_url(field(v,"url"))}
fn valid_code(s:&str)->bool{s.strip_prefix("PL").is_some_and(|n|!n.is_empty()&&n.bytes().all(|b|b.is_ascii_digit()))}
fn valid_token(s:&str)->bool{!s.is_empty()&&s.len()<=64&&s.bytes().all(|b|b.is_ascii_alphanumeric())}
fn substitute_codes(template:&str,codes:&[String],token:&str)->Result<String,Error>{
    if !valid_token(token)||codes.is_empty()||codes.len()>15||codes.iter().any(|c|!valid_code(c)){
        return Err(Error::Protocol);
    }
    let list=codes.iter().map(|s|serde_json::to_string(s).unwrap()).collect::<Vec<_>>().join(",");
    Ok(template.replace("__SUPRA_CODES_JSON__",&list).replace("__SUPRA_TOKEN__",token))
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum ClickEvidence{BeforeFinal,FinalClicked,Unknown}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct BulkResult{pub result:&'static str,pub evidence:ClickEvidence,pub recovery_reloaded:bool,pub should_ack:bool}
fn result(result:&'static str,evidence:ClickEvidence,recovery:bool,ack:bool)->BulkResult{
    BulkResult{result,evidence,recovery_reloaded:recovery,should_ack:ack}
}
fn prefinal_recovery(reason:&str)->bool{matches!(reason,"DIRTY_DIALOG_PRECLICK"|"FOREIGN_SELECTION"|"TARGET_PRECHECKED"|
    "CONFIRM_DIALOG_NOT_FOUND"|"CONFIRM_DIALOG_AMBIGUOUS"|"CONFIRM_DIALOG_TITLE_MISMATCH"|
    "CONFIRM_DIALOG_BODY_MISMATCH"|"CONFIRM_DIALOG_BUTTON_NOT_UNIQUE"|"CONFIRM_DIALOG_CLOSE_NOT_UNIQUE"|
    "CONFIRM_DIALOG_BUTTON_DISABLED")}
// D157 passive validation reuses the worker's existing DOM sample, never reloads or adds a timer.
struct SessionHealth{proof:Instant,validation:Instant,activity:Instant,sample:Option<(Instant,bool)>}
impl SessionHealth{
    fn new(now:Instant)->Self{Self{proof:now,validation:now,activity:now,sample:None}}
    fn activity(&mut self,now:Instant){self.activity=now;}
    fn proof(&mut self,now:Instant){self.proof=now;self.activity=now;}
    fn reload(&mut self,now:Instant){*self=Self::new(now);}
    fn passive(&mut self,now:Instant,primary:bool,idle:bool)->Option<bool>{
        let (since,cadence,quiet)=if primary{(self.proof,3600,60)}else{(self.validation,7200,30)};
        if !idle||now.saturating_duration_since(since)<Duration::from_secs(cadence)||
            now.saturating_duration_since(self.activity)<Duration::from_secs(quiet){return None;}
        let (at,passed)=self.sample.take()?;
        if now.saturating_duration_since(at)>Duration::from_secs(2){return None;}
        self.validation=now;if passed{self.proof=now;}Some(passed)
    }
}
pub struct Browser<W>{client:Client<W>,arrival_proven:bool,empty_recovery_used:bool,health:SessionHealth}
impl<W:Wire> Browser<W>{
    pub fn new(client:Client<W>)->Self{Self{client,arrival_proven:false,empty_recovery_used:false,health:SessionHealth::new(Instant::now())}}
    pub(crate) fn open_sku_side(&mut self)->Result<(),Error>{self.require_ready()?;self.client.open_sku_side()}
    pub fn readiness(&mut self)->Result<Value,Error>{
        let v=self.client.evaluate(READINESS,DOM_TIMEOUT);
        self.health.sample=v.as_ref().ok().map(|x|(Instant::now(),self.arrival_proven&&ready(x)&&yes(x,"dataHydrated")));v
    }
    pub(crate) fn passive_health(&mut self,primary:bool,idle:bool)->Option<bool>{self.health.passive(Instant::now(),primary,idle)}
    pub(crate) fn record_business_activity(&mut self){self.health.activity(Instant::now());}
    pub fn invalidate(&mut self){self.arrival_proven=false;self.empty_recovery_used=false;self.health.sample=None;diag::page_size(false);}
    fn require_ready(&mut self)->Result<(),Error>{
        if !self.arrival_proven||!ready(&self.readiness()?){self.arrival_proven=false;self.health.sample=None;Err(Error::NotReady)}else{Ok(())}
    }
    /// v195 arrival barrier: 3s stable final route, then one real Page.reload,
    /// then 1.2s stable hydrated reload. Old NavigationTiming alone is not proof.
    pub fn establish(&mut self)->Result<(),Error>{
        self.arrival_proven=false;self.client.enable_page()?;
        let first=self.readiness()?;
        if !yes(&first,"pageLoaded")||yes(&first,"loginMarker")||!cdp::confirm_url(field(&first,"url")){
            return Err(Error::NotReady);
        }
        let url=field(&first,"url").to_owned();
        let until=Instant::now()+Duration::from_secs(3);
        while Instant::now()<until{
            thread::sleep(Duration::from_millis(250));
            let current=self.readiness()?;
            if !yes(&current,"pageLoaded")||yes(&current,"loginMarker")||field(&current,"url")!=url{return Err(Error::NotReady);}
        }
        self.reload_confirm(Duration::from_secs(8),Reload::Arrival)
    }
    pub(crate) fn targeted_preflight(&mut self)->Result<(),Error>{self.require_ready()?;self.reload_confirm(Duration::from_secs(12),Reload::Targeted)}
    fn reload_confirm(&mut self,budget:Duration,reason:Reload)->Result<(),Error>{
        self.reload_confirm_with_progress(budget,reason,false)
    }
    fn reload_confirm_with_progress(&mut self,budget:Duration,reason:Reload,allow_progress:bool)->Result<(),Error>{
        diag::reload_begin(reason);
        let mut last_page=None;
        let result=self.reload_confirm_inner(budget,allow_progress,&mut last_page);
        diag::reload_end(result.is_ok());
        diag::reload_page(result.is_ok(),last_page.as_ref());result
    }
    fn reload_confirm_inner(&mut self,budget:Duration,allow_progress:bool,last_page:&mut Option<Value>)->Result<(),Error>{
        self.arrival_proven=false;self.health.sample=None;self.client.reload()?;
        let soft=Instant::now()+budget;
        let mut deadline=soft;let mut stable=None;
        while let Some(remaining)=deadline.checked_duration_since(Instant::now()){
            if remaining<Duration::from_millis(250){break;}
            thread::sleep(Duration::from_millis(250));
            let Some(remaining)=deadline.checked_duration_since(Instant::now())else{break;};
            // Only a likely barrier-pass or last budget slice asks for full
            // diagnostic counts. The already-computed row counts survive an
            // earlier slow/failed poll; never issue another evaluation.
            let capture=remaining<=Duration::from_millis(500)||stable.as_ref().is_some_and(|s:&Instant|s.elapsed()>=Duration::from_millis(950));
            let script=READINESS.replace("__SUPRA_DIAG_PAGE__",if capture{"true"}else{"false"});
            let v=self.client.evaluate(&script,remaining.min(DOM_TIMEOUT))?;
            *last_page=v.get("diagnosticPage").filter(|v|v.is_object()).cloned();
            // D152: extend only an already-loaded, canonical reloaded page,
            // never a login, wrong route or unverified navigation.
            if allow_progress&&deadline==soft&&remaining<=Duration::from_millis(250)&&reload_progress_eligible(&v){
                deadline=soft+Duration::from_millis(3500);
            }
            if ready(&v)&&field(&v,"navigationType").eq_ignore_ascii_case("reload"){
                let first=*stable.get_or_insert_with(Instant::now);
                if first.elapsed()>=Duration::from_millis(1200){self.arrival_proven=true;self.health.reload(Instant::now());return Ok(());}
            }else{stable=None;}
        }
        Err(Error::NotReady)
    }
    pub fn page_size_100(&mut self)->Result<(),Error>{
        self.require_ready()?;
        diag::page_size(false);
        let v=self.client.evaluate(PAGE_SIZE,DOM_TIMEOUT)?;
        let proven=matches!(field(&v,"result"),"ALREADY_100"|"CHANGED_100");
        diag::page_size(proven);
        if proven{Ok(())}else{Err(Error::NotReady)}
    }
    pub fn scan(&mut self,terms:&[String])->Result<Value,Error>{
        self.require_ready()?;
        if terms.is_empty()||terms.len()>15||terms.iter().any(|t|t.is_empty()||t.len()>32||!t.bytes().all(|b|b.is_ascii_digit())){
            return Err(Error::Protocol);
        }
        let list=serde_json::to_string(terms).map_err(|_|Error::Protocol)?;
        self.client.evaluate(&SCAN.replace("__SUPRA_TERMS_JSON__",&list),DOM_TIMEOUT)
    }
    pub fn search_click(&mut self)->Result<(),Error>{
        self.require_ready()?;
        let v=self.client.evaluate(SEARCH,DOM_TIMEOUT)?;
        if v.get("count").and_then(Value::as_u64)==Some(1)&&yes(&v,"clicked"){Ok(())}else{Err(Error::NotReady)}
    }
    /// v195 fast SearchMany: one Search retry, 4.5s local settle bound,
    /// then at most one empty-table reload for the current browser lifecycle.
    /// Never classify an invalid scan as NOT_FOUND. The active E140
    /// pipeline does not reload unique unselectable rows before classification.
    pub fn search_many(&mut self,terms:&[String])->Result<crate::confirm_search::Search,Error>{
        self.search_many_inner(terms,Some(4000),false)
    }
    /// Explicit operator search uses the v195 D152 exception recovery.
    /// The automated E140 lane must never enable this branch.
    pub(crate) fn search_many_manual(&mut self,terms:&[String])->Result<crate::confirm_search::Search,Error>{
        let r=self.search_many_inner(terms,Some(10000),true);if r.is_ok(){self.health.proof(Instant::now());}r
    }
    // E093 and E140 manual exact lookup: one normal Search retry, no
    // empty-table or unselectable recovery reload.
    pub(crate) fn search_many_exact(&mut self,terms:&[String])->Result<crate::confirm_search::Search,Error>{
        self.search_many_inner(terms,None,false)
    }
    fn search_many_inner(&mut self,terms:&[String],recover_empty:Option<u64>,recover_unselectable:bool)->Result<crate::confirm_search::Search,Error>{
        use crate::confirm_search::Search;
        self.page_size_100()?;
        let mut result=Search::parse(&self.scan(terms)?,terms)?;
        let initial=result.fingerprint.clone();
        let mut clicked=false;let mut reloaded=false;
        if result.retry(){
            self.search_click()?;clicked=true;
            let start=Instant::now();
            let mut changed=false;let mut stable=0;
            while start.elapsed()<Duration::from_millis(4500){
                thread::sleep(Duration::from_millis(200));
                let next=Search::parse(&self.scan(terms)?,terms)?;
                changed|=next.fingerprint!=initial;
                if (changed||next.unselectable_only())&&start.elapsed()>=Duration::from_millis(900){
                    stable=if next==result{stable+1}else{1};
                }
                result=next;
                if !result.retry()||stable>=4{break;}
            }
        }
        if let Some(empty_ms)=recover_empty.filter(|_|result.retry()&&result.all_codes==0&&!self.empty_recovery_used){
            self.empty_recovery_used=true;reloaded=true;
            self.reload_confirm(Duration::from_millis(empty_ms),Reload::EmptyRecovery)?;
            self.page_size_100()?;self.search_click()?;clicked=true;
            let start=Instant::now();result=Search::parse(&self.scan(terms)?,terms)?;
            while result.all_codes==0&&result.retry()&&start.elapsed()<Duration::from_millis(empty_ms.min(4500)){
                thread::sleep(Duration::from_millis(200));result=Search::parse(&self.scan(terms)?,terms)?;
            }
        }
        if recover_unselectable&&!reloaded{
            let before=checkbox_recovery_candidates(&result);
            if !before.is_empty(){
                reloaded=true;
                self.reload_confirm_with_progress(Duration::from_millis(4500),Reload::PreFinalRecovery,true)?;
                self.page_size_100()?;self.search_click()?;clicked=true;
                let start=Instant::now();
                result=Search::parse(&self.scan(terms)?,terms)?;
                while start.elapsed()<Duration::from_millis(1800){
                    if start.elapsed()>=Duration::from_millis(600)&&checkbox_recovery_settled(&before,&result){break;}
                    thread::sleep(Duration::from_millis(180));result=Search::parse(&self.scan(terms)?,terms)?;
                }
                if checkbox_recovery_changed(&before,&result){
                    // Stronger fail-closed manual UI: never present a replaced
                    // exact candidate for automatic or explicit confirmation.
                    diag::search(&initial,&result.fingerprint,clicked,reloaded,result.all_codes);
                    return Err(Error::NotReady);
                }
            }
        }
        diag::search(&initial,&result.fingerprint,clicked,reloaded,result.all_codes);
        if result.all_codes>0{self.health.proof(Instant::now());}result.clicked=clicked;result.reloaded=reloaded;Ok(result)
    }
    /// The live caller must supply the actual shared session/PRIMARY generation
    /// fence, not a cached UI flag. Each possible mutation (including a single
    /// pre-final recovery) rechecks it. Unknown final-click evidence never
    /// permits a repeated final click. The D160 request-age fence remains caller-owned.
    pub fn confirm_exact(&mut self,codes:&[String],terminal_wait_ms:u64,allow_recovery:bool,
        mut token:impl FnMut()->String,mut verify_primary:impl FnMut()->bool)->BulkResult{
        let mut normalized=Vec::new();
        for code in codes{
            let code=code.trim().to_ascii_uppercase();
            if !valid_code(&code){return result("EXACT_CODE_NOT_RESOLVED",ClickEvidence::BeforeFinal,false,true);}
            if !normalized.contains(&code){normalized.push(code);}
        }
        if normalized.is_empty()||normalized.len()>15{return result("EXACT_CODE_NOT_RESOLVED",ClickEvidence::BeforeFinal,false,true);}
        if self.page_size_100().is_err(){return result("WMS_SESSION_REQUIRED",ClickEvidence::BeforeFinal,false,false);}
        let mut recovered=false;
        let mut current_token=token();
        let mut step;
        loop{
            let Ok(script)=substitute_codes(BULK,&normalized,&current_token)else{return result("CONFIRM_ERROR",ClickEvidence::BeforeFinal,recovered,true);};
            if !verify_primary(){return result("WMS_SESSION_REQUIRED",ClickEvidence::BeforeFinal,recovered,false);}
            step=match self.client.evaluate(&script,DOM_TIMEOUT){
                Ok(v)=>v,Err(_)=>{diag::step(None,recovered);return result("WMS_CONFIRM_RESPONSE_MISSING",ClickEvidence::Unknown,recovered,true);},
            };
            diag::step(Some(&step),recovered);
            match step.get("finalClicked").and_then(Value::as_bool){
                Some(true)=>break,
                Some(false) if allow_recovery&&!recovered&&prefinal_recovery(field(&step,"result"))=>{
                    recovered=true;
                    if self.reload_confirm(Duration::from_secs(5),Reload::PreFinalRecovery).is_err()||self.page_size_100().is_err()||self.search_click().is_err(){
                        return result("WMS_CONFIRM_ACTION_UNAVAILABLE",ClickEvidence::BeforeFinal,recovered,true);
                    }
                    thread::sleep(Duration::from_millis(700));current_token=token();
                },
                Some(false)=>return result("WMS_CONFIRM_ACTION_UNAVAILABLE",ClickEvidence::BeforeFinal,recovered,true),
                None=>return result("WMS_CONFIRM_RESPONSE_MISSING",ClickEvidence::Unknown,recovered,true),
            }
        }
        let Ok(post)=substitute_codes(POST,&normalized,&current_token)else{return result("WMS_CONFIRM_RESPONSE_MISSING",ClickEvidence::FinalClicked,recovered,true);};
        let budget=terminal_wait_ms.clamp(800,5200);
        let mut telemetry=diag::Terminal::new(budget);
        let deadline=Instant::now()+Duration::from_millis(budget);
        let mut terminal=None;
        while let Some(remaining)=deadline.checked_duration_since(Instant::now()){
            if remaining<Duration::from_millis(120){break;}
            thread::sleep(Duration::from_millis(120));
            let Some(remaining)=deadline.checked_duration_since(Instant::now())else{break;};
            // Reuse this terminal poll; only the final budget slice requests a
            // diagnostic snapshot. Never add a poll, extend budget or replay.
            let capture=remaining<=Duration::from_millis(450);
            let expression=post.replace("__SUPRA_DIAG_SNAPSHOT__",if capture{"true"}else{"false"});
            match self.client.evaluate(&expression,remaining.min(DOM_TIMEOUT)){
                Ok(v)=>{
                    telemetry.sample(&v);
                    if yes(&v,"success"){telemetry.signal();terminal=Some("CONFIRMED");break;}
                    if yes(&v,"rejected"){telemetry.signal();terminal=Some("WMS_CONFIRM_ERROR_AFTER_CLICK");break;}
                    if yes(&v,"allTargetsConfirmed"){telemetry.signal();terminal=Some("CONFIRMED");break;}
                },
                Err(_)=>telemetry.exception(),
            }
        }
        if terminal.is_some(){
            let until=Instant::now()+Duration::from_millis(900);
            while let Some(remaining)=until.checked_duration_since(Instant::now()){
                if remaining.is_zero(){break;}
                if self.client.evaluate(CLEAN,remaining).is_ok_and(|v|yes(&v,"clean")){break;}
                thread::sleep(Duration::from_millis(120));
            }
        }
        telemetry.finish();
        if terminal==Some("CONFIRMED"){self.health.proof(Instant::now());}
        result(terminal.unwrap_or("WMS_CONFIRM_RESPONSE_MISSING"),ClickEvidence::FinalClicked,recovered,true)
    }
    /// Read-only exact same-row proof after a missing terminal response. Does
    /// not click Confirm. The caller must not replay a final mutation.
    pub fn verify_exact_readback(&mut self,full_code:&str,suffix:&str)->bool{
        let code=full_code.trim().to_ascii_uppercase();
        if !valid_code(&code)||suffix.is_empty()||suffix.len()>32||!suffix.bytes().all(|b|b.is_ascii_digit())||!code.ends_with(suffix){return false;}
        if self.reload_confirm(Duration::from_secs(5),Reload::Readback).is_err(){return false;}
        let Ok(observed)=self.search_many_exact(&[suffix.into()])else{return false;};
        exact_readback_proven(&observed,&code,suffix)
    }
}
fn reload_progress_eligible(v:&Value)->bool{
    yes(v,"pageLoaded")&&!yes(v,"loginMarker")&&cdp::confirm_url(field(v,"url"))&&field(v,"navigationType").eq_ignore_ascii_case("reload")
}
type RecoveryCandidates=std::collections::BTreeMap<String,String>;
fn checkbox_recovery_candidates(scan:&crate::confirm_search::Search)->RecoveryCandidates{
    if scan.rows.values().any(|r|r.candidates.len()>1){return RecoveryCandidates::new();}
    scan.rows.iter().filter(|(_,r)|r.unselectable())
        .map(|(term,r)|(term.clone(),r.candidates[0].clone())).collect()
}
fn checkbox_recovery_settled(before:&RecoveryCandidates,after:&crate::confirm_search::Search)->bool{
    before.iter().all(|(term,code)|!after.rows.get(term).is_some_and(|r|
        r.candidates.len()==1&&r.candidates[0].eq_ignore_ascii_case(code)&&r.unselectable()))
}
fn checkbox_recovery_changed(before:&RecoveryCandidates,after:&crate::confirm_search::Search)->bool{
    before.iter().any(|(term,code)|after.rows.get(term).map_or(true,|r|
        r.candidates.is_empty()||(r.candidates.len()==1&&!r.candidates[0].eq_ignore_ascii_case(code))))
}
// Require the typed scan contract, a unique exact candidate and same-row
// positive proof. Missing, ambiguous or malformed data is never success.
fn exact_readback_proven(observed:&crate::confirm_search::Search,code:&str,suffix:&str)->bool{
    observed.rows.get(suffix).is_some_and(|row|
        row.candidates.len()==1&&row.candidates[0].eq_ignore_ascii_case(code)&&row.already_confirmed())
}
#[cfg(test)]
mod tests{
    #[test]fn d157_passive_health_clocks_and_idle(){
        let start=std::time::Instant::now();let sec=std::time::Duration::from_secs;
        let mut h=super::SessionHealth::new(start);
        h.sample=Some((start+sec(3600),true));
        assert_eq!(h.passive(start+sec(3599),true,true),None);
        h.activity(start+sec(3570));
        assert_eq!(h.passive(start+sec(3600),true,true),None);
        h.sample=Some((start+sec(3630),true));
        assert_eq!(h.passive(start+sec(3630),true,false),None);
        assert_eq!(h.passive(start+sec(3630),true,true),Some(true));
        assert_eq!(h.passive(start+sec(3630),true,true),None);
        h.reload(start+sec(4000));
        h.sample=Some((start+sec(11197),true));
        assert_eq!(h.passive(start+sec(11200),false,true),None);
        h.sample=Some((start+sec(11200),false));
        assert_eq!(h.passive(start+sec(11200),false,true),Some(false));
        assert_eq!(h.proof,start+sec(4000));assert_eq!(h.validation,start+sec(11200));
        h.proof(start+sec(12000));assert_eq!(h.activity,start+sec(12000));
    }
    use super::*;
    use serde_json::json;
    use std::collections::VecDeque;
    struct Mock{sent:Vec<String>,values:VecDeque<Result<Value,Error>>,id:u64}
    impl Wire for Mock{
        fn send(&mut self,s:&str)->Result<(),Error>{
            let v:Value=serde_json::from_str(s).unwrap();self.id=v["id"].as_u64().unwrap();
            self.sent.push(v.pointer("/params/expression").and_then(Value::as_str).unwrap_or("").into());Ok(())
        }
        fn receive(&mut self,_:Duration)->Result<Option<String>,Error>{
            let v=self.values.pop_front().ok_or(Error::Timeout)??;
            Ok(Some(json!({"id":self.id,"result":{"result":{"value":v.to_string()}}}).to_string()))
        }
    }
    fn valid_ready()->Value{json!({"ready":true,"pageLoaded":true,"url":cdp::CONFIRM_URL,"loginMarker":false})}
    fn browser(values:Vec<Result<Value,Error>>)->Browser<Mock>{
        Browser{client:Client::new(Mock{sent:vec![],values:values.into(),id:0}),arrival_proven:true,empty_recovery_used:false,health:SessionHealth::new(Instant::now())}
    }
    #[test]fn code_and_token_cannot_inject_script(){
        assert!(substitute_codes(BULK,&["PL123".into()],"abc123").unwrap().contains("\"PL123\""));
        assert!(substitute_codes(BULK,&["PL1');".into()],"abc").is_err());
        assert!(substitute_codes(POST,&["PL1".into()],"x'").is_err());
    }
    #[test]fn failed_primary_fence_never_evaluates_bulk(){
        let mut b=browser(vec![Ok(valid_ready()),Ok(json!({"result":"ALREADY_100"}))]);
        let out=b.confirm_exact(&["PL1".into()],800,false,||"test".into(),||false);
        assert_eq!(out,result("WMS_SESSION_REQUIRED",ClickEvidence::BeforeFinal,false,false));
        assert_eq!(b.client.into_wire().sent.len(),2);
    }
    #[test]fn unknown_mutation_response_never_retries_even_if_recovery_enabled(){
        let mut b=browser(vec![Ok(valid_ready()),Ok(json!({"result":"ALREADY_100"})),Err(Error::Timeout)]);
        let out=b.confirm_exact(&["PL1".into()],800,true,||"test".into(),||true);
        assert_eq!(out.evidence,ClickEvidence::Unknown);assert_eq!(out.result,"WMS_CONFIRM_RESPONSE_MISSING");
        assert_eq!(b.client.into_wire().sent.len(),3);
    }
    #[test]fn pre_wave_and_terminal_snapshots_use_existing_evaluations(){
        let mut b=browser(vec![Ok(valid_ready()),Ok(json!({"result":"ALREADY_100"})),
            Ok(json!({"finalClicked":true,"result":"CLICKED","diagnosticPage":{"rowCount":1,"checkboxCount":1}})),
            Ok(json!({"success":true,"diagnosticPage":{"rowCount":1}})),Ok(json!({"clean":true}))]);
        let out=b.confirm_exact(&["PL1".into()],800,true,||"test".into(),||true);
        assert_eq!(out,result("CONFIRMED",ClickEvidence::FinalClicked,false,true));
        let sent=b.client.into_wire().sent;
        assert_eq!(sent.len(),5);
        assert!(sent[2].contains("diagnosticPageState"));
        assert!(!sent[3].contains("__SUPRA_DIAG_SNAPSHOT__"));
    }
    #[test]fn v195_readback_already_confirmed_skips_search_click_and_recovery(){
        let raw=json!({"allCodeCount":1,"domFingerprint":"1:PL123","candidates":{"123":["PL123"]},"selectable":{"123":[]},"alreadyConfirmed":{"123":["PL123"]}});
        let mut b=browser(vec![Ok(valid_ready()),Ok(json!({"result":"ALREADY_100"})),Ok(valid_ready()),Ok(raw)]);
        let observed=b.search_many_exact(&["123".into()]).unwrap();
        assert!(exact_readback_proven(&observed,"PL123","123"));
        assert!(exact_readback_proven(&observed,"pl123","123"));
        assert!(!exact_readback_proven(&observed,"PL9123","123"));
        assert!(!exact_readback_proven(&observed,"PL123","999"));
        assert!(!observed.clicked&&!observed.reloaded);
        assert_eq!(b.client.into_wire().sent.len(),4);
    }
    #[test]fn d152_checkbox_recovery_keeps_exact_identity_and_blocks_changed_candidate(){
        use crate::confirm_search::Search;
        let terms=["123".into()];
        let scan=|codes:Vec<&str>,selectable:Vec<&str>|{
            Search::parse(&json!({"allCodeCount":codes.len(),"domFingerprint":"synthetic","candidates":{"123":codes},
                "selectable":{"123":selectable},"alreadyConfirmed":{"123":[]}}),&terms).unwrap()
        };
        let before=checkbox_recovery_candidates(&scan(vec!["PL123"],vec![]));
        assert_eq!(before.get("123").map(String::as_str),Some("PL123"));
        let still=scan(vec!["PL123"],vec![]);
        assert!(!checkbox_recovery_settled(&before,&still));
        assert!(!checkbox_recovery_changed(&before,&still));
        let same=scan(vec!["PL123"],vec!["PL123"]);
        assert!(checkbox_recovery_settled(&before,&same));
        assert!(!checkbox_recovery_changed(&before,&same));
        for changed in [scan(vec![],vec![]),scan(vec!["PL9123"],vec!["PL9123"])]{
            assert!(checkbox_recovery_settled(&before,&changed));
            assert!(checkbox_recovery_changed(&before,&changed));
        }
        let ambiguous=scan(vec!["PL123","PL9123"],vec![]);
        assert!(checkbox_recovery_candidates(&ambiguous).is_empty());
        assert!(!checkbox_recovery_changed(&before,&ambiguous));
    }
    #[test]fn d152_reload_extension_requires_current_canonical_navigation(){
        let mut v=valid_ready();v["navigationType"]=json!("reload");
        assert!(reload_progress_eligible(&v));
        v["loginMarker"]=json!(true);assert!(!reload_progress_eligible(&v));
        v["loginMarker"]=json!(false);v["navigationType"]=json!("navigate");
        assert!(!reload_progress_eligible(&v));
        v["navigationType"]=json!("reload");v["url"]=json!("https://example.invalid/");
        assert!(!reload_progress_eligible(&v));
    }
    #[test]fn v195_readback_requires_valid_unique_unselectable_positive_scan(){
        use crate::confirm_search::Search;
        let terms=["123".into()];
        for (codes,selectable,confirmed,count,expected) in [
            (vec!["PL123"],vec![],vec!["PL123"],1,true),
            (vec!["PL123"],vec!["PL123"],vec![],1,false),
            (vec!["PL123"],vec![],vec![],1,false),
            (vec!["PL123","PL9123"],vec![],vec!["PL123"],2,false),
            (vec![],vec![],vec![],0,false),
            (vec!["PL123"],vec![],vec!["PL123"],0,false),
        ]{
            let v=json!({"allCodeCount":count,"domFingerprint":"synthetic","candidates":{"123":codes},"selectable":{"123":selectable},"alreadyConfirmed":{"123":confirmed}});
            let actual=Search::parse(&v,&terms).is_ok_and(|s|exact_readback_proven(&s,"PL123","123"));
            assert_eq!(actual,expected);
        }
    }
    #[test]fn v195_prefinal_allowlist_and_terminal_error_are_not_replayed(){
        for reason in ["DIRTY_DIALOG_PRECLICK","FOREIGN_SELECTION","TARGET_PRECHECKED","CONFIRM_DIALOG_NOT_FOUND","CONFIRM_DIALOG_AMBIGUOUS","CONFIRM_DIALOG_TITLE_MISMATCH","CONFIRM_DIALOG_BODY_MISMATCH","CONFIRM_DIALOG_BUTTON_NOT_UNIQUE","CONFIRM_DIALOG_CLOSE_NOT_UNIQUE","CONFIRM_DIALOG_BUTTON_DISABLED"]{assert!(prefinal_recovery(reason));}
        for reason in ["ROW_NOT_FOUND","ROW_AMBIGUOUS","CHECKBOX_NOT_UNIQUE","CHECKBOX_VERIFY_FAILED","ROW_CHANGED","CONFIRM_BUTTON_NOT_UNIQUE","CONFIRM_BUTTON_DISABLED","CLICKED",""]{assert!(!prefinal_recovery(reason));}
        let mut b=browser(vec![Ok(valid_ready()),Ok(json!({"result":"ALREADY_100"})),
            Ok(json!({"finalClicked":true,"result":"CLICKED"})),Ok(json!({"rejected":true})),Ok(json!({"clean":true}))]);
        let out=b.confirm_exact(&["PL123".into()],800,true,||"test".into(),||true);
        assert_eq!(out,result("WMS_CONFIRM_ERROR_AFTER_CLICK",ClickEvidence::FinalClicked,false,true));
        assert_eq!(b.client.into_wire().sent.iter().filter(|s|s.contains("const targets = new Set")).count(),1);
        let mut b=browser(vec![Ok(valid_ready()),Ok(json!({"result":"ALREADY_100"})),
            Ok(json!({"finalClicked":false,"result":"DIRTY_DIALOG_PRECLICK"}))]);
        let out=b.confirm_exact(&["PL123".into()],800,false,||"test".into(),||true);
        assert_eq!(out,result("WMS_CONFIRM_ACTION_UNAVAILABLE",ClickEvidence::BeforeFinal,false,true));
        assert_eq!(b.client.into_wire().sent.len(),3);
    }
    #[test]fn final_click_requires_fresh_terminal_and_never_replays(){
        let mut b=browser(vec![Ok(valid_ready()),Ok(json!({"result":"ALREADY_100"})),
            Ok(json!({"finalClicked":true,"result":"CLICKED"})),Ok(json!({"success":true})),Ok(json!({"clean":true}))]);
        let out=b.confirm_exact(&["PL1".into()],800,true,||"test".into(),||true);
        assert_eq!(out,result("CONFIRMED",ClickEvidence::FinalClicked,false,true));
        assert_eq!(b.client.into_wire().sent.iter().filter(|s|s.contains("const targets = new Set")).count(),1);
    }
}
