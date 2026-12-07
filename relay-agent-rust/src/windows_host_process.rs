//! Own only the freshly launched Rust v2 Host and its Windows Job.
//! A one-byte inherited stdin barrier prevents WebView2 startup until the
//! child is assigned to that Job. EOF requests a normal protected shutdown.
//! No provider activation is wired into the Agent yet.
#![cfg(windows)]
use crate::{cdp::Client,host_launch::HostLaunch,windows_cdp::{self,Socket},windows_host_owner};
use std::{ffi::c_void,io::{self,Write},mem,net::TcpListener,os::windows::io::AsRawHandle,
    path::Path,process::{Child,ChildStdin,Command,ExitStatus,Stdio},ptr,
    thread,time::{Duration,Instant}};
type H=*mut c_void;
#[repr(C)]
struct BasicLimits{
    process_time:i64,job_time:i64,flags:u32,min_ws:usize,max_ws:usize,
    active_limit:u32,affinity:usize,priority:u32,scheduling:u32,
}
#[repr(C)]
struct IoCounters{read_ops:u64,write_ops:u64,other_ops:u64,read_bytes:u64,write_bytes:u64,other_bytes:u64}
#[repr(C)]
struct Limits{basic:BasicLimits,io:IoCounters,process_memory:usize,job_memory:usize,
    peak_process:usize,peak_job:usize}
