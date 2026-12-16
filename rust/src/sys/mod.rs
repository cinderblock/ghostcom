//! Platform layer.
//!
//! Everything above this module is platform-neutral: it speaks in terms
//! of [`Device`], IOCTL codes from [`crate::ioctl`], and payloads from
//! [`crate::wire`]. Only this module knows how those reach a kernel.
//!
//! GhostCOM's driver is Windows-only today. On other platforms the
//! `unsupported` backend compiles and every operation returns
//! [`crate::Error::UnsupportedPlatform`], so the crate and the CLI
//! still build and run everywhere — they just cannot do anything until
//! the Linux/macOS backends described in
//! `plans/linux-macos-implementation.md` exist.

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use self::windows::{remove_port_device, Device, Overlapped};

#[cfg(not(target_os = "windows"))]
mod unsupported;
#[cfg(not(target_os = "windows"))]
pub use self::unsupported::{remove_port_device, Device, Overlapped};

/// Human-readable name of the active backend, for diagnostics.
pub const BACKEND: &str = if cfg!(target_os = "windows") {
    "windows-kmdf"
} else {
    "unsupported"
};

/// Whether this build can actually talk to a driver.
pub const SUPPORTED: bool = cfg!(target_os = "windows");
