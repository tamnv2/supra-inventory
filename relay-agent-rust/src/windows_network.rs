//! v195 E175 capability classification and D171 network epoch.
//! One OS notification and at most one two-endpoint read-only probe per
//! authenticated network epoch or explicit refresh. No SSID, IP or
//! credential is persisted or logged; classification is never HA authority.
#![cfg(windows)]
use crate::auth::AuthenticatedSession;
use std::{ffi::c_void,io,ptr,sync::{Arc,atomic::{AtomicU64,Ordering}},thread::{self,JoinHandle}};
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub(crate) enum Reachability{Ready,Unreachable,Unknown}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Mode{Full,Office,Restricted,Unavailable,Unknown}
impl Mode{
    fn classify(f:Reachability,w:Reachability)->Self{
        use Reachability::*;
        match (f,w){(Ready,Ready)=>Self::Full,(Ready,Unreachable)=>Self::Office,
            (Unreachable,Ready)=>Self::Restricted,(Unreachable,Unreachable)=>Self::Unavailable,_=>Self::Unknown}
    }
    pub fn wire(self)->&'static str{match self{Self::Full=>"INTERNET",Self::Office=>"OFFICE",_=>"UNKNOWN"}}
    pub fn text(self)->&'static str{match self{Self::Full=>"Mạng: Bình thường",Self::Office=>"Mạng: Chỉ truy cập được Firebase",
        Self::Restricted=>"Mạng: Chỉ truy cập được Cloudflare",Self::Unavailable=>"Mạng: Không truy cập được",Self::Unknown=>"Mạng: Chưa xác định"}}
    pub fn blocks_worker(self)->bool{matches!(self,Self::Office|Self::Unavailable)}
    fn cache_code(self)->Option<&'static str>{match self{Self::Full=>Some("FULL"),Self::Office=>Some("OFFICE"),Self::Restricted=>Some("RESTRICTED"),Self::Unavailable=>Some("UNAVAILABLE"),Self::Unknown=>None}}
    fn cached_text(self)->&'static str{match self{
        Self::Full=>"Mạng: Bình thường · đã lưu, đang kiểm tra",
        Self::Office=>"Mạng: Chỉ truy cập được Firebase · đã lưu, đang kiểm tra",
        Self::Restricted=>"Mạng: Chỉ truy cập được Cloudflare · đã lưu, đang kiểm tra",
        Self::Unavailable=>"Mạng: Không truy cập được · đã lưu, đang kiểm tra",
        Self::Unknown=>Self::Unknown.text(),
    }}
    fn from_cache(s:&str)->Option<Self>{match s{"FULL"=>Some(Self::Full),"OFFICE"=>Some(Self::Office),"RESTRICTED"=>Some(Self::Restricted),"UNAVAILABLE"=>Some(Self::Unavailable),_=>None}}
}
type Wake=Arc<dyn Fn()+Send+Sync>;
struct Callback{epoch:Arc<AtomicU64>,wake:Wake}
#[link(name="iphlpapi")]
extern "system"{
    fn NotifyUnicastIpAddressChange(family:u16,callback:Option<unsafe extern "system" fn(*mut c_void,*const c_void,u32)>,
        context:*mut c_void,initial:u8,handle:*mut *mut c_void)->u32;
    fn CancelMibChangeNotify2(handle:*mut c_void)->u32;
}
unsafe extern "system" fn changed(context:*mut c_void,_row:*const c_void,_kind:u32){
    if context.is_null(){return;}
    let c=&*(context as *const Callback);
    c.epoch.fetch_add(1,Ordering::AcqRel);
    (c.wake)();
}
struct Watch{handle:*mut c_void,context:*mut Callback}
impl Watch{
    fn start(epoch:Arc<AtomicU64>,wake:Wake)->io::Result<Self>{
        let context=Box::into_raw(Box::new(Callback{epoch,wake}));
        let mut handle=ptr::null_mut();
        let result=unsafe{NotifyUnicastIpAddressChange(0,Some(changed),context.cast(),0,&mut handle)};
        if result!=0{unsafe{drop(Box::from_raw(context));}return Err(io::Error::from_raw_os_error(result as i32));}
        Ok(Self{handle,context})
    }
}
impl Drop for Watch{
    fn drop(&mut self){
        // Cancellation waits for callbacks to finish. On cancellation
        // failure, retain callback memory rather than risk a native UAF.
        if unsafe{CancelMibChangeNotify2(self.handle)}==0{unsafe{drop(Box::from_raw(self.context));}}
    }
}
// Cache is display only. Neither the raw network identity nor a cached
// classification is admitted into Mode, HA, SKU or provider authorization.
const CACHE_LIMIT:usize=8;
type CapabilityCache=std::collections::BTreeMap<String,String>;
fn fingerprint_key(s:&str)->bool{s.len()==64&&s.bytes().all(|b|b.is_ascii_digit()||matches!(b,b'a'..=b'f'))}
fn cached_item(s:&str)->Option<(Mode,i64)>{
    let (mode,time)=s.split_once('|')?;
    let at=time.parse::<i64>().ok().filter(|n|*n>0)?;
    Some((Mode::from_cache(mode)?,at))
}
fn read_cache(data:&Path)->CapabilityCache{
    let Ok(raw)=crate::windows_session::load_network_cache(data)else{return Default::default();};
    let Ok(mut map)=serde_json::from_slice::<CapabilityCache>(&raw)else{return Default::default();};
    if map.len()>CACHE_LIMIT{return Default::default();}
    map.retain(|key,value|fingerprint_key(key)&&cached_item(value).is_some());map
}
fn put_cache(map:&mut CapabilityCache,key:&str,mode:Mode,at:i64)->bool{
    let Some(code)=mode.cache_code()else{return false;};
    if !fingerprint_key(key)||at<=0{return false;}
    map.insert(key.to_owned(),format!("{code}|{at}"));
    while map.len()>CACHE_LIMIT{
        let oldest=map.iter().filter(|(k,_)|k.as_str()!=key)
            .min_by_key(|(_,v)|cached_item(v).map_or(0,|(_,at)|at))
            .map(|(k,_)|k.clone());
        let Some(oldest)=oldest else{return false;};map.remove(&oldest);
    }
    true
}
// Length framing avoids collisions between profile, adapter and gateway fields;
// sort adapter names and gateways so OS enumeration order cannot change a key.
fn fingerprint(profile:Option<&str>,mut adapters:Vec<(Vec<u8>,Vec<Vec<u8>>)>) -> Option<String>{
    use sha2::{Digest,Sha256};
    if profile.is_none()&&adapters.is_empty(){return None;}
    adapters.sort_by(|a,b|a.0.cmp(&b.0));
    if adapters.windows(2).any(|w|w[0].0==w[1].0){return None;}
    let mut h=Sha256::new();
    h.update(b"SUPRA-RUST-E175-NETWORK\0");
    fn part(h:&mut Sha256,v:&[u8]){h.update((v.len() as u64).to_le_bytes());h.update(v);}
    part(&mut h,profile.unwrap_or("").as_bytes());
    for (name,mut gateways) in adapters{
        gateways.sort();gateways.dedup();
        part(&mut h,&name);h.update((gateways.len() as u64).to_le_bytes());
        for gateway in gateways{part(&mut h,&gateway);}
    }
    Some(format!("{:x}",h.finalize()))
}
fn network_fingerprint()->Option<String>{
    use windows_sys::Win32::NetworkManagement::IpHelper::{GetAdaptersAddresses,IP_ADAPTER_ADDRESSES_LH,IP_ADAPTER_GATEWAY_ADDRESS_LH};
    use std::mem::{size_of,align_of};
    // GAA_FLAG_SKIP_UNICAST|ANYCAST|MULTICAST|DNS_SERVER|INCLUDE_GATEWAYS.
    // This is a bounded local OS snapshot, not a network probe.
    const FLAGS:u32=1|2|4|8|128;
    let mut size=15_000u32;
    let mut buffer=vec![0u64;(size as usize).div_ceil(8)];
    let mut result=unsafe{GetAdaptersAddresses(0,FLAGS,ptr::null_mut(),buffer.as_mut_ptr().cast(),&mut size)};
    if result==111{
        if size==0||size>1024*1024{return None;}
        buffer.resize((size as usize).div_ceil(8),0);
        result=unsafe{GetAdaptersAddresses(0,FLAGS,ptr::null_mut(),buffer.as_mut_ptr().cast(),&mut size)};
    }
    if result!=0||size==0||size as usize>buffer.len()*8{return None;}
    let base=buffer.as_ptr() as usize;let end=base.checked_add(buffer.len()*8)?;
    let inside=|p:usize,len:usize,align:usize|p>=base&&p%align==0&&p.checked_add(len).is_some_and(|n|n<=end);
    let mut row=buffer.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    let mut adapters=Vec::new();let mut wifi=false;let mut count=0;
    while !row.is_null(){
        count+=1;
        if count>256||!inside(row as usize,size_of::<IP_ADAPTER_ADDRESSES_LH>(),align_of::<IP_ADAPTER_ADDRESSES_LH>()){return None;}
        let a=unsafe{&*row};
        if a.OperStatus==1&&a.IfType!=24{
            let p=a.AdapterName as usize;
            if !inside(p,1,1){return None;}
            let raw=unsafe{std::slice::from_raw_parts(a.AdapterName as *const u8,(end-p).min(512))};
            let n=raw.iter().position(|b|*b==0)?;
            if n==0{return None;}
            wifi|=a.IfType==71;
            let mut gateways=Vec::new();let mut g=a.FirstGatewayAddress as *const IP_ADAPTER_GATEWAY_ADDRESS_LH;
            while !g.is_null(){
                if gateways.len()>=64||!inside(g as usize,size_of::<IP_ADAPTER_GATEWAY_ADDRESS_LH>(),align_of::<IP_ADAPTER_GATEWAY_ADDRESS_LH>()){return None;}
                let item=unsafe{&*g};
                let len=usize::try_from(item.Address.iSockaddrLength).ok()?;
                let addr=item.Address.lpSockaddr as *const u8;
                if len<2||len>128||!inside(addr as usize,len,2){return None;}
                let bytes=unsafe{std::slice::from_raw_parts(addr,len)};
                let family=u16::from_ne_bytes([bytes[0],bytes[1]]);
                let key=match family{
                    2 if len>=16=>[&bytes[..2],&bytes[4..8]].concat(),
                    23 if len>=28=>[&bytes[..2],&bytes[8..28]].concat(),
                    _=>return None,
                };
                gateways.push(key);g=item.Next;
            }
            adapters.push((raw[..n].to_vec(),gateways));
        }
        row=a.Next;
    }
    // Reuse the existing bounded OS profile lookup only on a connected WLAN.
    // If the profile is ambiguous or unavailable, skip caching rather than
    // treating different Wi-Fi networks on the same adapter as equivalent.
    let profile=if wifi{Some(current_profile()?)}else{None};
    fingerprint(profile.as_deref(),adapters)
}
pub struct Runtime{
    _watch:Watch,epoch:Arc<AtomicU64>,seen:u64,mode:Mode,wake:Wake,
    due:bool,force:bool,data:Option<PathBuf>,preview:Arc<Mutex<Option<(u64,Mode)>>>,
    task:Option<JoinHandle<(u64,Mode)>>,
}
impl Runtime{
    pub fn start(wake:Wake)->io::Result<Self>{Self::start_with_cache(wake,None)}
    pub fn start_with_cache(wake:Wake,data:Option<PathBuf>)->io::Result<Self>{
        let epoch=Arc::new(AtomicU64::new(1));let watch=Watch::start(epoch.clone(),wake.clone())?;
        Ok(Self{_watch:watch,epoch,seen:1,mode:Mode::Unknown,wake,due:true,force:false,data,preview:Arc::new(Mutex::new(None)),task:None})
    }
    pub fn epoch(&self)->(Arc<AtomicU64>,u64){(self.epoch.clone(),self.seen)}
    pub fn mode(&self)->Mode{if self.epoch.load(Ordering::Acquire)==self.seen{self.mode}else{Mode::Unknown}}
    pub fn display_text(&self)->&'static str{
        if self.task.is_some()&&self.epoch.load(Ordering::Acquire)==self.seen{
            if let Ok(guard)=self.preview.lock(){if let Some((epoch,mode))=*guard{if epoch==self.seen{return mode.cached_text();}}}
        }
        self.mode().text()
    }
    fn clear_preview(&self){if let Ok(mut p)=self.preview.lock(){*p=None;}}
    pub fn working(&self)->bool{self.task.is_some()}
    pub fn observe_epoch(&mut self)->bool{
        let now=self.epoch.load(Ordering::Acquire);
        if now==self.seen{return false;}
        self.seen=now;self.mode=Mode::Unknown;self.due=true;self.force=false;self.clear_preview();true
    }
    pub fn request_refresh(&mut self){
        if self.task.is_none(){self.mode=Mode::Unknown;self.due=true;self.force=true;self.clear_preview();}
    }
    pub fn needs_probe(&self)->bool{self.due&&self.task.is_none()}
    pub fn begin(&mut self,session:Arc<AuthenticatedSession>)->io::Result<()>{
        if !self.needs_probe(){return Ok(());}
        let epoch=self.seen;let wake=self.wake.clone();let observed=self.epoch.clone();
        let data=self.data.clone();let preview=self.preview.clone();let force=self.force;
        let task=thread::Builder::new().name("supra-network-capability".into()).spawn(move||{
            let first=data.as_ref().and_then(|_|network_fingerprint());
            if let (Some(data),Some(key))=(&data,&first){
                if !force&&observed.load(Ordering::Acquire)==epoch{
                    if let Some((mode,_))=read_cache(data).get(key).and_then(|v|cached_item(v)){
                        if let Ok(mut p)=preview.lock(){*p=Some((epoch,mode));}
                        wake();
                    }
                }
            }
            // Do not spend provider reads on an epoch already invalidated.
            if observed.load(Ordering::Acquire)!=epoch{wake();return (epoch,Mode::Unknown);}
            let (fire,worker)=thread::scope(|s|{
                let f=s.spawn(||crate::windows_http::probe_firestore_capability(&session.id_token));
                let w=s.spawn(||crate::windows_http::probe_worker_capability(&session.id_token));
                (f.join().unwrap_or(Reachability::Unknown),w.join().unwrap_or(Reachability::Unknown))
            });
            let mode=Mode::classify(fire,worker);
            if observed.load(Ordering::Acquire)!=epoch{wake();return (epoch,Mode::Unknown);}
            if let (Some(data),Some(first))=(&data,&first){
                let last=network_fingerprint();
                if last.as_ref()!=Some(first)||observed.load(Ordering::Acquire)!=epoch{wake();return (epoch,Mode::Unknown);}
                let mut cache=read_cache(data);
                if put_cache(&mut cache,first,mode,crate::usage_guard::now_ms()/1000){
                    if let Ok(raw)=serde_json::to_vec(&cache){let _=crate::windows_session::save_network_cache(data,&raw);}
                }
            }
            wake();(epoch,mode)
        })?;
        self.task=Some(task);self.due=false;self.force=false;Ok(())
    }
    pub fn reap(&mut self)->bool{
        if !self.task.as_ref().is_some_and(|t|t.is_finished()){return false;}
        let Some(task)=self.task.take()else{return false;};
        self.clear_preview();
        if let Ok((epoch,mode))=task.join(){
            if epoch==self.seen&&epoch==self.epoch.load(Ordering::Acquire){self.mode=mode;return true;}
        }
        self.mode=Mode::Unknown;true
    }
}
impl Drop for Runtime{
    fn drop(&mut self){if let Some(t)=self.task.take(){let _=t.join();}}
}
// v195 D168: only Windows-saved, locally approved profiles. A route is
// scoped to the SKU operation; restoration is verified before WMS resumes.
use std::{fs,io::Read,path::{Path,PathBuf},process::{Command,Stdio},os::windows::process::CommandExt,sync::Mutex,time::{Duration,Instant}};
#[link(name="kernel32")]
extern "system"{
    fn GetSystemDirectoryW(buffer:*mut u16,size:u32)->u32;
    fn MultiByteToWideChar(code_page:u32,flags:u32,bytes:*const u8,len:i32,out:*mut u16,capacity:i32)->i32;
}
fn route_error(code:&'static str)->io::Error{io::Error::other(code)}
fn netsh_path()->io::Result<PathBuf>{
    let mut buf=[0u16;1024];
    let n=unsafe{GetSystemDirectoryW(buf.as_mut_ptr(),buf.len()as u32)}as usize;
    if n==0||n>=buf.len(){return Err(route_error("NETWORK_SYSTEM_DIRECTORY"));}
    let path=PathBuf::from(String::from_utf16_lossy(&buf[..n])).join("netsh.exe");
    if !path.is_absolute(){return Err(route_error("NETWORK_SYSTEM_DIRECTORY"));}
    Ok(path)
}
fn console_text(bytes:&[u8])->Option<String>{
    if let Ok(s)=std::str::from_utf8(bytes){return Some(s.trim_start_matches('\u{feff}').into());}
    let len=i32::try_from(bytes.len()).ok()?;
    let n=unsafe{MultiByteToWideChar(1,0,bytes.as_ptr(),len,ptr::null_mut(),0)};
    if n<=0{return None;}
    let mut buf=vec![0u16;n as usize];
    if unsafe{MultiByteToWideChar(1,0,bytes.as_ptr(),len,buf.as_mut_ptr(),n)}!=n{return None;}
    String::from_utf16(&buf).ok()
}
fn wlan(args:&[&str],timeout_ms:u64,capture:bool)->io::Result<String>{
    let mut cmd=Command::new(netsh_path()?);
    cmd.args(args).creation_flags(0x08000000).stdin(Stdio::null()).stderr(Stdio::null())
        .stdout(if capture{Stdio::piped()}else{Stdio::null()});
    let mut child=cmd.spawn().map_err(|_|route_error("NETWORK_COMMAND_START"))?;
    let reader=child.stdout.take().map(|p|thread::spawn(move||{
        let mut data=Vec::new();p.take(128*1024+1).read_to_end(&mut data)?;Ok::<_,io::Error>(data)
    }));
    let deadline=Instant::now()+Duration::from_millis(timeout_ms);
    let status=loop{
        match child.try_wait(){
            Ok(Some(status))=>break Some(status),
            Ok(None) if Instant::now()<deadline=>thread::sleep(Duration::from_millis(50)),
            _=>{let _=child.kill();let _=child.wait();break None;}
        }
    };
    let bytes=if let Some(r)=reader{r.join().map_err(|_|route_error("NETWORK_COMMAND_READ"))??}else{Vec::new()};
    if !status.is_some_and(|s|s.success())||bytes.len()>128*1024{return Err(route_error("NETWORK_COMMAND_FAILED"));}
    if capture{console_text(&bytes).ok_or_else(||route_error("NETWORK_COMMAND_ENCODING"))}else{Ok(String::new())}
}
fn valid_profile(s:&str)->bool{
    !s.trim().is_empty()&&s.encode_utf16().count()<=64&&s.chars().all(|c|c.is_alphanumeric()||matches!(c,' '|'.'|'_'|'+'|'@'|'('|')'|'#'|'-'))
}
fn same_profile(a:&str,b:&str)->bool{a.to_lowercase()==b.to_lowercase()}
fn parse_profiles(s:&str,labels:&[&str])->Vec<String>{
    let mut found:Vec<String>=Vec::new();
    for line in s.lines(){
        let Some((label,name))=line.split_once(':')else{continue;};
        let name=name.trim();
        if labels.iter().any(|l|same_profile(label.trim(),l))&&valid_profile(name)&&!found.iter().any(|p|same_profile(p,name)){found.push(name.into());}
    }
    found
}
pub fn saved_profiles()->io::Result<Vec<String>>{
    Ok(parse_profiles(&wlan(&["wlan","show","profiles"],6000,true)?,
        &["All User Profile","Current User Profile","Hồ sơ tất cả người dùng","Hồ sơ người dùng hiện tại"]))
}
pub fn current_profile()->Option<String>{
    let text=wlan(&["wlan","show","interfaces"],5000,true).ok()?;
    // Count actual interface profile records, not distinct names.
    let mut values=text.lines().filter_map(|line|{
        let (label,name)=line.split_once(':')?;
        (["Profile","Hồ sơ"].iter().any(|l|same_profile(label.trim(),l))).then_some(name.trim())
    });
    let name=values.next()?;if values.next().is_some()||!valid_profile(name){return None;}Some(name.into())
}
pub fn profile_restored(target:&str)->bool{current_profile().is_some_and(|p|same_profile(&p,target))}
fn original_matches(current:Option<&str>,original:&str)->bool{current==Some(original)}
fn original_restored(original:&str)->bool{original_matches(current_profile().as_deref(),original)}
fn has_saved_profile(name:&str)->bool{
    valid_profile(name)&&wlan(&["wlan","show","profile",&format!("name={name}")],5000,false).is_ok()
}
fn connect_saved(name:&str)->bool{
    has_saved_profile(name)&&wlan(&["wlan","connect",&format!("name={name}")],10000,false).is_ok()
}
#[derive(Clone,Debug,Default)]
pub struct Profiles{pub internet:Vec<String>,pub office:Vec<String>}
impl Profiles{
    fn path(data:&Path)->PathBuf{data.join("worker-wifi-profiles.json")}
    fn valid(&self)->bool{
        let valid=|v:&Vec<String>|v.len()<=6&&v.iter().enumerate().all(|(i,s)|valid_profile(s)&&!v[..i].iter().any(|p|same_profile(p,s)));
        valid(&self.internet)&&valid(&self.office)&&!self.internet.iter().any(|s|self.office.iter().any(|p|same_profile(p,s)))
    }
    pub fn load(data:&Path)->io::Result<Self>{
        let f=match fs::File::open(Self::path(data)){Ok(f)=>f,Err(e)if e.kind()==io::ErrorKind::NotFound=>return Ok(Self::default()),Err(e)=>return Err(e)};
        let mut raw=Vec::new();f.take(16385).read_to_end(&mut raw)?;
        if raw.len()>16384{return Err(route_error("NETWORK_PROFILES_INVALID"));}
        let value:serde_json::Value=serde_json::from_slice(&raw).map_err(|_|route_error("NETWORK_PROFILES_INVALID"))?;
        let obj=value.as_object().filter(|o|o.len()==2).ok_or_else(||route_error("NETWORK_PROFILES_INVALID"))?;
        let read=|key:&str|->io::Result<Vec<String>>{
            obj.get(key).and_then(serde_json::Value::as_array).ok_or_else(||route_error("NETWORK_PROFILES_INVALID"))?
                .iter().map(|v|v.as_str().map(str::to_owned).ok_or_else(||route_error("NETWORK_PROFILES_INVALID"))).collect()
        };
        let p=Self{internet:read("internet")?,office:read("office")?};
        if !p.valid(){return Err(route_error("NETWORK_PROFILES_INVALID"));}Ok(p)
    }
    fn validate_saved(&self,saved:&[String])->io::Result<()>{
        if !self.valid(){return Err(route_error("NETWORK_PROFILES_INVALID"));}
        if self.internet.iter().chain(self.office.iter()).any(|p|!saved.iter().any(|s|same_profile(s,p))){
            return Err(route_error("NETWORK_PROFILES_NOT_SAVED"));
        }
        Ok(())
    }
    pub fn save(&self,data:&Path)->io::Result<()>{
        if !self.valid(){return Err(route_error("NETWORK_PROFILES_INVALID"));}
        self.validate_saved(&saved_profiles()?)?;
        crate::windows_session::atomic_write(&Self::path(data),&serde_json::to_vec(&serde_json::json!({"internet":&self.internet,"office":&self.office})).map_err(|_|route_error("NETWORK_PROFILES_INVALID"))?)
    }
    pub fn has_fallback(&self)->bool{
        if !self.valid(){return false;}
        let Some(original)=current_profile()else{return false;};
        has_saved_profile(&original)&&self.internet.iter().any(|p|!same_profile(p,&original)&&has_saved_profile(p))
    }
}
fn restore_original(original:&str)->bool{
    if original_restored(original){return true;}
    if !connect_saved(original){return false;}
    for _ in 0..8{if original_restored(original){return true;}thread::sleep(Duration::from_millis(750));}
    false
}
pub fn worker_ready(token:&str)->bool{
    crate::windows_http::probe_worker_capability(token)==Reachability::Ready
}
// Local-only recovery record for the isolated Rust installation. A crash
// cannot erase the evidence that the original Wi-Fi still needs readback.
fn restore_path(data:&Path)->PathBuf{data.join("worker-wifi-restore-pending.txt")}
pub fn pending_restore(data:&Path)->io::Result<Option<String>>{
    let f=match fs::File::open(restore_path(data)){Ok(f)=>f,Err(e)if e.kind()==io::ErrorKind::NotFound=>return Ok(None),Err(e)=>return Err(e)};
    let mut raw=String::new();f.take(1025).read_to_string(&mut raw)?;
    if raw.len()>1024||!valid_profile(&raw){return Err(route_error("NETWORK_RESTORE_RECORD_INVALID"));}
    Ok(Some(raw))
}
fn record_restore(data:&Path,original:&str)->io::Result<()>{
    if !valid_profile(original)||pending_restore(data)?.is_some(){return Err(route_error("NETWORK_RESTORE_PENDING"));}
    crate::windows_session::atomic_write(&restore_path(data),original.as_bytes())
}
fn clear_restore(data:&Path,original:&str)->io::Result<()>{
    if pending_restore(data)?.as_deref()!=Some(original){return Err(route_error("NETWORK_RESTORE_RECORD_INVALID"));}
    fs::remove_file(restore_path(data))
}
/// Explicit readback only, not an automatic Wi-Fi switch after restart.
pub fn verify_pending_restore(data:&Path)->io::Result<bool>{
    let Some(original)=pending_restore(data)?else{return Ok(true);};
    if !original_restored(&original){return Ok(false);}
    clear_restore(data,&original)?;Ok(true)
}
/// Single local SKU lane holds this scope. Restoration evidence survives
/// process loss and never leaves the isolated local data directory.
pub struct WorkerRoute{original:Option<String>,target:Option<String>,restore:Arc<Mutex<Option<String>>>,data:PathBuf}
impl WorkerRoute{
    pub fn switched(&self)->bool{self.original.is_some()}
    fn set_restore(&self,value:Option<String>){if let Ok(mut s)=self.restore.lock(){*s=value;}}
    fn restore_now(&self)->bool{
        let Some(original)=self.original.as_deref()else{return true;};
        let ok=restore_original(original)&&clear_restore(&self.data,original).is_ok();
        if ok{self.set_restore(None);}else{self.set_restore(Some(original.into()));}
        ok
    }
    pub fn verify(&self,token:&str)->bool{
        self.target.as_ref().is_none_or(|t|profile_restored(t))&&worker_ready(token)
    }
    pub fn open(profiles:&Profiles,token:&str,restore:Arc<Mutex<Option<String>>>,data:&Path,
        mut allowed:impl FnMut()->bool,permission:impl FnOnce()->bool,begin:impl FnOnce()->bool)->io::Result<Self>{
        if pending_restore(data)?.is_some(){return Err(route_error("NETWORK_RESTORE_PENDING"));}
        let mut scope=Self{original:None,target:None,restore,data:data.to_owned()};
        match crate::windows_http::probe_worker_capability(token){
            Reachability::Ready=>return Ok(scope),
            Reachability::Unreachable=>{},
            _=>return Err(route_error("NETWORK_WORKER_UNAVAILABLE")),
        }
        if !profiles.valid()||!allowed(){return Err(route_error("NETWORK_SWITCH_BUSY"));}
        let original=current_profile().ok_or_else(||route_error("NETWORK_PROFILES_NOT_APPROVED"))?;
        if !has_saved_profile(&original)||!profiles.internet.iter().any(|p|!same_profile(p,&original)&&has_saved_profile(p)){
            return Err(route_error("NETWORK_PROFILES_NOT_APPROVED"));
        }
        if !permission()||!allowed(){return Err(route_error("NETWORK_SWITCH_DEFERRED"));}
        if !begin()||!allowed()||!original_restored(&original){return Err(route_error("NETWORK_SWITCH_DEFERRED"));}
        for target in &profiles.internet{
            if same_profile(target,&original)||!has_saved_profile(target){continue;}
            if !allowed(){return Err(route_error("NETWORK_SWITCH_BUSY"));}
            // Persist before touching WLAN. Do not attempt a second candidate
            // without exact restoration of the first candidate's original.
            record_restore(data,&original)?;
            scope.original=Some(original.clone());
            scope.set_restore(Some(original.clone()));
            if connect_saved(target){
                for _ in 0..3{
                    if !allowed(){return Err(route_error("NETWORK_SWITCH_BUSY"));}
                    if profile_restored(target){
                        match crate::windows_http::probe_worker_capability(token){
                            Reachability::Ready=>{scope.target=Some(target.clone());return Ok(scope);},
                            Reachability::Unknown=>return Err(route_error("NETWORK_WORKER_UNAVAILABLE")),
                            Reachability::Unreachable=>{},
                        }
                    }
                    thread::sleep(Duration::from_millis(1500));
                }
            }
            let restored=scope.restore_now();scope.original=None;
            if !restored{return Err(route_error("NETWORK_RESTORE_FAILED"));}
        }
        Err(route_error("NETWORK_WORKER_NOT_READY"))
    }
    pub fn finish(mut self)->io::Result<()>{
        let ok=self.restore_now();self.original=None;
        if ok{Ok(())}else{Err(route_error("NETWORK_RESTORE_FAILED"))}
    }
}
impl Drop for WorkerRoute{fn drop(&mut self){let _=self.restore_now();}}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn capability_fingerprint_is_order_independent_and_network_sensitive(){
        let row=|name:&[u8],gate:&[u8]|(name.to_vec(),vec![gate.to_vec()]);
        let a=row(b"fixture-a",b"gateway-a");let b=row(b"fixture-b",b"gateway-b");
        let key=fingerprint(Some("Fixture WLAN"),vec![a.clone(),b.clone()]).unwrap();
        assert_eq!(key,fingerprint(Some("Fixture WLAN"),vec![b.clone(),a.clone()]).unwrap());
        assert_ne!(key,fingerprint(Some("Other WLAN"),vec![a.clone(),b.clone()]).unwrap());
        assert_ne!(key,fingerprint(Some("Fixture WLAN"),vec![a,row(b"fixture-b",b"gateway-c")]).unwrap());
        assert!(fingerprint(None,vec![]).is_none());assert!(fingerprint_key(&key));
    }
    #[test]fn encrypted_capability_cache_is_bounded_and_rejects_unknown(){
        let data=std::env::temp_dir().join(format!("supra-e175-cache-{}",crate::windows_session::fresh_guid().unwrap()));
        let mut cache=CapabilityCache::new();
        for i in 1..=9{
            let key=format!("{i:064x}");
            assert!(put_cache(&mut cache,&key,Mode::Office,i));
        }
        assert_eq!(cache.len(),8);assert!(!cache.contains_key(&format!("{:064x}",1)));
        assert!(!put_cache(&mut cache,&format!("{:064x}",10),Mode::Unknown,10));
        assert!(!put_cache(&mut cache,"raw network name",Mode::Full,10));
        let raw=serde_json::to_vec(&cache).unwrap();
        crate::windows_session::save_network_cache(&data,&raw).unwrap();
        assert_ne!(fs::read(data.join("network-capability.dpapi")).unwrap(),raw);
        assert_eq!(read_cache(&data),cache);
        assert!(Mode::Office.cached_text().contains("đã lưu, đang kiểm tra"));
        assert!(cached_item("OFFICE|0").is_none());assert!(cached_item("UNKNOWN|1").is_none());
        fs::write(data.join("network-capability.dpapi"),b"corrupt").unwrap();assert!(read_cache(&data).is_empty());
        fs::remove_dir_all(data).unwrap();
    }
    #[test]fn auth_and_service_errors_never_classify_as_office(){
        use Reachability::*;
        assert_eq!(Mode::classify(Ready,Unknown),Mode::Unknown);
        assert_eq!(Mode::classify(Ready,Unreachable),Mode::Office);
        assert_eq!(Mode::classify(Unreachable,Ready),Mode::Restricted);
        assert_eq!(Mode::classify(Unreachable,Unreachable),Mode::Unavailable);
        assert_eq!(Mode::classify(Ready,Ready).wire(),"INTERNET");
        assert!(Mode::Office.blocks_worker());
    }
    #[test]fn crash_recovery_record_is_exact_local_and_fail_closed(){
        let data=std::env::temp_dir().join(format!("supra-wlan-restore-{}-{}",std::process::id(),crate::usage_guard::now_ms()));
        assert!(pending_restore(&data).unwrap().is_none());
        record_restore(&data,"Synthetic Office").unwrap();
        assert_eq!(pending_restore(&data).unwrap().as_deref(),Some("Synthetic Office"));
        assert!(record_restore(&data,"Synthetic Other").is_err());
        assert!(clear_restore(&data,"Synthetic Other").is_err());
        assert_eq!(pending_restore(&data).unwrap().as_deref(),Some("Synthetic Office"));
        clear_restore(&data,"Synthetic Office").unwrap();
        assert!(pending_restore(&data).unwrap().is_none());
        fs::write(restore_path(&data),b"invalid\nprofile").unwrap();
        assert!(pending_restore(&data).is_err());
        fs::remove_dir_all(data).unwrap();
    }
    #[test]fn save_requires_current_saved_profiles_and_no_overlap(){
        let p=Profiles{internet:vec!["Fixture B".into(),"Fixture A".into()],office:vec!["Fixture Office".into()]};
        let saved=vec!["fixture a".into(),"Fixture B".into(),"Fixture Office".into()];
        assert!(p.validate_saved(&saved).is_ok());
        assert!(p.validate_saved(&saved[..2]).is_err());
        let conflicting=Profiles{internet:p.internet.clone(),office:vec!["FIXTURE A".into()]};
        assert!(conflicting.validate_saved(&saved).is_err());
        assert_eq!(p.internet,vec!["Fixture B".to_owned(),"Fixture A".to_owned()]);
        assert!(Profiles::default().validate_saved(&[]).is_ok());
    }
    #[test]fn restoration_requires_exact_original_not_just_candidate_match(){
        assert!(same_profile("Fixture OFFICE","Fixture Office"));
        assert!(!original_matches(Some("Fixture OFFICE"),"Fixture Office"));
        assert!(original_matches(Some("Fixture Office"),"Fixture Office"));
        assert!(!original_matches(None,"Fixture Office"));
    }
    #[test]fn local_profile_validation_and_order(){
        let input="    All User Profile : Network A\n    Hồ sơ người dùng hiện tại : Mạng B\n    All User Profile : network a\n    User profiles : ignored";
        assert_eq!(parse_profiles(input,&["All User Profile","Hồ sơ người dùng hiện tại"]),vec!["Network A","Mạng B"]);
        assert!(!valid_profile("bad\";command"));
        let p=Profiles{internet:vec!["A".into(),"B".into()],office:vec!["a".into()]};
        assert!(!p.valid());
        assert!(Profiles{internet:vec!["B".into(),"A".into()],office:vec!["C".into()]}.valid());
    }
}
