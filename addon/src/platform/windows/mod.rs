//! Windows backend implementation.
//!
//! Uses the KMDF driver at `\\.\GCOMControl` (control) and `\\.\GCOM<N>`
//! (per-port companion). All blocking operations use overlapped I/O so
//! they can be cancelled via `CancelIoEx`.

pub mod error;
pub mod handle;
pub mod ioctls;
pub mod overlapped;

use std::mem;

use windows::Win32::Foundation::{CloseHandle, ERROR_OPERATION_ABORTED, HANDLE};
use windows::Win32::Storage::FileSystem::{ReadFile, WriteFile};
use windows::Win32::Foundation::ERROR_IO_PENDING;

use crate::platform::{IoOutcome, PortBackend};
use crate::wire::*;

use self::error::win_err;
use self::handle::SendHandle;
use self::ioctls::*;
use self::overlapped::{
    cancel_io, device_ioctl, device_ioctl_overlapped, open_device_overlapped, open_device_sync,
    open_device_sync_read, OverlappedEvent,
};

/// Path to the driver's control device.
const CONTROL_DEVICE_PATH: &str = "\\\\.\\GCOMControl";

/// Zero-sized marker type that carries the `PortBackend` impl.
pub struct WindowsBackend;

// ── Helper: run a one-shot IOCTL on an overlapped handle ─────────

/// Perform a "synchronous" IOCTL on an overlapped handle.
///
/// Creates a temporary `OVERLAPPED` structure, issues the IOCTL, and
/// waits for completion. Used by the per-port getters/setters which
/// share a single overlapped handle with the read/signal-watcher threads.
fn sync_ioctl_on_overlapped(
    handle: HANDLE,
    ioctl_code: u32,
    input: *const u8,
    input_size: u32,
    output: *mut u8,
    output_size: u32,
) -> napi::Result<u32> {
    use windows::Win32::System::IO::DeviceIoControl;

    let mut overlapped = OverlappedEvent::new()?;
    overlapped.reset()?;

    let mut bytes_returned: u32 = 0;

    let result = unsafe {
        DeviceIoControl(
            handle,
            ioctl_code,
            if input.is_null() {
                None
            } else {
                Some(input as *const std::ffi::c_void)
            },
            input_size,
            if output.is_null() {
                None
            } else {
                Some(output as *mut std::ffi::c_void)
            },
            output_size,
            Some(&mut bytes_returned),
            Some(overlapped.as_mut_ptr()),
        )
    };

    match result {
        Ok(()) => Ok(bytes_returned),
        Err(e) if e.code() == ERROR_IO_PENDING.into() => {
            overlapped.wait_infinite()?;
            overlapped.get_result(handle)
        }
        Err(e) => Err(win_err("DeviceIoControl", e)),
    }
}

impl PortBackend for WindowsBackend {
    type Handle = SendHandle;
    type IoContext = OverlappedEvent;

    // ── Device lifecycle ─────────────────────────────────────────

    fn open_control() -> napi::Result<Self::Handle> {
        open_device_sync(CONTROL_DEVICE_PATH).map(SendHandle)
    }

    fn open_companion(companion_index: u32) -> napi::Result<Self::Handle> {
        let path = format!("\\\\.\\GCOM{}", companion_index);
        open_device_overlapped(&path).map(SendHandle)
    }

    fn close(handle: Self::Handle) {
        if !handle.is_invalid() {
            unsafe {
                let _ = CloseHandle(handle.raw());
            }
        }
    }

    fn is_valid(handle: Self::Handle) -> bool {
        !handle.is_invalid()
    }

    fn cancel_pending_io(handle: Self::Handle) {
        cancel_io(handle.raw());
    }

    fn is_available() -> bool {
        // Light probe: open for read-only, which doesn't require write access.
        match open_device_sync_read(CONTROL_DEVICE_PATH) {
            Ok(h) => {
                unsafe {
                    let _ = CloseHandle(h);
                }
                true
            }
            Err(_) => false,
        }
    }

    // ── Control-device IOCTLs (synchronous) ──────────────────────

