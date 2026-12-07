#![cfg_attr(windows,windows_subsystem="windows")]
//! Native Rust Agent application entry point. The authentication window is
//! connected to the Windows session runtime; full operational parity is NOT
//! claimed and release is gated separately.
#[cfg(windows)]
mod agent_window;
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
    std::process::exit(agent_window::run().unwrap_or(2));
}
#[cfg(not(windows))]
fn main(){std::process::exit(2);}
