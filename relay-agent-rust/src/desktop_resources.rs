//! Native, local-only SystemMonitor CPU/memory/process sample from Agent v195.
//! Local Windows CPU, memory, disk, GPU and preferred adapter counters.
//! No provider requests, SSID/address logging, process scans or disk writes.
//! The overview owns one event-driven sample lane; no work while hidden.
use std::{ffi::c_void,mem::size_of,ptr,time::{Duration,Instant},sync::mpsc,thread};
use windows_sys::Win32::NetworkManagement::IpHelper::{GetIfTable2,GetIfEntry2,FreeMibTable,MIB_IF_TABLE2,MIB_IF_ROW2};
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
    fn GetSystemTimeAsFileTime(now:*mut FileTime);
    fn GetProcessTimes(process:*mut c_void,creation:*mut FileTime,exit:*mut FileTime,kernel:*mut FileTime,user:*mut FileTime)->i32;
    fn K32GetProcessMemoryInfo(process:*mut c_void,counters:*mut ProcessMemory,size:u32)->i32;
    fn GetActiveProcessorCount(group:u16)->u32;
}
#[link(name="powrprof")]
extern "system"{fn CallNtPowerInformation(level:i32,input:*const c_void,input_len:u32,output:*mut c_void,output_len:u32)->i32;}
#[link(name="wininet")]
extern "system"{fn InternetGetConnectedState(flags:*mut u32,reserved:u32)->i32;}
fn current_mhz()->Option<u32>{
    let count=unsafe{GetActiveProcessorCount(0xffff)} as usize;
    if count==0||count>4096{return None;}
    // PROCESSOR_POWER_INFORMATION is six ULONG fields, CurrentMhz is third.
    let mut rows=vec![[0u32;6];count];
    if unsafe{CallNtPowerInformation(11,ptr::null(),0,rows.as_mut_ptr().cast(),(rows.len()*24)as u32)}!=0{return None;}
    let(mut sum,mut valid)=(0u64,0u64);
    for row in rows{if row[2]>0{sum+=u64::from(row[2]);valid+=1;}}
    if valid==0{None}else{Some((sum/valid)as u32)}
}
// PDH_FMT_DOUBLE selects the 8-byte union member. The C layout includes
// padding after CStatus on native Windows x64.
#[repr(C)]
struct PdhValue{status:u32,value:f64}
#[repr(C)]
struct PdhItem{name:*const u16,value:PdhValue}
type Handle=*mut c_void;
#[link(name="pdh")]
extern "system"{
    fn PdhOpenQueryW(source:*const u16,user:usize,query:*mut Handle)->i32;
    fn PdhAddEnglishCounterW(query:Handle,path:*const u16,user:usize,counter:*mut Handle)->i32;
    fn PdhCollectQueryData(query:Handle)->i32;
    fn PdhGetFormattedCounterValue(counter:Handle,format:u32,kind:*mut u32,value:*mut PdhValue)->i32;
    fn PdhGetFormattedCounterArrayW(counter:Handle,format:u32,bytes:*mut u32,count:*mut u32,items:*mut PdhItem)->i32;
    fn PdhCloseQuery(query:Handle)->i32;
}
const PDH_DOUBLE:u32=0x200;
fn valid_pdh(v:&PdhValue)->Option<f64>{
    if matches!(v.status,0|1)&&v.value.is_finite()&&v.value>=0.0{Some(v.value)}else{None}
}
struct PerfQuery{query:Handle,counter:Handle,primed:bool}
impl PerfQuery{
    fn open(path:&str)->Option<Self>{
        let mut query=ptr::null_mut();
        if unsafe{PdhOpenQueryW(ptr::null(),0,&mut query)}!=0||query.is_null(){return None;}
        let mut value=Self{query,counter:ptr::null_mut(),primed:false};
        let wide:Vec<u16>=path.encode_utf16().chain(std::iter::once(0)).collect();
        if unsafe{PdhAddEnglishCounterW(query,wide.as_ptr(),0,&mut value.counter)}!=0||value.counter.is_null(){return None;}
        Some(value)
    }
    fn collect(&mut self)->bool{
        if unsafe{PdhCollectQueryData(self.query)}!=0{self.primed=false;return false;}
        std::mem::replace(&mut self.primed,true)
    }
    fn disk(&mut self)->Option<f64>{
        if !self.collect(){return None;}
        let mut value=PdhValue{status:u32::MAX,value:0.0};
        if unsafe{PdhGetFormattedCounterValue(self.counter,PDH_DOUBLE,ptr::null_mut(),&mut value)}!=0{return None;}
        valid_pdh(&value).map(|v|v.clamp(0.0,100.0))
    }
    fn gpu(&mut self)->Option<f64>{
        if !self.collect(){return None;}
        let(mut bytes,mut count)=(0u32,0u32);
        let first=unsafe{PdhGetFormattedCounterArrayW(self.counter,PDH_DOUBLE,&mut bytes,&mut count,ptr::null_mut())};
        if first as u32!=0x800007d2||bytes==0||bytes>1024*1024{return None;}
        // u64 buffer provides sufficient x64 alignment for items and strings.
        let mut buffer=vec![0u64;(bytes as usize).div_ceil(8)];
        let capacity=buffer.len()*8;let base=buffer.as_mut_ptr() as usize;
        let items=buffer.as_mut_ptr().cast::<PdhItem>();
        if unsafe{PdhGetFormattedCounterArrayW(self.counter,PDH_DOUBLE,&mut bytes,&mut count,items)}!=0||
            bytes as usize>capacity||count as usize>4096||
            (count as usize).checked_mul(size_of::<PdhItem>())?>bytes as usize{return None;}
        let end=base.checked_add(bytes as usize)?;
        let(mut total,mut valid)=(0.0,0);
        for i in 0..count as usize{
            let item=unsafe{&*items.add(i)};
            let at=item.name as usize;
            if at<base||at>=end||at%2!=0{continue;}
            let name=unsafe{std::slice::from_raw_parts(item.name,((end-at)/2).min(1024))};
            let Some(n)=name.iter().position(|u|*u==0)else{continue;};
            if !String::from_utf16_lossy(&name[..n]).to_ascii_lowercase().contains("engtype_3d"){continue;}
            if let Some(v)=valid_pdh(&item.value){total+=v;valid+=1;if valid>=32{break;}}
        }
        if valid==0{None}else{Some(total.clamp(0.0,100.0))}
    }
}
impl Drop for PerfQuery{fn drop(&mut self){unsafe{PdhCloseQuery(self.query);}}}
#[derive(Clone,Copy)]
struct NetSample{id:u64,kind:u32,rx:u64,tx:u64}
fn net_from(row:&MIB_IF_ROW2)->Option<NetSample>{
    // IF_TYPE_ETHERNET_CSMACD=6, IF_TYPE_IEEE80211=71, IfOperStatusUp=1.
    if row.OperStatus!=1||!matches!(row.Type,6|71){return None;}
    Some(NetSample{id:unsafe{row.InterfaceLuid.Value},kind:row.Type,rx:row.InOctets,tx:row.OutOctets})
}
fn choose_adapter(current:Option<NetSample>)->Option<NetSample>{
    let mut table:*mut MIB_IF_TABLE2=ptr::null_mut();
    if unsafe{GetIfTable2(&mut table)}!=0||table.is_null(){return None;}
    struct Table(*mut MIB_IF_TABLE2);
    impl Drop for Table{fn drop(&mut self){unsafe{FreeMibTable(self.0.cast());}}}
    let _owner=Table(table);
    let count=unsafe{(*table).NumEntries} as usize;
    if count>4096{return None;}
    let rows=unsafe{ptr::addr_of!((*table).Table).cast::<MIB_IF_ROW2>()};
    let mut selected:Option<NetSample>=None;
    for index in 0..count{
        let Some(sample)=net_from(unsafe{&*rows.add(index)})else{continue;};
        let better=selected.is_none_or(|old|sample.kind==71&&old.kind!=71||
            sample.kind==old.kind&&current.is_some_and(|c|sample.id==c.id&&old.id!=c.id));
        if better{selected=Some(sample);}
    }
    selected
}
fn refresh_adapter(old:NetSample)->Option<NetSample>{
    let mut row:MIB_IF_ROW2=unsafe{std::mem::zeroed()};
    row.InterfaceLuid.Value=old.id;
    if unsafe{GetIfEntry2(&mut row)}!=0{return None;}
    net_from(&row).filter(|next|next.id==old.id)
}
fn net_rate(before:NetSample,now:NetSample,elapsed:f64)->Option<(f64,f64)>{
    if before.id!=now.id||before.kind!=now.kind||elapsed<=0.0{return None;}
    Some((now.rx.checked_sub(before.rx)? as f64*8.0/elapsed/1_000_000.0,
        now.tx.checked_sub(before.tx)? as f64*8.0/elapsed/1_000_000.0))
}

