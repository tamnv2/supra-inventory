//! Direct port of v195 AgentBrowserStorage / Program. Only mutable Rust Web
//! data moves; the independently signed Runtime and App remain installer-owned.
//! Explicit user action only. No cloud I/O, no persistent WMS export or logging.
#![cfg(windows)]
use crate::{local_identity::LocalPaths,windows_session};
use std::{ffi::{c_void,OsString},fs::{self,File,OpenOptions},io::{self,Read,Write},os::windows::{ffi::{OsStrExt,OsStringExt},fs::MetadataExt},path::{Component,Path,PathBuf,Prefix},ptr};
const NS:&str="SUPRA Inventory Agent Rust v2";
const ROOT:&str="ConfirmBrowser";
const MARK:&str=".supra-rust-browser-root";
const MARK_DATA:&[u8]=b"SUPRA_RUST_V2_BROWSER_ROOT\n";
const MIB:u64=1024*1024;
const REPARSE:u32=0x400;
type H=*mut c_void;
#[repr(C)]
struct SecurityAttributes{length:u32,descriptor:H,inherit:i32}
#[repr(C)]
struct BrowseInfo{owner:H,root:H,display:*mut u16,title:*const u16,flags:u32,callback:usize,param:isize,image:i32}
#[link(name="kernel32")]
extern "system"{
    fn GetDriveTypeW(root:*const u16)->u32;
    fn GetDiskFreeSpaceExW(dir:*const u16,available:*mut u64,total:*mut u64,free:*mut u64)->i32;
    fn GetVolumeInformationW(root:*const u16,name:*mut u16,name_len:u32,serial:*mut u32,max_component:*mut u32,flags:*mut u32,fs_name:*mut u16,fs_len:u32)->i32;
    fn GetCurrentProcess()->H;
    fn CloseHandle(h:H)->i32;
    fn LocalFree(h:H)->H;
    fn CreateDirectoryW(path:*const u16,security:*const SecurityAttributes)->i32;
}
#[link(name="advapi32")]
extern "system"{
    fn OpenProcessToken(process:H,access:u32,token:*mut H)->i32;
    fn GetTokenInformation(token:H,class:u32,data:H,len:u32,needed:*mut u32)->i32;
    fn ConvertSidToStringSidW(sid:H,value:*mut *mut u16)->i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl:*const u16,revision:u32,descriptor:*mut H,size:*mut u32)->i32;
}
#[link(name="shell32")]
extern "system"{
    fn SHBrowseForFolderW(info:*mut BrowseInfo)->H;
    fn SHGetPathFromIDListW(id:H,path:*mut u16)->i32;
}
#[link(name="ole32")]
extern "system"{
    fn CoInitializeEx(reserved:H,model:u32)->i32;
    fn CoUninitialize();
    fn CoTaskMemFree(p:H);
}
struct Handle(H);
impl Drop for Handle{fn drop(&mut self){unsafe{CloseHandle(self.0);}}}
struct Local(H);
impl Drop for Local{fn drop(&mut self){unsafe{LocalFree(self.0);}}}
fn denied()->io::Error{io::Error::new(io::ErrorKind::PermissionDenied,"RUST_BROWSER_STORAGE_NOT_VERIFIED")}
fn wide(path:&Path)->Vec<u16>{path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()}
fn wide_text(text:&str)->Vec<u16>{text.encode_utf16().chain(std::iter::once(0)).collect()}
fn leaf(path:&Path,name:&str)->bool{path.file_name().and_then(|s|s.to_str()).is_some_and(|s|s.eq_ignore_ascii_case(name))}
fn forbidden(path:&Path)->bool{path.ancestors().any(|p|leaf(p,"SUPRA Inventory")||leaf(p,"Agent Auto Confirm Pick Pack"))}
fn drive(path:&Path)->io::Result<Vec<u16>>{
    let letter=match path.components().next(){Some(Component::Prefix(p))=>match p.kind(){Prefix::Disk(d)|Prefix::VerbatimDisk(d)=>d,_=>return Err(denied())},_=>return Err(denied())};
    if !path.is_absolute()||path.components().any(|c|matches!(c,Component::ParentDir|Component::CurDir)){return Err(denied());}
    let root=wide_text(&format!("{}:\\",char::from(letter)));
    let mut flags=0;
    // Fixed local drive with persistent ACLs. Deny UNC, removable and FAT.
    if unsafe{GetDriveTypeW(root.as_ptr())}!=3||
        unsafe{GetVolumeInformationW(root.as_ptr(),ptr::null_mut(),0,ptr::null_mut(),ptr::null_mut(),&mut flags,ptr::null_mut(),0)}==0||flags&8==0{return Err(denied());}
    Ok(root)
}
fn checked_meta(path:&Path)->io::Result<Option<fs::Metadata>>{
    match fs::symlink_metadata(path){
        Ok(m) if m.file_attributes()&REPARSE==0=>Ok(Some(m)),
        Ok(_)=>Err(denied()),
        Err(e) if e.kind()==io::ErrorKind::NotFound=>Ok(None),
        Err(e)=>Err(e)
    }
}
/// Resolve absent suffixes without following reparse points, before mkdir.
fn resolved(path:&Path)->io::Result<PathBuf>{
    drive(path)?;
    if forbidden(path){return Err(denied());}
    let mut suffix=Vec::new();let mut p=path;
    let mut nearest=None;
    loop{
        match checked_meta(p)?{
            Some(m)=>{if !m.is_dir(){return Err(denied());}if nearest.is_none(){nearest=Some(p);}},
            None=>{if nearest.is_some(){return Err(denied());}suffix.push(p.file_name().ok_or_else(denied)?.to_os_string());}
        }
        if let Some(parent)=p.parent(){p=parent;}else{break;}
    }
    let mut out=nearest.ok_or_else(denied)?.canonicalize()?;
    for part in suffix.iter().rev(){out.push(part);}
    if forbidden(&out){return Err(denied());}
    Ok(out)
}
fn same(a:&Path,b:&Path)->bool{a.to_string_lossy().to_lowercase()==b.to_string_lossy().to_lowercase()}
fn nested(a:&Path,b:&Path)->bool{a.ancestors().any(|p|same(p,b))||b.ancestors().any(|p|same(p,a))}
fn managed(path:&Path)->io::Result<PathBuf>{
    let p=resolved(path)?;
    let parent=p.parent().ok_or_else(denied)?;
    if !leaf(&p,ROOT)||!leaf(parent,NS)||parent.parent().is_none_or(|x|x.ancestors().any(|a|leaf(a,NS))){return Err(denied());}
    Ok(p)
}
fn marker(root:&Path)->io::Result<bool>{
    let p=root.join(MARK);
    match checked_meta(&p)?{
        Some(m) if m.is_file()&&m.len()==MARK_DATA.len()as u64=>Ok(fs::read(p)?==MARK_DATA),
        Some(_)=>Err(denied()),
        None=>Ok(false)
    }
}
fn config_path(p:&LocalPaths)->io::Result<()>{
    let dir=p.browser_storage_config.parent().ok_or_else(denied)?;
    resolved(dir)?;
    if let Some(m)=checked_meta(&p.browser_storage_config)?{if !m.is_file()||m.len()>65536{return Err(denied());}}
    Ok(())
}
pub fn current_root(p:&LocalPaths)->io::Result<PathBuf>{
    config_path(p)?;
    let default=managed(&p.browser_root)?;
    let active=match checked_meta(&p.browser_storage_config)?{
        None=>default.clone(),
        Some(_)=>managed(Path::new(fs::read_to_string(&p.browser_storage_config)?.trim()))?,
    };
    if !same(&active,&default)&&!marker(&active)?{return Err(denied());}
    Ok(active)
}
pub fn target_root(p:&LocalPaths,selected:&Path)->io::Result<PathBuf>{
    let selected=resolved(selected)?;
    // UI selects an existing parent. The worker revalidates the resolved
    // managed target, which intentionally need not exist before migration.
    let target=if leaf(&selected,ROOT)&&selected.parent().is_some_and(|a|leaf(a,NS)){
        selected
    }else{
        if !checked_meta(&selected)?.is_some_and(|m|m.is_dir()){return Err(denied());}
        selected.join(NS).join(ROOT)
    };
    let target=managed(&target)?;
    let default=managed(&p.browser_root)?;
    let source=current_root(p)?;
    if same(&source,&target){return Ok(target);}
    if nested(&source,&target){return Err(denied());}
    let parent=target.parent().ok_or_else(denied)?;
    // Do not repurpose another installation or its data directory.
    if !same(&default,&target){
        for sibling in ["App","Data","Runtime","Logs","Updates"]{
            if checked_meta(&parent.join(sibling))?.is_some(){return Err(denied());}
        }
    }
    if let Some(m)=checked_meta(&target)?{
        if !m.is_dir()||fs::read_dir(&target)?.next().is_some(){return Err(denied());}
    }
    Ok(target)
}
fn set_config(p:&LocalPaths,root:&Path)->io::Result<()>{
    config_path(p)?;
    let text=root.to_str().ok_or_else(denied)?;
    windows_session::atomic_write(&p.browser_storage_config,text.as_bytes())?;
    if !same(&current_root(p)?,root){return Err(denied());}
    Ok(())
}
#[derive(Clone,Copy,Debug,Default,PartialEq,Eq)]
struct Stats{bytes:u64,files:u64}
fn traverse(root:&Path,copy:Option<&Path>)->io::Result<Stats>{traverse_cancel(root,copy,None)}
fn traverse_cancel(root:&Path,copy:Option<&Path>,cancel:Option<&std::sync::atomic::AtomicBool>)->io::Result<Stats>{
    let stopped=||cancel.is_some_and(|c|c.load(std::sync::atomic::Ordering::Acquire));
    let mut stats=Stats::default();
    let Some(meta)=checked_meta(root)? else{return Ok(stats);};
    if !meta.is_dir(){return Err(denied());}
    let mut stack=vec![PathBuf::new()];
    while let Some(rel)=stack.pop(){
        if stopped(){return Err(io::ErrorKind::Interrupted.into());}
        let dir=root.join(&rel);
        if !checked_meta(&dir)?.is_some_and(|m|m.is_dir()){return Err(denied());}
        for entry in fs::read_dir(dir)?{
            if stopped(){return Err(io::ErrorKind::Interrupted.into());}
            let e=entry?;let relative=rel.join(e.file_name());
            // The ownership marker is regenerated, not copied as user data.
            if rel.as_os_str().is_empty()&&leaf(&relative,MARK){continue;}
            let m=checked_meta(&e.path())?.ok_or_else(denied)?;
            if m.is_dir(){
                if let Some(dest)=copy{fs::create_dir(dest.join(&relative))?;}
                stack.push(relative);
            }else if m.is_file(){
                stats.bytes=stats.bytes.checked_add(m.len()).ok_or_else(denied)?;
                stats.files=stats.files.checked_add(1).ok_or_else(denied)?;
                if let Some(dest)=copy{
                    // Create new files under the protected target DACL.
                    // Preserve timestamps; never inherit a source file's ACL.
                    let mut src=File::open(e.path())?;
                    let mut dst=OpenOptions::new().write(true).create_new(true).open(dest.join(&relative))?;
                    if io::copy(&mut src,&mut dst)?!=m.len()||src.metadata()?.len()!=m.len(){return Err(denied());}
                    let mut times=fs::FileTimes::new();
                    if let Ok(t)=m.modified(){times=times.set_modified(t);}
                    if let Ok(t)=m.accessed(){times=times.set_accessed(t);}
                    dst.set_times(times)?;dst.sync_all()?;
                }
            }else{return Err(denied());}
        }
    }
    Ok(stats)
}
fn check_space(parent:&Path,bytes:u64)->io::Result<()>{
    let root=drive(parent)?;
    let mut available=0;
    if unsafe{GetDiskFreeSpaceExW(root.as_ptr(),&mut available,ptr::null_mut(),ptr::null_mut())}==0{return Err(io::Error::last_os_error());}
    let need=bytes.saturating_add((128*MIB).max(bytes/10)).max(256*MIB);
    if available<need{return Err(io::Error::other("RUST_BROWSER_STORAGE_SPACE"));}
    Ok(())
}
fn create_private_dir(path:&Path)->io::Result<()>{
    let mut token=ptr::null_mut();
    if unsafe{OpenProcessToken(GetCurrentProcess(),8,&mut token)}==0{return Err(io::Error::last_os_error());}
    let token=Handle(token);let mut needed=0;
    unsafe{GetTokenInformation(token.0,1,ptr::null_mut(),0,&mut needed);}
    if needed==0||needed>65536{return Err(denied());}
    let mut data=vec![0usize;(needed as usize+std::mem::size_of::<usize>()-1)/std::mem::size_of::<usize>()];
    if unsafe{GetTokenInformation(token.0,1,data.as_mut_ptr().cast(),needed,&mut needed)}==0{return Err(io::Error::last_os_error());}
    let mut sid=ptr::null_mut();
    if unsafe{ConvertSidToStringSidW(data[0]as H,&mut sid)}==0||sid.is_null(){return Err(denied());}
    let _sid=Local(sid.cast());
    let mut len=0;while len<256&&unsafe{*sid.add(len)}!=0{len+=1;}
    if len==0||len==256{return Err(denied());}
    let sid=String::from_utf16(unsafe{std::slice::from_raw_parts(sid,len)}).map_err(|_|denied())?;
    if !sid.starts_with("S-1-")||!sid.bytes().all(|b|b.is_ascii_digit()||b==b'S'||b==b'-'){return Err(denied());}
    let sddl=wide_text(&format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;{sid})"));
    let mut descriptor=ptr::null_mut();
    if unsafe{ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(),1,&mut descriptor,ptr::null_mut())}==0{return Err(io::Error::last_os_error());}
    let descriptor=Local(descriptor);
    let attributes=SecurityAttributes{length:std::mem::size_of::<SecurityAttributes>()as u32,descriptor:descriptor.0,inherit:0};
    if unsafe{CreateDirectoryW(wide(path).as_ptr(),&attributes)}==0{return Err(io::Error::last_os_error());}
    Ok(())
}
fn cleanup_owned(root:&Path)->io::Result<()>{
    if checked_meta(root)?.is_none(){return Ok(());}
    // Refuse to recursively remove redirected or non-owned data.
    if !marker(root)?{return Err(denied());}
    traverse(root,None)?;
    fs::remove_dir_all(root)
}
pub struct Migration{source:PathBuf,target:PathBuf,source_stats:Stats}
impl Migration{
    /// Source still exists when this returns. Only finalize after verified
    /// owned Host reopen, or when no Host was running before migration.
    pub fn finalize(self,p:&LocalPaths)->io::Result<bool>{
        if !same(&current_root(p)?,&self.target){return Err(denied());}
        if checked_meta(&self.source)?.is_none(){return Ok(true);}
        if traverse(&self.source,None).ok()!=Some(self.source_stats){return Ok(false);}
        // Default source pre-dates markers; exact isolated root only.
        let default=managed(&p.browser_root)?;
        if same(&default,&self.source){return Ok(fs::remove_dir_all(&self.source).is_ok());}
        Ok(cleanup_owned(&self.source).is_ok())
    }
    pub fn rollback(self,p:&LocalPaths)->io::Result<()>{
        if !same(&current_root(p)?,&self.target){return Err(denied());}
        set_config(p,&self.source)?;
        // Keep a recoverable duplicate if deletion is refused/fails.
        let _=cleanup_owned(&self.target);
        Ok(())
    }
}
/// Caller has stopped the owned Host and business/lease lanes. The selected
/// directory is revalidated, including sufficient space, before any copy.
pub fn migrate_closed(p:&LocalPaths,target:&Path)->io::Result<Option<Migration>>{
    let source=current_root(p)?;let target=target_root(p,target)?;
    if same(&source,&target){return Ok(None);}
    let stats=traverse(&source,None)?;
    let parent=target.parent().ok_or_else(denied)?;
    check_space(parent,stats.bytes)?;
    fs::create_dir_all(parent)?;
    if !same(&resolved(parent)?,parent){return Err(denied());}
    let stage=parent.join(format!(".rust-v2-moving-{}",windows_session::fresh_guid()?));
    create_private_dir(&stage)?;
    let operation=(||{
        let mut mark=OpenOptions::new().write(true).create_new(true).open(stage.join(MARK))?;
        mark.write_all(MARK_DATA)?;mark.sync_all()?;drop(mark);
        if traverse(&source,Some(&stage))?!=stats||traverse(&stage,None)?!=stats{return Err(denied());}
        if let Some(m)=checked_meta(&target)?{
            if !m.is_dir()||fs::read_dir(&target)?.next().is_some(){return Err(denied());}
            fs::remove_dir(&target)?;
        }
        fs::rename(&stage,&target)?;
        // Atomic switch only after complete verified copy; if process stops
        // here the source remains intact and the target contains a full copy.
        if let Err(e)=set_config(p,&target){
            if set_config(p,&source).is_ok(){let _=cleanup_owned(&target);}
            return Err(e);
        }
        Ok(Some(Migration{source,target,source_stats:stats}))
    })();
    if operation.is_err(){
        // A failure before creating the marker can leave only an empty
        // private directory. Never recursively delete an unmarked tree.
        if cleanup_owned(&stage).is_err(){let _=fs::remove_dir(&stage);}
    }
    operation
}
/// Same v195 categories, limited to Rust-owned paths. One metadata traversal
/// per category, no file-content reads, no C# data or periodic disk scans.
pub fn measure(p:&LocalPaths,cancel:&std::sync::atomic::AtomicBool)->io::Result<String>{
    use std::sync::atomic::Ordering;
    let root=current_root(p)?;
    let scan=|path:&Path|->io::Result<u64>{Ok(traverse_cancel(&resolved(path)?,None,Some(cancel))?.bytes)};
    let runtime=scan(&p.runtime)?;
    let profile=scan(&root.join("webview2-fixed-profile"))?;
    let mut other=0u64;
    if checked_meta(&root)?.is_some(){
        for entry in fs::read_dir(&root)?{
            if cancel.load(Ordering::Acquire){return Err(io::ErrorKind::Interrupted.into());}
            let path=entry?.path();
            if leaf(&path,MARK)||leaf(&path,"webview2-fixed-profile"){continue;}
            let m=checked_meta(&path)?.ok_or_else(denied)?;
            let bytes=if m.is_dir(){scan(&path)?}else if m.is_file(){m.len()}else{return Err(denied());};
            other=other.checked_add(bytes).ok_or_else(denied)?;
        }
    }
    for path in [&p.install,&p.data,&p.logs,&p.updates]{
        other=other.checked_add(scan(path)?).ok_or_else(denied)?;
    }
    let total=runtime.checked_add(profile).and_then(|v|v.checked_add(other)).ok_or_else(denied)?;
    Ok(format!("Runtime cài {} · Profile/cache {} · Khác {} · Tổng {}",format_bytes(runtime),format_bytes(profile),format_bytes(other),format_bytes(total)))
}
fn format_bytes(n:u64)->String{
    if n>=1024*MIB{format!("{:.2} GB",n as f64/(1024*MIB)as f64)}
    else if n>=MIB{format!("{:.1} MB",n as f64/MIB as f64)}
    else if n>=1024{format!("{:.1} KB",n as f64/1024.0)}
    else{format!("{n} B")}
}
pub fn open_root(p:&LocalPaths)->io::Result<()>{
    let root=current_root(p)?;
    fs::create_dir_all(&root)?;
    if !same(&resolved(&root)?,&root){return Err(denied());}
    std::process::Command::new("explorer.exe").arg(root).spawn().map(|_|())
}
pub fn choose_folder(owner:usize)->io::Result<Option<PathBuf>>{
    // Native folder chooser, no dependency and no shell command interpolation.
    if unsafe{CoInitializeEx(ptr::null_mut(),2)}<0{return Err(denied());}
    struct Com;
    impl Drop for Com{fn drop(&mut self){unsafe{CoUninitialize();}}}
    let _com=Com;let mut display=[0u16;260];
    let title=wide_text("Chọn thư mục trên ổ đĩa nội bộ để lưu Web Agent Rust.");
    let mut info=BrowseInfo{owner:owner as H,root:ptr::null_mut(),display:display.as_mut_ptr(),title:title.as_ptr(),flags:0x41,callback:0,param:0,image:0};
    let id=unsafe{SHBrowseForFolderW(&mut info)};
    if id.is_null(){return Ok(None);}
    let mut path=[0u16;260];
    let ok=unsafe{SHGetPathFromIDListW(id,path.as_mut_ptr())};unsafe{CoTaskMemFree(id);}
    let len=path.iter().position(|n|*n==0).ok_or_else(denied)?;
    if ok==0||len==0{return Err(denied());}
    Ok(Some(PathBuf::from(OsString::from_wide(&path[..len]))))
}
/// E196: remove only the exact owned WMS profile after verified Host shutdown.
/// Preserve the browser root/config, runtime, app and Agent session. Revalidate
/// the full tree before every bounded retry; never follow a reparse point.
pub fn reset_closed_profile(p:&LocalPaths)->io::Result<()>{
    let root=current_root(p)?;
    let profile=root.join("webview2-fixed-profile");
    for attempt in 0..6{
        if !same(&current_root(p)?,&root)||!same(&resolved(&profile)?,&profile){return Err(denied());}
        let Some(meta)=checked_meta(&profile)? else{return Ok(());};
        if !meta.is_dir(){return Err(denied());}
        // No marker exception for the profile itself.
        checked_meta(&profile.join(MARK))?;
        traverse(&profile,None)?;
        match fs::remove_dir_all(&profile){
            Ok(())=>{if checked_meta(&profile)?.is_none(){return Ok(());}},
            Err(e) if matches!(e.kind(),io::ErrorKind::PermissionDenied|io::ErrorKind::Other|io::ErrorKind::DirectoryNotEmpty)&&attempt<5=>{},
            Err(e)=>return Err(e),
        }
        if attempt<5{std::thread::sleep(std::time::Duration::from_millis(400));}
    }
    Err(io::Error::other("PROFILE_CLEAR_INCOMPLETE"))
}
#[cfg(test)]
mod tests{
    use super::*;
    struct Fixture(PathBuf);
    impl Drop for Fixture{fn drop(&mut self){let _=fs::remove_dir_all(&self.0);}}
    fn fixture()->(Fixture,LocalPaths,PathBuf){
        let d=std::env::temp_dir().join(format!("supra-rust-storage-{}",windows_session::fresh_guid().unwrap()));
        fs::create_dir(&d).unwrap();let d=d.canonicalize().unwrap();
        let p=LocalPaths::from_local_app_data(&d).unwrap();
        fs::create_dir_all(&p.browser_profile).unwrap();fs::create_dir_all(&p.data).unwrap();
        fs::write(p.browser_profile.join("synthetic-cache"),b"fixture").unwrap();
        let selected=d.join("new");fs::create_dir(&selected).unwrap();
        (Fixture(d),p,selected)
    }
    #[test]
    fn closed_copy_config_switch_rollback_and_finalize(){
        let (_f,p,selected)=fixture();let source=current_root(&p).unwrap();
        let target=target_root(&p,&selected).unwrap();
        let m=migrate_closed(&p,&target).unwrap().unwrap();
        assert_eq!(fs::read(target.join("webview2-fixed-profile/synthetic-cache")).unwrap(),b"fixture");
        assert!(source.is_dir());assert!(same(&current_root(&p).unwrap(),&target));
        m.rollback(&p).unwrap();assert!(same(&current_root(&p).unwrap(),&source));assert!(!target.exists());
        let m=migrate_closed(&p,&target).unwrap().unwrap();
        assert!(m.finalize(&p).unwrap());assert!(!source.exists());
        assert!(same(&current_root(&p).unwrap(),&target));
    }
    #[test]
    fn target_nonempty_nested_and_legacy_rejected_without_copy(){
        let (f,p,selected)=fixture();
        let target=target_root(&p,&selected).unwrap();fs::create_dir_all(&target).unwrap();
        fs::write(target.join("foreign"),b"untouched").unwrap();
        assert!(migrate_closed(&p,&target).is_err());
        assert_eq!(fs::read(target.join("foreign")).unwrap(),b"untouched");
        let legacy=f.0.join("SUPRA Inventory");fs::create_dir(&legacy).unwrap();
        assert!(target_root(&p,&legacy).is_err());
        assert!(target_root(&p,&p.browser_profile).is_err());
        assert!(same(&current_root(&p).unwrap(),&p.browser_root));
    }
    #[test]
    fn measure_only_own_categories_and_honors_cancel(){
        use std::sync::atomic::{AtomicBool,Ordering};
        let (f,p,_)=fixture();
        let legacy=f.0.join("SUPRA Inventory");fs::create_dir(&legacy).unwrap();fs::write(legacy.join("legacy"),[0u8;200]).unwrap();
        fs::create_dir_all(&p.runtime).unwrap();fs::write(p.runtime.join("fixture"),[0u8;32]).unwrap();
        let cancel=AtomicBool::new(false);
        let result=measure(&p,&cancel).unwrap();
        assert!(result.contains("Runtime cài 32 B"));assert!(result.contains("Profile/cache 7 B"));
        assert!(result.contains("Tổng 39 B"));
        cancel.store(true,Ordering::Release);assert!(measure(&p,&cancel).is_err());
    }
    #[test]
    fn reset_only_active_owned_profile_and_reject_file_collision(){
        let (f,p,selected)=fixture();
        let old=current_root(&p).unwrap();
        let target=target_root(&p,&selected).unwrap();
        let migration=migrate_closed(&p,&target).unwrap().unwrap();
        fs::write(target.join("other-data"),b"keep").unwrap();
        fs::write(p.data.join("agent-session-fixture"),b"keep").unwrap();
        let legacy=f.0.join("SUPRA Inventory");fs::create_dir(&legacy).unwrap();fs::write(legacy.join("legacy"),b"keep").unwrap();
        reset_closed_profile(&p).unwrap();
        assert!(!target.join("webview2-fixed-profile").exists());
        assert!(old.join("webview2-fixed-profile/synthetic-cache").is_file());
        assert_eq!(fs::read(target.join("other-data")).unwrap(),b"keep");
        assert_eq!(fs::read(p.data.join("agent-session-fixture")).unwrap(),b"keep");
        assert_eq!(fs::read(legacy.join("legacy")).unwrap(),b"keep");
        assert_eq!(current_root(&p).unwrap(),target);
        reset_closed_profile(&p).unwrap();
        fs::write(target.join("webview2-fixed-profile"),b"collision").unwrap();
        assert!(reset_closed_profile(&p).is_err());
        assert_eq!(fs::read(target.join("webview2-fixed-profile")).unwrap(),b"collision");
        migration.rollback(&p).unwrap();
    }
    #[test]
    fn configured_root_requires_marker_and_host_uses_it(){
        let (_f,p,selected)=fixture();
        fs::create_dir_all(&p.install).unwrap();fs::create_dir_all(&p.runtime).unwrap();
        fs::write(p.install.join(crate::local_identity::HOST_EXE_NAME),[]).unwrap();
        fs::write(p.runtime.join("msedgewebview2.exe"),[]).unwrap();
        let target=target_root(&p,&selected).unwrap();
        let m=migrate_closed(&p,&target).unwrap().unwrap();
        let base=p.install.parent().unwrap().parent().unwrap();
        let launch=crate::host_launch::HostLaunch::prepare(base,&p.runtime,43210).unwrap();
        let mut expected=OsString::from("--profile=");expected.push(target.join("webview2-fixed-profile"));
        assert!(launch.command().get_args().any(|a|a==expected.as_os_str()));
        fs::remove_file(target.join(MARK)).unwrap();
        assert!(current_root(&p).is_err());
        assert!(crate::host_launch::HostLaunch::prepare(base,&p.runtime,43210).is_err());
        fs::write(target.join(MARK),MARK_DATA).unwrap();
        m.rollback(&p).unwrap();
    }
}
