//! # GhostCOM native addon
//!
//! Rust/napi-rs bridge between a platform-specific virtual-COM driver and
//! the JavaScript/TypeScript API.
//!
//! This addon provides:
//! - Control-device operations (create/destroy/list ports)
//! - Per-port companion-device management
//! - High-performance blocking I/O for data streaming
//! - Signal change notification via dedicated threads
//!
//! ## Architecture
//!
//! - [`wire`] — platform-neutral protocol structs (shared with the driver)
//! - [`platform`] — `PortBackend` trait + per-OS implementations selected
//!   at compile time. Currently ships with a full Windows backend; Linux
//!   and macOS backends are planned (see `plans/linux-macos-implementation.md`)
//! - [`control`], [`port`], [`signals`], [`stream`] — the napi-facing layer
//!   that calls into the selected `Backend`

#![deny(unsafe_op_in_unsafe_fn)]

mod control;
mod error;
mod platform;
mod port;
mod signals;
mod stream;
mod wire;