    fn create_port(
        control: Self::Handle,
        port_number: u32,
    ) -> napi::Result<GcomCreatePortResponse> {
        let request = GcomCreatePortRequest { port_number };
        let mut response = GcomCreatePortResponse::default();

        unsafe {
            device_ioctl(
                control.raw(),
                IOCTL_GCOM_CREATE_PORT,
                &request as *const _ as *const u8,
                mem::size_of::<GcomCreatePortRequest>() as u32,
                &mut response as *mut _ as *mut u8,
                mem::size_of::<GcomCreatePortResponse>() as u32,
            )?;
        }

        Ok(response)
    }

    fn destroy_port(control: Self::Handle, companion_index: u32) -> napi::Result<()> {
        let request = GcomDestroyPortRequest { companion_index };

        unsafe {
            device_ioctl(
                control.raw(),
                IOCTL_GCOM_DESTROY_PORT,
                &request as *const _ as *const u8,
                mem::size_of::<GcomDestroyPortRequest>() as u32,
                std::ptr::null_mut(),
                0,
            )?;
        }

        Ok(())
    }

    fn list_ports(control: Self::Handle) -> napi::Result<Vec<GcomPortInfo>> {
        // Allocate enough space for the header + up to 64 port entries.
        const MAX_PORTS: usize = 64;
        let buf_size =
            mem::size_of::<GcomListPortsHeader>() + MAX_PORTS * mem::size_of::<GcomPortInfo>();
        let mut buffer = vec![0u8; buf_size];

        let bytes_returned = unsafe {
            device_ioctl(
                control.raw(),
                IOCTL_GCOM_LIST_PORTS,
                std::ptr::null(),
                0,
                buffer.as_mut_ptr(),
                buf_size as u32,
            )?
        };

        if (bytes_returned as usize) < mem::size_of::<GcomListPortsHeader>() {
            return Ok(vec![]);
        }

        let header = unsafe { &*(buffer.as_ptr() as *const GcomListPortsHeader) };

        let count = header.count as usize;
        let entries_ptr = unsafe {
            buffer.as_ptr().add(mem::size_of::<GcomListPortsHeader>()) as *const GcomPortInfo
        };

        let mut ports = Vec::with_capacity(count);
        for i in 0..count {
            let entry = unsafe { &*entries_ptr.add(i) };
            ports.push(*entry);
        }

        Ok(ports)
    }

    fn get_version(control: Self::Handle) -> napi::Result<GcomVersionInfo> {
        let mut version = GcomVersionInfo::default();

        unsafe {
            device_ioctl(
                control.raw(),
                IOCTL_GCOM_GET_VERSION,
                std::ptr::null(),
                0,
                &mut version as *mut _ as *mut u8,
                mem::size_of::<GcomVersionInfo>() as u32,
            )?;
        }

        Ok(version)
    }

    // ── Companion-device IOCTLs (synchronous via overlapped handle) ──

    fn get_signals(companion: Self::Handle) -> napi::Result<GcomSignalState> {
        let mut state = GcomSignalState::default();

        sync_ioctl_on_overlapped(
            companion.raw(),
            IOCTL_GCOM_GET_SIGNALS,
            std::ptr::null(),
            0,
            &mut state as *mut _ as *mut u8,
            mem::size_of::<GcomSignalState>() as u32,
        )?;

        Ok(state)
    }

    fn set_signals(companion: Self::Handle, dtr: bool, rts: bool) -> napi::Result<()> {
        let signals = GcomSetSignals {
            dtr_state: u32::from(dtr),
            rts_state: u32::from(rts),
        };

        sync_ioctl_on_overlapped(
            companion.raw(),
            IOCTL_GCOM_SET_SIGNALS,
            &signals as *const _ as *const u8,
            mem::size_of::<GcomSetSignals>() as u32,
            std::ptr::null_mut(),
            0,
        )?;

        Ok(())
    }

    // ── Error injection (testing) ────────────────────────────────

