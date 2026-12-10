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
    host:OwnedHost,window:HostWindow,protected:bool,browser:Option<Browser<Socket>>,operational:bool,health_view:Option<(bool,bool,bool)>,monitor_health:Option<crate::windows_web_monitor::Health>,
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
        Ok(Self{host,window,protected:true,browser:None,operational:false,health_view:None,monitor_health:None})
    }
    /// Confirm the owned local Host/CDP is actually usable after a storage
    /// move. This does not assert logged-in WMS or operational PRIMARY.
    pub fn verify_storage_reopen(&mut self)->Result<(),Error>{
        let deadline=Instant::now()+Duration::from_secs(25);
        loop{
            if let Ok(client)=self.host.attach(){
                self.window.protect().map_err(|_|Error::BrowserUnavailable)?;
                self.browser=Some(Browser::new(client));self.operational=false;
                return Ok(());
            }
            if Instant::now()>=deadline{return Err(Error::BrowserUnavailable);}
            thread::sleep(Duration::from_millis(200));
        }
    }
    pub fn window(&self)->HostWindow{self.window.clone()}
    pub fn protected(&self)->bool{self.protected}
    pub fn operational_ready(&self)->bool{self.protected&&self.operational}
    pub fn passive_health(&mut self,primary:bool,idle:bool)->Option<bool>{
        if !self.operational_ready(){return None;}self.browser.as_mut()?.passive_health(primary,idle)
    }
    pub fn record_business_activity(&mut self){if let Some(b)=self.browser.as_mut(){b.record_business_activity();}}
    pub fn health_view(&self)->Option<(bool,bool,bool)>{if self.protected{self.health_view}else{None}}
    pub fn monitor_health(&self)->Option<crate::windows_web_monitor::Health>{if self.protected{self.monitor_health}else{None}}
    pub fn monitor_pid(&self)->u32{self.host.pid()}
    pub fn monitor_resource(&self)->Option<crate::windows_host_process::ResourceSample>{self.host.resource_sample().ok()}
    /// Real DOM/reload proof, not the displayed status or a login flag.
    pub fn refresh_business_readiness(&mut self)->bool{
        self.prepare_confirm().is_ok_and(|(_,proof)|proof.ready)
    }
    pub fn targeted_preflight(&mut self)->bool{
        if !self.operational_ready(){return false;}
        let ok=self.browser.as_mut().is_some_and(|b|b.targeted_preflight().is_ok());self.operational=ok;ok
    }
    pub fn protect(&mut self)->Result<(),Error>{
        self.window.protect().map_err(|_|Error::BrowserUnavailable)?;
        self.protected=true;self.operational=false;self.health_view=None;self.monitor_health=None;
        if let Some(b)=self.browser.as_mut(){b.invalidate();}
        Ok(())
    }
    pub fn unlock(&mut self,runtime:&mut SessionRuntime<'_>,password:&str)->Result<(),Error>{
        runtime.unlock_owned_host(&self.window,password)?;
        self.protected=false;self.operational=false;self.health_view=None;self.monitor_health=None;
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
        self.health_view=None;self.monitor_health=None;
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
        self.monitor_health=Some(crate::windows_web_monitor::Health::from_dom(&v,self.operational));
        self.health_view=Some((self.operational,status==ViewStatus::LoginRequired,self.operational&&v.get("picklistCodeCount").and_then(Value::as_u64).unwrap_or(0)>0));
        if !self.operational{if let Some(b)=self.browser.as_mut(){b.invalidate();}}
        let ready=crate::confirm_pipeline::Readiness{ready:self.operational,login_required:status==ViewStatus::LoginRequired,ready_standby:false,
            recent_populated_view:self.operational&&v.get("picklistCodeCount").and_then(Value::as_u64).unwrap_or(0)>0,degraded:!self.operational};
        Ok((self.browser.as_mut().ok_or(Error::BrowserUnavailable)?,ready))
    }
    /// The explicit manual operator path shares the same protected CDP
    /// browser and session fence. A selection is never a permission proof.
    pub fn manual_search(&mut self,runtime:&mut SessionRuntime<'_>,terms:&[String])
        ->Result<crate::confirm_search::ManualSelection,Error>{
        runtime.require_current()?;
        let (browser,ready)=self.prepare_confirm()?;
        if !ready.ready{return Err(Error::BrowserUnavailable);}
        let search=browser.search_many_manual(terms).map_err(|_|Error::BrowserUnavailable)?;
        runtime.require_current()?;
        crate::confirm_search::manual_selection(&search,terms).ok_or(Error::BrowserUnavailable)
    }
    pub fn manual_confirm(&mut self,runtime:&mut SessionRuntime<'_>,codes:&[String])
        ->Result<Vec<(String,&'static str)>,Error>{
        if codes.is_empty()||codes.len()>50{return Err(Error::BrowserUnavailable);}
        runtime.require_current()?;
        let (browser,ready)=self.prepare_confirm()?;
        if !ready.ready{return Err(Error::BrowserUnavailable);}
        let mut results=Vec::new();
        let mut seen=std::collections::HashSet::new();
        for code in codes{
            if !seen.insert(code.clone()){continue;}
            // Keep the actual reason so the owner can invalidate a replaced
            // session. Do not turn a failed fence into a success or retry.
            let mut failure=None;
            let status=crate::confirm_search::manual_confirm_one(browser,code,
                &mut ||crate::windows_session::fresh_guid().unwrap_or_default(),
                &mut ||match runtime.require_current(){Ok(())=>true,Err(e)=>{failure=Some(e);false}});
            if let Some(e)=failure{return Err(e);}
            results.push((code.clone(),status));
        }
        Ok(results)
    }
    /// The main worker alone opens the fixed read-only side page. Transfer
    /// only the verified side socket; never the main browser/client.
    pub fn begin_sku_side(&mut self)->Result<(),crate::sku_publish::Error>{
        use crate::sku_publish::Error as E;
        if !self.operational_ready(){return Err(E::WorkerRejected);}
        self.close_sku_side()?;
        self.browser.as_mut().ok_or(E::WorkerRejected)?.open_sku_side().map_err(|_|E::WorkerTransport)
    }
    pub fn attach_sku_side(&mut self)->Result<SkuSide,crate::sku_publish::Error>{
        use crate::sku_publish::Error as E;
        if !self.operational_ready(){return Err(E::WorkerRejected);}
        let socket=self.host.attach_sku().map_err(|_|E::WorkerTransport)?;
        Ok(SkuSide{socket:Some(socket),window:self.window.clone(),closed:false})
    }
    pub fn close_sku_side(&mut self)->Result<(),crate::sku_publish::Error>{
        if self.window.close_sku_side().is_err(){self.operational=false;return Err(crate::sku_publish::Error::WorkerRejected);}Ok(())
    }
    /// The fixed read-only WMS child uses the same protected profile. Close
    /// its controller on every outcome, including partial creation/timeouts.
    pub fn export_sku(&mut self,mut still:impl FnMut()->bool)->Result<crate::sku_workbook::Workbook,crate::sku_publish::Error>{
        use crate::sku_publish::Error as E;
        if !still()||!self.operational_ready(){return Err(E::WorkerRejected);}
        self.window.close_sku_side().map_err(|_|E::WorkerRejected)?;
        let result=(||{
            self.browser.as_mut().ok_or(E::WorkerRejected)?.open_sku_side().map_err(|_|E::WorkerTransport)?;
            let deadline=Instant::now()+Duration::from_secs(105);
            let mut socket=loop{
                if !still()||Instant::now()>=deadline{return Err(E::WorkerRejected);}
                if let Ok(s)=self.host.attach_sku(){break s;}
                thread::sleep(Duration::from_millis(150));
            };
            let headers=crate::sku_export::capture(&mut socket,&mut still,deadline).map_err(|_|E::WorkerTransport)?;
            drop(socket);
            let data=crate::windows_http::download_sku(&headers,&mut still)?;
            crate::sku_workbook::parse(&data).map_err(|_|E::InvalidWorkbook)
        })();
        if self.window.close_sku_side().is_err(){
            self.operational=false;
            return Err(E::WorkerRejected);
        }
        result
    }
    pub fn stop(&mut self)->Result<(),Error>{
        self.browser=None;self.operational=false;self.host.stop().map(|_|()).map_err(|_|Error::BrowserStopUnverified)
    }
}
/// Exclusive side socket stays in the Agent process, with fixed capture
/// and download scope. No authority or raw headers escape this task.
pub struct SkuSide{socket:Option<Socket>,window:HostWindow,closed:bool}
impl SkuSide{
    pub fn export_until(mut self,deadline:Instant,mut still:impl FnMut()->bool)->Result<crate::sku_workbook::Workbook,crate::sku_publish::Error>{
        use crate::sku_publish::Error as E;
        let result=(||{
            if !still()||Instant::now()>=deadline{return Err(E::WorkerRejected);}
            let mut socket=self.socket.take().ok_or(E::WorkerRejected)?;
            let headers=crate::sku_export::capture(&mut socket,&mut still,deadline).map_err(|_|E::WorkerTransport)?;
            drop(socket);
            let data=crate::windows_http::download_sku(&headers,&mut still)?;
            if !still(){return Err(E::WorkerRejected);}
            crate::sku_workbook::parse(&data).map_err(|_|E::InvalidWorkbook)
        })();
        if self.window.close_sku_side().is_err(){return Err(E::WorkerRejected);}
        self.closed=true;result
    }
}
impl Drop for SkuSide{fn drop(&mut self){self.socket=None;if !self.closed{let _=self.window.close_sku_side();}}}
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