#[derive(Clone,Copy)]
struct Cpu{idle:u64,kernel:u64,user:u64}
fn cpu_delta(before:Cpu,now:Cpu)->Option<f64>{
    let idle=now.idle.checked_sub(before.idle)?;
    let total=now.kernel.checked_sub(before.kernel)?.checked_add(now.user.checked_sub(before.user)?)?;
    if total==0{return Some(0.0);}
    Some(100.0*total.saturating_sub(idle) as f64/total as f64)
}
fn process_cpu_percent(previous:u64,current:u64,elapsed:f64,cores:usize)->Option<f64>{
    if !elapsed.is_finite()||elapsed<=0.0||cores==0{return None;}
    Some((current.checked_sub(previous)? as f64/10_000_000.0/elapsed/cores as f64*100.0).clamp(0.0,100.0))
}
fn uptime_text(creation:u64,now:u64)->Option<String>{
    if creation==0{return None;}
    let secs=now.checked_sub(creation)?/10_000_000;
    Some(format!("{}g {:02}p {:02}s",secs/3600,(secs/60)%60,secs%60))
}
pub(super) struct Sample{pub text:String,pub tray:String,pub values:[Option<f64>;6],pub details:[String;5],pub overview:[String;5]}
fn metric(value:Option<f64>,unit:&str)->String{
    value.filter(|v|v.is_finite()&&*v>=0.0).map(|v|{
        let number=format!("{v:.1}");format!("{}{unit}",number.trim_end_matches(".0"))
    }).unwrap_or_else(||"N/A".into())
}
fn overview_labels(cpu:Option<f64>,mhz:Option<u32>,ram:&str,gpu:Option<f64>,disk:Option<f64>,speed:Option<(f64,f64)>)->[String;5]{
    let frequency=mhz.filter(|n|*n>0).map(|n|format!(" · {:.2} GHz",n as f64/1000.0)).unwrap_or_default();
    [format!("CPU  {}{frequency}",metric(cpu,"%")),format!("Bộ nhớ  {ram}"),format!("GPU  {}",metric(gpu,"%")),format!("Ổ đĩa  {}",metric(disk,"%")),format!("Mạng  ↓{} ↑{}",metric(speed.map(|x|x.0)," Mb/s"),metric(speed.map(|x|x.1)," Mb/s"))]
}
// v195 Compact/MenuText, using only the same already collected local sample.
fn tray_summary(cpu:Option<f64>,ram:&str,disk:Option<f64>)->String{
    let pct=|v:Option<f64>|v.filter(|x|x.is_finite()&&*x>=0.0).map(|x|format!("{x:.0}%")).unwrap_or_else(||"--".into());
    format!("CPU {} | RAM {ram} | Disk {}",pct(cpu),pct(disk))
}
#[derive(Default)]
pub(super) struct Sampler{system:Option<Cpu>,process:Option<(u64,Instant)>,disk:Option<PerfQuery>,gpu:Option<PerfQuery>,disk_attempted:bool,gpu_attempted:bool,gpu_at:Option<Instant>,gpu_value:Option<f64>,net:Option<(NetSample,Instant)>,net_enumerated:Option<Instant>}
impl Sampler{
    pub(super) fn reset(&mut self){*self=Self::default();}
    pub(super) fn sample(&mut self)->Sample{
        let(mut idle,mut kernel,mut user)=(FileTime::default(),FileTime::default(),FileTime::default());
        let cpu=if unsafe{GetSystemTimes(&mut idle,&mut kernel,&mut user)}!=0{
            let now=Cpu{idle:idle.ticks(),kernel:kernel.ticks(),user:user.ticks()};
            self.system.replace(now).and_then(|before|cpu_delta(before,now))
        }else{self.system=None;None};
        let mut m:MemoryStatus=unsafe{std::mem::zeroed()};
        m.length=size_of::<MemoryStatus>() as u32;
        let ram_ok=unsafe{GlobalMemoryStatusEx(&mut m)}!=0&&m.total>0&&m.available<=m.total;
        let ram_percent=ram_ok.then(||(m.total-m.available) as f64*100.0/m.total as f64);
        let ram=if ram_ok{format!("{:.1}/{:.1} GB",(m.total-m.available) as f64/1073741824.0,m.total as f64/1073741824.0)}else{"--".into()};
        let handle=unsafe{GetCurrentProcess()};
        let(mut creation,mut exit,mut pk,mut pu)=(FileTime::default(),FileTime::default(),FileTime::default(),FileTime::default());
        let process_ok=unsafe{GetProcessTimes(handle,&mut creation,&mut exit,&mut pk,&mut pu)}!=0;
        let uptime=if process_ok{
            let mut wall=FileTime::default();unsafe{GetSystemTimeAsFileTime(&mut wall);}
            uptime_text(creation.ticks(),wall.ticks()).unwrap_or_else(||"--".into())
        }else{"--".into()};
        let proc_cpu=if process_ok{
            let ticks=pk.ticks().saturating_add(pu.ticks());
            let now=Instant::now();
            let cores=std::thread::available_parallelism().map(|n|n.get()).unwrap_or(1);
            self.process.replace((ticks,now)).and_then(|(previous,at)|process_cpu_percent(previous,ticks,now.duration_since(at).as_secs_f64(),cores))
        }else{self.process=None;None};
        let mut pm:ProcessMemory=unsafe{std::mem::zeroed()};
        pm.length=size_of::<ProcessMemory>() as u32;
        let working=if unsafe{K32GetProcessMemoryInfo(handle,&mut pm,size_of::<ProcessMemory>() as u32)}!=0{
            format!("{:.1} MB",pm.working as f64/1048576.0)
        }else{"--".into()};
        let now=Instant::now();
        if !self.disk_attempted{self.disk_attempted=true;self.disk=PerfQuery::open(r"\PhysicalDisk(_Total)\% Disk Time");}
        let disk=self.disk.as_mut().and_then(PerfQuery::disk);
        if !self.gpu_attempted{self.gpu_attempted=true;self.gpu=PerfQuery::open(r"\GPU Engine(*)\Utilization Percentage");}
        if self.gpu_at.is_none_or(|at|now.duration_since(at)>=Duration::from_secs(15)){
            self.gpu_at=Some(now);self.gpu_value=self.gpu.as_mut().and_then(PerfQuery::gpu);
        }
        // Enumerate only every five seconds, or if the current adapter is
        // gone; use direct 64-bit counters on intermediate visible samples.
        let previous=self.net.map(|(n,_)|n);
        let enumerate=self.net_enumerated.is_none_or(|at|now.duration_since(at)>=Duration::from_secs(5));
        let mut selected=if enumerate{None}else{previous.and_then(refresh_adapter)};
        if enumerate||previous.is_some()&&selected.is_none(){
            self.net_enumerated=Some(now);selected=choose_adapter(previous);
        }
        let speed=if let Some(next)=selected{
            self.net.replace((next,now)).and_then(|(before,at)|net_rate(before,next,now.duration_since(at).as_secs_f64()))
        }else{self.net=None;None};
        let kind=selected.map(|n|if n.kind==71{"Wi-Fi"}else{"Ethernet"}).unwrap_or("--");
        let mbps=|n:Option<f64>|n.map(|n|format!("{n:.1}")).unwrap_or_else(||"--".into());
        let mut flags=0u32;
        let connected=if unsafe{InternetGetConnectedState(&mut flags,0)}!=0{"ON"}else{"OFF"};
        let mhz=current_mhz();let freq=mhz.map(|v|format!("{v} MHz")).unwrap_or_else(||"-- MHz".into());
        let pct=|value:Option<f64>|value.map(|v|format!("{v:.1}%")).unwrap_or_else(||"--".into());
        Sample{text:format!("Máy: CPU {} · {} · RAM {}\r\nỔ đĩa {} · GPU {}\r\nMạng {} ↓{} ↑{} Mb/s · Internet (Windows): {}\r\nAgent: CPU {} · RAM {} · Uptime {}",
            pct(cpu),freq,ram,pct(disk),pct(self.gpu_value),kind,mbps(speed.map(|v|v.0)),mbps(speed.map(|v|v.1)),connected,pct(proc_cpu),working,uptime),
            tray:tray_summary(cpu,&ram,disk),
            values:[cpu,self.gpu_value,ram_percent,disk,speed.map(|v|v.0),speed.map(|v|v.1)],
            details:[format!("CPU · {}",metric(cpu,"%")),format!("RAM · {ram}"),format!("GPU · {}",metric(self.gpu_value,"%")),format!("Ổ đĩa · {}",metric(disk,"%")),format!("Mạng · ↓{} ↑{}",metric(speed.map(|x|x.0)," Mb/s"),metric(speed.map(|x|x.1)," Mb/s"))],
            overview:overview_labels(cpu,mhz,&ram,self.gpu_value,disk,speed)}
    }
}
// This lane is idle-blocking, with at most one sample in flight. Native
// PDH/adapter queries never run on the UI/Confirm thread. Reset drops handles.
enum Command{Sample(u64),Reset}
pub(super) struct Lane{tx:Option<mpsc::SyncSender<Command>>,rx:mpsc::Receiver<(u64,Sample)>,join:Option<thread::JoinHandle<()>>,busy:bool}
impl Lane{
    pub(super) fn start(wake:impl Fn()+Send+'static)->std::io::Result<Self>{
        let(tx,commands)=mpsc::sync_channel(2);
        let(results,rx)=mpsc::channel();
        let join=thread::Builder::new().name("supra-desktop-sample".into()).spawn(move||{
            let mut sampler=Sampler::default();let mut epoch=None;
            while let Ok(command)=commands.recv(){
                match command{
                    Command::Reset=>{sampler.reset();epoch=None;},
                    Command::Sample(next)=>{
                        if epoch!=Some(next){sampler.reset();epoch=Some(next);}
                        let value=sampler.sample();
                        if results.send((next,value)).is_err(){break;}
                        wake();
                    }
                }
            }
        })?;
        Ok(Self{tx:Some(tx),rx,join:Some(join),busy:false})
    }
    pub(super) fn sample(&mut self,epoch:u64){
        if !self.busy&&self.tx.as_ref().is_some_and(|tx|tx.try_send(Command::Sample(epoch)).is_ok()){self.busy=true;}
    }
    pub(super) fn reset(&mut self){if let Some(tx)=self.tx.as_ref(){let _=tx.try_send(Command::Reset);}}
    pub(super) fn reap(&mut self)->Option<(u64,Sample)>{
        let result=self.rx.try_recv().ok()?;self.busy=false;Some(result)
    }
}
impl Drop for Lane{
    fn drop(&mut self){self.tx.take();if let Some(join)=self.join.take(){let _=join.join();}}
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn kernel_includes_idle_and_counter_reset_is_unknown(){
        let a=Cpu{idle:100,kernel:200,user:100};
        assert_eq!(cpu_delta(a,Cpu{idle:140,kernel:260,user:140}),Some(60.0));
        assert_eq!(cpu_delta(a,a),Some(0.0));
        assert_eq!(cpu_delta(a,Cpu{idle:10,kernel:20,user:10}),None);
    }
    #[test]fn overview_labels_use_legacy_units_and_preserve_unknown(){
        let labels=overview_labels(Some(12.0),Some(2350),"3.2/8.0 GB",None,Some(0.0),Some((1.5,0.0)));
        assert_eq!(labels,["CPU  12% · 2.35 GHz","Bộ nhớ  3.2/8.0 GB","GPU  N/A","Ổ đĩa  0%","Mạng  ↓1.5 Mb/s ↑0 Mb/s"]);
        assert_eq!(overview_labels(None,None,"--",None,None,None)[0],"CPU  N/A");
    }
    #[test]fn tray_summary_preserves_unknown_and_zero_without_another_sample(){
        assert_eq!(tray_summary(None,"--",None),"CPU -- | RAM -- | Disk --");
        assert_eq!(tray_summary(Some(0.0),"4.0/8.0 GB",Some(12.4)),"CPU 0% | RAM 4.0/8.0 GB | Disk 12%");
        assert_eq!(tray_summary(Some(f64::NAN),"--",Some(-1.0)),"CPU -- | RAM -- | Disk --");
    }
    #[test]fn process_cpu_uses_elapsed_and_logical_processor_count(){
        assert_eq!(process_cpu_percent(0,10_000_000,1.0,4),Some(25.0));
        assert_eq!(process_cpu_percent(10,10,1.0,4),Some(0.0));
        assert_eq!(process_cpu_percent(0,100_000_000,1.0,4),Some(100.0));
        assert_eq!(process_cpu_percent(2,1,1.0,4),None);
        assert_eq!(process_cpu_percent(0,1,0.0,4),None);
        assert_eq!(process_cpu_percent(0,1,f64::NAN,4),None);
    }
    #[test]fn process_uptime_uses_checked_filetime(){
        assert_eq!(uptime_text(10_000_000,37_240_000_000).as_deref(),Some("1g 02p 03s"));
        assert_eq!(uptime_text(0,10),None);assert_eq!(uptime_text(20,10),None);
    }
    #[test]fn network_deltas_reset_on_adapter_change_and_counter_reset(){
        let a=NetSample{id:1,kind:71,rx:100,tx:200};
        let b=NetSample{rx:1_000_100,tx:500_200,..a};
        assert_eq!(net_rate(a,b,2.0),Some((4.0,2.0)));
        assert_eq!(net_rate(a,NetSample{id:2,..b},2.0),None);
        assert_eq!(net_rate(b,a,2.0),None);
        assert_eq!(net_rate(a,b,0.0),None);
    }
    #[test]fn native_sample_lane_has_single_inflight_and_reuses_epoch(){
        let(tx,rx)=mpsc::channel();
        let mut lane=Lane::start(move||{let _=tx.send(());}).unwrap();
        lane.sample(1);lane.sample(2);
        rx.recv_timeout(Duration::from_secs(15)).unwrap();
        let(epoch,text)=lane.reap().unwrap();assert_eq!(epoch,1);assert!(text.text.contains("Ổ đĩa")&&text.text.contains("GPU"));
        assert!(lane.reap().is_none());
        lane.reset();lane.sample(3);
        rx.recv_timeout(Duration::from_secs(15)).unwrap();
        assert_eq!(lane.reap().unwrap().0,3);
    }
    #[test]fn native_local_sample_has_both_scopes(){
        let mut s=Sampler::default();let v=s.sample();
        assert!(v.text.contains("Máy: CPU"));assert!(v.text.contains("Agent: CPU"));
        assert!(v.text.contains("GB")&&v.text.contains("MB"));
        assert!(v.values[0].is_none()&&v.values[4].is_none()&&v.values[5].is_none());
        s.reset();assert!(s.sample().text.contains("CPU --"));
    }
}
