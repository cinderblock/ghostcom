//! Platform-neutral wire protocol between a client and the GhostCOM driver.
//!
//! These structures define the *semantic* protocol for virtual COM port
//! operations. They were originally derived from the Windows KMDF driver's
//! `ioctls.h`, but the types themselves are not Windows-specific — a Linux
//! char device or macOS PTY backend would carry the same payloads over a
//! different transport (ioctl, netlink, Unix socket, etc.).
//!
//! The Windows-specific `CTL_CODE` encoding and `IOCTL_GCOM_*` constants
//! live in [`crate::ioctl`]. Each platform backend is free to translate
//! these request/response structs into whatever wire format matches its
//! kernel interface.
//!
//! **Any change here must be mirrored in the driver's `ioctls.h` and bump
//! [`GCOM_PROTOCOL_VERSION_MAJOR`] if incompatible.**
//!
//! # Duplicated source
//!
//! This module is currently a hand-kept copy of
//! `node/addon/src/wire.rs`. The two converge when the napi addon
//! starts depending on this crate; until then, a change to either must
//! be made to both.

use std::mem;

// ── Request / response payloads ──────────────────────────────────

/// Request payload for "create port".
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct GcomCreatePortRequest {
    /// Desired COM port number, or 0 for auto-assignment.
    pub port_number: u32,
    /// `GCOM_CREATE_FLAG_*` (protocol 1.1). A 1.0 driver reads only
    /// `port_number` and ignores this.
    pub flags: u32,
}

/// The creating control handle owns the port until a companion handle
/// opens it; if that control handle closes first (its process exited or
/// was killed), the driver destroys the port. Without it a port persists
/// until destroyed explicitly or its companion closes.
pub const GCOM_CREATE_FLAG_OWNED_BY_HANDLE: u32 = 0x0000_0001;

/// Response payload for "create port".
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct GcomCreatePortResponse {
    /// The assigned COM port number (e.g., 10 for COM10).
    pub port_number: u32,
    /// The companion device index (used to open the companion endpoint).
    pub companion_index: u32,
}

/// Per-port status information, returned by "list ports".
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct GcomPortInfo {
    pub port_number: u32,
    pub companion_index: u32,
    pub com_side_open: u32,      // BOOLEAN as u32 for alignment
    pub companion_side_open: u32, // BOOLEAN as u32 for alignment
}

/// Header for the "list ports" response. Followed by `count` GcomPortInfo entries.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct GcomListPortsHeader {
    pub count: u32,
}

/// Request payload for "destroy port".
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct GcomDestroyPortRequest {
    pub companion_index: u32,
}

/// Expected protocol version. If the driver's protocol major version
/// differs from this, the addon must refuse to operate.
pub const GCOM_PROTOCOL_VERSION_MAJOR: u16 = 1;
pub const GCOM_PROTOCOL_VERSION_MINOR: u16 = 1;

/// Driver version response.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct GcomVersionInfo {
    pub major: u16,
    pub minor: u16,
    pub patch: u16,
    pub protocol_major: u16,
    pub protocol_minor: u16,
    pub _reserved: u16,
}

/// Complete signal state snapshot.
///
/// Returned by "get signals" and "wait signal change". Carries the full
/// serial line configuration (baud, parity, data bits, etc.) plus modem
/// control lines and flow-control settings.
///
/// This structure mirrors the driver's `GCOM_SIGNAL_STATE` exactly.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct GcomSignalState {
    /// Monotonically increasing sequence number.
    pub sequence_number: u32,

    /// Bitmask of what changed since the last "wait" completion.
    pub changed_mask: u32,

    /// Serial line configuration (set by the COM-side application).
    pub baud_rate: u32,
    pub stop_bits: u8,
    pub parity: u8,
    pub data_bits: u8,
    pub _pad0: u8,

    /// Modem control lines (set by COM-side application).
    pub dtr_state: u32, // BOOLEAN as u32
    pub rts_state: u32, // BOOLEAN as u32
    pub break_state: u32, // BOOLEAN as u32

    /// Flow control: SERIAL_HANDFLOW fields.
    pub control_handshake: u32,
    pub flow_replace: u32,
    pub xon_limit: i32,
    pub xoff_limit: i32,

    /// Special characters: SERIAL_CHARS fields.
    pub eof_char: u8,
    pub error_char: u8,
    pub break_char: u8,
    pub event_char: u8,
    pub xon_char: u8,
    pub xoff_char: u8,
    pub _pad1: [u8; 2],

    /// The COM-side's WaitCommEvent mask.
    pub wait_mask: u32,
}

impl Default for GcomSignalState {
    fn default() -> Self {
        // Safe: all-zero is a valid state (9600 baud, no signals).
        unsafe { mem::zeroed() }
    }
}

/// Payload for "set signals".
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct GcomSetSignals {
    pub dtr_state: u32, // BOOLEAN as u32
    pub rts_state: u32, // BOOLEAN as u32
}

/// Payload for "inject RX errors".
///
/// `error_mask` is OR-ed of `SERIAL_ERROR_*` bits; it's latched into the
/// port pair's pending-errors field and consumed by the COM side's next
/// `ClearCommError` / `IOCTL_SERIAL_GET_COMMSTATUS`.
///
/// `fire_event_mask` is OR-ed of `SERIAL_EV_*` bits to additionally fire
/// via `WaitCommEvent`; typically `SERIAL_EV_ERR` and/or `SERIAL_EV_BREAK`.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct GcomInjectErrors {
    pub error_mask: u32,
    pub fire_event_mask: u32,
}

