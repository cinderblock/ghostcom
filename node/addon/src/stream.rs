//! Native stream implementation — bridges the platform `Backend`'s
//! blocking read/write primitives to Node.js readable/writable stream
//! callbacks via `ThreadsafeFunction`.
//!
//! ## Architecture
//!
//! ```text
//!  JS thread                  Read thread
//!  ────────                  ────────────
//!  stream._read() ──────►   resume event
//!                           Backend::read_blocking (blocks)
//!  push(chunk) ◄──────────  ThreadsafeFunction callback
//!  (backpressure) ────────► pause (atomic flag)
//!
//!  stream._write(chunk) ──► Backend::write_blocking (on worker thread)
//!  callback(err) ◄────────  completion
//! ```

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;

use crate::platform::{Backend, IoOutcome, PortBackend};
use crate::port::BackendHandle;

/// Read buffer size — matches the driver's ring buffer default.
const READ_BUF_SIZE: usize = 64 * 1024;

type StopSignal = <Backend as PortBackend>::StopSignal;
type IoContext = <Backend as PortBackend>::IoContext;

/// Threadsafe function delivering read chunks to JavaScript.
///
/// `CalleeHandled = false` (napi 2's `ErrorStrategy::Fatal`): the JS callback
/// receives `(buffer)` directly, with no leading error argument. A
/// callee-handled function would call `(null, buffer)`, and chunk=null would
/// call push(null), which signals EOF and permanently closes the readable
/// stream.
type DataTsfn = ThreadsafeFunction<Buffer, (), Buffer, Status, false>;

/// Threadsafe function delivering read errors to JavaScript as
/// `(errorString)`. Not callee-handled, for the same reason as [`DataTsfn`].
type ErrorTsfn = ThreadsafeFunction<String, (), String, Status, false>;

/// Threadsafe function for write completion. Callee-handled (napi 2's
/// `ErrorStrategy::CalleeHandled`): the JS callback receives `(null)` on
/// success and `(Error)` on failure, the Node.js stream `_write` convention.
type WriteTsfn = ThreadsafeFunction<(), (), (), Status, true>;

/// Native stream binding exposed to JavaScript.
///
/// The TypeScript `VirtualPortStream` wraps this to implement `Duplex`.
#[napi]
pub struct PortStreamNative {
    handle: BackendHandle,
    /// Shared by the reader and writer threads. Level-triggered, so a
    /// thread that starts a new I/O after shutdown still sees it.
    stop: Arc<StopSignal>,
    paused: Arc<AtomicBool>,
    read_thread: Option<JoinHandle<()>>,
    // Held so shutdown can release them; the read thread holds the other
    // reference to the data tsfn until it exits.
    data_tsfn: Option<Arc<DataTsfn>>,
    // Shared with the read thread so it can report errors.
    error_tsfn: Arc<Mutex<Option<ErrorTsfn>>>,
    /*
     * One long-lived writer thread, started on first write.
     *
     * This used to spawn a fresh OS thread per write() call. A 20 MB
     * transfer in 64 KB chunks is 320 writes, so that was 320 thread
     * creations plus 320 IO-context allocations — the dominant cost on
     * the companion→COM path, which measured ~5.9 MB/s while the
     * opposite direction (a plain WriteFile from the caller, no thread
     * churn) managed 9-29 MB/s.
     *
     * Writes must stay strictly ordered, so this is a single thread and
     * not a pool: two concurrent writers on one port would interleave
     * their bytes in the ring.
     */
    write_tx: Option<Sender<WriteJob>>,
    write_thread: Option<JoinHandle<()>>,
}

/// One queued write: the bytes, and the JS callback to settle when done.
struct WriteJob {
    data: Vec<u8>,
    tsfn: WriteTsfn,
}

impl PortStreamNative {
    /// Create a new native stream for the given companion device handle.
    pub fn new(handle: BackendHandle) -> napi::Result<Self> {
        Ok(Self {
            handle,
            stop: Arc::new(Backend::new_stop_signal()?),
            paused: Arc::new(AtomicBool::new(false)),
            read_thread: None,
            data_tsfn: None,
            error_tsfn: Arc::new(Mutex::new(None)),
            write_tx: None,
            write_thread: None,
        })
    }
}

