//! D160 local WMS diagnostics derived from existing CDP replies, never from
//! raw page text, account identity or request payload. Diagnostic state does
//! not grant authority or control retries, reloads, or Confirm outcomes.
use std::{cell::RefCell,collections::VecDeque,time::Instant};
use serde_json::Value;
use sha2::{Digest,Sha256};
const LIMIT:usize=256;
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub(crate) enum Metric{Epoch,Dirty,ReloadReason,ReloadIssuedAge,ReloadPassAge,ReloadResult,SearchInitialHash,SearchFinalHash,SearchFlags,SearchCodes,StepFlags,Selected,Baseline,TerminalBudget,TerminalElapsed,TerminalSamples,TerminalExceptions,TerminalSignal,FreshSuccess,FreshError,VisibleTerminal,SameBaseline,MutatedBaseline,NewTerminal,ConfirmedMarkers,TargetStage,TargetCount,TargetState,PageStage,PageSize,PageCountsA,PageCountsB,Dropped}
#[derive(Clone,Copy)]
pub(crate) enum Reload{Arrival=1,Targeted=2,EmptyRecovery=3,PreFinalRecovery=4,Readback=5}
#[derive(Default)]
struct Tracker{epoch:u64,dirty:bool,page_size:Option<u64>,issued:Option<Instant>,passed:Option<Instant>,out:VecDeque<(Metric,u64)>,dropped:u64}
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
        self.epoch=self.epoch.saturating_add(1);self.issued=Some(Instant::now());self.page_size=None;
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
pub(crate) fn reload_page(ok:bool,v:Option<&Value>){with(|t|page(t,if ok{4}else{5},v));}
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
// v195 WMS_PAGE: numeric-only projection of the existing evaluation reply.
const PAGE_KEYS:[&str;8]=["rowCount","picklistCodeCount","checkboxCount","disabledCheckboxCount","dialogCount","successSurfaceCount","errorSurfaceCount","reserved"];
fn pack_page(v:Option<&Value>,offset:usize)->u64{
    (0..4).fold(0,|packed,i|{
        let key=PAGE_KEYS[offset+i];
        let n=if key=="reserved"{65535}else{v.and_then(|v|v.get(key)).and_then(Value::as_u64).map(|n|n.min(65534)).unwrap_or(65535)};
        packed|(n<<(i*16))
    })
}
fn page(t:&mut Tracker,stage:u64,v:Option<&Value>){
    t.record(Metric::PageStage,stage);
    let size=v.and_then(|v|v.get("pageSize")).and_then(Value::as_u64).filter(|n|matches!(*n,5|7|10|25|50|100));
    t.record(Metric::PageSize,size.or(t.page_size).unwrap_or(u64::MAX));
    t.record(Metric::PageCountsA,pack_page(v,0));t.record(Metric::PageCountsB,pack_page(v,4));
}
pub(crate) fn page_size(proven:bool){with(|t|t.page_size=proven.then_some(100));}
pub(crate) fn step(v:Option<&Value>,recovery:bool){
    with(|t|{
        let click=v.and_then(|v|v.get("finalClicked")).and_then(Value::as_bool);
        t.record(Metric::StepFlags,u64::from(recovery)*4+match click{Some(false)=>0,Some(true)=>1,None=>2});
        if let Some(v)=v{t.record(Metric::Selected,count(v,"selectedCount"));t.record(Metric::Baseline,count(v,"baselineTerminalCount"));}
        record_targets(t,if recovery{2}else{1},v.and_then(target_states));
        // Record PRE_CONFIRM_WAVE even for an unavailable response. The
        // snapshot was computed before any possible mutation, never afterward.
        let stage=if v.is_some_and(|v|v.get("result").and_then(Value::as_str)==Some("DIRTY_DIALOG_PRECLICK")){1}
            else if recovery{7}else{6};
        page(t,stage,v.and_then(|v|v.get("diagnosticPage")));
        // Unknown mutation response is conservatively dirty, never replayed.
        if click!=Some(false){t.dirty=true;}t.context();
    });
}
const MAXIMA:[(Metric,&str);7]=[(Metric::FreshSuccess,"freshSuccessCount"),(Metric::FreshError,"freshErrorCount"),
    (Metric::VisibleTerminal,"visibleTerminalCount"),(Metric::SameBaseline,"sameBaselineCount"),
    (Metric::MutatedBaseline,"mutatedBaselineCount"),(Metric::NewTerminal,"newTerminalCount"),
    (Metric::ConfirmedMarkers,"confirmedMarkerTargetCount")];
