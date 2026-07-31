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
    IOCTL_GCOM_GET_SIGNALS, IOCTL_GCOM_INJECT_RX_ERRORS, IOCTL_GCOM_SET_DROP_POLICY,
    IOCTL_GCOM_SET_SIGNALS, IOCTL_GCOM_WAIT_SIGNAL_CHANGE,
};
use crate::sys::{Device, Overlapped};
use crate::wire::{
    GcomInjectErrors, GcomSetDropPolicy, GcomSetSignals, GcomSignalState, GCOM_CHANGED_BAUD, GCOM_CHANGED_BREAK, GCOM_CHANGED_CHARS,
    GCOM_CHANGED_COM_CLOSE, GCOM_CHANGED_COM_OPEN, GCOM_CHANGED_DTR, GCOM_CHANGED_HANDFLOW,
    GCOM_CHANGED_LINE_CTRL, GCOM_CHANGED_RTS, GCOM_CHANGED_WAIT_MASK, SERIAL_ERROR_BREAK,
    SERIAL_ERROR_FRAMING, SERIAL_ERROR_OVERRUN, SERIAL_ERROR_PARITY, SERIAL_ERROR_QUEUEOVERRUN,
    SERIAL_EV_BREAK, SERIAL_EV_ERR,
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

/// Which RX faults to latch for the COM side to observe.
///
/// Mirrors the Node binding's `InjectableErrors`, so the same vocabulary
/// works across bindings. Build one with [`InjectErrors::none`] and the
/// setters, or construct the literal directly.
///
/// ```
/// # use ghostcom::signals::InjectErrors;
/// let e = InjectErrors::none().parity(true).framing(true);
/// assert_ne!(e.error_mask(), 0);
/// ```
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct InjectErrors {
    /// Receiver did not see the stop bit when expected (`CE_FRAME`).
    pub framing: bool,
    /// Received parity bit did not match the configured parity.
    pub parity: bool,
    /// UART FIFO overrun — a byte was lost before the CPU serviced it.
    pub overrun: bool,
    /// Driver-queue overflow — the software buffer filled up.
    ///
    /// Usually [`crate::Port::set_drop_policy`] is what you want; it
    /// sets this automatically when writes exceed the cap.
    pub rx_overflow: bool,
    /// A break condition on the line. Also fires `SERIAL_EV_BREAK`.
    pub line_break: bool,
    /// Also fire `SERIAL_EV_ERR` via `WaitCommEvent`.
    ///
    /// `None` means "fire it if any error flag is set", matching the
    /// Node binding's default.
    pub fire_event: Option<bool>,
}

impl InjectErrors {
    /// No errors set.
    pub fn none() -> Self {
        Self::default()
    }

    /// Set the framing flag.
    pub fn framing(mut self, on: bool) -> Self {
        self.framing = on;
        self
    }
    /// Set the parity flag.
    pub fn parity(mut self, on: bool) -> Self {
        self.parity = on;
        self
    }
    /// Set the FIFO-overrun flag.
    pub fn overrun(mut self, on: bool) -> Self {
        self.overrun = on;
        self
    }
    /// Set the driver-queue-overflow flag.
    pub fn rx_overflow(mut self, on: bool) -> Self {
        self.rx_overflow = on;
        self
    }
    /// Set the line-break flag.
    pub fn line_break(mut self, on: bool) -> Self {
        self.line_break = on;
        self
    }
    /// Force `SERIAL_EV_ERR` on or off, overriding the default.
    pub fn fire_event(mut self, on: bool) -> Self {
        self.fire_event = Some(on);
        self
    }

    /// The OR-ed `SERIAL_ERROR_*` mask this represents.
    pub fn error_mask(&self) -> u32 {
        let mut m = 0;
        if self.framing {
            m |= SERIAL_ERROR_FRAMING;
        }
        if self.parity {
            m |= SERIAL_ERROR_PARITY;
        }
        if self.overrun {
            m |= SERIAL_ERROR_OVERRUN;
        }
        if self.rx_overflow {
            m |= SERIAL_ERROR_QUEUEOVERRUN;
        }
        if self.line_break {
            m |= SERIAL_ERROR_BREAK;
        }
        m
    }

    /// The OR-ed `SERIAL_EV_*` mask to fire alongside.
    ///
    /// Defaults to `SERIAL_EV_ERR` when any error is set, plus
    /// `SERIAL_EV_BREAK` when the break flag is — a break is an event
    /// an application may be waiting on independently of the error.
    pub fn event_mask(&self) -> u32 {
        let any = self.error_mask() != 0;
        let fire = self.fire_event.unwrap_or(any);
        if !fire {
            return 0;
        }
        let mut m = 0;
        if any {
            m |= SERIAL_EV_ERR;
        }
        if self.line_break {
            m |= SERIAL_EV_BREAK;
        }
        m
    }
}

/// Latch RX error flags on a companion device.
pub(crate) fn inject_errors(device: &Device, error_mask: u32, fire_event_mask: u32) -> Result<()> {
    let mut ov = Overlapped::new()?;
    let request = GcomInjectErrors {
        error_mask,
        fire_event_mask,
    };
    let size = mem::size_of::<GcomInjectErrors>();

    // SAFETY: #[repr(C)] plain-old-data.
    let input = unsafe { std::slice::from_raw_parts(&request as *const _ as *const u8, size) };

    device.ioctl_overlapped(&mut ov, IOCTL_GCOM_INJECT_RX_ERRORS, input, &mut [])?;
    Ok(())
}

/// Cap the bytes queued for the COM side. 0 disables the cap.
pub(crate) fn set_drop_policy(device: &Device, max_rx_queued: u32) -> Result<()> {
    let mut ov = Overlapped::new()?;
    let request = GcomSetDropPolicy { max_rx_queued };
    let size = mem::size_of::<GcomSetDropPolicy>();

    // SAFETY: #[repr(C)] plain-old-data.
    let input = unsafe { std::slice::from_raw_parts(&request as *const _ as *const u8, size) };

    device.ioctl_overlapped(&mut ov, IOCTL_GCOM_SET_DROP_POLICY, input, &mut [])?;
    Ok(())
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
