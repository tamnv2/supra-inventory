//! v195 E175 capability classification and D171 network epoch.
//! One OS notification and at most one two-endpoint read-only probe per
//! authenticated network epoch or explicit refresh. No SSID, IP or
//! credential is persisted or logged; classification is never HA authority.
#![cfg(windows)]
use crate::auth::AuthenticatedSession;
use std::{ffi::c_void,io,ptr,sync::{Arc,atomic::{AtomicU64,Ordering}},thread::{self,JoinHandle}};
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub(crate) enum Reachability{Ready,Unreachable,Unknown}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Mode{Full,Office,Restricted,Unavailable,Unknown}
impl Mode{
    fn classify(f:Reachability,w:Reachability)->Self{
        use Reachability::*;
        match (f,w){(Ready,Ready)=>Self::Full,(Ready,Unreachable)=>Self::Office,
            (Unreachable,Ready)=>Self::Restricted,(Unreachable,Unreachable)=>Self::Unavailable,_=>Self::Unknown}
    }
    pub fn wire(self)->&'static str{match self{Self::Full=>"INTERNET",Self::Office=>"OFFICE",_=>"UNKNOWN"}}
    pub fn text(self)->&'static str{match self{Self::Full=>"Mạng: Bình thường",Self::Office=>"Mạng: Chỉ truy cập được Firebase",
        Self::Restricted=>"Mạng: Chỉ truy cập được Cloudflare",Self::Unavailable=>"Mạng: Không truy cập được",Self::Unknown=>"Mạng: Chưa xác định"}}
    pub fn blocks_worker(self)->bool{matches!(self,Self::Office|Self::Unavailable)}
}
type Wake=Arc<dyn Fn()+Send+Sync>;
struct Callback{epoch:Arc<AtomicU64>,wake:Wake}
#[link(name="iphlpapi")]
extern "system"{
    fn NotifyUnicastIpAddressChange(family:u16,callback:Option<unsafe extern "system" fn(*mut c_void,*const c_void,u32)>,
        context:*mut c_void,initial:u8,handle:*mut *mut c_void)->u32;
    fn CancelMibChangeNotify2(handle:*mut c_void)->u32;
}
unsafe extern "system" fn changed(context:*mut c_void,_row:*const c_void,_kind:u32){
    if context.is_null(){return;}
    let c=&*(context as *const Callback);
    c.epoch.fetch_add(1,Ordering::AcqRel);
    (c.wake)();
}
struct Watch{handle:*mut c_void,context:*mut Callback}
impl Watch{
    fn start(epoch:Arc<AtomicU64>,wake:Wake)->io::Result<Self>{
        let context=Box::into_raw(Box::new(Callback{epoch,wake}));
        let mut handle=ptr::null_mut();
        let result=unsafe{NotifyUnicastIpAddressChange(0,Some(changed),context.cast(),0,&mut handle)};
        if result!=0{unsafe{drop(Box::from_raw(context));}return Err(io::Error::from_raw_os_error(result as i32));}
        Ok(Self{handle,context})
    }
}
impl Drop for Watch{
    fn drop(&mut self){
        // Cancellation waits for callbacks to finish. On cancellation
        // failure, retain callback memory rather than risk a native UAF.
        if unsafe{CancelMibChangeNotify2(self.handle)}==0{unsafe{drop(Box::from_raw(self.context));}}
    }
}
pub struct Runtime{
    _watch:Watch,epoch:Arc<AtomicU64>,seen:u64,mode:Mode,wake:Wake,
    due:bool,task:Option<JoinHandle<(u64,Mode)>>,
}
impl Runtime{
    pub fn start(wake:Wake)->io::Result<Self>{
        let epoch=Arc::new(AtomicU64::new(1));let watch=Watch::start(epoch.clone(),wake.clone())?;
        Ok(Self{_watch:watch,epoch,seen:1,mode:Mode::Unknown,wake,due:true,task:None})
    }
    pub fn epoch(&self)->(Arc<AtomicU64>,u64){(self.epoch.clone(),self.seen)}
    pub fn mode(&self)->Mode{if self.epoch.load(Ordering::Acquire)==self.seen{self.mode}else{Mode::Unknown}}
    pub fn working(&self)->bool{self.task.is_some()}
    pub fn observe_epoch(&mut self)->bool{
        let now=self.epoch.load(Ordering::Acquire);
        if now==self.seen{return false;}
        self.seen=now;self.mode=Mode::Unknown;self.due=true;true
    }
    pub fn request_refresh(&mut self){
        if self.task.is_none(){self.mode=Mode::Unknown;self.due=true;}
    }
    pub fn needs_probe(&self)->bool{self.due&&self.task.is_none()}
    pub fn begin(&mut self,session:Arc<AuthenticatedSession>)->io::Result<()>{
        if !self.needs_probe(){return Ok(());}
        let epoch=self.seen;let wake=self.wake.clone();
        let task=thread::Builder::new().name("supra-network-capability".into()).spawn(move||{
            let (fire,worker)=thread::scope(|s|{
                let f=s.spawn(||crate::windows_http::probe_firestore_capability(&session.id_token));
                let w=s.spawn(||crate::windows_http::probe_worker_capability(&session.id_token));
                (f.join().unwrap_or(Reachability::Unknown),w.join().unwrap_or(Reachability::Unknown))
            });
            wake();(epoch,Mode::classify(fire,worker))
        })?;
        self.task=Some(task);self.due=false;Ok(())
    }
    pub fn reap(&mut self)->bool{
        if !self.task.as_ref().is_some_and(|t|t.is_finished()){return false;}
        let Some(task)=self.task.take()else{return false;};
        if let Ok((epoch,mode))=task.join(){
            if epoch==self.seen&&epoch==self.epoch.load(Ordering::Acquire){self.mode=mode;return true;}
        }
        self.mode=Mode::Unknown;true
    }
}
impl Drop for Runtime{
    fn drop(&mut self){if let Some(t)=self.task.take(){let _=t.join();}}
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn auth_and_service_errors_never_classify_as_office(){
        use Reachability::*;
        assert_eq!(Mode::classify(Ready,Unknown),Mode::Unknown);
        assert_eq!(Mode::classify(Ready,Unreachable),Mode::Office);
        assert_eq!(Mode::classify(Unreachable,Ready),Mode::Restricted);
        assert_eq!(Mode::classify(Unreachable,Unreachable),Mode::Unavailable);
        assert_eq!(Mode::classify(Ready,Ready).wire(),"INTERNET");
        assert!(Mode::Office.blocks_worker());
    }
}
