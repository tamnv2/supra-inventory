//! Read-only proof that a local CDP listener belongs to the exact v2 Host
//! process tree. No provider calls, process enumeration logs or mutation.
#![cfg(windows)]
use std::{collections::HashMap,ffi::c_void,io,mem,ptr};
type H=*mut c_void;
#[repr(C)]
struct Entry{
    size:u32,usage:u32,pid:u32,heap:usize,module:u32,threads:u32,
    parent:u32,priority:i32,flags:u32,exe:[u16;260],
}
#[repr(C)]
#[derive(Default)]
struct FileTime{low:u32,high:u32}
#[link(name="iphlpapi")]
extern "system"{
    fn GetExtendedTcpTable(table:*mut c_void,size:*mut u32,sort:i32,family:u32,class:u32,reserved:u32)->u32;
}
#[link(name="kernel32")]
extern "system"{
    fn CreateToolhelp32Snapshot(flags:u32,pid:u32)->H;
    fn Process32FirstW(snapshot:H,entry:*mut Entry)->i32;
    fn Process32NextW(snapshot:H,entry:*mut Entry)->i32;
    fn OpenProcess(access:u32,inherit:i32,pid:u32)->H;
    fn GetProcessTimes(process:H,creation:*mut FileTime,exit:*mut FileTime,
        kernel:*mut FileTime,user:*mut FileTime)->i32;
    fn CloseHandle(handle:H)->i32;
    fn WaitForSingleObject(handle:H,millis:u32)->u32;
}
struct Handle(H);
impl Drop for Handle{fn drop(&mut self){unsafe{CloseHandle(self.0);}}}
fn denied()->io::Error{io::Error::new(io::ErrorKind::PermissionDenied,"CDP_LISTENER_OWNERSHIP_UNVERIFIED")}
fn created(pid:u32)->io::Result<u64>{
    let raw=unsafe{OpenProcess(0x00101000,0,pid)};
    if raw.is_null(){return Err(io::Error::last_os_error());}
    let h=Handle(raw);
    let(mut c,mut e,mut k,mut u)=(FileTime::default(),FileTime::default(),FileTime::default(),FileTime::default());
    if unsafe{GetProcessTimes(h.0,&mut c,&mut e,&mut k,&mut u)}==0{return Err(io::Error::last_os_error());}
    if unsafe{WaitForSingleObject(h.0,0)}!=258{return Err(denied());}
    Ok((u64::from(c.high)<<32)|u64::from(c.low))
}
fn parents()->io::Result<HashMap<u32,u32>>{
    let raw=unsafe{CreateToolhelp32Snapshot(2,0)};
    if raw as isize == -1{return Err(io::Error::last_os_error());}
    let h=Handle(raw);
    let mut e:Entry=unsafe{mem::zeroed()};e.size=mem::size_of::<Entry>()as u32;
    if unsafe{Process32FirstW(h.0,&mut e)}==0{return Err(io::Error::last_os_error());}
    let mut map=HashMap::new();
    loop{
        if e.pid!=0{map.insert(e.pid,e.parent);}
        if unsafe{Process32NextW(h.0,&mut e)}==0{
            let err=io::Error::last_os_error();
            if err.raw_os_error()!=Some(18){return Err(err);}break;
        }
    }
    Ok(map)
}
fn owned_chain(pid:u32,root:u32,root_time:u64,parents:&HashMap<u32,u32>,
    mut creation:impl FnMut(u32)->io::Result<u64>)->io::Result<()>{
    if pid==0||root==0||root_time==0{return Err(denied());}
    let mut current=pid;
    let mut later=u64::MAX;
    for _ in 0..64{
        let time=creation(current)?;
        if time<root_time||time>later{return Err(denied());}
        if current==root{return if time==root_time{Ok(())}else{Err(denied())};}
        later=time;
        current=*parents.get(&current).filter(|&&p|p!=0&&p!=current).ok_or_else(denied)?;
    }
    Err(denied())
}
fn listener_from_rows(table:&[u32],port:u16)->io::Result<u32>{
    if port==0||table.is_empty(){return Err(denied());}
    let count=table[0]as usize;
    if count>(table.len()-1)/6{return Err(denied());}
    let mut owner=None;
    for row in table[1..1+count*6].chunks_exact(6){
        if u16::from_be(row[2]as u16)!=port{continue;}
        // Only exact IPv4 loopback; wildcard or another same-port listener
        // is ambiguous and must never authorize DevTools attachment.
        if row[0]!=2||row[1].to_ne_bytes()!=[127,0,0,1]||row[5]==0||owner.is_some(){return Err(denied());}
        owner=Some(row[5]);
    }
    owner.ok_or_else(denied)
}
fn listener_pid(port:u16)->io::Result<u32>{
    const MAX:u32=16*1024*1024;
    let mut size=0u32;
    let rc=unsafe{GetExtendedTcpTable(ptr::null_mut(),&mut size,0,2,3,0)};
    if rc!=122{return Err(io::Error::from_raw_os_error(rc as i32));}
    for _ in 0..3{
        if !(4..=MAX).contains(&size){return Err(denied());}
        let mut table=vec![0u32;(size as usize+3)/4];
        let rc=unsafe{GetExtendedTcpTable(table.as_mut_ptr().cast(),&mut size,0,2,3,0)};
        if rc==122{continue;}
        if rc!=0{return Err(io::Error::from_raw_os_error(rc as i32));}
        if size as usize>table.len()*4||size%4!=0{return Err(denied());}
        return listener_from_rows(&table[..size as usize/4],port);
    }
    Err(denied())
}
/// Capture only the freshly spawned process's creation time; the caller
/// retains its Child handle and must check that the child remains alive.
pub fn process_birth(pid:u32)->io::Result<u64>{created(pid)}
/// Check before and after CDP attachment. No cached proof is acceptable.
/// Runtime integration must still fence every business mutation separately.
pub fn verified_listener_pid(port:u16,root:u32,root_time:u64)->io::Result<u32>{
    let pid=listener_pid(port)?;
    owned_chain(pid,root,root_time,&parents()?,created)?;
    if listener_pid(port)?!=pid||created(root)?!=root_time{return Err(denied());}
    Ok(pid)
}
pub fn verify_listener(port:u16,root:u32,root_time:u64)->io::Result<()>{
    verified_listener_pid(port,root,root_time).map(|_|())
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn exact_listener_only(){
        let addr=u32::from_ne_bytes([127,0,0,1]);let port=43210u16;
        let row=[2,addr,port.to_be()as u32,0,0,123];
        let mut t=vec![1];t.extend(row);
        assert_eq!(listener_from_rows(&t,port).unwrap(),123);
        t[2]=0;assert!(listener_from_rows(&t,port).is_err());
        t[2]=addr;t[0]=2;assert!(listener_from_rows(&t,port).is_err());
        t.extend(row);assert!(listener_from_rows(&t,port).is_err());
    }
    #[test]fn unrelated_reused_and_cyclic_pid_denied(){
        let mut p=HashMap::from([(3,2),(2,1),(4,5),(5,4)]);
        let times=|pid|Ok(100+u64::from(pid));
        assert!(owned_chain(3,1,101,&p,times).is_ok());
        assert!(owned_chain(3,1,99,&p,times).is_err());
        assert!(owned_chain(4,1,101,&p,times).is_err());
        p.insert(3,4);assert!(owned_chain(3,1,101,&p,times).is_err());
    }
    #[test]fn native_loopback_listener_pid_verified(){
        let l=std::net::TcpListener::bind(("127.0.0.1",0)).unwrap();
        let port=l.local_addr().unwrap().port();let pid=std::process::id();
        let birth=process_birth(pid).unwrap();
        assert_eq!(listener_pid(port).unwrap(),pid);
        assert!(verify_listener(port,pid,birth).is_ok());
        assert!(verify_listener(port,pid,birth-1).is_err());
        drop(l);assert!(verify_listener(port,pid,birth).is_err());
    }
}