/// Payload for "set RX drop policy".
///
/// `max_rx_queued` caps the companion→COM ring fill level; overflow is
/// dropped silently from the writer's perspective but latches
/// `SERIAL_ERROR_QUEUEOVERRUN` + fires `SERIAL_EV_ERR` for the reader.
/// 0 disables the policy (default — blocking backpressure).
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct GcomSetDropPolicy {
    pub max_rx_queued: u32,
}

// ── SERIAL_ERROR_* bit definitions (from ntddser.h) ──────────────
//
// Mirrored here so Linux/macOS backends can surface the same error
// taxonomy without depending on a Windows header. Values match the
// Windows kernel's SERIAL_ERROR_* constants exactly (verified against
// Windows Kits/10/Include/10.0.26100.0/shared/ntddser.h lines 385-389).
//
// These are NOT the Win32 CE_* values that ClearCommError() reports;
// the serial class translates, and the orderings differ:
//
//   SERIAL_ERROR_BREAK        0x01  ->  CE_BREAK      0x10
//   SERIAL_ERROR_FRAMING      0x02  ->  CE_FRAME      0x08
//   SERIAL_ERROR_OVERRUN      0x04  ->  CE_OVERRUN    0x02
//   SERIAL_ERROR_QUEUEOVERRUN 0x08  ->  CE_RXOVER     0x01
//   SERIAL_ERROR_PARITY       0x10  ->  CE_RXPARITY   0x04
//
// This block used to hold the CE_* numbers, so inject_errors(framing)
// actually injected a queue overrun. Do not "simplify" these to match
// the CE_* docs on the Win32 side.

pub const SERIAL_ERROR_BREAK: u32 = 0x0001;
pub const SERIAL_ERROR_FRAMING: u32 = 0x0002;
pub const SERIAL_ERROR_OVERRUN: u32 = 0x0004;
pub const SERIAL_ERROR_QUEUEOVERRUN: u32 = 0x0008;
pub const SERIAL_ERROR_PARITY: u32 = 0x0010;

// ── SERIAL_EV_* bit definitions (from ntddser.h) ─────────────────

pub const SERIAL_EV_RXCHAR: u32 = 0x0001;
pub const SERIAL_EV_RXFLAG: u32 = 0x0002;
pub const SERIAL_EV_TXEMPTY: u32 = 0x0004;
pub const SERIAL_EV_CTS: u32 = 0x0008;
pub const SERIAL_EV_DSR: u32 = 0x0010;
pub const SERIAL_EV_RLSD: u32 = 0x0020;
pub const SERIAL_EV_BREAK: u32 = 0x0040;
pub const SERIAL_EV_ERR: u32 = 0x0080;
pub const SERIAL_EV_RING: u32 = 0x0100;

// ── ChangedMask bit definitions ──────────────────────────────────

pub const GCOM_CHANGED_BAUD: u32 = 0x0001;
pub const GCOM_CHANGED_LINE_CTRL: u32 = 0x0002;
pub const GCOM_CHANGED_DTR: u32 = 0x0004;
pub const GCOM_CHANGED_RTS: u32 = 0x0008;
pub const GCOM_CHANGED_BREAK: u32 = 0x0010;
pub const GCOM_CHANGED_HANDFLOW: u32 = 0x0020;
pub const GCOM_CHANGED_CHARS: u32 = 0x0040;
pub const GCOM_CHANGED_WAIT_MASK: u32 = 0x0080;
pub const GCOM_CHANGED_COM_OPEN: u32 = 0x0100;
pub const GCOM_CHANGED_COM_CLOSE: u32 = 0x0200;

// ── Protocol sync guard ──────────────────────────────────────────
//
// These sizes come from the driver's C structs in
// `driver/windows/src/ioctls.h`. If this file ever drifts from the
// driver — a mistyped field, a missing pad, a reordered member — the
// numbers move and the crate stops compiling, instead of every field
// silently reading garbage at runtime.
//
// Compile-time on purpose: the Python and Go bindings check the same
// invariant, but can only do it when the module is first imported.
// Here it costs nothing and cannot be skipped.

const _: () = assert!(core::mem::size_of::<GcomCreatePortRequest>() == 8);
const _: () = assert!(core::mem::size_of::<GcomCreatePortResponse>() == 8);
const _: () = assert!(core::mem::size_of::<GcomDestroyPortRequest>() == 4);
const _: () = assert!(core::mem::size_of::<GcomPortInfo>() == 16);
const _: () = assert!(core::mem::size_of::<GcomListPortsHeader>() == 4);
const _: () = assert!(core::mem::size_of::<GcomVersionInfo>() == 12);
const _: () = assert!(core::mem::size_of::<GcomSignalState>() == 56);
const _: () = assert!(core::mem::size_of::<GcomSetSignals>() == 8);
const _: () = assert!(core::mem::size_of::<GcomInjectErrors>() == 8);
const _: () = assert!(core::mem::size_of::<GcomSetDropPolicy>() == 4);
