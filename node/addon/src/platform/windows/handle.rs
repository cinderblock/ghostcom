//! Send-safe wrapper around Windows `HANDLE`.
//!
//! Windows kernel object handles are valid process-wide and safe to use
//! from any thread. The `windows` crate doesn't impl `Send`/`Sync` for
//! `HANDLE` because it's a raw pointer, but for device handles this is
//! safe — the kernel synchronises access internally.

use windows::Win32::Foundation::HANDLE;

/// A wrapper around `HANDLE` that implements `Send + Sync + Copy`.
#[derive(Debug, Clone, Copy)]
pub struct SendHandle(pub HANDLE);

unsafe impl Send for SendHandle {}
unsafe impl Sync for SendHandle {}

impl SendHandle {
    #[inline]
    pub fn raw(&self) -> HANDLE {
        self.0
    }

    #[inline]
    pub fn is_invalid(&self) -> bool {
        self.0.is_invalid()
    }
}
