//! Windows backend — device handles and `DeviceIoControl`.
//!
//! Mirrors the napi addon's `platform/windows` layer, which is the
//! implementation proven against this driver. Two things there are easy
//! to get wrong and are called out explicitly below: how each device is
//! opened, and the fact that a `HANDLE` is not `Send`.

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_FLAGS_AND_ATTRIBUTES, FILE_GENERIC_READ,
    FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::IO::DeviceIoControl;

use crate::error::{Error, Result};

/// Path to the driver's control device.
const CONTROL_DEVICE_PATH: &str = r"\\.\GCOMControl";

/// Encode a Rust string as a NUL-terminated UTF-16 buffer for Win32.
fn wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

/// An open handle to one of the driver's devices.
///
/// Closed on drop. Not `Send`/`Sync`: Windows handles are process-wide
/// and the kernel synchronises access, but the `windows` crate models
/// `HANDLE` as a raw pointer. When the reader moves to its own thread
/// (see `plans/rust-cli.md`, Phase 2) this needs the same `SendHandle`
/// wrapper the addon uses — do not just slap `unsafe impl Send` on
/// `Device`, because `Drop` would then be able to race the reader.
#[derive(Debug)]
pub struct Device {
    handle: HANDLE,
}

impl Device {
    /// Open the driver's control device (`\\.\GCOMControl`).
    ///
    /// Opened **synchronously** — the control IOCTLs all complete
    /// immediately. Opening it overlapped instead makes those calls
    /// return `ERROR_IO_PENDING` and hang callers that don't wait.
    pub fn open_control() -> Result<Self> {
        Self::open(CONTROL_DEVICE_PATH, FILE_ATTRIBUTE_NORMAL)
    }

    /// Open a per-port companion device (`\\.\GCOM<N>`).
    ///
    /// Opened **overlapped**, because reads block until data arrives
    /// and must stay cancellable via `CancelIoEx`.
    pub fn open_companion(companion_index: u32) -> Result<Self> {
        let path = format!(r"\\.\GCOM{companion_index}");
        Self::open(
            &path,
            FILE_FLAGS_AND_ATTRIBUTES(
                FILE_ATTRIBUTE_NORMAL.0 | windows::Win32::Storage::FileSystem::FILE_FLAG_OVERLAPPED.0,
            ),
        )
    }

    fn open(path: &str, flags: FILE_FLAGS_AND_ATTRIBUTES) -> Result<Self> {
        let wide_path = wide(path);

        // SAFETY: wide_path is NUL-terminated and outlives the call.
        let handle = unsafe {
            CreateFileW(
                PCWSTR(wide_path.as_ptr()),
                (FILE_GENERIC_READ | FILE_GENERIC_WRITE).0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                None,
                OPEN_EXISTING,
                flags,
                None,
            )
        }
        .map_err(|e| Error::DeviceOpen {
            path: path.to_string(),
            source: std::io::Error::from_raw_os_error(e.code().0),
        })?;

        if handle.is_invalid() {
            return Err(Error::DeviceOpen {
                path: path.to_string(),
                source: std::io::Error::last_os_error(),
            });
        }

        Ok(Self { handle })
    }

    /// Issue an IOCTL, returning the number of bytes written to
    /// `output`.
    ///
    /// Empty slices are passed to Win32 as null pointers with zero
    /// length, which is what the driver expects for IOCTLs that take no
    /// input or produce no output.
    pub fn ioctl(&self, code: u32, input: &[u8], output: &mut [u8]) -> Result<u32> {
        let mut bytes_returned: u32 = 0;

        let in_ptr = if input.is_empty() {
            None
        } else {
            Some(input.as_ptr() as *const c_void)
        };
        let out_ptr = if output.is_empty() {
            None
        } else {
            Some(output.as_mut_ptr() as *mut c_void)
        };

        // SAFETY: both pointers are derived from live slices whose
        // lengths are passed alongside them, and the handle is valid
        // for the lifetime of `self`.
        let result = unsafe {
            DeviceIoControl(
                self.handle,
                code,
                in_ptr,
                input.len() as u32,
                out_ptr,
                output.len() as u32,
                Some(&mut bytes_returned),
                None,
            )
        };

        match result {
            Ok(()) => Ok(bytes_returned),
            Err(e) => Err(Error::Ioctl {
                code,
                source: std::io::Error::from_raw_os_error(e.code().0),
            }),
        }
    }

    /// The raw handle, for the overlapped paths added in later phases.
    #[allow(dead_code)]
    pub(crate) fn raw(&self) -> HANDLE {
        self.handle
    }
}

impl Drop for Device {
    fn drop(&mut self) {
        if !self.handle.is_invalid() {
            // SAFETY: handle came from CreateFileW and is closed once.
            unsafe {
                let _ = CloseHandle(self.handle);
            }
        }
    }
}
