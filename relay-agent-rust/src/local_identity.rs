//! Independent v2.x Windows installation and single-instance namespace.
//! These local names must never be used to partition Firebase UID, HA or WMS
//! business state. Existing v195 paths and HKCU values remain untouched.
use std::path::{Path,PathBuf};
pub const MAIN_MUTEX:&str=r"Local\AgentAutoConfirmPickPack.RustV2.MainInstance";
pub const ACTIVATE_EVENT:&str=r"Local\AgentAutoConfirmPickPack.RustV2.Activate";
pub const STARTUP_RUN_VALUE:&str="SUPRA Inventory Relay Agent Rust v2";
pub const STARTUP_PREFERENCES_KEY:&str=r"Software\SupraInventory\RelayAgentRustV2";
pub const STARTUP_ENABLED_VALUE:&str="AutoStartEnabled";
pub const EXE_NAME:&str="SUPRA.Inventory.Agent.Rust.exe";
pub const HOST_EXE_NAME:&str="SUPRA.Inventory.WebView2Host.Rust.exe";

#[derive(Clone,Debug,PartialEq,Eq)]
pub struct LocalPaths {
    pub install:PathBuf,pub data:PathBuf,pub session:PathBuf,pub instance_id:PathBuf,
    pub role_hints:PathBuf,pub exit_verifier:PathBuf,pub log_checkpoint:PathBuf,
    pub logs:PathBuf,pub browser_storage_config:PathBuf,pub browser_root:PathBuf,
    pub browser_profile:PathBuf,pub updates:PathBuf,pub runtime:PathBuf,
}
impl LocalPaths {
    pub fn from_local_app_data(base:&Path)->Option<Self>{
        if !base.is_absolute(){return None;}
        let root=base.join("SUPRA Inventory Agent Rust v2");
        let data=root.join("Data");
        let browser_root=root.join("ConfirmBrowser");
        Some(Self{install:root.join("App"),session:data.join("session.bin"),
            instance_id:data.join("agent-instance-id.txt"),role_hints:data.join("agent-role-hints.json"),
            exit_verifier:data.join("exit-verifier.bin"),log_checkpoint:data.join("agent-log-upload-checkpoint.txt"),
            logs:root.join("Logs"),browser_storage_config:data.join("browser-storage-root.txt"),
            browser_profile:browser_root.join("webview2-fixed-profile"),browser_root,
            updates:root.join("Updates"),runtime:root.join("Runtime"),data})
    }
}

