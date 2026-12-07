//! Native, local-only SystemMonitor CPU/memory/process sample from Agent v195.
//! No provider I/O, background thread, process enumeration or disk writes.
//! Disk/GPU/network counters and chart presentation are separate parity work.
use std::{ffi::c_void,mem::size_of,time::Instant};
#[repr(C)]
#[derive(Default)]
struct FileTime{low:u32,high:u32}
impl FileTime{fn ticks(&self)->u64{(u64::from(self.high)<<32)|u64::from(self.low)}}
#[repr(C)]
struct MemoryStatus{length:u32,load:u32,total:u64,available:u64,page_total:u64,page_available:u64,virtual_total:u64,virtual_available:u64,extended:u64}
#[repr(C)]
struct ProcessMemory{length:u32,faults:u32,peak_working:usize,working:usize,quota_peak_paged:usize,quota_paged:usize,quota_peak_nonpaged:usize,quota_nonpaged:usize,pagefile:usize,peak_pagefile:usize}
#[link(name="kernel32")]
extern "system"{
    fn GetSystemTimes(idle:*mut FileTime,kernel:*mut FileTime,user:*mut FileTime)->i32;
    fn GlobalMemoryStatusEx(status:*mut MemoryStatus)->i32;
    fn GetCurrentProcess()->*mut c_void;
    fn GetProcessTimes(process:*mut c_void,creation:*mut FileTime,exit:*mut FileTime,kernel:*mut FileTime,user:*mut FileTime)->i32;
    fn K32GetProcessMemoryInfo(process:*mut c_void,counters:*mut ProcessMemory,size:u32)->i32;
}
#[derive(Clone,Copy)]
struct Cpu{idle:u64,kernel:u64,user:u64}
fn cpu_delta(before:Cpu,now:Cpu)->Option<f64>{
    let idle=now.idle.checked_sub(before.idle)?;
    let total=now.kernel.checked_sub(before.kernel)?.checked_add(now.user.checked_sub(before.user)?)?;
    if total==0{return None;}
    Some(100.0*total.saturating_sub(idle) as f64/total as f64)
}
#[derive(Default)]
pub(super) struct Sampler{system:Option<Cpu>,process:Option<(u64,Instant)>}
impl Sampler{
    pub(super) fn reset(&mut self){*self=Self::default();}
    pub(super) fn sample(&mut self)->String{
        let(mut idle,mut kernel,mut user)=(FileTime::default(),FileTime::default(),FileTime::default());
        let cpu=if unsafe{GetSystemTimes(&mut idle,&mut kernel,&mut user)}!=0{
            let now=Cpu{idle:idle.ticks(),kernel:kernel.ticks(),user:user.ticks()};
            self.system.replace(now).and_then(|before|cpu_delta(before,now))
        }else{self.system=None;None};
        let mut m:MemoryStatus=unsafe{std::mem::zeroed()};
        m.length=size_of::<MemoryStatus>() as u32;
        let ram=if unsafe{GlobalMemoryStatusEx(&mut m)}!=0&&m.total>0&&m.available<=m.total{
            format!("{:.1}/{:.1} GB",(m.total-m.available) as f64/1073741824.0,m.total as f64/1073741824.0)
        }else{"--".into()};
        let handle=unsafe{GetCurrentProcess()};
        let(mut creation,mut exit,mut pk,mut pu)=(FileTime::default(),FileTime::default(),FileTime::default(),FileTime::default());
        let proc_cpu=if unsafe{GetProcessTimes(handle,&mut creation,&mut exit,&mut pk,&mut pu)}!=0{
            let ticks=pk.ticks().saturating_add(pu.ticks());
            let now=Instant::now();
            let cores=std::thread::available_parallelism().map(|n|n.get()).unwrap_or(1) as f64;
            self.process.replace((ticks,now)).and_then(|(previous,at)|{
                let elapsed=now.duration_since(at).as_secs_f64();
                if elapsed<=0.0{return None;}
                Some((ticks.checked_sub(previous)? as f64/10_000_000.0/elapsed/cores*100.0).clamp(0.0,100.0))
            })
        }else{self.process=None;None};
        let mut pm:ProcessMemory=unsafe{std::mem::zeroed()};
        pm.length=size_of::<ProcessMemory>() as u32;
        let working=if unsafe{K32GetProcessMemoryInfo(handle,&mut pm,size_of::<ProcessMemory>() as u32)}!=0{
            format!("{:.1} MB",pm.working as f64/1048576.0)
        }else{"--".into()};
        let pct=|value:Option<f64>|value.map(|v|format!("{v:.1}%")).unwrap_or_else(||"--".into());
        format!("Máy: CPU {} · RAM {}\r\nAgent: CPU {} · RAM {}",pct(cpu),ram,pct(proc_cpu),working)
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn kernel_includes_idle_and_counter_reset_is_unknown(){
        let a=Cpu{idle:100,kernel:200,user:100};
        assert_eq!(cpu_delta(a,Cpu{idle:140,kernel:260,user:140}),Some(60.0));
        assert_eq!(cpu_delta(a,a),None);
        assert_eq!(cpu_delta(a,Cpu{idle:10,kernel:20,user:10}),None);
    }
    #[test]fn native_local_sample_has_both_scopes(){
        let mut s=Sampler::default();let v=s.sample();
        assert!(v.contains("Máy: CPU"));assert!(v.contains("Agent: CPU"));
        assert!(v.contains("GB")&&v.contains("MB"));
        s.reset();assert!(s.sample().contains("CPU --"));
    }
}
