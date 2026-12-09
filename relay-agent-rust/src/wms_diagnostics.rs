//! D160 local WMS diagnostics derived from existing CDP replies, never from
//! raw page text, account identity or request payload. Diagnostic state does
//! not grant authority or control retries, reloads, or Confirm outcomes.
use std::{cell::RefCell,collections::VecDeque,time::Instant};
use serde_json::Value;
use sha2::{Digest,Sha256};
const LIMIT:usize=256;
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub(crate) enum Metric{Epoch,Dirty,ReloadReason,ReloadIssuedAge,ReloadPassAge,ReloadResult,SearchInitialHash,SearchFinalHash,SearchFlags,SearchCodes,StepFlags,Selected,Baseline,TerminalBudget,TerminalElapsed,TerminalSamples,TerminalExceptions,TerminalSignal,FreshSuccess,FreshError,VisibleTerminal,SameBaseline,MutatedBaseline,NewTerminal,ConfirmedMarkers,TargetStage,TargetCount,TargetState,Dropped}
#[derive(Clone,Copy)]
pub(crate) enum Reload{Arrival=1,Targeted=2,EmptyRecovery=3,PreFinalRecovery=4,Readback=5}
#[derive(Default)]
struct Tracker{epoch:u64,dirty:bool,issued:Option<Instant>,passed:Option<Instant>,out:VecDeque<(Metric,u64)>,dropped:u64}
impl Tracker{
    fn record(&mut self,k:Metric,v:u64){
        if self.out.len()==LIMIT{self.out.pop_front();self.dropped=self.dropped.saturating_add(1);}
        self.out.push_back((k,v));
    }
    fn context(&mut self){
        self.record(Metric::Epoch,self.epoch);self.record(Metric::Dirty,u64::from(self.dirty));
        self.record(Metric::ReloadIssuedAge,age(self.issued));self.record(Metric::ReloadPassAge,age(self.passed));
    }
    fn begin_reload(&mut self,reason:Reload){
        self.epoch=self.epoch.saturating_add(1);self.issued=Some(Instant::now());
        self.record(Metric::ReloadReason,reason as u64);self.context();
    }
    fn end_reload(&mut self,ok:bool){
        if ok{self.passed=Some(Instant::now());self.dirty=false;}
        self.record(Metric::ReloadResult,u64::from(ok));self.context();
    }
}
fn age(at:Option<Instant>)->u64{at.map(|at|at.elapsed().as_millis().min(u64::MAX as u128) as u64).unwrap_or(u64::MAX)}
fn hash(s:&str)->u64{if s.is_empty(){return 0;}let h=Sha256::digest(s.as_bytes());let mut bytes=[0u8;8];bytes[2..].copy_from_slice(&h[..6]);u64::from_be_bytes(bytes)}
fn count(v:&Value,key:&str)->u64{v.get(key).and_then(Value::as_u64).unwrap_or(0).min(u32::MAX as u64)}
thread_local!{static TRACKER:RefCell<Tracker>=RefCell::new(Tracker::default());}
fn with(f:impl FnOnce(&mut Tracker)){TRACKER.with(|t|f(&mut t.borrow_mut()));}
pub(crate) fn reload_begin(reason:Reload){with(|t|t.begin_reload(reason));}
pub(crate) fn reload_end(ok:bool){with(|t|t.end_reload(ok));}
pub(crate) fn search(initial:&str,final_fp:&str,clicked:bool,reloaded:bool,codes:usize){
    with(|t|{t.context();t.record(Metric::SearchInitialHash,hash(initial));t.record(Metric::SearchFinalHash,hash(final_fp));
        t.record(Metric::SearchFlags,u64::from(clicked)|u64::from(reloaded)*2|u64::from(initial!=final_fp)*4);
        t.record(Metric::SearchCodes,codes as u64);});
}
const TARGET_KEYS:[&str;6]=["matches","checkboxes","enabled","checked","confirmedMarker","markerBeforeCheckbox"];
fn target_states(v:&Value)->Option<Vec<u64>>{
    let rows=v.get("diagnosticTargets")?.as_array()?;
    if rows.len()>15{return None;}
    rows.iter().enumerate().map(|(i,row)|{
        let mut packed=i as u64;
        for (j,key) in TARGET_KEYS.iter().enumerate(){
            let n=row.get(key)?.as_u64()?.min(1023);packed|=n<<(4+j*10);
        }
        Some(packed)
    }).collect()
}
fn record_targets(t:&mut Tracker,stage:u64,states:Option<Vec<u64>>){
    t.record(Metric::TargetStage,stage);
    if let Some(states)=states{
        t.record(Metric::TargetCount,states.len()as u64);
        for state in states{t.record(Metric::TargetState,state);}
    }else{t.record(Metric::TargetCount,u64::MAX);}
}
pub(crate) fn step(v:Option<&Value>,recovery:bool){
    with(|t|{
        let click=v.and_then(|v|v.get("finalClicked")).and_then(Value::as_bool);
        t.record(Metric::StepFlags,u64::from(recovery)*4+match click{Some(false)=>0,Some(true)=>1,None=>2});
        if let Some(v)=v{t.record(Metric::Selected,count(v,"selectedCount"));t.record(Metric::Baseline,count(v,"baselineTerminalCount"));}
        record_targets(t,if recovery{2}else{1},v.and_then(target_states));
        // Unknown mutation response is conservatively dirty, never replayed.
        if click!=Some(false){t.dirty=true;}t.context();
    });
}
const MAXIMA:[(Metric,&str);7]=[(Metric::FreshSuccess,"freshSuccessCount"),(Metric::FreshError,"freshErrorCount"),
    (Metric::VisibleTerminal,"visibleTerminalCount"),(Metric::SameBaseline,"sameBaselineCount"),
    (Metric::MutatedBaseline,"mutatedBaselineCount"),(Metric::NewTerminal,"newTerminalCount"),
    (Metric::ConfirmedMarkers,"confirmedMarkerTargetCount")];