    fn inject_rx_errors(
        companion: Self::Handle,
        error_mask: u32,
        fire_event_mask: u32,
    ) -> napi::Result<()> {
        let payload = GcomInjectErrors {
            error_mask,
            fire_event_mask,
        };

        sync_ioctl_on_overlapped(
            companion.raw(),
            IOCTL_GCOM_INJECT_RX_ERRORS,
            &payload as *const _ as *const u8,
            mem::size_of::<GcomInjectErrors>() as u32,
            std::ptr::null_mut(),
            0,
        )?;

        Ok(())
    }

    fn set_drop_policy(companion: Self::Handle, max_rx_queued: u32) -> napi::Result<()> {
        let payload = GcomSetDropPolicy { max_rx_queued };

        sync_ioctl_on_overlapped(
            companion.raw(),
            IOCTL_GCOM_SET_DROP_POLICY,
            &payload as *const _ as *const u8,
            mem::size_of::<GcomSetDropPolicy>() as u32,
            std::ptr::null_mut(),
            0,
        )?;

        Ok(())
    }

    // ── Per-thread I/O contexts ──────────────────────────────────

    fn new_io_context() -> napi::Result<Self::IoContext> {
        OverlappedEvent::new()
    }

    // ── Blocking, cancellable operations ─────────────────────────

    fn wait_signal_change_blocking(
        companion: Self::Handle,
        ctx: &mut Self::IoContext,
    ) -> napi::Result<IoOutcome<GcomSignalState>> {
        let mut signal_state = GcomSignalState::default();

        // Issue the overlapped WAIT_SIGNAL_CHANGE IOCTL.
        unsafe {
            device_ioctl_overlapped(
                companion.raw(),
                IOCTL_GCOM_WAIT_SIGNAL_CHANGE,
                std::ptr::null(),
                0,
                &mut signal_state as *mut _ as *mut u8,
                mem::size_of::<GcomSignalState>() as u32,
                ctx,
            )?;
        }

        // Block until the driver completes the IRP (or CancelIoEx cancels it).
        ctx.wait_infinite()?;

        match ctx.get_result_cancellable(companion.raw())? {
            Some(bytes) if (bytes as usize) >= mem::size_of::<GcomSignalState>() => {
                Ok(IoOutcome::Completed(signal_state))
            }
            // Short read or explicit cancel — treat as cancellation.
            _ => Ok(IoOutcome::Cancelled),
        }
    }

    fn read_blocking(
        companion: Self::Handle,
        ctx: &mut Self::IoContext,
        buf: &mut [u8],
    ) -> napi::Result<IoOutcome<usize>> {
        ctx.reset()?;

        let mut bytes_read: u32 = 0;
        let read_ok = unsafe {
            ReadFile(
                companion.raw(),
                Some(buf),
                Some(&mut bytes_read),
                Some(ctx.as_mut_ptr()),
            )
        };

        match read_ok {
            Ok(()) => Ok(IoOutcome::Completed(bytes_read as usize)),
            Err(e) if e.code() == ERROR_IO_PENDING.into() => {
                ctx.wait_infinite()?;
                match ctx.get_result_cancellable(companion.raw())? {
                    Some(n) => Ok(IoOutcome::Completed(n as usize)),
                    None => Ok(IoOutcome::Cancelled),
                }
            }
            Err(e) if e.code() == ERROR_OPERATION_ABORTED.into() => Ok(IoOutcome::Cancelled),
            Err(e) => Err(win_err("ReadFile", e)),
        }
    }

    fn write_blocking(
        companion: Self::Handle,
        ctx: &mut Self::IoContext,
        data: &[u8],
    ) -> napi::Result<usize> {
        ctx.reset()?;

        let mut bytes_written: u32 = 0;
        let write_ok = unsafe {
            WriteFile(
                companion.raw(),
                Some(data),
                Some(&mut bytes_written),
                Some(ctx.as_mut_ptr()),
            )
        };

        match write_ok {
            Ok(()) => Ok(bytes_written as usize),
            Err(e) if e.code() == ERROR_IO_PENDING.into() => {
                ctx.wait_infinite()?;
                ctx.get_result(companion.raw()).map(|n| n as usize)
            }
            Err(e) => Err(win_err("WriteFile", e)),
        }
    }
}

