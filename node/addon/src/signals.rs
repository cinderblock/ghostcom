//! Signal change notification thread.
//!
//! Runs a dedicated OS thread that issues blocking "wait for signal
//! change" calls against the companion device. When a change occurs,
//! the thread invokes a `ThreadsafeFunction` to deliver the new
//! `GcomSignalState` snapshot to the JavaScript event loop.
//!
//! Platform specifics (overlapped I/O on Windows, `TIOCMIWAIT` on Linux,
//! etc.) are hidden behind `Backend::wait_signal_change_blocking`.

use std::sync::Arc;
use std::thread::{self, JoinHandle};

use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi::Status;
use napi_derive::napi;

use crate::platform::{Backend, IoOutcome, PortBackend};
use crate::port::BackendHandle;
use crate::wire::GcomSignalState;

/// Threadsafe function delivering signal snapshots to JavaScript.
///
/// `CalleeHandled = false` (napi 2's `ErrorStrategy::Fatal`): the JS
/// callback receives `(RawSignalState)` directly, with no leading error
/// argument. A callee-handled function would call `(null, RawSignalState)`
/// and the TypeScript callback would silently discard the state.
pub type SignalTsfn = ThreadsafeFunction<RawSignalStateJs, (), RawSignalStateJs, Status, false>;

type StopSignal = <Backend as PortBackend>::StopSignal;

/// Raw signal state object passed to JavaScript.
///
/// Field names match what the TypeScript `RawSignalState` interface expects.
#[napi(object)]
pub struct RawSignalStateJs {
    pub sequence_number: u32,
    pub changed_mask: u32,
    pub baud_rate: u32,
    pub data_bits: u32,
    pub stop_bits: u32,
    pub parity: u32,
    pub dtr_state: bool,
    pub rts_state: bool,
    pub break_state: bool,
    pub control_handshake: u32,
    pub flow_replace: u32,
    pub xon_limit: i32,
    pub xoff_limit: i32,
    pub eof_char: u32,
    pub error_char: u32,
    pub break_char: u32,
    pub event_char: u32,
    pub xon_char: u32,
    pub xoff_char: u32,
    pub wait_mask: u32,
}

impl From<&GcomSignalState> for RawSignalStateJs {
    fn from(s: &GcomSignalState) -> Self {
        Self {
            sequence_number: s.sequence_number,
            changed_mask: s.changed_mask,
            baud_rate: s.baud_rate,
            data_bits: s.data_bits as u32,
            stop_bits: s.stop_bits as u32,
            parity: s.parity as u32,
            dtr_state: s.dtr_state != 0,
            rts_state: s.rts_state != 0,
            break_state: s.break_state != 0,
            control_handshake: s.control_handshake,
            flow_replace: s.flow_replace,
            xon_limit: s.xon_limit,
            xoff_limit: s.xoff_limit,
            eof_char: s.eof_char as u32,
            error_char: s.error_char as u32,
            break_char: s.break_char as u32,
            event_char: s.event_char as u32,
            xon_char: s.xon_char as u32,
            xoff_char: s.xoff_char as u32,
            wait_mask: s.wait_mask,
        }
    }
}

/// Managed signal notification thread.
pub struct SignalWatcher {
    stop: Arc<StopSignal>,
    thread: Option<JoinHandle<()>>,
}

impl SignalWatcher {
    /// Start the signal notification thread.
    ///
    /// `handle` must be a valid handle to a companion device opened in
    /// a mode that supports `wait_signal_change_blocking`.
    ///
    /// `callback` is called on the JS event loop thread whenever a signal
    /// changes. See [`SignalTsfn`] for its calling convention.
    pub fn start(handle: BackendHandle, callback: SignalTsfn) -> napi::Result<Self> {
        let stop = Arc::new(Backend::new_stop_signal()?);
        let thread_stop = stop.clone();

        let thread = thread::Builder::new()
            .name("gcom-signal-watcher".into())
            .spawn(move || {
                Self::thread_main(handle, callback, &thread_stop);
            })
            .map_err(|e| {
                napi::Error::new(
                    napi::Status::GenericFailure,
                    format!("Failed to spawn signal watcher thread: {e}"),
                )
            })?;

        Ok(Self {
            stop,
            thread: Some(thread),
        })
    }

    /// Tell the thread to stop and wait for it to exit. The stop signal
    /// stays set, so the thread returns whether it is mid-wait or about to
    /// start one; see the stop contract on `PortBackend`.
    pub fn stop(&mut self) {
        Backend::request_stop(&self.stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }

    /// The thread's main loop.
    fn thread_main(handle: BackendHandle, callback: SignalTsfn, stop: &StopSignal) {
        let mut ctx = match Backend::new_io_context() {
            Ok(c) => c,
            Err(e) => {
                eprintln!("ghostcom: failed to create I/O context for signal watcher: {e}");
                return;
            }
        };

        while !Backend::is_stop_requested(stop) {
            match Backend::wait_signal_change_blocking(handle, &mut ctx, stop) {
                Ok(IoOutcome::Completed(state)) => {
                    let js_state = RawSignalStateJs::from(&state);
                    // Not callee-handled: call takes the value directly.
                    callback.call(js_state, ThreadsafeFunctionCallMode::NonBlocking);
                }
                // Stopped (the loop condition exits) or cancelled by
                // someone else (wait again).
                Ok(IoOutcome::Cancelled) => {}
                Err(e) => {
                    if Backend::is_stop_requested(stop) {
                        break;
                    }
                    eprintln!("ghostcom: signal watcher error: {e}");
                    thread::sleep(std::time::Duration::from_millis(100));
                }
            }
        }
    }
}

impl Drop for SignalWatcher {
    fn drop(&mut self) {
        self.stop();
    }
}