pub(crate) struct Terminal{start:Instant,budget:u64,samples:u64,exceptions:u64,signal:Option<u64>,max:[u64;7],targets:Option<Vec<u64>>}
impl Terminal{
    pub(crate) fn new(budget:u64)->Self{Self{start:Instant::now(),budget,samples:0,exceptions:0,signal:None,max:[0;7],targets:None}}
    pub(crate) fn sample(&mut self,v:&Value){
        self.samples=self.samples.saturating_add(1);
        if let Some(states)=target_states(v){self.targets=Some(states);}
        for (i,(_,key)) in MAXIMA.iter().enumerate(){self.max[i]=self.max[i].max(count(v,key));}
    }
    pub(crate) fn exception(&mut self){self.exceptions=self.exceptions.saturating_add(1);}
    pub(crate) fn signal(&mut self){if self.signal.is_none(){self.signal=Some(age(Some(self.start)));}}
    pub(crate) fn finish(self){
        with(|t|{
            t.record(Metric::TerminalBudget,self.budget);t.record(Metric::TerminalElapsed,age(Some(self.start)));
            t.record(Metric::TerminalSamples,self.samples);t.record(Metric::TerminalExceptions,self.exceptions);
            t.record(Metric::TerminalSignal,self.signal.unwrap_or(u64::MAX));
            for (i,(metric,_)) in MAXIMA.into_iter().enumerate(){t.record(metric,self.max[i]);}
            record_targets(t,3,self.targets);t.context();
        });
    }
}
#[cfg(windows)]
pub(crate) fn flush(log:&crate::windows_logs::Log){
    use crate::windows_logs::Code;
    let records=TRACKER.with(|t|{let mut t=t.borrow_mut();let mut records=std::mem::take(&mut t.out);
        if t.dropped>0{records.push_back((Metric::Dropped,std::mem::take(&mut t.dropped)));}records});
    for (metric,value) in records{let code=match metric{Metric::Epoch=>Code::WmsEpoch,Metric::Dirty=>Code::WmsDirty,Metric::ReloadReason=>Code::WmsReloadReason,Metric::ReloadIssuedAge=>Code::WmsReloadIssuedAge,Metric::ReloadPassAge=>Code::WmsReloadPassAge,Metric::ReloadResult=>Code::WmsReloadResult,Metric::SearchInitialHash=>Code::WmsSearchInitialHash,Metric::SearchFinalHash=>Code::WmsSearchFinalHash,Metric::SearchFlags=>Code::WmsSearchFlags,Metric::SearchCodes=>Code::WmsSearchCodes,Metric::StepFlags=>Code::WmsStepFlags,Metric::Selected=>Code::WmsSelected,Metric::Baseline=>Code::WmsBaseline,Metric::TerminalBudget=>Code::WmsTerminalBudget,Metric::TerminalElapsed=>Code::WmsTerminalElapsed,Metric::TerminalSamples=>Code::WmsTerminalSamples,Metric::TerminalExceptions=>Code::WmsTerminalExceptions,Metric::TerminalSignal=>Code::WmsTerminalSignal,Metric::FreshSuccess=>Code::WmsFreshSuccess,Metric::FreshError=>Code::WmsFreshError,Metric::VisibleTerminal=>Code::WmsVisibleTerminal,Metric::SameBaseline=>Code::WmsSameBaseline,Metric::MutatedBaseline=>Code::WmsMutatedBaseline,Metric::NewTerminal=>Code::WmsNewTerminal,Metric::ConfirmedMarkers=>Code::WmsConfirmedMarkers,Metric::TargetStage=>Code::WmsTargetStage,Metric::TargetCount=>Code::WmsTargetCount,Metric::TargetState=>Code::WmsTargetState,Metric::Dropped=>Code::WmsDropped};log.record(code,value);}
}
#[cfg(test)]
mod tests{
    use super::*;
    use serde_json::json;
    #[test]fn epochs_dirty_and_ages_follow_real_reload_proof(){
        let mut t=Tracker::default();t.dirty=true;t.begin_reload(Reload::Arrival);t.end_reload(false);
        assert!(t.dirty&&t.passed.is_none());assert_eq!(t.epoch,1);
        t.begin_reload(Reload::Readback);t.end_reload(true);assert!(!t.dirty&&t.passed.is_some());assert_eq!(t.epoch,2);
        assert_eq!(age(None),u64::MAX);
    }
    #[test]fn target_diagnostics_are_bounded_typed_and_stage_specific(){
        let row=json!({"matches":2,"checkboxes":3,"enabled":4,"checked":5,"confirmedMarker":6,"markerBeforeCheckbox":2000,"raw":"not-logged"});
        let v=json!({"diagnosticTargets":[row]});
        let packed=target_states(&v).unwrap()[0];
        assert_eq!(packed&15,0);
        for (i,n) in [2u64,3,4,5,6,1023].into_iter().enumerate(){assert_eq!((packed>>(4+i*10))&1023,n);}
        assert!(target_states(&json!({"diagnosticTargets":[{}]})).is_none());
        assert!(target_states(&json!({"diagnosticTargets":vec![v["diagnosticTargets"][0].clone();16]})).is_none());
        let mut t=Tracker::default();record_targets(&mut t,1,Some(vec![packed]));record_targets(&mut t,3,None);
        assert_eq!(t.out.into_iter().collect::<Vec<_>>(),vec![(Metric::TargetStage,1),(Metric::TargetCount,1),(Metric::TargetState,packed),(Metric::TargetStage,3),(Metric::TargetCount,u64::MAX)]);
    }
    #[test]fn bounded_terminal_counts_and_no_raw_content(){
        TRACKER.with(|t|*t.borrow_mut()=Tracker::default());
        step(None,false);let mut terminal=Terminal::new(800);
        terminal.sample(&json!({"freshSuccessCount":2,"visibleTerminalCount":4,"raw":"synthetic"}));
        terminal.sample(&json!({"freshSuccessCount":1,"visibleTerminalCount":6}));
        terminal.exception();terminal.signal();terminal.finish();
        TRACKER.with(|t|{let t=t.borrow();assert!(t.dirty);
            assert!(t.out.contains(&(Metric::FreshSuccess,2)));assert!(t.out.contains(&(Metric::VisibleTerminal,6)));
            assert!(t.out.contains(&(Metric::TerminalSamples,2)));assert!(t.out.contains(&(Metric::TerminalExceptions,1)));});
        assert_eq!(hash("abc"),0xba7816bf8f01);
        let mut t=Tracker::default();for _ in 0..LIMIT+2{t.record(Metric::Dirty,0);}
        assert_eq!(t.out.len(),LIMIT);assert_eq!(t.dropped,2);
    }
}
