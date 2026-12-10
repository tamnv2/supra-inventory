#![cfg_attr(windows,windows_subsystem="windows")]
//! Standalone v2 WebView2 Host candidate. No WMS API calls or injected scripts.
mod policy;
#[cfg(windows)]
mod native;

#[cfg(windows)]
fn main(){
    let result=native::run();
    match result{
        Ok(code)=>std::process::exit(code),
        Err(_)=>{native::log_event("HOST_FAIL");std::process::exit(2);}
    }
}
#[cfg(not(windows))]
fn main(){std::process::exit(2);}
