#![cfg_attr(windows,windows_subsystem="windows")]
//! Native Rust Agent application entry point. The authentication window is
//! connected to the Windows session runtime; full operational parity is NOT
//! claimed and release is gated separately.
#[cfg(windows)]
mod agent_window;
/// v195 startup failure has a fixed local diagnostic and a visible error,
/// rather than silently terminating the Windows subsystem executable.
#[cfg(any(windows,test))]
fn startup_outcome(run:impl FnOnce()->std::io::Result<i32>+std::panic::UnwindSafe)->(i32,Option<u64>){
    match std::panic::catch_unwind(run){
        Ok(Ok(code))=>(code,None),
        Ok(Err(_))=>(2,Some(1)),
        Err(_)=>(2,Some(2)),
    }
}
#[cfg(windows)]
fn startup_failure(kind:u64){
    use std::{ffi::c_void,path::PathBuf};
    #[link(name="user32")]
    extern "system"{fn MessageBoxW(hwnd:*mut c_void,text:*const u16,caption:*const u16,flags:u32)->i32;}
    let logged=std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
        .and_then(|base|supra_agent_core::local_identity::LocalPaths::from_local_app_data(&base))
        .is_some_and(|paths|supra_agent_core::windows_logs::record_startup_failure(&paths.logs,kind).is_ok());
    // Never render raw IO errors, command line arguments, or panic payloads.
    let msg=if logged{"SUPRA Inventory Agent Rust không thể khởi động. Đã ghi mã lỗi vào log cục bộ."}
        else{"SUPRA Inventory Agent Rust không thể khởi động. Không ghi được log cục bộ."};
    let wide=|s:&str|s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let text=wide(msg);let title=wide("SUPRA Inventory Agent Rust - lỗi khởi động");
    unsafe{let _=MessageBoxW(std::ptr::null_mut(),text.as_ptr(),title.as_ptr(),0x10);}
}
#[cfg(windows)]
fn main(){
    if std::env::args().skip(1).eq(["--offline-host-smoke".to_owned()]){
        std::process::exit(match supra_agent_core::windows_host_process::offline_host_smoke(){
            Ok(())=>0,Err(e)=>e.raw_os_error().filter(|n|(11..=17).contains(n)).unwrap_or(2)
        });
    }
    let args:Vec<_>=std::env::args().skip(1).collect();
    if args.first().is_some_and(|x|x=="--watchdog-v2"){
        let result=if agent_window::watchdog_allowed()&&args.len()==4{
            match (args[1].parse::<u32>(),args[2].parse::<u64>()){
                (Ok(pid),Ok(created))=>supra_agent_core::windows_watchdog::run(pid,created,&args[3]).is_ok(),
                _=>false,
            }
        }else{false};
        std::process::exit(if result{0}else{2});
    }
    let smoke=args.iter().any(|a|a=="--startup-smoke");
    let (code,failure)=startup_outcome(agent_window::run);
    // CI smoke is offline and must terminate, never display a blocking modal
    // or write into a real installed account's log directory.
    if let Some(kind)=failure.filter(|_|!smoke){startup_failure(kind);}
    std::process::exit(code);
}
#[cfg(not(windows))]
fn main(){std::process::exit(2);}

#[cfg(test)]
mod startup_tests{
    #[test]fn startup_failure_is_typed_and_normal_exit_is_preserved(){
        use super::startup_outcome;
        assert_eq!(startup_outcome(||Ok(0)),(0,None));
        assert_eq!(startup_outcome(||Ok(2)),(2,None));
        assert_eq!(startup_outcome(||Err(std::io::Error::other("synthetic failure"))),(2,Some(1)));
        assert_eq!(startup_outcome(||panic!("synthetic startup panic")),(2,Some(2)));
    }
}