#[napi]
impl PortStreamNative {
    /// Register the data callback. This starts the read thread.
    ///
    /// Called once from the TypeScript constructor.
    #[napi]
    pub fn on_data(&mut self, callback: Function<'_, Buffer, ()>) -> Result<()> {
        // Not callee-handled: JS callback receives (buffer) directly. See DataTsfn.
        let tsfn: Arc<DataTsfn> = Arc::new(
            callback
                .build_threadsafe_function()
                .callee_handled::<false>()
                .build_callback(|ctx| Ok(ctx.value))?,
        );

        let handle = self.handle;
        let stop = self.stop.clone();
        let paused = self.paused.clone();
        let tsfn_clone = tsfn.clone();
        let error_tsfn = self.error_tsfn.clone();

        let read_thread = thread::Builder::new()
            .name("gcom-reader".into())
            .spawn(move || {
                Self::read_thread_main(handle, tsfn_clone, error_tsfn, &stop, paused);
            })
            .map_err(|e| {
                napi::Error::new(
                    napi::Status::GenericFailure,
                    format!("Failed to spawn read thread: {e}"),
                )
            })?;

        self.read_thread = Some(read_thread);
        self.data_tsfn = Some(tsfn);
        Ok(())
    }

    /// Register the read error callback.
    ///
    /// Must be called before any data arrives (immediately after on_data).
    #[napi]
    pub fn on_read_error(&mut self, callback: Function<'_, String, ()>) -> Result<()> {
        // Not callee-handled: JS callback receives (errorString) directly.
        let tsfn: ErrorTsfn = callback
            .build_threadsafe_function()
            .callee_handled::<false>()
            .build_callback(|ctx| Ok(ctx.value))?;
        *self.error_tsfn.lock().unwrap() = Some(tsfn);
        Ok(())
    }

    /// Write a buffer to the companion device.
    ///
    /// The callback is invoked when the write completes, following Node.js
    /// convention: callback(null) on success, callback(Error) on failure.
    #[napi]
    pub fn write(
        &mut self,
        chunk: Buffer,
        callback: Function<'_, Option<Error>, ()>,
    ) -> Result<()> {
        let data: Vec<u8> = chunk.to_vec();

        // Callee-handled so the JS callback receives (null) on success and
        // (Error) on failure. ctx.value is (), which napi 3 passes as no
        // arguments, so success is exactly (null).
        let tsfn: WriteTsfn = callback
            .build_threadsafe_function()
            .callee_handled::<true>()
            .build_callback(|_ctx| Ok(()))?;

        if self.write_tx.is_none() {
            let handle = self.handle;
            let stop = self.stop.clone();
            let (tx, rx) = channel::<WriteJob>();

            let thread = thread::Builder::new()
                .name("gcom-writer".into())
                .spawn(move || Self::write_thread_main(handle, &stop, rx))
                .map_err(|e| {
                    napi::Error::new(
                        napi::Status::GenericFailure,
                        format!("Failed to spawn write thread: {e}"),
                    )
                })?;

            self.write_tx = Some(tx);
            self.write_thread = Some(thread);
        }

        self.write_tx
            .as_ref()
            .unwrap()
            .send(WriteJob { data, tsfn })
            .map_err(|_| {
                napi::Error::new(
                    napi::Status::GenericFailure,
                    "write after stream shutdown".to_string(),
                )
            })?;

        Ok(())
    }

    /// Pause reading (backpressure from the JS side).
    #[napi]
    pub fn pause_reading(&self) {
        self.paused.store(true, Ordering::Release);
    }

    /// Resume reading after a pause.
    #[napi]
    pub fn resume_reading(&self) {
        self.paused.store(false, Ordering::Release);
    }

    /// Shut down the stream: stop the reader and writer, join them, and
    /// release the JS callbacks.
    #[napi]
    pub fn shutdown(&mut self) {
        // Each thread cancels its own pending I/O when it sees this, and
        // any I/O it starts afterwards returns at once.
        Backend::request_stop(&self.stop);

        if let Some(thread) = self.read_thread.take() {
            let _ = thread.join();
        }

        // Dropping the sender ends the writer's recv() loop once the queue
        // is drained. Jobs still queued fail fast against the stop signal
        // and settle their callbacks with an error.
        self.write_tx.take();
        if let Some(thread) = self.write_thread.take() {
            let _ = thread.join();
        }

        // Both threads are joined, so these are the last references.
        // Dropping a threadsafe function releases it, which lets the
        // process exit.
        self.data_tsfn.take();
        self.error_tsfn.lock().unwrap().take();
    }

