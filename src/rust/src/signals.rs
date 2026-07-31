//! Serial signal state, and watching it change.
//!
//! The COM-side application configures the port as if it were real
//! hardware — baud rate, parity, DTR/RTS, flow control. None of that
//! affects how bytes move (GhostCOM is byte-agnostic), but all of it is
//! observable from the companion side, which is the point: you can see
//! exactly what the application asked for.
//!
//! Changes arrive through an inverted call: the driver holds an IOCTL
//! open until something changes, then completes it with a full
//! snapshot. [`SignalWatcher`] wraps that loop.

use std::mem;

use crate::error::{Error, Result};
use crate::ioctl::{
    IOCTL_GCOM_GET_SIGNALS, IOCTL_GCOM_SET_SIGNALS, IOCTL_GCOM_WAIT_SIGNAL_CHANGE,
};
use crate::sys::{Device, Overlapped};
use crate::wire::{
    GcomSetSignals, GcomSignalState, GCOM_CHANGED_BAUD, GCOM_CHANGED_BREAK, GCOM_CHANGED_CHARS,
    GCOM_CHANGED_COM_CLOSE, GCOM_CHANGED_COM_OPEN, GCOM_CHANGED_DTR, GCOM_CHANGED_HANDFLOW,
    GCOM_CHANGED_LINE_CTRL, GCOM_CHANGED_RTS, GCOM_CHANGED_WAIT_MASK,
};
use std::sync::Arc;

/// Blocks until the COM side changes something, then reports the new
/// state.
///
/// Owns its own I/O context, so it can run on its own thread alongside
/// a reader and a writer on the same port.
#[derive(Debug)]
pub struct SignalWatcher {
    pub(crate) device: Arc<Device>,
    pub(crate) ov: Overlapped,
}

impl SignalWatcher {
    /// Wait for the next change.
    ///
    /// Returns `Ok(None)` when the wait was cancelled — the normal
    /// shutdown path — so callers can end their loop without treating
    /// teardown as an error.
    pub fn wait(&mut self) -> Result<Option<GcomSignalState>> {
        let mut state = GcomSignalState::default();
        let size = mem::size_of::<GcomSignalState>();

        // SAFETY: GcomSignalState is #[repr(C)] plain-old-data, so
        // exposing it as bytes for the driver to fill is sound.
        let out = unsafe { std::slice::from_raw_parts_mut(&mut state as *mut _ as *mut u8, size) };

        let got = self
            .device
            .ioctl_overlapped(&mut self.ov, IOCTL_GCOM_WAIT_SIGNAL_CHANGE, &[], out)?;

        if got == 0 {
            // Cancelled during shutdown.
            return Ok(None);
        }
        if got < size {
            return Err(Error::ShortResponse {
                what: "signal-change",
                got,
                expected: size,
            });
        }
        Ok(Some(state))
    }
}

// ── decoding helpers ──────────────────────────────────────────
//
// The wire types are deliberately raw mirrors of the driver's structs.
// These turn them into something printable without changing them.

/// Human name for a `stop_bits` code.
pub fn stop_bits_name(v: u8) -> &'static str {
    match v {
        0 => "1",
        1 => "1.5",
        2 => "2",
        _ => "?",
    }
}

/// Human name for a `parity` code.
pub fn parity_name(v: u8) -> &'static str {
    match v {
        0 => "none",
        1 => "odd",
        2 => "even",
        3 => "mark",
        4 => "space",
        _ => "?",
    }
}

/// Every `GCOM_CHANGED_*` flag set in `mask`, as short names.
///
/// Order is fixed rather than bit order, so output is stable and
/// diffable across runs.
pub fn changed_names(mask: u32) -> Vec<&'static str> {
    const FLAGS: &[(u32, &str)] = &[
        (GCOM_CHANGED_BAUD, "baud"),
        (GCOM_CHANGED_LINE_CTRL, "line-ctrl"),
        (GCOM_CHANGED_DTR, "dtr"),
        (GCOM_CHANGED_RTS, "rts"),
        (GCOM_CHANGED_BREAK, "break"),
        (GCOM_CHANGED_HANDFLOW, "handflow"),
        (GCOM_CHANGED_CHARS, "chars"),
        (GCOM_CHANGED_WAIT_MASK, "wait-mask"),
        (GCOM_CHANGED_COM_OPEN, "com-open"),
        (GCOM_CHANGED_COM_CLOSE, "com-close"),
    ];
    FLAGS
        .iter()
        .filter(|(bit, _)| mask & bit != 0)
        .map(|(_, name)| *name)
        .collect()
}

/// One-line summary of a signal snapshot, for humans.
pub fn summary(s: &GcomSignalState) -> String {
    let changed = changed_names(s.changed_mask);
    let changed = if changed.is_empty() {
        "-".to_string()
    } else {
        changed.join(",")
    };
    format!(
        "#{seq} [{changed}] {baud} {bits}{parity}{stop} dtr={dtr} rts={rts} break={brk}",
        seq = s.sequence_number,
        baud = s.baud_rate,
        bits = s.data_bits,
        parity = parity_name(s.parity).chars().next().unwrap_or('?'),
        stop = stop_bits_name(s.stop_bits),
        dtr = onoff(s.dtr_state),
        rts = onoff(s.rts_state),
        brk = onoff(s.break_state),
    )
}

fn onoff(v: u32) -> &'static str {
    if v != 0 {
        "1"
    } else {
        "0"
    }
}

// ── companion-device signal IOCTLs ────────────────────────────

/// Read the current signal snapshot from a companion device.
///
/// Allocates a one-shot I/O context; these calls are occasional, so the
/// simplicity is worth more than reusing an event.
pub(crate) fn get_signals(device: &Device) -> Result<GcomSignalState> {
    let mut ov = Overlapped::new()?;
    let mut state = GcomSignalState::default();
    let size = mem::size_of::<GcomSignalState>();

    // SAFETY: #[repr(C)] plain-old-data.
    let out = unsafe { std::slice::from_raw_parts_mut(&mut state as *mut _ as *mut u8, size) };

    let got = device.ioctl_overlapped(&mut ov, IOCTL_GCOM_GET_SIGNALS, &[], out)?;
    if got < size {
        return Err(Error::ShortResponse {
            what: "get-signals",
            got,
            expected: size,
        });
    }
    Ok(state)
}

/// Set the companion-side output signals.
///
/// These cross over null-modem style: DTR here shows up as DSR + DCD on
/// the COM side, RTS as CTS.
pub(crate) fn set_signals(device: &Device, dtr: bool, rts: bool) -> Result<()> {
    let mut ov = Overlapped::new()?;
    let request = GcomSetSignals {
        dtr_state: u32::from(dtr),
        rts_state: u32::from(rts),
    };
    let size = mem::size_of::<GcomSetSignals>();

    // SAFETY: #[repr(C)] plain-old-data.
    let input = unsafe { std::slice::from_raw_parts(&request as *const _ as *const u8, size) };

    device.ioctl_overlapped(&mut ov, IOCTL_GCOM_SET_SIGNALS, input, &mut [])?;
    Ok(())
}
