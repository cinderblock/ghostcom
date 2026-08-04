//! Signal change notification thread.
//!
//! Runs a dedicated OS thread that issues blocking "wait for signal
//! change" calls against the companion device. When a change occurs,
//! the thread invokes a `ThreadsafeFunction` to deliver the new
//! `GcomSignalState` snapshot to the JavaScript event loop.
//!
//! Platform specifics (overlapped I/O on Windows, `TIOCMIWAIT` on Linux,
//! etc.) are hidden behind `Backend::wait_signal_change_blocking`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};

use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;

use crate::platform::{Backend, IoOutcome, PortBackend};
use crate::port::BackendHandle;
use crate::wire::GcomSignalState;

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
    /// Handle copy used solely for cancellation on shutdown.
    handle: BackendHandle,
    shutdown: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl SignalWatcher {
    /// Start the signal notification thread.
    ///
    /// `handle` must be a valid handle to a companion device opened in
    /// a mode that supports `wait_signal_change_blocking`.
    ///
    /// `callback` is a `ThreadsafeFunction` that will be called on the
    /// JS event loop thread whenever a signal changes.
    ///
    /// Using `ErrorStrategy::Fatal`: the JS callback receives
    /// `(RawSignalState)` directly instead of the `(null, RawSignalState)`
    /// that `CalleeHandled` would produce. With `CalleeHandled` the
    /// TypeScript callback's first argument would be `null` and the signal
    /// state silently discarded.
    pub fn start(
        handle: BackendHandle,
        callback: ThreadsafeFunction<RawSignalStateJs, ErrorStrategy::Fatal>,
    ) -> Self {
        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_clone = shutdown.clone();

        let thread = thread::Builder::new()
            .name("gcom-signal-watcher".into())
            .spawn(move || {
                Self::thread_main(handle, callback, shutdown_clone);
            })
            .expect("failed to spawn signal watcher thread");

        Self {
            handle,
            shutdown,
            thread: Some(thread),
        }
    }

    /// Signal the thread to shut down and wait for it to exit.
    pub fn stop(&mut self) {
        self.shutdown.store(true, Ordering::Release);

        /* Cancel any blocked wait_signal_change_blocking so the thread
         * unblocks immediately. Without this the thread would block
         * until the next signal change (possibly never).
         *
         * Cancel REPEATEDLY, not once. A single cancel closes the case
         * where the wait is already pending, which is what ISSUES.md's
         * "Signal watcher thread hangs on shutdown" fixed — but not the
         * race where the cancel lands just before the thread issues its
         * next wait. That wait then pends forever and the join below
         * deadlocks the JS thread. Same shape as the stream reader; see
         * cancel_and_join. */
        if let Some(thread) = self.thread.take() {
            crate::platform::cancel_and_join(self.handle, thread, "signal watcher thread");
        }
    }

    /// The thread's main loop.
    fn thread_main(
        handle: BackendHandle,
        callback: ThreadsafeFunction<RawSignalStateJs, ErrorStrategy::Fatal>,
        shutdown: Arc<AtomicBool>,
    ) {
        let mut ctx = match Backend::new_io_context() {
            Ok(c) => c,
            Err(e) => {
                eprintln!(
                    "ghostcom: failed to create I/O context for signal watcher: {e}"
                );
                return;
            }
        };

        loop {
            if shutdown.load(Ordering::Acquire) {
                break;
            }

            match Backend::wait_signal_change_blocking(handle, &mut ctx) {
                Ok(IoOutcome::Completed(state)) => {
                    let js_state = RawSignalStateJs::from(&state);
                    // ErrorStrategy::Fatal: call takes value directly.
                    callback.call(js_state, ThreadsafeFunctionCallMode::NonBlocking);
                }
                Ok(IoOutcome::Cancelled) => {
                    // Either explicit shutdown or a spurious cancel —
                    // loop and re-check the shutdown flag.
                    if shutdown.load(Ordering::Acquire) {
                        break;
                    }
                }
                Err(e) => {
                    if shutdown.load(Ordering::Acquire) {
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