    /// The read thread's main loop.
    fn read_thread_main(
        handle: BackendHandle,
        tsfn: Arc<DataTsfn>,
        error_tsfn: Arc<Mutex<Option<ErrorTsfn>>>,
        stop: &StopSignal,
        paused: Arc<AtomicBool>,
    ) {
        let mut ctx = match Backend::new_io_context() {
            Ok(c) => c,
            Err(e) => {
                eprintln!("ghostcom: read thread failed to create I/O context: {e}");
                return;
            }
        };

        let mut buffer = vec![0u8; READ_BUF_SIZE];

        while !Backend::is_stop_requested(stop) {
            // If paused (backpressure), spin-wait with a brief sleep.
            while paused.load(Ordering::Acquire) {
                if Backend::is_stop_requested(stop) {
                    return;
                }
                thread::sleep(std::time::Duration::from_millis(1));
            }

            match Backend::read_blocking(handle, &mut ctx, stop, &mut buffer) {
                Ok(IoOutcome::Completed(n)) if n > 0 => {
                    let chunk = Buffer::from(&buffer[..n]);
                    // Not callee-handled: call takes the value directly.
                    tsfn.call(chunk, ThreadsafeFunctionCallMode::NonBlocking);
                }
                Ok(IoOutcome::Completed(_)) => {
                    // Zero-byte read — no data yet, loop around.
                }
                // Stopped (the loop condition exits) or cancelled by
                // someone else (read again).
                Ok(IoOutcome::Cancelled) => {}
                Err(e) => {
                    if Backend::is_stop_requested(stop) {
                        break;
                    }
                    let msg = format!("ghostcom read error: {e}");
                    eprintln!("{msg}");
                    if let Ok(guard) = error_tsfn.lock() {
                        if let Some(ref etsfn) = *guard {
                            etsfn.call(msg, ThreadsafeFunctionCallMode::NonBlocking);
                        }
                    }
                    break;
                }
            }
        }
    }

    /// The write thread's main loop: perform queued writes in order and
    /// settle each one's callback.
    fn write_thread_main(
        handle: BackendHandle,
        stop: &StopSignal,
        rx: std::sync::mpsc::Receiver<WriteJob>,
    ) {
        // One I/O context for the thread's lifetime, not one per write.
        let mut ctx = Backend::new_io_context();
        while let Ok(job) = rx.recv() {
            let result = match ctx.as_mut() {
                Ok(ctx) => Self::do_write(handle, ctx, stop, &job.data),
                Err(e) => Err(napi::Error::new(
                    napi::Status::GenericFailure,
                    format!("write thread has no I/O context: {e}"),
                )),
            };
            job.tsfn
                .call(result, ThreadsafeFunctionCallMode::NonBlocking);
        }
    }

    /// Perform a write of ALL bytes in `data`.
    ///
    /// The driver's ring buffer has finite capacity. A single write may
    /// accept fewer bytes than requested when the ring is nearly full.
    /// This function retries until every byte is written, an error
    /// occurs, or the stream is shut down.
    fn do_write(
        handle: BackendHandle,
        ctx: &mut IoContext,
        stop: &StopSignal,
        data: &[u8],
    ) -> napi::Result<()> {
        let mut offset = 0usize;

        while offset < data.len() && !Backend::is_stop_requested(stop) {
            match Backend::write_blocking(handle, ctx, stop, &data[offset..])? {
                IoOutcome::Completed(0) => {
                    // Kernel accepted 0 bytes — ring full and no progress.
                    // Yield briefly and retry rather than spinning hard.
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
                IoOutcome::Completed(written) => offset += written,
                // Stopped (the loop condition exits) or cancelled by
                // someone else (write the rest again).
                IoOutcome::Cancelled => {}
            }
        }

        if offset < data.len() {
            return Err(napi::Error::new(
                napi::Status::GenericFailure,
                format!(
                    "write interrupted by stream shutdown after {offset} of {} bytes",
                    data.len()
                ),
            ));
        }
        Ok(())
    }
}

impl Drop for PortStreamNative {
    fn drop(&mut self) {
        self.shutdown();
    }
}
