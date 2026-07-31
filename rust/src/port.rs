//! A virtual port's companion device (`\\.\GCOM<N>`).
//!
//! The companion is the end *you* hold. Bytes written here surface at
//! `\\.\COM<N>` for whatever external application has it open, and
//! bytes that application writes arrive here.
//!
//! Reading and writing happen on separate halves so a program can pump
//! both directions at once:
//!
//! ```no_run
//! # fn main() -> Result<(), ghostcom::Error> {
//! let port = ghostcom::Port::open(10, 10)?;
//! let mut reader = port.reader()?;
//! let mut writer = port.writer()?;
//!
//! let mut buf = [0u8; 4096];
//! let n = reader.read(&mut buf)?;
//! writer.write_all(&buf[..n])?;   // echo it back
//! # Ok(())
//! # }
//! ```

use std::sync::Arc;

use crate::error::Result;
use crate::signals::InjectErrors;
use crate::sys::{Device, Overlapped};

/// An open companion device for one virtual port.
///
/// Cloning the halves is deliberately not offered: each half owns the
/// per-operation context that makes concurrent I/O on the shared handle
/// safe, so they must not be duplicated casually.
#[derive(Debug)]
pub struct Port {
    device: Arc<Device>,
    port_number: u32,
    companion_index: u32,
}

impl Port {
    /// Open the companion device for `companion_index`.
    ///
    /// `port_number` is carried purely so callers can report it; the
    /// driver identifies the device by companion index. Pass 0 if you
    /// do not know it.
    pub fn open(companion_index: u32, port_number: u32) -> Result<Self> {
        Ok(Self {
            device: Arc::new(Device::open_companion(companion_index)?),
            port_number,
            companion_index,
        })
    }

    /// The COM number this port is published as, if known.
    pub fn port_number(&self) -> u32 {
        self.port_number
    }

    /// The companion index the driver knows this port by.
    pub fn companion_index(&self) -> u32 {
        self.companion_index
    }

    /// Take the reading half.
    pub fn reader(&self) -> Result<PortReader> {
        Ok(PortReader {
            device: Arc::clone(&self.device),
            ov: Overlapped::new()?,
        })
    }

    /// Take the writing half.
    pub fn writer(&self) -> Result<PortWriter> {
        Ok(PortWriter {
            device: Arc::clone(&self.device),
            ov: Overlapped::new()?,
        })
    }

    /// Read the current serial signal state.
    pub fn signals(&self) -> Result<crate::wire::GcomSignalState> {
        crate::signals::get_signals(&self.device)
    }

    /// Set the companion-side output signals.
    ///
    /// Null-modem crossover applies: DTR set here appears as DSR + DCD
    /// on the COM side, RTS appears as CTS.
    pub fn set_signals(&self, dtr: bool, rts: bool) -> Result<()> {
        crate::signals::set_signals(&self.device, dtr, rts)
    }

    /// Take a watcher that blocks until the COM side changes something.
    pub fn watcher(&self) -> Result<crate::signals::SignalWatcher> {
        Ok(crate::signals::SignalWatcher {
            device: Arc::clone(&self.device),
            ov: Overlapped::new()?,
        })
    }

    /// Latch RX error flags that the COM side will see on its next
    /// `ClearCommError` / `IOCTL_SERIAL_GET_COMMSTATUS`.
    ///
    /// Emulates real UART and driver-queue faults without needing buggy
    /// hardware, so an application's error-handling paths can be
    /// exercised. Flags are latched — OR-ed into a pending set — and
    /// cleared when the COM side reads them, matching hardware LSR
    /// semantics.
    pub fn inject_errors(&self, errors: InjectErrors) -> Result<()> {
        crate::signals::inject_errors(&self.device, errors.error_mask(), errors.event_mask())
    }

    /// Like [`Port::inject_errors`], but takes the raw masks.
    ///
    /// `error_mask` is OR-ed `SERIAL_ERROR_*` bits; `fire_event_mask` is
    /// OR-ed `SERIAL_EV_*` bits to additionally fire via
    /// `WaitCommEvent`. Both live in [`crate::wire`].
    pub fn inject_raw_errors(&self, error_mask: u32, fire_event_mask: u32) -> Result<()> {
        crate::signals::inject_errors(&self.device, error_mask, fire_event_mask)
    }

    /// Cap how many bytes may sit queued for the COM side.
    ///
    /// Writes past the cap are dropped silently from the writer's point
    /// of view, but latch `SERIAL_ERROR_QUEUEOVERRUN` and fire
    /// `SERIAL_EV_ERR` for the reader — emulating a receiver that can't
    /// keep up.
    ///
    /// Pass 0 to disable the cap and restore the default blocking
    /// backpressure.
    pub fn set_drop_policy(&self, max_rx_queued: u32) -> Result<()> {
        crate::signals::set_drop_policy(&self.device, max_rx_queued)
    }

    /// Cancel in-flight I/O on this device.
    ///
    /// A reader blocked in [`PortReader::read`] waits indefinitely for
    /// bytes that may never come. Call this to unblock it during
    /// shutdown, rather than leaving the process hung on a quiet port.
    pub fn cancel_io(&self) {
        self.device.cancel_io();
    }
}

/// The reading half of a [`Port`].
#[derive(Debug)]
pub struct PortReader {
    device: Arc<Device>,
    ov: Overlapped,
}

impl PortReader {
    /// Block until bytes arrive from the COM side, returning how many
    /// landed in `buf`.
    ///
    /// A return of `Ok(0)` means the operation completed with no data —
    /// treat it as end-of-stream. That is also what a cancelled read
    /// reports, so a shutdown path and a genuine EOF look the same
    /// here, which is what callers usually want.
    pub fn read(&mut self, buf: &mut [u8]) -> Result<usize> {
        self.device.read(&mut self.ov, buf)
    }
}

/// The writing half of a [`Port`].
#[derive(Debug)]
pub struct PortWriter {
    device: Arc<Device>,
    ov: Overlapped,
}

impl PortWriter {
    /// Write the whole buffer to the COM side.
    pub fn write_all(&mut self, buf: &[u8]) -> Result<()> {
        self.device.write_all(&mut self.ov, buf)
    }
}
