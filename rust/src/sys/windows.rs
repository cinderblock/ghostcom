//! Windows backend — device handles and `DeviceIoControl`.
//!
//! Mirrors the napi addon's `platform/windows` layer, which is the
//! implementation proven against this driver. Two things there are easy
//! to get wrong and are called out explicitly below: how each device is
//! opened, and the fact that a `HANDLE` is not `Send`.

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_IO_PENDING, ERROR_OPERATION_ABORTED, HANDLE,
    WAIT_OBJECT_0,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_ATTRIBUTE_NORMAL, FILE_FLAGS_AND_ATTRIBUTES,
    FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject, INFINITE};
use windows::Win32::System::IO::{CancelIoEx, DeviceIoControl, GetOverlappedResult, OVERLAPPED};

use crate::error::{Error, Result};

mod devnode;
pub use self::devnode::remove_port_device;

/// Path to the driver's control device.
const CONTROL_DEVICE_PATH: &str = r"\\.\GCOMControl";

/// Turn a `windows::core::Error` into a `std::io::Error` carrying the
/// underlying Win32 code rather than the wrapping HRESULT.
///
/// `windows` reports failures as HRESULTs. Feeding one straight to
/// `from_raw_os_error` still formats the right message, but prints an
/// unhelpful signed HRESULT ("os error -2147023728") where the reader
/// expects a Win32 code (1168). `HRESULT_FROM_WIN32` sets the high word
/// to 0x8007, so undo that when it is present.
pub(crate) fn os_error(e: &windows::core::Error) -> std::io::Error {
    let hr = e.code().0 as u32;
    let code = if (hr & 0xFFFF_0000) == 0x8007_0000 {
        (hr & 0xFFFF) as i32
    } else {
        hr as i32
    };
    std::io::Error::from_raw_os_error(code)
}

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
        Self::open(CONTROL_DEVICE_PATH, FILE_ATTRIBUTE_NORMAL).map_err(|e| {
            // For a device path, "file not found" means the object is
            // not there at all — i.e. the driver was never installed or
            // has been removed. Anything else (a sharing violation from
            // another process holding the control device, say) is a
            // different problem and keeps its own error.
            match &e {
                Error::DeviceOpen { source, .. }
                    if source.raw_os_error() == Some(ERROR_FILE_NOT_FOUND.0 as i32) =>
                {
                    Error::DriverNotInstalled
                }
                _ => e,
            }
        })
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
            source: os_error(&e),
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
                source: os_error(&e),
            }),
        }
    }

    /// The raw handle, for the overlapped paths added in later phases.
    #[allow(dead_code)]
    pub(crate) fn raw(&self) -> HANDLE {
        self.handle
    }
}

// SAFETY: Windows kernel object handles are process-wide and the kernel
// synchronises access to them internally, so using one device handle
// from several threads is sound. The `windows` crate does not derive
// Send/Sync for HANDLE only because it models it as a raw pointer.
//
// This is safe *for this type* because:
//   - Every concurrent operation supplies its own OVERLAPPED and its own
//     event (see `Overlapped`). Sharing one OVERLAPPED across
//     simultaneous operations would be a genuine data race; nothing here
//     does that.
//   - `Drop` closes the handle, and it can only run once the last owner
//     is gone. Callers share a `Device` through `Arc`, so no thread can
//     still be issuing I/O when the close happens.
//
// The addon reaches the same conclusion with its `SendHandle` wrapper.
unsafe impl Send for Device {}
unsafe impl Sync for Device {}

/// A reusable OVERLAPPED plus its completion event.
///
/// One of these belongs to exactly one in-flight operation. The reader
/// and writer halves of a port each own theirs, which is what makes
/// concurrent read/write on a single handle safe.
pub struct Overlapped {
    inner: Box<OVERLAPPED>,
    event: HANDLE,
}

// SAFETY: an Overlapped owns its OVERLAPPED and its event outright, and
// every method takes &mut self, so Rust's ownership rules already
// guarantee only one thread touches it at a time. Handing that whole
// bundle to another thread is therefore fine.
//
// Deliberately NOT Sync: two threads issuing operations against a
// single shared OVERLAPPED simultaneously is a real data race, and the
// kernel would write completion status into a structure the other
// thread believes it owns. Each half of a Port gets its own.
unsafe impl Send for Overlapped {}

// OVERLAPPED has no Debug impl, and its contents are kernel-owned
// while an operation is in flight — printing them would be misleading
// as well as awkward.
impl std::fmt::Debug for Overlapped {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Overlapped").finish_non_exhaustive()
    }
}

impl Overlapped {
    /// Allocate an OVERLAPPED with a manual-reset event.
    pub fn new() -> Result<Self> {
        // Manual reset, initially unsignalled — matches what
        // GetOverlappedResult expects.
        let event = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
            .map_err(|e| Error::Io(os_error(&e)))?;

        let mut inner = Box::new(OVERLAPPED::default());
        inner.hEvent = event;
        Ok(Self { inner, event })
    }

    /// Clear state between operations.
    fn reset(&mut self) {
        let event = self.event;
        *self.inner = OVERLAPPED::default();
        self.inner.hEvent = event;
    }
}