#[cfg(windows)]
pub mod single_instance {
    use super::{ACTIVATE_EVENT, MAIN_MUTEX};
    use std::{ffi::c_void,io,marker::PhantomData,rc::Rc,ptr};
    type Handle=*mut c_void;
    const ERROR_ALREADY_EXISTS:u32=183;
    const EVENT_MODIFY_STATE:u32=0x0002;
    const WAIT_OBJECT_0:u32=0;
    const WAIT_TIMEOUT:u32=258;
    #[link(name="kernel32")]
    extern "system" {
        fn CreateMutexW(attributes:*const c_void,initial_owner:i32,name:*const u16)->Handle;
        fn CreateEventW(attributes:*const c_void,manual_reset:i32,initial_state:i32,name:*const u16)->Handle;
        fn OpenEventW(access:u32,inherit:i32,name:*const u16)->Handle;
        fn SetEvent(event:Handle)->i32;
        fn WaitForSingleObject(handle:Handle,millis:u32)->u32;
        fn ReleaseMutex(handle:Handle)->i32;
        fn CloseHandle(handle:Handle)->i32;
        fn GetLastError()->u32;
    }
    #[link(name="user32")]
    extern "system" {
        fn MsgWaitForMultipleObjects(count:u32,handles:*const Handle,wait_all:i32,
            millis:u32,wake_mask:u32)->u32;
    }
    fn wide(s:&str)->Vec<u16>{s.encode_utf16().chain(std::iter::once(0)).collect()}
    struct OwnedHandle(Handle);
    impl Drop for OwnedHandle{
        fn drop(&mut self){unsafe{CloseHandle(self.0);}}
    }
    /// Keep alive on the creating thread for the whole UI lifetime.
    /// Non-Send and non-Sync because Windows mutex ownership is thread-bound.
    pub struct MainInstance{
        mutex:OwnedHandle,
        activate:OwnedHandle,
        _thread:PhantomData<Rc<()>>,
    }
    pub enum Launch { First(MainInstance), Existing{activation_sent:bool} }
    impl MainInstance {
        pub fn acquire()->io::Result<Launch>{Self::acquire_named(MAIN_MUTEX,ACTIVATE_EVENT)}
        /// The already signature-verified OTA setup waits for normal Agent
        /// shutdown. It never kills or attaches to a legacy/C# process.
        pub fn acquire_for_update(timeout_ms:u32)->io::Result<Self>{Self::acquire_update_named(MAIN_MUTEX,ACTIVATE_EVENT,timeout_ms)}
        fn acquire_update_named(mutex_name:&str,event_name:&str,timeout_ms:u32)->io::Result<Self>{
            let mutex_name=wide(mutex_name);let event_name=wide(event_name);
            let raw=unsafe{CreateMutexW(ptr::null(),0,mutex_name.as_ptr())};
            if raw.is_null(){return Err(io::Error::last_os_error());}
            let mutex=OwnedHandle(raw);
            match unsafe{WaitForSingleObject(mutex.0,timeout_ms)}{
                WAIT_OBJECT_0|0x80=>{},
                WAIT_TIMEOUT=>return Err(io::Error::new(io::ErrorKind::TimedOut,"RUST_AGENT_STILL_RUNNING")),
                _=>return Err(io::Error::last_os_error()),
            }
            let event=unsafe{CreateEventW(ptr::null(),0,0,event_name.as_ptr())};
            if event.is_null(){let error=io::Error::last_os_error();unsafe{ReleaseMutex(mutex.0);}return Err(error);}
            Ok(Self{mutex,activate:OwnedHandle(event),_thread:PhantomData})
        }
        fn acquire_named(mutex_name:&str,event_name:&str)->io::Result<Launch>{
            let mutex_name=wide(mutex_name);
            let event_name=wide(event_name);
            let raw=unsafe{CreateMutexW(ptr::null(),1,mutex_name.as_ptr())};
            let code=unsafe{GetLastError()};
            if raw.is_null(){return Err(io::Error::from_raw_os_error(code as i32));}
            let mutex=OwnedHandle(raw);
            if code==ERROR_ALREADY_EXISTS {
                // Match v195: if activation event has not been created yet, the
                // duplicate still exits; the primary is never started twice.
                let event=unsafe{OpenEventW(EVENT_MODIFY_STATE,0,event_name.as_ptr())};
                let activation_sent=if event.is_null(){false}else{
                    let event=OwnedHandle(event);
                    unsafe{SetEvent(event.0)!=0}
                };
                return Ok(Launch::Existing{activation_sent});
            }
            let event=unsafe{CreateEventW(ptr::null(),0,0,event_name.as_ptr())};
            if event.is_null(){
                let error=io::Error::last_os_error();
                unsafe{ReleaseMutex(mutex.0);}
                return Err(error);
            }
            Ok(Launch::First(Self{mutex,activate:OwnedHandle(event),_thread:PhantomData}))
        }
        /// Block for either duplicate-instance activation or pending Win32
        /// messages. Caller drains its queue before entering this wait.
        pub fn wait_ui(&self)->io::Result<bool>{
            let handle=self.activate.0;
            match unsafe{MsgWaitForMultipleObjects(1,&handle,0,u32::MAX,0x04ff)}{
                WAIT_OBJECT_0=>Ok(true),1=>Ok(false),_=>Err(io::Error::last_os_error())
            }
        }
        /// Native auto-reset event. A UI integration can wait with other message
        /// handles rather than creating a polling timer.
        pub fn wait_activation(&self,timeout_ms:u32)->io::Result<bool>{
            match unsafe{WaitForSingleObject(self.activate.0,timeout_ms)}{
                WAIT_OBJECT_0=>Ok(true),WAIT_TIMEOUT=>Ok(false),
                _=>Err(io::Error::last_os_error()),
            }
        }
    }
    impl Drop for MainInstance {
        fn drop(&mut self){unsafe{ReleaseMutex(self.mutex.0);}}
    }
    #[cfg(test)]
    mod tests{
        use super::*;
        #[test]
        fn ota_wait_does_not_take_an_owned_mutex(){
            let name=format!(r"Local\SUPRA-Rust-CI-OTA-{}",std::process::id());
            let event=format!("{name}.event");
            let first=match MainInstance::acquire_named(&name,&event).unwrap(){Launch::First(x)=>x,_=>panic!("first")};
            let(n,e)=(name.clone(),event.clone());
            assert!(std::thread::spawn(move||MainInstance::acquire_update_named(&n,&e,20).err().is_some_and(|e|e.kind()==io::ErrorKind::TimedOut)).join().unwrap());
            drop(first);
            assert!(MainInstance::acquire_update_named(&name,&event,1000).is_ok());
        }
        #[test]
        fn independent_names_and_duplicate_activation(){
            // Synthetic kernel objects only, never the live v195 or v2 mutex.
            let prefix=format!(r"Local\SUPRA-Rust-CI-{}",std::process::id());
            let a=format!("{prefix}.legacy");
            let ae=format!("{prefix}.legacy.event");
            let b=format!("{prefix}.rust");
            let be=format!("{prefix}.rust.event");
            let first=match MainInstance::acquire_named(&a,&ae).unwrap(){
                Launch::First(x)=>x,_=>panic!("expected first")
            };
            let second=match MainInstance::acquire_named(&b,&be).unwrap(){
                Launch::First(x)=>x,_=>panic!("expected independent second")
            };
            assert!(!first.wait_activation(0).unwrap());
            assert!(!second.wait_activation(0).unwrap());
            assert!(matches!(MainInstance::acquire_named(&b,&be).unwrap(),Launch::Existing{activation_sent:true}));
            assert!(second.wait_activation(1000).unwrap());
            assert!(!second.wait_activation(0).unwrap());
            assert!(!first.wait_activation(0).unwrap());
        }
    }
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn separate_legacy_local_paths_and_identity(){
        let base=if cfg!(windows){Path::new(r"C:\Synthetic\Local")}else{Path::new("/synthetic/local")};
        let p=LocalPaths::from_local_app_data(base).unwrap();
        assert!(!p.data.starts_with(base.join("Agent Auto Confirm Pick Pack")));
        assert!(!p.browser_root.starts_with(base.join("SUPRA Inventory")));
        assert!(p.browser_profile.starts_with(&p.browser_root));
        assert_ne!(MAIN_MUTEX,r"Local\AgentAutoConfirmPickPack.MainInstance");
        assert_ne!(ACTIVATE_EVENT,r"Local\AgentAutoConfirmPickPack.Activate");
        assert_ne!(STARTUP_RUN_VALUE,"SUPRA Inventory Relay Agent");
        assert_ne!(STARTUP_PREFERENCES_KEY,r"Software\SupraInventory\RelayAgent");
        assert!(LocalPaths::from_local_app_data(Path::new("relative")).is_none());
    }
}
