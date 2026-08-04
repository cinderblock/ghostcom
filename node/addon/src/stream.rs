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
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;

use crate::platform::{Backend, IoOutcome, PortBackend};
use crate::port::BackendHandle;

/// Read buffer size — matches the driver's ring buffer default.
const READ_BUF_SIZE: usize = 64 * 1024;

/// Native stream binding exposed to JavaScript.
///
/// The TypeScript `VirtualPortStream` wraps this to implement `Duplex`.
#[napi]
pub struct PortStreamNative {
    handle: BackendHandle,
    shutdown: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    read_thread: Option<JoinHandle<()>>,
    // Store tsfn references so we can abort them on shutdown.
    // ErrorStrategy::Fatal: JS callback receives (value) directly, no null error prefix.
    data_tsfn: Option<ThreadsafeFunction<Buffer, ErrorStrategy::Fatal>>,
    // Shared with the read thread so it can report errors.
    error_tsfn: Arc<Mutex<Option<ThreadsafeFunction<String, ErrorStrategy::Fatal>>>>,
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

/// A queued write: the bytes, and the callback to settle when done.
struct WriteJob {
    data: Vec<u8>,
    tsfn: ThreadsafeFunction<(), ErrorStrategy::CalleeHandled>,
}

impl PortStreamNative {
    /// Create a new native stream for the given companion device handle.
    pub fn new(handle: BackendHandle) -> Self {
        Self {
            handle,
            shutdown: Arc::new(AtomicBool::new(false)),
            paused: Arc::new(AtomicBool::new(false)),
            read_thread: None,
            data_tsfn: None,
            error_tsfn: Arc::new(Mutex::new(None)),
            write_tx: None,
            write_thread: None,
        }
    }
}

#[napi]
impl PortStreamNative {
    /// Register the data callback. This starts the read thread.
    ///
    /// Called once from the TypeScript constructor.
    #[napi]
    pub fn on_data(&mut self, callback: JsFunction) -> Result<()> {
        // ErrorStrategy::Fatal: JS callback receives (buffer) directly.
        // With CalleeHandled it would receive (null, buffer) and chunk=null would
        // call push(null) which signals EOF and permanently closes the readable stream.
        let tsfn: ThreadsafeFunction<Buffer, ErrorStrategy::Fatal> =
            callback.create_threadsafe_function(0, |ctx| Ok(vec![ctx.value]))?;

        let handle = self.handle;
        let shutdown = self.shutdown.clone();
        let paused = self.paused.clone();
        let tsfn_clone = tsfn.clone();
        let error_tsfn = self.error_tsfn.clone();

        let read_thread = thread::Builder::new()
            .name("gcom-reader".into())
            .spawn(move || {
                Self::read_thread_main(handle, tsfn_clone, error_tsfn, shutdown, paused);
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
    pub fn on_read_error(&mut self, callback: JsFunction) -> Result<()> {
        // ErrorStrategy::Fatal: JS callback receives (errorString) directly.
        let tsfn: ThreadsafeFunction<String, ErrorStrategy::Fatal> =
            callback.create_threadsafe_function(0, |ctx| Ok(vec![ctx.value]))?;
        *self.error_tsfn.lock().unwrap() = Some(tsfn);
        Ok(())
    }

    /// Write a buffer to the companion device.
    ///
    /// The callback is invoked when the write completes, following Node.js
    /// convention: callback(null) on success, callback(Error) on failure.
    #[napi]
    pub fn write(&mut self, chunk: Buffer, callback: JsFunction) -> Result<()> {
        let data: Vec<u8> = chunk.to_vec();

        // Use CalleeHandled so the JS callback receives (null) on success
        // and (Error) on failure — exactly the Node.js stream _write convention.
        // ctx.value is (), which converts to JS `undefined`; the write callback
        // ignores the second arg, so (null, undefined) == (null) in practice.
        let tsfn: ThreadsafeFunction<(), ErrorStrategy::CalleeHandled> =
            callback.create_threadsafe_function(
                0,
                |ctx: napi::threadsafe_function::ThreadSafeCallContext<()>| Ok(vec![ctx.value]),
            )?;

        // Start the writer thread on first use. It owns a single IO
        // context for its whole lifetime, so per-write cost is just a
        // channel send.
        if self.write_tx.is_none() {
            let handle = self.handle;
            let (tx, rx) = channel::<WriteJob>();

            let thread = thread::Builder::new()
                .name("gcom-writer".into())
                .spawn(move || {
                    // Blocks until the Sender is dropped in shutdown().
                    while let Ok(job) = rx.recv() {
                        let result = Self::do_write(handle, &job.data);
                        match result {
                            Ok(()) => {
                                job.tsfn.call(Ok(()), ThreadsafeFunctionCallMode::NonBlocking);
                            }
                            Err(e) => {
                                job.tsfn.call(
                                    Err(napi::Error::new(
                                        napi::Status::GenericFailure,
                                        e.to_string(),
                                    )),
                                    ThreadsafeFunctionCallMode::NonBlocking,
                                );
                            }
                        }
                    }
                })
                .map_err(|e| {
                    napi::Error::new(
                        napi::Status::GenericFailure,
                        format!("Failed to spawn write thread: {e}"),
                    )
                })?;

            self.write_tx = Some(tx);
            self.write_thread = Some(thread);
        }

        // Unwrap is safe: the branch above guarantees Some.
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

    /// Shut down the stream: cancel pending I/O, join threads.
    #[napi]
    pub fn shutdown(&mut self) {
        self.shutdown.store(true, Ordering::Release);

        /* Cancel REPEATEDLY until the reader exits, not once.
         *
         * A single cancel here can land in the window between the
         * reader's shutdown check and the read it then issues, cancel
         * nothing, and leave that read pending forever with no one to
         * cancel it — which deadlocks the join below on the JS thread
         * and wedges the entire process. See cancel_and_join. */
        if let Some(thread) = self.read_thread.take() {
            crate::platform::cancel_and_join(self.handle, thread, "stream read thread");
        }

        /* Dropping the sender ends the writer thread's recv() loop.
         * Join before aborting tsfns so any in-flight write settles its
         * callback first.
         *
         * The writer has the same exposure: recv() drains jobs already
         * queued, so a write can be issued after the cancel above. */
        self.write_tx.take();
        if let Some(thread) = self.write_thread.take() {
            crate::platform::cancel_and_join(self.handle, thread, "stream write thread");
        }

        // Abort the tsfn references so the process can exit.
        if let Some(tsfn) = self.data_tsfn.take() {
            tsfn.abort().ok();
        }
        if let Some(tsfn) = self.error_tsfn.lock().unwrap().take() {
            tsfn.abort().ok();
        }
    }

    /// The read thread's main loop.
    fn read_thread_main(
        handle: BackendHandle,
        tsfn: ThreadsafeFunction<Buffer, ErrorStrategy::Fatal>,
        error_tsfn: Arc<Mutex<Option<ThreadsafeFunction<String, ErrorStrategy::Fatal>>>>,
        shutdown: Arc<AtomicBool>,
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

        loop {
            if shutdown.load(Ordering::Acquire) {
                break;
            }

            // If paused (backpressure), spin-wait with a brief sleep.
            while paused.load(Ordering::Acquire) {
                if shutdown.load(Ordering::Acquire) {
                    return;
                }
                thread::sleep(std::time::Duration::from_millis(1));
            }

            match Backend::read_blocking(handle, &mut ctx, &mut buffer) {
                Ok(IoOutcome::Completed(n)) if n > 0 => {
                    let chunk = Buffer::from(&buffer[..n]);
                    // ErrorStrategy::Fatal: call takes value directly.
                    tsfn.call(chunk, ThreadsafeFunctionCallMode::NonBlocking);
                }
                Ok(IoOutcome::Completed(_)) => {
                    // Zero-byte read. Treat as no-op and loop.
                }
                Ok(IoOutcome::Cancelled) => {
                    // Shutdown path (or spurious cancel) — re-check flag.
                    if shutdown.load(Ordering::Acquire) {
                        break;
                    }
                }
                Err(e) => {
                    if shutdown.load(Ordering::Acquire) {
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

    /// Perform a write of ALL bytes in `data`.
    ///
    /// The driver's ring buffer has finite capacity. A single write may
    /// accept fewer bytes than requested when the ring is nearly full.
    /// This function retries until every byte is written or an error
    /// occurs, so callers always get a fully-written guarantee.
    fn do_write(handle: BackendHandle, data: &[u8]) -> napi::Result<()> {
        let mut ctx = Backend::new_io_context()?;
        let mut offset = 0usize;

        while offset < data.len() {
            let written = Backend::write_blocking(handle, &mut ctx, &data[offset..])?;

            if written == 0 {
                // Kernel accepted 0 bytes — ring full and no progress.
                // Yield briefly and retry rather than spinning hard.
                std::thread::sleep(std::time::Duration::from_millis(1));
            } else {
                offset += written;
            }
        }

        Ok(())
    }
}

impl Drop for PortStreamNative {
    fn drop(&mut self) {
        self.shutdown();
    }
}