impl Drop for Overlapped {
    fn drop(&mut self) {
        if !self.event.is_invalid() {
            // SAFETY: event came from CreateEventW and is closed once.
            unsafe {
                let _ = CloseHandle(self.event);
            }
        }
    }
}

impl Device {
    /// Issue an IOCTL on an **overlapped** handle and wait for it.
    ///
    /// [`Device::ioctl`] passes a null OVERLAPPED, which is only correct
    /// for a handle opened synchronously (the control device). Doing
    /// that to a handle opened with `FILE_FLAG_OVERLAPPED` — every
    /// companion device — is undefined and hangs in practice. Companion
    /// IOCTLs must come through here.
    ///
    /// Returns the number of bytes written to `output`, or `Ok(0)` if
    /// the operation was cancelled (see [`Device::cancel_io`]). That
    /// matters for the inverted-call signal wait, which is cancelled
    /// rather than completed during shutdown.
    pub fn ioctl_overlapped(
        &self,
        ov: &mut Overlapped,
        code: u32,
        input: &[u8],
        output: &mut [u8],
    ) -> Result<usize> {
        ov.reset();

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

        // SAFETY: pointers derive from live slices whose lengths are
        // passed alongside; we block on completion before returning, so
        // both outlive the kernel's use of them.
        let result = unsafe {
            DeviceIoControl(
                self.handle,
                code,
                in_ptr,
                input.len() as u32,
                out_ptr,
                output.len() as u32,
                None,
                Some(ov.inner.as_mut() as *mut OVERLAPPED),
            )
        };

        match result {
            Ok(()) => self.overlapped_result(ov),
            Err(e) if e.code() == ERROR_IO_PENDING.to_hresult() => self.overlapped_result(ov),
            Err(e) => Err(Error::Ioctl {
                code,
                source: os_error(&e),
            }),
        }
    }

    /// Read from the device, blocking until at least one byte arrives.
    ///
    /// Returns `Ok(0)` only when the driver completes the read with no
    /// data, which the caller should treat as end-of-stream.
    pub fn read(&self, ov: &mut Overlapped, buf: &mut [u8]) -> Result<usize> {
        ov.reset();

        // SAFETY: buf and the OVERLAPPED both outlive the call — we
        // block on completion below before returning.
        let result = unsafe {
            ReadFile(
                self.handle,
                Some(buf),
                None,
                Some(ov.inner.as_mut() as *mut OVERLAPPED),
            )
        };

        match result {
            Ok(()) => self.overlapped_result(ov),
            Err(e) if e.code() == ERROR_IO_PENDING.to_hresult() => self.overlapped_result(ov),
            Err(e) => Err(Error::Io(os_error(&e))),
        }
    }

    /// Write the whole buffer to the device.
    pub fn write_all(&self, ov: &mut Overlapped, mut buf: &[u8]) -> Result<()> {
        while !buf.is_empty() {
            ov.reset();

            // SAFETY: as for `read`.
            let result = unsafe {
                WriteFile(
                    self.handle,
                    Some(buf),
                    None,
                    Some(ov.inner.as_mut() as *mut OVERLAPPED),
                )
            };

            let written = match result {
                Ok(()) => self.overlapped_result(ov)?,
                Err(e) if e.code() == ERROR_IO_PENDING.to_hresult() => {
                    self.overlapped_result(ov)?
                }
                Err(e) => return Err(Error::Io(os_error(&e))),
            };

            if written == 0 {
                return Err(Error::Io(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "device accepted no bytes",
                )));
            }
            buf = &buf[written..];
        }
        Ok(())
    }

    /// Wait for a pending operation and report how many bytes moved.
    fn overlapped_result(&self, ov: &mut Overlapped) -> Result<usize> {
        // SAFETY: the event belongs to this OVERLAPPED and is valid.
        let wait = unsafe { WaitForSingleObject(ov.event, INFINITE) };
        if wait != WAIT_OBJECT_0 {
            return Err(Error::Io(std::io::Error::last_os_error()));
        }

        let mut transferred: u32 = 0;
        // SAFETY: the operation has completed, so the OVERLAPPED is no
        // longer owned by the kernel.
        let result = unsafe {
            GetOverlappedResult(
                self.handle,
                ov.inner.as_ref() as *const OVERLAPPED,
                &mut transferred,
                false,
            )
        };

        match result {
            Ok(()) => Ok(transferred as usize),

            // A read cancelled by `cancel_io` completes with
            // ERROR_OPERATION_ABORTED. That is the normal shutdown
            // path, not a failure: report it as end-of-stream so
            // callers don't have to special-case their own teardown.
            Err(e) if e.code() == ERROR_OPERATION_ABORTED.to_hresult() => Ok(0),

            Err(e) => Err(Error::Io(os_error(&e))),
        }
    }

    /// Cancel any I/O this thread has pending on the device.
    ///
    /// Used to unblock a reader parked in `read` so the process can
    /// shut down instead of hanging on a port nobody is writing to.
    pub fn cancel_io(&self) {
        // SAFETY: valid handle; CancelIoEx on a handle with nothing
        // pending simply reports ERROR_NOT_FOUND, which we ignore.
        unsafe {
            let _ = CancelIoEx(self.handle, None);
        }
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
