//! Source: v195 SupraConfirmBrowser.StartOwnedWebView2NoLock.
//! Prepare the exact isolated v2 Host launch, never fall back to v195.
//! This is preflight only: no automatic launch, CDP attach or provider I/O.
use crate::{cdp::CONFIRM_URL,local_identity::{LocalPaths,HOST_EXE_NAME}};
use std::{ffi::OsString,io,path::{Path,PathBuf},process::Command};

#[derive(Debug)]
pub struct HostLaunch{
    executable:PathBuf,working_dir:PathBuf,profile:PathBuf,runtime:PathBuf,port:u16,
}
fn denied()->io::Error{io::Error::new(io::ErrorKind::PermissionDenied,"V2_HOST_PATH_NOT_VERIFIED")}
fn exact_existing(path:&Path)->io::Result<PathBuf>{
    let actual=path.canonicalize()?;
    if actual!=path{return Err(denied());}
    Ok(actual)
}
fn exact_if_exists(path:&Path)->io::Result<()>{
    match std::fs::symlink_metadata(path){
        Ok(_)=>{if !exact_existing(path)?.is_dir(){return Err(denied());}Ok(())},
        Err(e) if e.kind()==io::ErrorKind::NotFound=>Ok(()),
        Err(e)=>Err(e),
    }
}
fn path_arg(prefix:&str,path:&Path)->OsString{
    let mut arg=OsString::from(prefix);arg.push(path);arg
}
impl HostLaunch{
    /// The fixed runtime must already be installed under the exact v2 Runtime
    /// root. Neither profile creation nor a legacy-runtime fallback is allowed
    /// during this read-only preflight.
    pub fn prepare(local_app_data:&Path,fixed_runtime:&Path,port:u16)->io::Result<Self>{
        if port==0||!local_app_data.is_absolute()||!fixed_runtime.is_absolute(){return Err(denied());}
        let base=local_app_data.canonicalize()?;
        let p=LocalPaths::from_local_app_data(&base).ok_or_else(denied)?;
        let root=p.data.parent().ok_or_else(denied)?;
        if !exact_existing(root)?.is_dir()||!exact_existing(&p.install)?.is_dir()||
            !exact_existing(&p.runtime)?.is_dir(){return Err(denied());}
        let executable=exact_existing(&p.install.join(HOST_EXE_NAME))?;
        if !executable.is_file(){return Err(denied());}
        let runtime=fixed_runtime.canonicalize()?;
        if !runtime.starts_with(&p.runtime)||!runtime.is_dir()||
            !exact_existing(&runtime.join("msedgewebview2.exe"))?.is_file(){return Err(denied());}
        #[cfg(windows)]
        let browser_root=crate::windows_browser_storage::current_root(&p)?;
        #[cfg(not(windows))]
        let browser_root=p.browser_root;
        let browser_profile=browser_root.join("webview2-fixed-profile");
        exact_if_exists(&browser_root)?;
        exact_if_exists(&browser_profile)?;
        Ok(Self{executable,working_dir:p.install,profile:browser_profile,runtime,port})
    }
    /// Direct executable invocation; OsString preserves spaces and Unicode.
    /// Caller must still reserve/verify port ownership and supervise the child
    /// before enabling the browser or attaching CDP.
    pub fn command(&self)->Command{self.command_url(CONFIRM_URL,false)}
    #[cfg(windows)]
    pub(crate) fn smoke_command(&self)->Command{self.command_url("about:blank",true)}
    fn command_url(&self,url:&str,smoke:bool)->Command{
        let mut cmd=Command::new(&self.executable);
        cmd.current_dir(&self.working_dir)
            .arg(format!("--url={url}"))
            .arg(path_arg("--profile=",&self.profile))
            .arg(path_arg("--runtime=",&self.runtime))
            .arg(format!("--debug-port={}",self.port))
            .arg("--protected-default").arg("--supervised");
        if smoke{cmd.arg("--offline-smoke");}
        cmd
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    struct Fixture(PathBuf);
    impl Fixture{
        fn new()->Self{
            let n=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            // Windows clock granularity can produce identical nanosecond
            // timestamps on parallel test threads. Use atomic create plus a
            // process-wide sequence; never remove someone else's fixture.
            static NEXT:std::sync::atomic::AtomicU64=std::sync::atomic::AtomicU64::new(0);
            loop{
                let seq=NEXT.fetch_add(1,std::sync::atomic::Ordering::Relaxed);
                let p=std::env::temp_dir().join(format!("supra-rust-host-{}-{n}-{seq}",std::process::id()));
                match std::fs::create_dir(&p){
                    Ok(())=>return Self(p.canonicalize().unwrap()),
                    Err(e) if e.kind()==io::ErrorKind::AlreadyExists=>continue,
                    Err(e)=>panic!("fixture create failed: {e}"),
                }
            }
        }
        fn installed(&self)->LocalPaths{
            let p=LocalPaths::from_local_app_data(&self.0).unwrap();
            std::fs::create_dir_all(&p.install).unwrap();
            std::fs::create_dir_all(&p.runtime).unwrap();
            std::fs::write(p.install.join(HOST_EXE_NAME),[]).unwrap();
            std::fs::write(p.runtime.join("msedgewebview2.exe"),[]).unwrap();p
        }
    }
    impl Drop for Fixture{fn drop(&mut self){let _=std::fs::remove_dir_all(&self.0);}}
    #[test]fn parallel_fixtures_are_unique(){
        let all=(0..16).map(|_|std::thread::spawn(Fixture::new)).collect::<Vec<_>>();
        let fixtures=all.into_iter().map(|h|h.join().unwrap()).collect::<Vec<_>>();
        let unique=fixtures.iter().map(|f|&f.0).collect::<std::collections::HashSet<_>>();
        assert_eq!(unique.len(),16);assert!(fixtures.iter().all(|f|f.0.is_dir()));
    }
    #[test]fn exact_isolated_launch_args_without_creating_profile(){
        let f=Fixture::new();let p=f.installed();
        let launch=HostLaunch::prepare(&f.0,&p.runtime,43210).unwrap();
        let cmd=launch.command();
        assert_eq!(cmd.get_program(),p.install.join(HOST_EXE_NAME).as_os_str());
        assert_eq!(cmd.get_current_dir(),Some(p.install.as_path()));
        let args:Vec<_>=cmd.get_args().map(|a|a.to_os_string()).collect();
        assert_eq!(args,vec![OsString::from(format!("--url={CONFIRM_URL}")),
            path_arg("--profile=",&p.browser_profile),path_arg("--runtime=",&p.runtime),
            OsString::from("--debug-port=43210"),OsString::from("--protected-default"),OsString::from("--supervised")]);
        assert!(!p.browser_root.exists());
    }
    #[test]fn rejects_legacy_missing_runtime_and_zero_port(){
        let f=Fixture::new();let p=f.installed();
        let legacy=f.0.join("SUPRA Inventory").join("Runtime");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("msedgewebview2.exe"),[]).unwrap();
        assert!(HostLaunch::prepare(&f.0,&legacy,43210).is_err());
        assert!(HostLaunch::prepare(&f.0,&p.runtime,0).is_err());
        std::fs::remove_file(p.runtime.join("msedgewebview2.exe")).unwrap();
        assert!(HostLaunch::prepare(&f.0,&p.runtime,43210).is_err());
    }
    #[cfg(unix)]
    #[test]fn rejects_profile_redirect_outside_v2(){
        let f=Fixture::new();let p=f.installed();
        let legacy=f.0.join("legacy");std::fs::create_dir(&legacy).unwrap();
        std::os::unix::fs::symlink(&legacy,&p.browser_root).unwrap();
        assert!(HostLaunch::prepare(&f.0,&p.runtime,43210).is_err());
    }
}
