//! Per-port native binding — manages the companion device handle,
//! stream, and signal watcher for a single virtual port.
//!
//! The handle is shared (by copy) between the read thread, the write
//! worker threads, and the signal watcher thread. The platform `Backend`
//! is responsible for ensuring this is safe (on Windows, kernel handles
//! are thread-safe; on Unix, raw fds are).

use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::error;
use crate::platform::{Backend, PortBackend};
use crate::signals::{RawSignalStateJs, SignalWatcher};
use crate::stream::PortStreamNative;

/// Type alias for the platform-specific device handle.
pub type BackendHandle = <Backend as PortBackend>::Handle;

/// Native port handle — wraps the companion device and provides
/// stream/signal interfaces to JavaScript.
#[napi]
pub struct NativePort {
    /// Single handle shared with all worker threads for this port.
    handle: BackendHandle,

    #[allow(dead_code)]
    companion_index: u32,
    signal_watcher: Option<SignalWatcher>,
    closed: bool,
}

/// Open a companion device and return a NativePort.
///
/// Called from JavaScript after `createPort()` allocates the port
/// pair in the driver.
#[napi]
pub fn open_port(companion_index: u32) -> Result<NativePort> {
    let handle =
        Backend::open_companion(companion_index).map_err(|_| error::invalid_companion(companion_index))?;

    Ok(NativePort {
        handle,
        companion_index,
        signal_watcher: None,
        closed: false,
    })
}

#[napi]
impl NativePort {
    /// Create the native stream binding.
    ///
    /// Returns a `PortStreamNative` that the TypeScript `VirtualPortStream`
    /// wraps as a `Duplex`.
    #[napi]
    pub fn create_stream(&mut self) -> Result<PortStreamNative> {
        Ok(PortStreamNative::new(self.handle))
    }

    /// Start signal change notifications.
    ///
    /// The callback is invoked on the JS event loop thread whenever
    /// the COM-side application changes any serial configuration.
    #[napi]
    pub fn on_signal_change(&mut self, callback: JsFunction) -> Result<()> {
        if self.signal_watcher.is_some() {
            return Err(napi::Error::new(
                napi::Status::GenericFailure,
                "Signal watcher already started for this port",
            ));
        }

        // ErrorStrategy::Fatal: JS callback receives (RawSignalState) directly.
        // CalleeHandled would produce (null, RawSignalState) and the signal
        // state would be silently discarded by the TypeScript callback.
        let tsfn: napi::threadsafe_function::ThreadsafeFunction<
            RawSignalStateJs,
            napi::threadsafe_function::ErrorStrategy::Fatal,
        > = callback.create_threadsafe_function(
            0,
            |ctx: napi::threadsafe_function::ThreadSafeCallContext<RawSignalStateJs>| {
                Ok(vec![ctx.value])
            },
        )?;

        self.signal_watcher = Some(SignalWatcher::start(self.handle, tsfn));
        Ok(())
    }

    /// Get the current signal state (synchronous).
    #[napi]
    pub fn get_signals(&self) -> Result<RawSignalStateJs> {
        let state = Backend::get_signals(self.handle)?;
        Ok(RawSignalStateJs::from(&state))
    }

    /// Set companion-side output signals.
    ///
    /// Through null-modem crossover:
    /// - DTR → COM side sees DSR + DCD
    /// - RTS → COM side sees CTS
    #[napi]
    pub fn set_signals(&self, dtr: bool, rts: bool) -> Result<()> {
        Backend::set_signals(self.handle, dtr, rts)
    }

    /// Inject RX errors that the COM-side app will observe on its next
    /// `ClearCommError` / `IOCTL_SERIAL_GET_COMMSTATUS`.
    ///
    /// `error_mask` uses `SERIAL_ERROR_*` bits:
    ///   BREAK = 0x10, FRAMING = 0x08, PARITY = 0x04,
    ///   OVERRUN = 0x02 (UART FIFO), QUEUEOVERRUN = 0x01 (driver queue).
    ///
    /// `fire_event_mask` uses `SERIAL_EV_*` bits to additionally fire
    /// via `WaitCommEvent`; typically `SERIAL_EV_ERR` (0x80) and/or
    /// `SERIAL_EV_BREAK` (0x40). Pass 0 to only latch without waking.
    #[napi]
    pub fn inject_rx_errors(&self, error_mask: u32, fire_event_mask: u32) -> Result<()> {
        Backend::inject_rx_errors(self.handle, error_mask, fire_event_mask)
    }

    /// Cap the bytes the companion→COM ring may hold. Writes past this
    /// cap drop the excess + latch `SERIAL_ERROR_QUEUEOVERRUN` + fire
    /// `SERIAL_EV_ERR`. Pass 0 to disable (default — blocking backpressure).
    #[napi]
    pub fn set_drop_policy(&self, max_rx_queued: u32) -> Result<()> {
        Backend::set_drop_policy(self.handle, max_rx_queued)
    }

    /// Stop signal notifications.
    #[napi]
    pub fn shutdown_signals(&mut self) {
        if let Some(mut watcher) = self.signal_watcher.take() {
            watcher.stop();
        }
    }

    /// Close all handles and release resources.
    #[napi]
    pub fn close(&mut self) {
        // Stop signal watcher first (it uses the handle).
        self.shutdown_signals();

        if !self.closed && Backend::is_valid(self.handle) {
            Backend::close(self.handle);
            self.closed = true;
        }
    }
}

impl Drop for NativePort {
    fn drop(&mut self) {
        self.close();
    }
}