pub(crate) struct Terminal{start:Instant,budget:u64,samples:u64,exceptions:u64,signal:Option<u64>,max:[u64;7],targets:Option<Vec<u64>>,page:Option<(u64,u64)>}
impl Terminal{
    pub(crate) fn new(budget:u64)->Self{Self{start:Instant::now(),budget,samples:0,exceptions:0,signal:None,max:[0;7],targets:None,page:None}}
    pub(crate) fn sample(&mut self,v:&Value){
        self.samples=self.samples.saturating_add(1);
        if let Some(states)=target_states(v){self.targets=Some(states);}
        if let Some(p)=v.get("diagnosticPage").filter(|p|p.is_object()){self.page=Some((pack_page(Some(p),0),pack_page(Some(p),4)));}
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
            record_targets(t,3,self.targets);
            // No last snapshot means unavailable, not a zero-count page.
            t.record(Metric::PageStage,if self.signal.is_some(){2}else{3});
            t.record(Metric::PageSize,t.page_size.unwrap_or(u64::MAX));
            let (a,b)=self.page.unwrap_or((u64::MAX,u64::MAX));
            t.record(Metric::PageCountsA,a);t.record(Metric::PageCountsB,b);t.context();
        });
    }
}
#[cfg(windows)]
pub(crate) fn flush(log:&crate::windows_logs::Log){
    use crate::windows_logs::Code;
    let records=TRACKER.with(|t|{let mut t=t.borrow_mut();let mut records=std::mem::take(&mut t.out);
        if t.dropped>0{records.push_back((Metric::Dropped,std::mem::take(&mut t.dropped)));}records});
    for (metric,value) in records{let code=match metric{Metric::Epoch=>Code::WmsEpoch,Metric::Dirty=>Code::WmsDirty,Metric::ReloadReason=>Code::WmsReloadReason,Metric::ReloadIssuedAge=>Code::WmsReloadIssuedAge,Metric::ReloadPassAge=>Code::WmsReloadPassAge,Metric::ReloadResult=>Code::WmsReloadResult,Metric::SearchInitialHash=>Code::WmsSearchInitialHash,Metric::SearchFinalHash=>Code::WmsSearchFinalHash,Metric::SearchFlags=>Code::WmsSearchFlags,Metric::SearchCodes=>Code::WmsSearchCodes,Metric::StepFlags=>Code::WmsStepFlags,Metric::Selected=>Code::WmsSelected,Metric::Baseline=>Code::WmsBaseline,Metric::TerminalBudget=>Code::WmsTerminalBudget,Metric::TerminalElapsed=>Code::WmsTerminalElapsed,Metric::TerminalSamples=>Code::WmsTerminalSamples,Metric::TerminalExceptions=>Code::WmsTerminalExceptions,Metric::TerminalSignal=>Code::WmsTerminalSignal,Metric::FreshSuccess=>Code::WmsFreshSuccess,Metric::FreshError=>Code::WmsFreshError,Metric::VisibleTerminal=>Code::WmsVisibleTerminal,Metric::SameBaseline=>Code::WmsSameBaseline,Metric::MutatedBaseline=>Code::WmsMutatedBaseline,Metric::NewTerminal=>Code::WmsNewTerminal,Metric::ConfirmedMarkers=>Code::WmsConfirmedMarkers,Metric::TargetStage=>Code::WmsTargetStage,Metric::TargetCount=>Code::WmsTargetCount,Metric::TargetState=>Code::WmsTargetState,Metric::PageStage=>Code::WmsPageStage,Metric::PageSize=>Code::WmsPageSize,Metric::PageCountsA=>Code::WmsPageCountsA,Metric::PageCountsB=>Code::WmsPageCountsB,Metric::Dropped=>Code::WmsDropped};log.record(code,value);}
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
    #[test]fn page_snapshot_preserves_zero_unavailable_and_dirty_timeout(){
        let v=json!({"rowCount":100,"picklistCodeCount":99,"checkboxCount":0,"disabledCheckboxCount":70000,
            "dialogCount":2,"successSurfaceCount":0,"errorSurfaceCount":1,"raw":"never logged"});
        let a=pack_page(Some(&v),0);let b=pack_page(Some(&v),4);
        assert_eq!([a&65535,(a>>16)&65535,(a>>32)&65535,a>>48],[100,99,0,65534]);
        assert_eq!([b&65535,(b>>16)&65535,(b>>32)&65535,b>>48],[2,0,1,65535]);
        assert_eq!(pack_page(None,0),u64::MAX);
        TRACKER.with(|t|*t.borrow_mut()=Tracker::default());page_size(true);
        step(Some(&json!({"result":"DIRTY_DIALOG_PRECLICK","finalClicked":false,"diagnosticPage":{"dialogCount":2}})),false);
        let mut terminal=Terminal::new(800);terminal.sample(&json!({"diagnosticPage":v}));terminal.finish();
        TRACKER.with(|t|{let t=t.borrow();assert!(t.out.contains(&(Metric::PageStage,1)));
            assert!(t.out.contains(&(Metric::PageStage,3)));assert!(t.out.contains(&(Metric::PageSize,100)));
            assert!(t.out.contains(&(Metric::PageCountsA,a)));assert!(t.out.contains(&(Metric::PageCountsB,b)));});
        reload_begin(Reload::Readback);
        TRACKER.with(|t|assert_eq!(t.borrow().page_size,None));
    }
    #[test]fn reload_and_pre_wave_page_stages_keep_proven_size_and_unknown(){
        TRACKER.with(|t|*t.borrow_mut()=Tracker::default());
        reload_begin(Reload::Arrival);reload_end(true);
        reload_page(true,Some(&json!({"pageSize":25,"rowCount":3,"picklistCodeCount":2})));
        page_size(true);
        step(Some(&json!({"finalClicked":false,"diagnosticPage":{"rowCount":9,"checkboxCount":4}})),false);
        reload_begin(Reload::Readback);reload_end(false);reload_page(false,None);
        TRACKER.with(|t|{let t=t.borrow();let rows=t.out.iter().copied().collect::<Vec<_>>();
            for (stage,size) in [(4,25),(6,100),(5,u64::MAX)]{
                let idx=rows.iter().position(|r|*r==(Metric::PageStage,stage)).unwrap();
                assert_eq!(rows[idx+1],(Metric::PageSize,size));
            }
            assert!(rows.contains(&(Metric::PageCountsA,u64::MAX)));
        });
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
