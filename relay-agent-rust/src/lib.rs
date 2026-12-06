//! D173 Rust migration: deterministic business rules only.
//! Not a deployable Agent. No live authentication, provider calls, or writes.
pub mod schedule;
pub mod session_gate;
pub mod rate_limit;
