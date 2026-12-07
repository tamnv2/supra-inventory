#![cfg_attr(windows,windows_subsystem="windows")]
#[cfg(windows)]
fn main(){
    use supra_agent_core::{distribution,local_identity::single_instance::{MainInstance,Launch},update_channel::Version,windows_signing};
    use std::{ffi::c_void,io,path::PathBuf};
    #[link(name="user32")]
    extern "system"{fn MessageBoxW(hwnd:*mut c_void,text:*const u16,title:*const u16,style:u32)->i32;}
    fn msg(s:&str,error:bool){let w=|x:&str|x.encode_utf16().chain(std::iter::once(0)).collect::<Vec<_>>();
        unsafe{MessageBoxW(std::ptr::null_mut(),w(s).as_ptr(),w("SUPRA Inventory Agent Rust").as_ptr(),if error{0x10}else{0x40});}}
    let result=(||->io::Result<()>{
        let hash=option_env!("SUPRA_RUST_PAYLOAD_SHA256").ok_or_else(||io::Error::other("UNPINNED_CI_SETUP"))?;
        let signer=option_env!("SUPRA_RUST_SIGNER_SHA256").ok_or_else(||io::Error::other("UNPINNED_SIGNER"))?;
        let exe=std::env::current_exe()?;
        windows_signing::verify(&exe,signer)?;
        let payload=exe.parent().ok_or_else(||io::Error::other("SETUP_PATH"))?.join("agent-rust-payload.zip");
        let base=std::env::var_os("LOCALAPPDATA").map(PathBuf::from).ok_or_else(||io::Error::other("LOCALAPPDATA"))?;
        let _guard=match MainInstance::acquire()?{Launch::First(x)=>x,Launch::Existing{..}=>return Err(io::Error::other("AGENT_RUNNING"))};
        distribution::install_signed(&base,&payload,hash,Version::CURRENT,signer)
    })();
    if result.is_ok(){msg("Đã cài Agent Rust vào thư mục riêng. Dữ liệu phiên và bản C# được giữ nguyên.",false);}
    else{msg("Chưa cài được Agent Rust. Hãy thoát Agent Rust bằng thao tác được bảo vệ và kiểm tra bộ cài nguyên vẹn. Không ảnh hưởng bản C#.",true);std::process::exit(2);}
}
#[cfg(not(windows))]
fn main(){std::process::exit(2);}