#[link(name="kernel32")]
extern "system"{
    fn CreateJobObjectW(attributes:*const c_void,name:*const u16)->H;
    fn SetInformationJobObject(job:H,class:u32,info:*const c_void,len:u32)->i32;
    fn AssignProcessToJobObject(job:H,process:H)->i32;
    fn IsProcessInJob(process:H,job:H,result:*mut i32)->i32;
    fn OpenProcess(access:u32,inherit:i32,pid:u32)->H;
    fn CloseHandle(handle:H)->i32;
}
struct Handle(H);
impl Drop for Handle{fn drop(&mut self){unsafe{CloseHandle(self.0);}}}
fn handle(raw:H)->io::Result<Handle>{if raw.is_null(){Err(io::Error::last_os_error())}else{Ok(Handle(raw))}}
fn checked(ok:i32)->io::Result<()>{if ok==0{Err(io::Error::last_os_error())}else{Ok(())}}
fn denied()->io::Error{io::Error::new(io::ErrorKind::PermissionDenied,"HOST_JOB_OR_CDP_NOT_VERIFIED")}
struct Job(Handle);
impl Job{
    fn new()->io::Result<Self>{
        let h=handle(unsafe{CreateJobObjectW(ptr::null(),ptr::null())})?;
        let mut info:Limits=unsafe{mem::zeroed()};
        info.basic.flags=0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        checked(unsafe{SetInformationJobObject(h.0,9,(&info as *const Limits).cast(),mem::size_of::<Limits>()as u32)})?;
        Ok(Self(h))
    }
    fn assign(&self,child:&Child)->io::Result<()>{
        checked(unsafe{AssignProcessToJobObject(self.0.0,child.as_raw_handle())})?;
        self.contains(child.id())
    }
    fn contains(&self,pid:u32)->io::Result<()>{
        let process=handle(unsafe{OpenProcess(0x1000,0,pid)})?;
        let mut result=0;
        checked(unsafe{IsProcessInJob(process.0,self.0.0,&mut result)})?;
        if result==0{Err(denied())}else{Ok(())}
    }
}
struct Supervisor{child:Child,pipe:Option<ChildStdin>,job:Option<Job>,birth:u64}
impl Supervisor{
    fn spawn(mut command:Command,release_reservation:impl FnOnce())->io::Result<Self>{
        let job=Job::new()?;
        let mut child=command.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
        if let Err(e)=job.assign(&child){
            // The Host is still blocked on stdin. Never release startup.
            drop(child.stdin.take());let _=child.kill();return Err(e);
        }
        let pipe=child.stdin.take().ok_or_else(denied)?;
        let birth=windows_host_owner::process_birth(child.id())?;
        let mut out=Self{child,pipe:Some(pipe),job:Some(job),birth};
        release_reservation();
        out.pipe.as_mut().ok_or_else(denied)?.write_all(b"R")?;
        Ok(out)
    }
    fn running(&mut self)->io::Result<()>{
        if self.child.try_wait()?.is_some(){return Err(denied());}
        if windows_host_owner::process_birth(self.child.id())?!=self.birth{return Err(denied());}
        Ok(())
    }
    fn verify(&mut self,port:u16)->io::Result<()>{
        self.running()?;
        let owner=windows_host_owner::verified_listener_pid(port,self.child.id(),self.birth)?;
        self.job.as_ref().ok_or_else(denied)?.contains(owner)
    }
    fn wait_for_exit(&mut self,timeout:Duration)->io::Result<Option<ExitStatus>>{
        let start=Instant::now();
        loop{
            if let Some(s)=self.child.try_wait()?{return Ok(Some(s));}
            if start.elapsed()>=timeout{return Ok(None);}
            thread::sleep(Duration::from_millis(20));
        }
    }
    fn stop(&mut self)->io::Result<ExitStatus>{
        drop(self.pipe.take()); // EOF; no input-shield unlock.
        let graceful=self.wait_for_exit(Duration::from_millis(1200));
        // Always close only our Job, including any lingering WebView2 children.
        drop(self.job.take());
        if let Some(s)=graceful?{return Ok(s);}
        self.wait_for_exit(Duration::from_millis(1200))?.ok_or_else(||io::ErrorKind::TimedOut.into())
    }
}
impl Drop for Supervisor{
    fn drop(&mut self){if self.job.is_some(){let _=self.stop();}}
}
pub struct OwnedHost{process:Supervisor,port:u16}
impl OwnedHost{
    /// Explicit caller only. A fresh ephemeral loopback reservation is held
    /// until the Host has been assigned to the private Job.
    pub fn start(local_app_data:&Path,fixed_runtime:&Path)->io::Result<Self>{
        let reservation=TcpListener::bind(("127.0.0.1",0))?;
        let port=reservation.local_addr()?.port();
        let launch=HostLaunch::prepare(local_app_data,fixed_runtime,port)?;
        let process=Supervisor::spawn(launch.command(),move||drop(reservation))?;
        Ok(Self{process,port})
    }
    pub fn pid(&self)->u32{self.process.child.id()}
    pub fn window(&mut self)->io::Result<crate::windows_host_window::HostWindow>{
        self.process.running()?;
        crate::windows_host_window::HostWindow::find(self.pid(),self.process.birth)
    }
    /// Connect once, with fresh listener ownership proof on both sides.
    /// Caller owns the existing bounded 25s startup/reconnect policy.
    pub fn attach(&mut self)->io::Result<Client<Socket>>{
        self.process.verify(self.port)?;
        let target=windows_cdp::discover(self.port).map_err(|_|denied())?;
        self.process.verify(self.port)?;
        let socket=Socket::connect(self.port,&target).map_err(|_|denied())?;
        self.process.verify(self.port)?;
        let mut client=Client::new(socket);
        client.enable_page().map_err(|_|denied())?;
        self.process.verify(self.port)?;
        Ok(client)
    }
    pub(crate) fn attach_sku(&mut self)->io::Result<Socket>{
        self.process.verify(self.port)?;
        let target=windows_cdp::discover_sku(self.port).map_err(|_|denied())?;
        self.process.verify(self.port)?;
        let mut socket=Socket::connect(self.port,&target).map_err(|_|denied())?;
        self.process.verify(self.port)?;
        socket.mark_sku_side();Ok(socket)
    }
    pub fn stop(&mut self)->io::Result<ExitStatus>{self.process.stop()}
}
/// Run the actual installed native pair and genuine fixed WebView2 runtime
/// in a disposable directory. No authentication, WMS request, or test token.
pub fn offline_host_smoke()->io::Result<()>{
    let base=std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or_else(denied)?).canonicalize()?;
    if !base.starts_with(std::env::temp_dir().canonicalize()?)||
        !base.file_name().and_then(|n|n.to_str()).is_some_and(|n|n.starts_with("supra-rust-host-smoke-")&&n.len()>22){return Err(denied());}
    let paths=crate::local_identity::LocalPaths::from_local_app_data(&base).ok_or_else(denied)?;
    if std::env::current_exe()?.canonicalize()?!=paths.install.join(crate::local_identity::EXE_NAME).canonicalize()?||
        std::fs::symlink_metadata(&paths.browser_profile).is_ok()||
        std::fs::symlink_metadata(&paths.browser_storage_config).is_ok(){return Err(denied());}
    // One consolidated native roundtrip: real signed fixed WebView2 profile,
    // then a closed-profile migration and a second protected real Host open.
    offline_blank_roundtrip(&base,&paths.runtime)?;
    let source=crate::windows_browser_storage::current_root(&paths)?;
    let probe=source.join("synthetic-storage-smoke.txt");
    std::fs::write(&probe,b"offline-migration-fixture")?;
    let selected=base.join("storage-target");
    std::fs::create_dir(&selected)?;
    let target=crate::windows_browser_storage::target_root(&paths,&selected)?;
    let migration=crate::windows_browser_storage::migrate_closed(&paths,&target)?.ok_or_else(denied)?;
    if !probe.is_file()||std::fs::read(target.join("synthetic-storage-smoke.txt"))?!=b"offline-migration-fixture"{return Err(denied());}
    if let Err(e)=offline_blank_roundtrip(&base,&paths.runtime){
        migration.rollback(&paths)?;
        return Err(e);
    }
    // Reset the actual closed migrated WebView2 profile and reopen it fresh.
    let profile=target.join("webview2-fixed-profile");
    let reset_probe=profile.join("synthetic-reset-smoke.txt");
    std::fs::write(&reset_probe,b"offline-reset-fixture")?;
    crate::windows_browser_storage::reset_closed_profile(&paths)?;
    if std::fs::symlink_metadata(&profile).is_ok()||!probe.is_file()||
        std::fs::read(target.join("synthetic-storage-smoke.txt"))?!=b"offline-migration-fixture"{return Err(denied());}
    std::fs::write(target.join("synthetic-reset-smoke.txt"),b"offline-reset-fixture")?;
    if let Err(e)=offline_blank_roundtrip(&base,&paths.runtime){migration.rollback(&paths)?;return Err(e);}
    if !profile.is_dir()||reset_probe.exists(){return Err(denied());}
    if !migration.finalize(&paths)?||source.exists()||
        crate::windows_browser_storage::current_root(&paths)?!=target{return Err(denied());}
    Ok(())
}
fn offline_blank_roundtrip(base:&Path,runtime:&Path)->io::Result<()>{
    let reservation=TcpListener::bind(("127.0.0.1",0))?;
    let port=reservation.local_addr()?.port();
    let launch=HostLaunch::prepare(base,runtime,port)?;
    let mut host=OwnedHost{process:Supervisor::spawn(launch.smoke_command(),move||drop(reservation))?,port};
    let deadline=Instant::now()+Duration::from_secs(40);
    loop{
        host.process.running()?;
        if Instant::now()>=deadline{return Err(io::Error::new(io::ErrorKind::TimedOut,"OFFLINE_HOST_SMOKE_TIMEOUT"));}
        if let Ok(window)=host.window(){
            if window.presentation_status().ok()==Some(6)&&host.process.verify(port).is_ok(){
                if let Ok(target)=windows_cdp::discover_smoke(port){
                    host.process.verify(port)?;
                    let socket=Socket::connect(port,&target).map_err(|_|denied())?;
                    host.process.verify(port)?;
                    let mut client=Client::new(socket);
                    client.enable_page().map_err(|_|denied())?;
                    let value=client.evaluate("JSON.stringify({url:location.href,ready:document.readyState})",Duration::from_secs(5)).map_err(|_|denied())?;
                    if value["url"].as_str()==Some("about:blank")&&value["ready"].as_str()==Some("complete"){
                        window.protect()?;
                        if window.unlock().is_ok(){return Err(denied());}
                        host.process.verify(port)?;
                        drop(client);
                        if !host.stop()?.success(){return Err(denied());}
                        return Ok(());
                    }
                }
            }
        }
        thread::sleep(Duration::from_millis(250));
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    use std::io::Read;
    #[test]fn child_fixture(){
        if std::env::var_os("SUPRA_SYNTHETIC_HOST_CHILD").is_none(){return;}
        let mut byte=[0u8;1];
        std::io::stdin().read_exact(&mut byte).unwrap();assert_eq!(&byte,b"R");
        assert_eq!(std::io::stdin().read(&mut byte).unwrap(),0);
    }
    #[test]fn supervised_local_child_stops_on_eof(){
        let mut cmd=Command::new(std::env::current_exe().unwrap());
        cmd.arg("--exact").arg("windows_host_process::tests::child_fixture")
            .env("SUPRA_SYNTHETIC_HOST_CHILD","1");
        let mut s=Supervisor::spawn(cmd,||{}).unwrap();
        assert!(s.running().is_ok());
        assert!(s.job.as_ref().unwrap().contains(s.child.id()).is_ok());
        assert!(s.stop().unwrap().success());
    }
}
