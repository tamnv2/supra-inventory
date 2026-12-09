//! v195 crash restart, using a separate v2-only kernel event and exact
//! process identity. The child blocks in the kernel; no network or polling.
#![cfg(windows)]
use std::{ffi::c_void,io,path::PathBuf,process::{Child,Command,Stdio},ptr,thread,time::Duration};
use std::os::windows::{ffi::OsStringExt,process::CommandExt};
type Handle=*mut c_void;
const SYNC:u32=0x00100000;
const QUERY:u32=0x1000;
const WAIT_OBJECT:u32=0;
const CREATE_NO_WINDOW:u32=0x08000000;
#[repr(C)]
#[derive(Default)]
struct FileTime{low:u32,high:u32}
#[link(name="kernel32")]
extern "system"{
    fn CreateEventW(attrs:*const c_void,manual:i32,initial:i32,name:*const u16)->Handle;
    fn OpenEventW(access:u32,inherit:i32,name:*const u16)->Handle;
    fn SetEvent(h:Handle)->i32;
    fn CloseHandle(h:Handle)->i32;
    fn GetLastError()->u32;
    fn GetCurrentProcess()->Handle;
    fn GetProcessTimes(h:Handle,created:*mut FileTime,exit:*mut FileTime,kernel:*mut FileTime,user:*mut FileTime)->i32;
    fn OpenProcess(access:u32,inherit:i32,pid:u32)->Handle;
    fn QueryFullProcessImageNameW(h:Handle,flags:u32,path:*mut u16,size:*mut u32)->i32;
    fn WaitForMultipleObjects(count:u32,handles:*const Handle,all:i32,millis:u32)->u32;
    fn WaitForSingleObject(h:Handle,millis:u32)->u32;
}
struct Owned(Handle);
impl Drop for Owned{fn drop(&mut self){unsafe{CloseHandle(self.0);}}}
fn denied()->io::Error{io::Error::other("RUST_WATCHDOG_IDENTITY_NOT_VERIFIED")}
fn wide(s:&str)->Vec<u16>{s.encode_utf16().chain(std::iter::once(0)).collect()}
fn event_name(id:&str)->Option<String>{(id.len()==32&&id.bytes().all(|b|b.is_ascii_hexdigit())).then(||format!(r"Local\AgentAutoConfirmPickPack.RustV2.Watchdog.{id}"))}
fn creation(h:Handle)->io::Result<u64>{
    let(mut c,mut e,mut k,mut u)=(FileTime::default(),FileTime::default(),FileTime::default(),FileTime::default());
    if unsafe{GetProcessTimes(h,&mut c,&mut e,&mut k,&mut u)}==0{return Err(io::Error::last_os_error());}
    Ok((u64::from(c.high)<<32)|u64::from(c.low))
}
fn image(h:Handle)->io::Result<PathBuf>{
    let mut path=vec![0u16;32768];let mut len=path.len()as u32;
    if unsafe{QueryFullProcessImageNameW(h,0,path.as_mut_ptr(),&mut len)}==0||len==0||len as usize>path.len(){return Err(denied());}
    Ok(PathBuf::from(std::ffi::OsString::from_wide(&path[..len as usize])))
}
fn create_named(name:&str)->io::Result<Owned>{
    let raw=unsafe{CreateEventW(ptr::null(),1,0,wide(name).as_ptr())};let code=unsafe{GetLastError()};
    if raw.is_null(){return Err(io::Error::from_raw_os_error(code as i32));}
    let h=Owned(raw);
    if code==183{return Err(denied());}Ok(h)
}
fn unplanned(planned:Handle)->io::Result<bool>{
    match unsafe{WaitForSingleObject(planned,0)}{
        WAIT_OBJECT=>Ok(false),258=>Ok(true),_=>Err(io::Error::last_os_error()),
    }
}
fn wait_exit(planned:Handle,parent:Handle)->io::Result<bool>{
    let handles=[planned,parent];
    match unsafe{WaitForMultipleObjects(2,handles.as_ptr(),0,u32::MAX)}{
        WAIT_OBJECT=>Ok(false),1=>unplanned(planned),_=>Err(io::Error::last_os_error()),
    }
}
pub struct Guard{child:Option<Child>,planned:Option<Owned>}
impl Default for Guard{fn default()->Self{Self{child:None,planned:None}}}
impl Guard{
    /// Invoked only after verified Agent login and at the existing 60s
    /// guard cadence. A failed child never starts an additional sibling.
    pub fn ensure(&mut self)->io::Result<()>{
        if let Some(c)=self.child.as_mut(){if c.try_wait()?.is_none(){return Ok(());}}
        self.planned=None;self.child=None;
        let exe=crate::windows_startup::installed_exe()?;
        let id=crate::windows_session::fresh_guid()?;
        let name=event_name(&id).ok_or_else(denied)?;
        let planned=create_named(&name)?;
        let pid=std::process::id().to_string();
        let time=creation(unsafe{GetCurrentProcess()})?.to_string();
        let child=Command::new(exe).args(["--watchdog-v2",&pid,&time,&id]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(CREATE_NO_WINDOW).spawn()?;
        self.planned=Some(planned);self.child=Some(child);Ok(())
    }
    /// Called for explicit exit, OTA, remote authorized exit and normal
    /// worker shutdown; not a Drop hook, so a process crash is not planned.
    pub fn planned_exit(&self)->io::Result<()>{
        if let Some(h)=self.planned.as_ref(){if unsafe{SetEvent(h.0)}==0{return Err(io::Error::last_os_error());}}
        Ok(())
    }
    /// Logout releases this instance's guard. Signal before joining/closing
    /// so an immediate re-login cannot inherit an already-disarmed child.
    pub fn disarm(&mut self)->io::Result<()>{
        self.planned_exit()?;
        if let Some(c)=self.child.as_mut(){
            if c.try_wait()?.is_none(){
                if let Err(e)=c.kill(){if c.try_wait()?.is_none(){return Err(e);}}
                c.wait()?;
            }
        }
        self.child=None;self.planned=None;Ok(())
    }
}
/// Only dispatched by the held-gate-aware main entry. A PID alone is not
/// authority: require creation time, same installed image and own event.
pub fn run(pid:u32,created:u64,id:&str)->io::Result<()>{
    if pid==0||pid==std::process::id()||created==0{return Err(denied());}
    let exe=crate::windows_startup::installed_exe()?;
    let name=event_name(id).ok_or_else(denied)?;
    let parent=unsafe{OpenProcess(SYNC|QUERY,0,pid)};
    if parent.is_null(){return Err(denied());}
    let parent=Owned(parent);
    if creation(parent.0)?!=created||image(parent.0)?.canonicalize()?!=exe.canonicalize()?{return Err(denied());}
    let planned=unsafe{OpenEventW(SYNC,0,wide(&name).as_ptr())};
    if planned.is_null(){return Err(denied());}
    let planned=Owned(planned);
    if !wait_exit(planned.0,parent.0)?{return Ok(());}
    thread::sleep(Duration::from_millis(750));
    if !unplanned(planned.0)?{return Ok(());}
    // In-progress install marker or path replacement blocks restart; new
    // startup still uses its own v2 mutex and normal session admission.
    if crate::windows_startup::installed_exe()?.canonicalize()?!=exe.canonicalize()?{return Err(denied());}
    Command::new(exe).args(["--autostart","--watchdog-restart"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
    Ok(())
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn disarm_signals_and_releases_owned_event(){
        let name=event_name(&crate::windows_session::fresh_guid().unwrap()).unwrap();
        let mut guard=Guard{child:None,planned:Some(create_named(&name).unwrap())};
        let observed=unsafe{OpenEventW(SYNC,0,wide(&name).as_ptr())};assert!(!observed.is_null());
        let observed=Owned(observed);
        guard.disarm().unwrap();
        assert_eq!(unsafe{WaitForSingleObject(observed.0,0)},WAIT_OBJECT);
        assert!(guard.child.is_none()&&guard.planned.is_none());
        guard.disarm().unwrap();
    }
    #[test]fn invalid_event_is_not_a_verified_planned_exit(){
        assert!(unplanned(ptr::null_mut()).is_err());
        let event=create_named(&event_name(&crate::windows_session::fresh_guid().unwrap()).unwrap()).unwrap();
        assert!(unplanned(event.0).unwrap());unsafe{SetEvent(event.0);}
        assert!(!unplanned(event.0).unwrap());
    }
    #[test]fn native_process_exit_is_detected_without_polling(){
        use std::os::windows::io::AsRawHandle;
        let planned=create_named(&event_name(&crate::windows_session::fresh_guid().unwrap()).unwrap()).unwrap();
        let mut child=Command::new("cmd.exe").args(["/d","/c","exit","0"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(CREATE_NO_WINDOW).spawn().unwrap();
        assert!(wait_exit(planned.0,child.as_raw_handle().cast()).unwrap());
        assert!(child.wait().unwrap().success());
        let guard=Guard{child:None,planned:Some(planned)};
        guard.planned_exit().unwrap();
        assert!(!unplanned(guard.planned.as_ref().unwrap().0).unwrap());
    }
    #[test]fn native_wait_planned_exit_wins_even_if_parent_already_signalled(){
        let a=create_named(&event_name(&crate::windows_session::fresh_guid().unwrap()).unwrap()).unwrap();
        let b=create_named(&event_name(&crate::windows_session::fresh_guid().unwrap()).unwrap()).unwrap();
        unsafe{SetEvent(b.0);}
        assert!(wait_exit(a.0,b.0).unwrap());
        unsafe{SetEvent(a.0);}
        assert!(!wait_exit(a.0,b.0).unwrap());
        assert!(event_name("invalid").is_none());
    }
}
