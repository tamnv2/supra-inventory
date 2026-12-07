//! v195 UserStartupRegistration, with only the independent Rust v2 HKCU values.
//! No shell, admin requirement, periodic registry reads, or legacy mutation.
#![cfg(windows)]
use crate::local_identity::{LocalPaths,EXE_NAME,STARTUP_RUN_VALUE,STARTUP_PREFERENCES_KEY,STARTUP_ENABLED_VALUE};
use std::{ffi::c_void,io,path::{Path,PathBuf},ptr};
use std::os::windows::ffi::OsStrExt;
type HKey=*mut c_void;
const HKCU:HKey=0x80000001u32 as i32 as isize as HKey;
const RUN:&str=r"Software\Microsoft\Windows\CurrentVersion\Run";
const SZ:u32=1;
const DWORD:u32=4;
#[link(name="advapi32")]
extern "system"{
    fn RegGetValueW(key:HKey,sub:*const u16,value:*const u16,flags:u32,kind:*mut u32,data:*mut c_void,size:*mut u32)->i32;
    fn RegSetKeyValueW(key:HKey,sub:*const u16,value:*const u16,kind:u32,data:*const c_void,size:u32)->i32;
    fn RegDeleteKeyValueW(key:HKey,sub:*const u16,value:*const u16)->i32;
    #[cfg(test)]fn RegDeleteTreeW(key:HKey,sub:*const u16)->i32;
}
fn wide(s:&str)->Vec<u16>{s.encode_utf16().chain(std::iter::once(0)).collect()}
fn denied()->io::Error{io::Error::other("RUST_STARTUP_NOT_VERIFIED")}
fn missing(code:i32)->bool{matches!(code,2|3)}
fn read(key:&str,name:&str,kind:u32)->io::Result<Option<Vec<u8>>>{
    let sub=wide(key);let value=wide(name);
    let flags=match kind{SZ=>2,DWORD=>16,_=>return Err(denied())};
    let mut len=0;let mut ty=0;
    let rc=unsafe{RegGetValueW(HKCU,sub.as_ptr(),value.as_ptr(),flags,&mut ty,ptr::null_mut(),&mut len)};
    if missing(rc){return Ok(None);}
    if rc!=0{return Err(io::Error::from_raw_os_error(rc));}
    if ty!=kind||len==0||len>65536{return Err(denied());}
    let mut data=vec![0u8;len as usize];
    let rc=unsafe{RegGetValueW(HKCU,sub.as_ptr(),value.as_ptr(),flags,&mut ty,data.as_mut_ptr().cast(),&mut len)};
    if rc!=0{return Err(io::Error::from_raw_os_error(rc));}
    if ty!=kind||len as usize>data.len(){return Err(denied());}
    data.truncate(len as usize);
    if kind==DWORD&&data.len()!=4||kind==SZ&&(data.len()<2||data.len()%2!=0||!data.ends_with(&[0,0])){return Err(denied());}
    Ok(Some(data))
}
fn write(key:&str,name:&str,kind:u32,data:Option<&[u8]>)->io::Result<()>{
    let sub=wide(key);let value=wide(name);
    let rc=match data{
        Some(d)=>unsafe{RegSetKeyValueW(HKCU,sub.as_ptr(),value.as_ptr(),kind,d.as_ptr().cast(),d.len()as u32)},
        None=>unsafe{RegDeleteKeyValueW(HKCU,sub.as_ptr(),value.as_ptr())},
    };
    if rc==0||data.is_none()&&missing(rc){Ok(())}else{Err(io::Error::from_raw_os_error(rc))}
}
fn command(exe:&Path)->io::Result<Vec<u8>>{
    if !exe.is_absolute(){return Err(denied());}
    let path:Vec<u16>=exe.as_os_str().encode_wide().collect();
    if path.is_empty()||path.iter().any(|v|matches!(*v,0|10|13|34)){return Err(denied());}
    let mut command=vec![34u16];command.extend(path);command.extend("\" --autostart".encode_utf16());command.push(0);
    Ok(command.into_iter().flat_map(u16::to_le_bytes).collect())
}
pub(crate) fn installed_exe()->io::Result<PathBuf>{
    let base=std::env::var_os("LOCALAPPDATA").map(PathBuf::from).ok_or_else(denied)?;
    let expected=LocalPaths::from_local_app_data(&base).ok_or_else(denied)?.install.join(EXE_NAME);
    let current=std::env::current_exe()?;
    if current.canonicalize()?!=expected.canonicalize()?||!crate::distribution::startup_allowed(&base)?{return Err(denied());}
    Ok(current)
}
struct Scope<'a>{run_key:&'a str,run_name:&'a str,pref_key:&'a str,pref_name:&'a str}
fn scope()->Scope<'static>{Scope{run_key:RUN,run_name:STARTUP_RUN_VALUE,pref_key:STARTUP_PREFERENCES_KEY,pref_name:STARTUP_ENABLED_VALUE}}
fn enabled_pref(value:Option<&[u8]>)->io::Result<bool>{
    match value{None|Some([1,0,0,0])=>Ok(true),Some([0,0,0,0])=>Ok(false),_=>Err(denied())}
}
fn actual(s:&Scope<'_>,cmd:&[u8])->io::Result<bool>{
    match read(s.run_key,s.run_name,SZ)?{None=>Ok(false),Some(v) if v==cmd=>Ok(true),_=>Err(denied())}
}
fn apply(s:&Scope<'_>,cmd:&[u8],desired:Option<bool>)->io::Result<bool>{
    let before_pref=read(s.pref_key,s.pref_name,DWORD)?;
    let before_run=read(s.run_key,s.run_name,SZ)?;
    let enabled=desired.unwrap_or(enabled_pref(before_pref.as_deref())?);
    let next_pref=u32::from(enabled).to_le_bytes();
    let next_run=enabled.then_some(cmd);
    let pref_changed=desired.is_some()&&before_pref.as_deref()!=Some(next_pref.as_slice());
    let run_changed=before_run.as_deref()!=next_run;
    let result=(||{
        if pref_changed{write(s.pref_key,s.pref_name,DWORD,Some(&next_pref))?;}
        if run_changed{write(s.run_key,s.run_name,SZ,next_run)?;}
        if actual(s,cmd)?!=enabled||enabled_pref(read(s.pref_key,s.pref_name,DWORD)?.as_deref())?!=enabled{return Err(denied());}
        Ok(enabled)
    })();
    if result.is_err(){
        // Roll back exactly the two owned values, including absence, without
        // touching any other Run entry. Never report success on a failed readback.
        if run_changed{let _=write(s.run_key,s.run_name,SZ,before_run.as_deref());}
        if pref_changed{let _=write(s.pref_key,s.pref_name,DWORD,before_pref.as_deref());}
    }
    result
}
pub fn initialize()->io::Result<bool>{let cmd=command(&installed_exe()?)?;apply(&scope(),&cmd,None)}
pub fn set_enabled(enabled:bool)->io::Result<bool>{let cmd=command(&installed_exe()?)?;apply(&scope(),&cmd,Some(enabled))}
pub fn read_enabled()->io::Result<bool>{let cmd=command(&installed_exe()?)?;actual(&scope(),&cmd)}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn native_registry_roundtrip_isolated_from_actual_run_values(){
        let key=format!(r"Software\SupraInventory\RustV2CI\{}",crate::windows_session::fresh_guid().unwrap());
        struct Cleanup(String);
        impl Drop for Cleanup{fn drop(&mut self){unsafe{RegDeleteTreeW(HKCU,wide(&self.0).as_ptr());}}}
        let _cleanup=Cleanup(key.clone());
        let s=Scope{run_key:&key,run_name:"TestRun",pref_key:&key,pref_name:"TestEnabled"};
        let exe=PathBuf::from(r"C:\Rust fixture\SUPRA.Inventory.Agent.Rust.exe");let cmd=command(&exe).unwrap();
        assert!(!actual(&s,&cmd).unwrap());
        assert!(apply(&s,&cmd,None).unwrap());
        assert!(actual(&s,&cmd).unwrap());
        assert!(!apply(&s,&cmd,Some(false)).unwrap());
        assert!(!apply(&s,&cmd,None).unwrap());
        assert!(apply(&s,&cmd,Some(true)).unwrap());
        assert!(actual(&s,&cmd).unwrap());
        assert!(read(s.pref_key,s.pref_name,DWORD).unwrap().is_some());
    }
}
