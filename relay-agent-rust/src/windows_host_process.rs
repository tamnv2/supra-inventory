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
#[repr(C)]
#[derive(Default)]
struct Accounting{user:i64,kernel:i64,period_user:i64,period_kernel:i64,faults:u32,total:u32,active:u32,terminated:u32}
#[repr(C)]
struct PidList{assigned:u32,listed:u32,pids:[usize;512]}
#[repr(C)]
struct ProcessMemory{length:u32,faults:u32,peak_working:usize,working:usize,quota_peak_paged:usize,quota_paged:usize,quota_peak_nonpaged:usize,quota_nonpaged:usize,pagefile:usize,peak_pagefile:usize}
#[derive(Clone,Copy,Debug)]
pub struct ResourceSample{pub ticks:u64,pub bytes:u64,pub count:u32,pub processors:u32}
#[link(name="kernel32")]
extern "system"{
    fn CreateJobObjectW(attributes:*const c_void,name:*const u16)->H;
    fn SetInformationJobObject(job:H,class:u32,info:*const c_void,len:u32)->i32;
    fn AssignProcessToJobObject(job:H,process:H)->i32;
    fn QueryInformationJobObject(job:H,class:u32,info:*mut c_void,len:u32,returned:*mut u32)->i32;
    fn TerminateJobObject(job:H,code:u32)->i32;
    fn K32GetProcessMemoryInfo(process:H,counters:*mut ProcessMemory,size:u32)->i32;
    fn GetActiveProcessorCount(group:u16)->u32;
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
    fn accounting(&self)->io::Result<Accounting>{
        let mut info=Accounting::default();
        checked(unsafe{QueryInformationJobObject(self.0.0,1,(&mut info as *mut Accounting).cast(),mem::size_of::<Accounting>()as u32,ptr::null_mut())})?;
        Ok(info)
    }
    fn wait_empty(&self,timeout:Duration)->io::Result<bool>{
        let deadline=Instant::now()+timeout;
        loop{
            if self.accounting()?.active==0{return Ok(true);}
            if Instant::now()>=deadline{return Ok(false);}
            thread::sleep(Duration::from_millis(40));
        }
    }
    fn sample(&self)->io::Result<ResourceSample>{
        let a=self.accounting()?;
        let mut ids:PidList=unsafe{mem::zeroed()};
        checked(unsafe{QueryInformationJobObject(self.0.0,3,(&mut ids as *mut PidList).cast(),mem::size_of::<PidList>()as u32,ptr::null_mut())})?;
        if ids.assigned!=ids.listed||ids.listed as usize>ids.pids.len()||ids.listed==0{return Err(denied());}
        let mut bytes=0u64;
        for &id in &ids.pids[..ids.listed as usize]{
            let pid=u32::try_from(id).map_err(|_|denied())?;
            let process=handle(unsafe{OpenProcess(0x1000,0,pid)})?;
            let mut belongs=0;
            checked(unsafe{IsProcessInJob(process.0,self.0.0,&mut belongs)})?;
            if belongs==0{return Err(denied());}
            let mut m:ProcessMemory=unsafe{mem::zeroed()};m.length=mem::size_of::<ProcessMemory>()as u32;
            checked(unsafe{K32GetProcessMemoryInfo(process.0,&mut m,m.length)})?;
            bytes=bytes.checked_add(m.working as u64).ok_or_else(denied)?;
        }
        let processors=unsafe{GetActiveProcessorCount(0xffff)};
        if processors==0{return Err(denied());}
        let ticks=u64::try_from(a.user.checked_add(a.kernel).ok_or_else(denied)?).map_err(|_|denied())?;
        Ok(ResourceSample{ticks,bytes,count:ids.listed,processors})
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
        // The Host exiting is not proof its WebView2 children released their
        // handles. Keep the owned Job until its active count is actually zero.
        // Termination is scoped to this Job, never another browser/process.
        if let Some(job)=self.job.as_ref(){
            if !job.wait_empty(Duration::from_millis(800))?{
                checked(unsafe{TerminateJobObject(job.0.0,2)})?;
                if !job.wait_empty(Duration::from_secs(3))?{return Err(io::ErrorKind::TimedOut.into());}
            }
        }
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
        // Live launch requires a complete committed version-pinned pair.
        // The existing private offline smoke path intentionally bypasses
        // this check to validate a PREPARED pair before installer commit.
        if !crate::distribution::web_bundle_available(local_app_data){return Err(denied());}
        let reservation=TcpListener::bind(("127.0.0.1",0))?;
        let port=reservation.local_addr()?.port();
        let launch=HostLaunch::prepare(local_app_data,fixed_runtime,port)?;
        let process=Supervisor::spawn(launch.command(),move||drop(reservation))?;
        Ok(Self{process,port})
    }
    pub fn pid(&self)->u32{self.process.child.id()}
    pub fn resource_sample(&self)->io::Result<ResourceSample>{self.process.job.as_ref().ok_or_else(denied)?.sample()}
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
// Fixed stage codes only: no path, user data, raw OS error or URL in CI.
fn smoke_stage<T>(code:i32,result:io::Result<T>)->io::Result<T>{result.map_err(|_|io::Error::from_raw_os_error(code))}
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
    smoke_stage(11,offline_blank_roundtrip(&base,&paths.runtime))?;
    let source=crate::windows_browser_storage::current_root(&paths)?;
    let probe=source.join("synthetic-storage-smoke.txt");
    std::fs::write(&probe,b"offline-migration-fixture")?;
    let selected=base.join("storage-target");
    std::fs::create_dir(&selected)?;
    let target=crate::windows_browser_storage::target_root(&paths,&selected)?;
    let migration=smoke_stage(12,crate::windows_browser_storage::migrate_closed(&paths,&target))?.ok_or_else(||io::Error::from_raw_os_error(12))?;
    if !probe.is_file()||std::fs::read(target.join("synthetic-storage-smoke.txt"))?!=b"offline-migration-fixture"{return Err(denied());}
    if let Err(e)=offline_blank_roundtrip(&base,&paths.runtime){
        smoke_stage(17,migration.rollback(&paths))?;
        let _=e;return Err(io::Error::from_raw_os_error(13));
    }
    // Reset the actual closed migrated WebView2 profile and reopen it fresh.
    let profile=target.join("webview2-fixed-profile");
    let reset_probe=profile.join("synthetic-reset-smoke.txt");
    std::fs::write(&reset_probe,b"offline-reset-fixture")?;
    smoke_stage(14,crate::windows_browser_storage::reset_closed_profile(&paths))?;
    if std::fs::symlink_metadata(&profile).is_ok()||!probe.is_file()||
        std::fs::read(target.join("synthetic-storage-smoke.txt"))?!=b"offline-migration-fixture"{return Err(denied());}
    std::fs::write(target.join("synthetic-reset-smoke.txt"),b"offline-reset-fixture")?;
    if offline_blank_roundtrip(&base,&paths.runtime).is_err(){smoke_stage(17,migration.rollback(&paths))?;return Err(io::Error::from_raw_os_error(15));}
    if !profile.is_dir()||reset_probe.exists(){return Err(io::Error::from_raw_os_error(16));}
    if !smoke_stage(16,migration.finalize(&paths))?||source.exists()||
        smoke_stage(16,crate::windows_browser_storage::current_root(&paths))?!=target{return Err(io::Error::from_raw_os_error(16));}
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
