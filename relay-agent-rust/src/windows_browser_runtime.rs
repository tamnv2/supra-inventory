//! Explicit, authenticated Web Agent session. No HA, request queue, SKU
//! processing or Confirm mutations are activated by this UI integration.
#![cfg(windows)]
use crate::{browser_dom::Browser,cdp,windows_cdp::Socket,windows_host_process::OwnedHost,
    windows_host_window::HostWindow,windows_runtime::{SessionRuntime,Error}};
use serde_json::Value;
use std::{thread,time::{Duration,Instant}};

#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum ViewStatus{LoginRequired,ConfirmDomReady,Loading,Unknown}
impl ViewStatus{
    fn classify(v:&Value)->Self{
        if v.get("loginMarker").and_then(Value::as_bool)==Some(true){return Self::LoginRequired;}
        if !v.get("url").and_then(Value::as_str).is_some_and(cdp::confirm_url){return Self::Unknown;}
        if v.get("ready").and_then(Value::as_bool)==Some(true)&&v.get("pageLoaded").and_then(Value::as_bool)==Some(true){
            Self::ConfirmDomReady
        }else{Self::Loading}
    }
    pub fn text(self)->&'static str{
        match self{
            Self::LoginRequired=>"Web Agent cần đăng nhập Supra.",
            Self::ConfirmDomReady=>"Web Confirm đã tải DOM; nghiệp vụ tự động chưa kích hoạt.",
            Self::Loading=>"Web Confirm đang tải.",
            Self::Unknown=>"Chưa xác minh được trang Web Confirm.",
        }
    }
}
pub struct WebSession{
    host:OwnedHost,window:HostWindow,protected:bool,browser:Option<Browser<Socket>>,operational:bool,
}
impl WebSession{
    pub fn open(runtime:&mut SessionRuntime<'_>)->Result<Self,Error>{
        let mut host=runtime.start_owned_host()?;
        let start=Instant::now();
        let window=loop{
            if let Ok(w)=host.window(){break w;}
            if start.elapsed()>=Duration::from_secs(10){return Err(Error::BrowserUnavailable);}
            thread::sleep(Duration::from_millis(100));
        };
        window.protect().map_err(|_|Error::BrowserUnavailable)?;
        Ok(Self{host,window,protected:true,browser:None,operational:false})
    }
    pub fn window(&self)->HostWindow{self.window.clone()}
    pub fn protected(&self)->bool{self.protected}
    pub fn protect(&mut self)->Result<(),Error>{
        self.window.protect().map_err(|_|Error::BrowserUnavailable)?;
        self.protected=true;Ok(())
    }
    pub fn unlock(&mut self,runtime:&mut SessionRuntime<'_>,password:&str)->Result<(),Error>{
        runtime.unlock_owned_host(&self.window,password)?;
        self.protected=false;self.operational=false;
        if let Some(b)=self.browser.as_mut(){b.invalidate();}
        Ok(())
    }
    /// Only a user-requested, read-only DOM probe. Keep the current Host
    /// alive on CDP loss; do not relaunch, reload, or infer operational READY.
    pub fn probe(&mut self,runtime:&mut SessionRuntime<'_>)->Result<ViewStatus,Error>{
        if let Err(e)=runtime.require_current(){
            let _=self.protect();self.browser=None;self.operational=false;return Err(e);
        }
        if self.browser.is_none(){
            let client=self.host.attach().map_err(|_|Error::BrowserUnavailable)?;
            self.browser=Some(Browser::new(client));
        }
        match self.browser.as_mut().ok_or(Error::BrowserUnavailable)?.readiness(){
            Ok(v)=>Ok(ViewStatus::classify(&v)),
            Err(_)=>{self.browser=None;self.operational=false;Err(Error::BrowserUnavailable)}
        }
    }
    /// Use v195's real arrival/reload barrier, not displayed DOM status.
    /// Only the protected owned Host can admit native Confirm processing.
    pub(crate) fn prepare_confirm(&mut self)->Result<(&mut Browser<Socket>,crate::confirm_pipeline::Readiness),Error>{
        if !self.protected{return Err(Error::BrowserUnavailable);}
        if self.browser.is_none(){
            let client=self.host.attach().map_err(|_|Error::BrowserUnavailable)?;
            self.browser=Some(Browser::new(client));self.operational=false;
        }
        let proof=(||{
            let b=self.browser.as_mut().ok_or(Error::BrowserUnavailable)?;
            // A login/loading page is a valid degraded receiver state, not
            // a CDP failure. Never reload it or lose the owned Host.
            let first=b.readiness().map_err(|_|Error::BrowserUnavailable)?;
            if ViewStatus::classify(&first)!=ViewStatus::ConfirmDomReady{return Ok(first);}
            if !self.operational{
                b.establish().map_err(|_|Error::BrowserUnavailable)?;
                return b.readiness().map_err(|_|Error::BrowserUnavailable);
            }
            Ok(first)
        })();
        let v=match proof{Ok(v)=>v,Err(e)=>{self.browser=None;self.operational=false;return Err(e);}};
        let status=ViewStatus::classify(&v);
        self.operational=status==ViewStatus::ConfirmDomReady;
        if !self.operational{if let Some(b)=self.browser.as_mut(){b.invalidate();}}
        let ready=crate::confirm_pipeline::Readiness{ready:self.operational,login_required:status==ViewStatus::LoginRequired,ready_standby:false,
            recent_populated_view:self.operational&&v.get("picklistCodeCount").and_then(Value::as_u64).unwrap_or(0)>0,degraded:!self.operational};
        Ok((self.browser.as_mut().ok_or(Error::BrowserUnavailable)?,ready))
    }
    pub fn stop(&mut self)->Result<(),Error>{
        self.browser=None;self.operational=false;self.host.stop().map(|_|()).map_err(|_|Error::BrowserStopUnverified)
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    use serde_json::json;
    #[test]fn dom_status_never_claims_operational_readiness(){
        assert_eq!(ViewStatus::classify(&json!({"url":cdp::CONFIRM_URL,"ready":true,"pageLoaded":true})),ViewStatus::ConfirmDomReady);
        assert_eq!(ViewStatus::classify(&json!({"url":cdp::CONFIRM_URL,"ready":true,"pageLoaded":true,"loginMarker":true})),ViewStatus::LoginRequired);
        assert_eq!(ViewStatus::classify(&json!({"url":cdp::CONFIRM_URL,"ready":false})),ViewStatus::Loading);
        assert_eq!(ViewStatus::classify(&json!({"url":"https://example.invalid/","ready":true,"pageLoaded":true})),ViewStatus::Unknown);
        assert!(ViewStatus::ConfirmDomReady.text().contains("chưa kích hoạt"));
    }
}
