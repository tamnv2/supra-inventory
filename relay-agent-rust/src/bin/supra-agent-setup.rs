#![cfg_attr(windows,windows_subsystem="windows")]
#[cfg(windows)]
fn main(){
    use supra_agent_core::{distribution,local_identity::{LocalPaths,EXE_NAME,single_instance::{MainInstance,Launch}},update_channel::Version,release_signing::PayloadProof};
    use std::{ffi::c_void,io::{self,Read},path::PathBuf,process::{Command,Stdio}};
    #[link(name="user32")]
    extern "system"{fn MessageBoxW(hwnd:*mut c_void,text:*const u16,title:*const u16,style:u32)->i32;}
    fn msg(s:&str,error:bool){let w=|x:&str|x.encode_utf16().chain(std::iter::once(0)).collect::<Vec<_>>();
        unsafe{MessageBoxW(std::ptr::null_mut(),w(s).as_ptr(),w("SUPRA Inventory Agent Rust").as_ptr(),if error{0x10}else{0x40});}}
    let args:Vec<String>=std::env::args().skip(1).collect();
    let quiet=args.len()==1&&args[0]=="--quiet";
    let ota=!args.is_empty()&&!quiet;
    let result=(||->io::Result<()>{
        let key=supra_agent_core::release_signing::configured_release_key().ok_or_else(||io::Error::other("UNPINNED_RELEASE_KEY"))?;
        let statement=option_env!("SUPRA_RUST_PAYLOAD_STATEMENT").ok_or_else(||io::Error::other("UNPINNED_CI_SETUP"))?;
        let signature=option_env!("SUPRA_RUST_PAYLOAD_SIGNATURE").ok_or_else(||io::Error::other("UNSIGNED_PAYLOAD"))?;
        let proof=PayloadProof::verified(key,statement,signature,Version::CURRENT).map_err(io::Error::other)?;
        let hash=proof.payload_hash();
        let exe=std::env::current_exe()?;
        if ota{
            if args.len()!=3||args[0]!="--ota-apply"||args[1]!=Version::CURRENT.tag()||args[2]!=hash{return Err(io::Error::other("OTA_PACKAGE_IDENTITY_MISMATCH"));}
            let mut byte=[0u8;1];io::stdin().read_exact(&mut byte)?;
            if byte!=[b'U']{return Err(io::Error::other("OTA_SUPERVISOR_REQUIRED"));}
        }
        let payload=exe.parent().ok_or_else(||io::Error::other("SETUP_PATH"))?.join("agent-rust-payload.zip");
        let base=std::env::var_os("LOCALAPPDATA").map(PathBuf::from).ok_or_else(||io::Error::other("LOCALAPPDATA"))?;
        let guard=if ota{MainInstance::acquire_for_update(90_000)?}else{
            match MainInstance::acquire()?{Launch::First(x)=>x,Launch::Existing{..}=>return Err(io::Error::other("AGENT_RUNNING"))}
        };
        distribution::install_signed(&base,&payload,&proof)?;
        drop(guard);
        if ota{
            let installed=LocalPaths::from_local_app_data(&base).ok_or_else(||io::Error::other("INSTALL_PATH"))?.install.join(EXE_NAME);
            let _installed_lock=proof.lock_verified_binary(&installed)?;
            Command::new(installed).arg("--updated").stdin(Stdio::null()).spawn()?;
        }
        Ok(())
    })();
    if result.is_ok(){if !ota&&!quiet{msg("Đã cài Agent Rust vào thư mục riêng. Dữ liệu phiên và bản C# được giữ nguyên.",false);}}
    else{if !quiet{msg("Chưa cài được Agent Rust. Hãy thoát Agent Rust bằng thao tác được bảo vệ và kiểm tra bộ cài nguyên vẹn. Không ảnh hưởng bản C#.",true);}std::process::exit(2);}
}
#[cfg(not(windows))]
fn main(){std::process::exit(2);}
