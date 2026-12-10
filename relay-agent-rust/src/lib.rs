//! D173 Rust Agent core and integrated Windows runtime.
//! Operational parity and distribution remain independently gated.
pub mod schedule;
pub mod session_gate;
pub mod rate_limit;
pub mod confirm_policy;
pub mod vps_reclaim;
pub mod local_identity;
pub mod update_channel;
pub mod sku_workbook;
pub mod firestore_session;
pub mod sku_publish;
#[cfg(windows)]
pub mod windows_session;
pub mod sku_coordinator;
#[cfg(windows)]
pub mod windows_http;
pub mod auth;
pub mod ha_wire;
pub mod session_lifecycle;
pub mod sku_worker;
pub mod runtime_proof;
pub mod ha_lease;
#[cfg(windows)]
pub mod windows_runtime;
pub mod ha_election;
pub mod presence;
pub mod vps_wire;
pub mod handoff;
pub mod cdp;
pub mod browser_dom;
#[cfg(windows)]
pub mod windows_cdp;
pub mod host_launch;
#[cfg(windows)]
pub mod windows_host_owner;
#[cfg(windows)]
pub mod windows_host_process;
#[cfg(windows)]
pub mod windows_host_window;
#[cfg(windows)]
pub mod windows_browser_runtime;
pub mod shared_schedule;
pub mod ha_runtime;
pub mod confirm_wire;
pub mod rate_wire;
pub mod confirm_search;
pub mod confirm_pipeline;
pub mod confirm_incident;
pub mod confirm_queue;
pub mod confirm_authority;

pub mod confirm_runtime;
pub mod usage_guard;
#[cfg(windows)]
pub mod windows_realtime;

#[cfg(any(windows,test))]
mod sku_export;

#[cfg(windows)]
pub mod windows_network;

pub mod distribution;

pub mod activity;
mod history;
pub use history::HistoryView;
pub mod daily_summary;
#[cfg(windows)]
mod windows_summary;
#[cfg(windows)]
mod windows_activity;

pub mod release_signing;

pub mod usage_view;
pub mod usage_export;
pub mod connection_diagnostics;
mod wms_diagnostics;

#[cfg(windows)]
pub mod windows_update;

#[cfg(windows)]
pub mod windows_logs;
#[cfg(windows)]
pub mod windows_log_delivery;

pub mod roster_view;

pub mod picker_admin;

pub mod remote_control;

#[cfg(windows)]
pub mod windows_startup;
#[cfg(windows)]
pub mod windows_watchdog;
#[cfg(windows)]
pub mod windows_browser_storage;
#[cfg(windows)]
pub mod windows_web_monitor;
