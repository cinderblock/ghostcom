//! Signal change notification thread.
//!
//! Runs a dedicated OS thread that issues overlapped
//! IOCTL_GCOM_WAIT_SIGNAL_CHANGE requests to the companion device.
//! When the driver completes the request (because a signal changed
//! on the COM side), the thread invokes a ThreadsafeFunction to
//! deliver the signal state snapshot to the JavaScript event loop.

use std::mem;
use std::sync::Arc;
use std::thread::{self, JoinHandle};

use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi::Status;
use napi_derive::napi;

use crate::error::SendHandle;
use crate::ioctl::*;
use crate::overlapped::{device_ioctl_overlapped, OverlappedEvent, StopEvent, WaitOutcome};

/// Threadsafe function delivering signal snapshots to JavaScript.
///
/// `CalleeHandled = false` (napi v2's `ErrorStrategy::Fatal`): the JS
/// callback receives `(RawSignalState)` directly, with no leading error
/// argument, and an exception thrown by the callback is fatal (it surfaces
/// as an uncaught exception).
pub type SignalTsfn = ThreadsafeFunction<RawSignalStateJs, (), RawSignalStateJs, Status, false>;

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
    stop: Arc<StopEvent>,
    thread: Option<JoinHandle<()>>,
}

impl SignalWatcher {
    /// Start the signal notification thread.
    ///
    /// `handle` must be a valid, overlapped-capable handle to a
    /// companion device (`\\.\GCOM<N>`).
    ///
    /// `callback` is a ThreadsafeFunction that will be called on the
    /// JS event loop thread whenever a signal changes.
    ///
    /// Not callee-handled: the JS callback receives `(RawSignalState)`
    /// directly instead of the `(null, RawSignalState)` that a callee-handled
    /// function would produce. With callee-handled the TypeScript callback's
    /// first argument would be `null` and the signal state silently discarded.
    pub fn start(handle: SendHandle, callback: SignalTsfn) -> napi::Result<Self> {
        let stop = Arc::new(StopEvent::new()?);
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

    /// Tell the thread to stop and wait for it to exit. The thread cancels
    /// its own pending IOCTL when it sees the stop event.
    pub fn stop(&mut self) {
        self.stop.set();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }

    /// The thread's main loop.
    fn thread_main(handle: SendHandle, callback: SignalTsfn, stop: &StopEvent) {
        let mut overlapped = match OverlappedEvent::new() {
            Ok(o) => o,
            Err(e) => {
                eprintln!("ghostcom: failed to create overlapped event for signal watcher: {e}");
                return;
            }
        };

        while !stop.is_set() {
            let mut signal_state = GcomSignalState::default();

            // Issue the overlapped WAIT_SIGNAL_CHANGE IOCTL.
            let ioctl_result = unsafe {
                device_ioctl_overlapped(
                    handle.raw(),
                    IOCTL_GCOM_WAIT_SIGNAL_CHANGE,
                    std::ptr::null(),
                    0,
                    &mut signal_state as *mut _ as *mut u8,
                    mem::size_of::<GcomSignalState>() as u32,
                    &mut overlapped,
                )
            };

            if let Err(e) = ioctl_result {
                if stop.is_set() {
                    break;
                }
                eprintln!("ghostcom: signal watcher IOCTL failed: {e}");
                thread::sleep(std::time::Duration::from_millis(100));
                continue;
            }

            // Wait for a signal change, or for stop. On stop the IOCTL is
            // cancelled and finished before we return, so `signal_state`
            // (which the driver writes into) can go out of scope safely.
            if let WaitOutcome::Stopped = overlapped.wait_or_stop(handle.raw(), stop) {
                break;
            }

            match overlapped.get_result(handle.raw()) {
                Ok(bytes) => {
                    if bytes as usize >= mem::size_of::<GcomSignalState>() {
                        let js_state = RawSignalStateJs::from(&signal_state);
                        // Not callee-handled: call takes the value directly.
                        callback.call(js_state, ThreadsafeFunctionCallMode::NonBlocking);
                    }
                }
                Err(e) => {
                    if stop.is_set() {
                        break;
                    }
                    eprintln!("ghostcom: signal watcher IOCTL result: {e}");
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
