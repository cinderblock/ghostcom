//! Fallback backend for platforms with no GhostCOM driver.
//!
//! Mirrors the Windows [`Device`](super::Device) API exactly, but every
//! operation fails with [`Error::UnsupportedPlatform`]. This keeps the
//! crate and the `ghostcom` binary building and running on Linux and
//! macOS, which is what lets CI cross-check the platform-neutral code
//! and what lets the CLI print a useful message instead of not existing.

use crate::error::{Error, Result};

/// A device handle. On unsupported platforms this can never be
/// constructed successfully.
#[derive(Debug)]
pub struct Device {
    // Uninhabitable in practice: `open_*` always returns Err, so no
    // value of this type is ever handed out.
    _private: (),
}

impl Device {
    /// Open the driver's control device. Always fails here.
    pub fn open_control() -> Result<Self> {
        Err(Error::UnsupportedPlatform)
    }

    /// Open a per-port companion device. Always fails here.
    pub fn open_companion(_companion_index: u32) -> Result<Self> {
        Err(Error::UnsupportedPlatform)
    }

    /// Issue an IOCTL. Unreachable — no `Device` can exist.
    pub fn ioctl(&self, _code: u32, _input: &[u8], _output: &mut [u8]) -> Result<u32> {
        Err(Error::UnsupportedPlatform)
    }
}
