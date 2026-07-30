//! Windows-specific IOCTL codes.
//!
//! These use the Win32 `CTL_CODE` encoding and must match the values
//! in the KMDF driver's `ioctls.h` exactly. The semantic payloads
//! (request/response structs) live in [`crate::wire`] and are shared
//! across platforms.
//!
//! # Duplicated source
//!
//! This module is currently a hand-kept copy of
//! `src/node/addon/src/platform/windows/ioctls.rs`. The two converge
//! when the napi addon starts depending on this crate; until then, a
//! change to either must be made to both. `src/driver/src/ioctls.h`
//! is the canonical definition that both mirror.
//!
//! The constants are plain arithmetic over `u32`, so this module
//! compiles on non-Windows targets — that keeps docs.rs builds whole
//! even though the driver itself is Windows-only.

/// Private device type for GCOM IOCTLs.
pub const GCOM_DEVICE_TYPE: u32 = 0x8001;

/// Reproduces the Windows `CTL_CODE` macro.
const fn ctl_code(device_type: u32, function: u32, method: u32, access: u32) -> u32 {
    (device_type << 16) | (access << 14) | (function << 2) | method
}

const METHOD_BUFFERED: u32 = 0;
const FILE_READ_ACCESS: u32 = 1;
const FILE_WRITE_ACCESS: u32 = 2;

// ── Control device IOCTLs ────────────────────────────────────────

/// Create a new virtual COM port pair (COM device + companion device).
pub const IOCTL_GCOM_CREATE_PORT: u32 =
    ctl_code(GCOM_DEVICE_TYPE, 0x800, METHOD_BUFFERED, FILE_WRITE_ACCESS);

/// Destroy an existing virtual COM port pair.
pub const IOCTL_GCOM_DESTROY_PORT: u32 =
    ctl_code(GCOM_DEVICE_TYPE, 0x801, METHOD_BUFFERED, FILE_WRITE_ACCESS);

/// List all active virtual COM port pairs.
pub const IOCTL_GCOM_LIST_PORTS: u32 =
    ctl_code(GCOM_DEVICE_TYPE, 0x802, METHOD_BUFFERED, FILE_READ_ACCESS);

/// Query driver version information.
pub const IOCTL_GCOM_GET_VERSION: u32 =
    ctl_code(GCOM_DEVICE_TYPE, 0x803, METHOD_BUFFERED, FILE_READ_ACCESS);

// ── Companion device IOCTLs ──────────────────────────────────────

/// Wait for a signal change on the COM side (overlapped / inverted call).
/// The driver holds this IRP until a signal changes, then completes it
/// with a `GcomSignalState` payload.
pub const IOCTL_GCOM_WAIT_SIGNAL_CHANGE: u32 =
    ctl_code(GCOM_DEVICE_TYPE, 0x810, METHOD_BUFFERED, FILE_READ_ACCESS);

/// Get the current signal state snapshot (synchronous).
pub const IOCTL_GCOM_GET_SIGNALS: u32 =
    ctl_code(GCOM_DEVICE_TYPE, 0x811, METHOD_BUFFERED, FILE_READ_ACCESS);

/// Set companion-side output signals (DTR, RTS) that appear on the
/// COM side through null-modem crossover.
pub const IOCTL_GCOM_SET_SIGNALS: u32 =
    ctl_code(GCOM_DEVICE_TYPE, 0x812, METHOD_BUFFERED, FILE_WRITE_ACCESS);

/// Latch RX error bits that the COM side will see on its next
/// `ClearCommError` / `IOCTL_SERIAL_GET_COMMSTATUS`, and optionally
/// fire `SERIAL_EV_*` events via `WaitCommEvent`.
pub const IOCTL_GCOM_INJECT_RX_ERRORS: u32 =
    ctl_code(GCOM_DEVICE_TYPE, 0x813, METHOD_BUFFERED, FILE_WRITE_ACCESS);

/// Configure the RX drop policy — cap bytes queued for the COM side
/// and drop + latch `SERIAL_ERROR_QUEUEOVERRUN` on overflow.
pub const IOCTL_GCOM_SET_DROP_POLICY: u32 =
    ctl_code(GCOM_DEVICE_TYPE, 0x814, METHOD_BUFFERED, FILE_WRITE_ACCESS);
