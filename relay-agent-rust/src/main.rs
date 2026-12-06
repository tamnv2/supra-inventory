#![cfg_attr(windows,windows_subsystem="windows")]
//! Native Rust Agent application entry point. The authentication window is
//! connected to the Windows session runtime; full operational parity is NOT
//! claimed and release is gated separately.
#[cfg(windows)]
mod agent_window;
#[cfg(windows)]
fn main(){std::process::exit(agent_window::run().unwrap_or(2));}
#[cfg(not(windows))]
fn main(){std::process::exit(2);}
