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
