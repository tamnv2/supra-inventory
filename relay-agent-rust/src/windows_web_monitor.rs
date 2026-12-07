//! v195 D173 E141. Read the already-observed protected DOM and owned Job
//! only. No additional browser/CDP request, provider read, timer or log stream.
#![cfg(windows)]
use crate::{auth::AuthenticatedSession,ha_wire::Role,vps_reclaim,windows_session,windows_logs::{Log,Code},windows_host_process::ResourceSample};
use std::{path::Path,time::{Duration,Instant},io};
#[derive(Clone,Copy,Debug,Default,PartialEq,Eq)]
pub struct Health{flags:u64,picklists:u64,tables:u64,checks:u64,frames:u64}
impl Health{
    pub fn from_dom(v:&serde_json::Value,operational:bool)->Self{
        let yes=|key:&str|v.get(key).and_then(|x|x.as_bool())==Some(true);
        let n=|key:&str|v.get(key).and_then(|x|x.as_u64()).unwrap_or(0).min(1_000_000);
        // Fixed state mapping in bits 8+, low bits ready/loaded/login/hydrated/dom.
        // 0 unavailable, 1 ready, 2 ready-empty, 3 login, 4 settling, 5 partial,
        // 6 data-empty, 7 wrong page, 8 other. Never serialize raw state/URL.
        let state=match v.get("state").and_then(|x|x.as_str()){
            Some("READY") if operational=>1,Some("READY_EMPTY") if operational=>2,
            Some("LOGIN_REQUIRED")=>3,Some("READY"|"READY_EMPTY"|"LOGIN_OR_DOM_NOT_READY")=>4,
            Some("CONFIRM_DOM_PARTIAL")=>5,Some("CONFIRM_DATA_EMPTY")=>6,Some("WRONG_PAGE")=>7,_=>8
        };
        Self{flags:(state<<8)|u64::from(operational)|u64::from(yes("pageLoaded"))<<1|u64::from(yes("loginMarker"))<<2|u64::from(yes("dataHydrated"))<<3|u64::from(yes("domReady"))<<4,
            picklists:n("picklistCodeCount"),tables:n("tableCount"),checks:n("confirmVisibleCount"),frames:n("frameCount")}
    }
}
fn privileged(s:&AuthenticatedSession)->bool{vps_reclaim::is_vps(&s.login_name,&s.role,&s.base_role)||vps_reclaim::is_owner(&s.login_name,&s.role,&s.base_role)}
fn binding(s:&AuthenticatedSession,instance:&str)->Vec<u8>{
    // DPAPI current Windows user + instance + authenticated immutable IDs;
    // also include machine and role, matching v195 account-specific opt-in.
    serde_json::to_vec(&("E141-RUST-V2",std::env::var("COMPUTERNAME").unwrap_or_default(),instance,&s.firebase_uid,&s.app_user_id,s.login_name.to_ascii_lowercase(),&s.role,&s.base_role)).unwrap_or_default()
}
#[derive(Default)]
pub struct Monitor{binding:Vec<u8>,authorized:bool,enabled:bool,last:Option<(Health,Instant)>,role:Option<Role>,resource_at:Option<Instant>,resource_previous:Option<(ResourceSample,Instant)>}
impl Monitor{
    pub fn control(&self)->Option<bool>{self.authorized.then_some(self.enabled)}
    fn reset_samples(&mut self){self.last=None;self.role=None;self.resource_at=None;self.resource_previous=None;}
    /// Read the saved opt-in once per identity change, not on every tick.
    pub fn sync(&mut self,session:Option<&AuthenticatedSession>,instance:&str,data:&Path)->bool{
        let before=self.control();
        let authorized=session.is_some_and(privileged);
        // Avoid allocating/serializing the binding on each operational wake:
        // caller invokes sync only on explicit authentication transitions.
        self.binding=session.filter(|s|privileged(s)).map(|s|binding(s,instance)).unwrap_or_default();
        self.authorized=authorized;
        self.enabled=if authorized{!self.binding.is_empty()&&windows_session::monitor_opt_in(&data.join("vps-web-monitor.dpapi"),&self.binding)}else{session.is_some()};
        self.reset_samples();before!=self.control()
    }
    pub fn toggle(&mut self,s:&AuthenticatedSession,instance:&str,data:&Path,log:&Log)->io::Result<()>{
        if !privileged(s)||!self.authorized||self.binding.is_empty()||binding(s,instance)!=self.binding{return Err(io::ErrorKind::PermissionDenied.into());}
        let enabled=!self.enabled;
        windows_session::set_monitor_opt_in(&data.join("vps-web-monitor.dpapi"),&self.binding,enabled)?;
        self.enabled=enabled;self.reset_samples();log.record(Code::WebMonitorMode,u64::from(enabled));Ok(())
    }
    pub fn observe(&mut self,health:Option<Health>,role:Option<Role>,sample:impl FnOnce()->Option<ResourceSample>,now:Instant,log:&Log){
        if !self.enabled{return;}
        let health=health.unwrap_or_default();
        if self.last.is_none_or(|(old,at)|old!=health||now.saturating_duration_since(at)>=Duration::from_secs(60)){
            self.last=Some((health,now));
            log.record(Code::WebMonitorHealth,health.flags);log.record(Code::WebMonitorPicklists,health.picklists);
            log.record(Code::WebMonitorTables,health.tables);log.record(Code::WebMonitorChecks,health.checks);log.record(Code::WebMonitorFrames,health.frames);
        }
        if self.role!=role{self.role=role;log.record(Code::WebMonitorRole,match role{None=>0,Some(Role::DeepHibernate)=>1,Some(Role::NextB)=>2,Some(Role::NextA)=>3,Some(Role::Primary)=>4});}
        if self.resource_at.is_none_or(|at|now.saturating_duration_since(at)>=Duration::from_secs(300)){
            self.resource_at=Some(now);
            match sample(){
                Some(s)=>{
                    log.record(Code::WebMonitorResourceAvailable,1);
                    log.record(Code::WebMonitorRamMiB,s.bytes/1048576);log.record(Code::WebMonitorProcesses,u64::from(s.count));
                    if let Some((old,at))=self.resource_previous{
                        let wall=now.saturating_duration_since(at).as_secs_f64();
                        if wall>0.0&&s.processors>0&&s.ticks>=old.ticks{
                            let tenths=((s.ticks-old.ticks)as f64/(wall*10_000_000.0*f64::from(s.processors))*1000.0).round().clamp(0.0,1000.0)as u64;
                            log.record(Code::WebMonitorCpuTenths,tenths);
                        }
                    }
                    self.resource_previous=Some((s,now));
                },
                None=>{log.record(Code::WebMonitorResourceAvailable,0);self.resource_previous=None;}
            }
        }
    }
    pub fn host_changed(&mut self){self.last=None;self.resource_at=None;self.resource_previous=None;}
}
#[cfg(test)]
mod tests{
    use super::*;
    fn actor(login:&str,role:&str)->AuthenticatedSession{AuthenticatedSession{id_token:"fixture".into(),refresh_token:"fixture".into(),firebase_uid:"fixture-uid".into(),app_user_id:"fixture-user".into(),login_name:login.into(),role:role.into(),base_role:role.into(),expires_at_ms:1000}}
    #[test]
    fn privileged_binding_and_dpapi_setting_isolated(){
        let d=std::env::temp_dir().join(format!("rust-monitor-{}",windows_session::fresh_guid().unwrap()));std::fs::create_dir(&d).unwrap();
        let log=Log::start(d.join("logs"));let vps=actor("vps","ADMIN");let ordinary=actor("operator","ADMIN");let mut m=Monitor::default();
        m.sync(Some(&vps),"instance-a",&d);assert_eq!(m.control(),Some(false));
        m.toggle(&vps,"instance-a",&d,&log).unwrap();assert_eq!(m.control(),Some(true));
        m.sync(Some(&vps),"instance-b",&d);assert_eq!(m.control(),Some(false));
        m.sync(Some(&ordinary),"instance-a",&d);assert_eq!(m.control(),None);assert!(m.toggle(&ordinary,"instance-a",&d,&log).is_err());
        m.sync(Some(&vps),"instance-a",&d);assert_eq!(m.control(),Some(true));m.toggle(&vps,"instance-a",&d,&log).unwrap();
        m.sync(None,"instance-a",&d);assert!(!m.enabled);drop(log);std::fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn health_whitelist_and_cadence_without_extra_probe(){
        use std::cell::Cell;
        let d=std::env::temp_dir().join(format!("rust-monitor-{}",windows_session::fresh_guid().unwrap()));
        let log=Log::start(d.clone());let mut m=Monitor::default();m.enabled=true;
        let h=Health::from_dom(&serde_json::json!({"state":"READY","pageLoaded":true,"picklistCodeCount":3,"url":"never-export-this"}),true);
        assert_eq!(h.picklists,3);assert_eq!(h.flags>>8,1);
        let calls=Cell::new(0);let now=Instant::now();
        let sample=||{calls.set(calls.get()+1);None};
        m.observe(Some(h),Some(Role::Primary),sample,now,&log);
        m.observe(Some(h),Some(Role::Primary),sample,now+Duration::from_secs(1),&log);
        m.observe(Some(h),Some(Role::Primary),sample,now+Duration::from_secs(61),&log);
        assert_eq!(calls.get(),1);
        drop(log);let text=std::fs::read_to_string(d.join("agent-complete.log")).unwrap();
        assert_eq!(text.matches("WebMonitorHealth count=").count(),2);assert_eq!(text.matches("WebMonitorRole count=").count(),1);assert!(!text.contains("never-export-this"));std::fs::remove_dir_all(d).unwrap();
    }
}
