//! Platform backend abstraction.
//!
//! The `PortBackend` trait defines the contract between the platform-neutral
//! napi layer (`control.rs`, `port.rs`, `signals.rs`, `stream.rs`) and the
//! OS-specific driver interaction layer.
//!
//! Exactly one platform implementation is selected at compile time via
//! `cfg(target_os = ...)` and exposed as the type alias `Backend`. Shared
//! code then calls `Backend::create_port(...)` etc. — these are associated
//! functions on a zero-sized marker type, so there is **no runtime dispatch
//! overhead** vs. inlining the platform code directly.
//!
//! ## Why a trait if we only have one impl compiled at a time?
//!
//! 1. **Documentation.** The trait is the single source of truth for what
//!    each new platform must provide. Adding Linux/macOS means "impl
//!    `PortBackend` for `LinuxBackend`" — the compiler tells you what's
//!    missing.
//! 2. **Boundary enforcement.** Shared code cannot reach into
//!    platform-specific details (HANDLE, file descriptors) because the
//!    `Handle` type is opaque. This keeps `#[cfg]` gates out of the shared
//!    napi files.
//! 3. **Testability.** A `MockBackend` could be swapped in for offline
//!    testing of the stream/signal threading logic without a real driver.
//!
//! See `plans/linux-macos-implementation.md` for the design of the
//! non-Windows backends.

use crate::wire::*;

// ── Platform selection ───────────────────────────────────────────

#[cfg(target_os = "windows")]
pub mod windows;
#[cfg(target_os = "windows")]
pub use windows::WindowsBackend as Backend;

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "linux")]
pub use linux::LinuxBackend as Backend;

#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(target_os = "macos")]
pub use macos::MacosBackend as Backend;

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
compile_error!(
    "ghostcom-addon: no backend implementation for this target OS. \
     Supported: windows (full), linux (planned), macos (planned). \
     See plans/linux-macos-implementation.md."
);

// ── Trait ────────────────────────────────────────────────────────

/// Outcome of a blocking read or signal-wait call.
///
/// Platforms report cancellation (via `cancel_pending_io`) as a distinct
/// variant so callers can distinguish "no data, try again" from "we were
/// asked to shut down".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IoOutcome<T> {
    /// Operation completed with a payload (bytes transferred, signal state, ...).
    Completed(T),
    /// Operation was cancelled, typically via `cancel_pending_io`.
    /// The caller should check its shutdown flag and loop or exit.
    Cancelled,
}

/// Contract that every platform backend must fulfil.
///
/// All methods are associated functions on a zero-sized marker type. The
/// `Handle` associated type is opaque to shared code: it can be any
/// `Send + Sync + Copy` value the platform needs to identify an open
/// device (a Windows `HANDLE`, a Unix `RawFd`, a struct containing multiple
/// fds, etc.).
///
/// ## Handle lifetime contract
///
/// - `open_control` and `open_companion` return an owned handle. The caller
///   is responsible for calling `close` exactly once when done.
/// - Handles are `Copy`, so they can be shared across threads freely — but
///   the *resource* they refer to is still owned. Only close from one place.
/// - `cancel_pending_io` is safe to call from any thread with the handle.
///
/// ## Blocking / cancellation contract
///
/// The three blocking operations (`read_blocking`, `write_blocking`,
/// `wait_signal_change_blocking`) hold the calling thread until they either
/// complete or are cancelled via `cancel_pending_io(handle)` from another
/// thread. Cancellation returns `Ok(IoOutcome::Cancelled)` rather than an
/// error — cancellation is a normal shutdown path, not a failure.
pub trait PortBackend {
    /// Opaque platform handle. Must be cheap to copy so worker threads can
    /// each hold their own.
    type Handle: Send + Sync + Copy + 'static;

    /// Per-thread I/O context (for reusable kernel objects like a Windows
    /// `OVERLAPPED` event, or a Linux wakeup-pipe fd). Threads create one
    /// on startup and reuse it across many calls.
    ///
    /// Unit-struct is valid if the platform has no per-call state.
    type IoContext: Send;

    // ── Device lifecycle ─────────────────────────────────────────

    /// Open the driver's control device.
    ///
    /// Used for `create_port`, `destroy_port`, `list_ports`, `get_version`.
    fn open_control() -> napi::Result<Self::Handle>;

    /// Open a per-port companion device.
    ///
    /// The companion index is the value returned in
    /// `GcomCreatePortResponse::companion_index`.
    fn open_companion(companion_index: u32) -> napi::Result<Self::Handle>;

    /// Close a device handle. Best-effort; errors are swallowed.
    fn close(handle: Self::Handle);

    /// Is this handle still open / usable?
    fn is_valid(handle: Self::Handle) -> bool;

    /// Request cancellation of any pending blocking I/O on this handle.
    ///
    /// Used from shutdown paths to wake up threads blocked in
    /// `read_blocking` or `wait_signal_change_blocking`. Best-effort;
    /// errors are swallowed. Safe to call from any thread.
    fn cancel_pending_io(handle: Self::Handle);

    // ── Availability / version probe ─────────────────────────────

    /// Cheap check whether the driver is installed and responding.
    ///
    /// Default impl opens and immediately closes the control device.
    /// Platforms may override for a lighter probe.
    fn is_available() -> bool {
        match Self::open_control() {
            Ok(h) => {
                Self::close(h);
                true
            }
            Err(_) => false,
        }
    }

    // ── Control-device operations (synchronous) ──────────────────

    /// Allocate a new virtual COM port pair in the driver.
    fn create_port(
        control: Self::Handle,
        port_number: u32,
    ) -> napi::Result<GcomCreatePortResponse>;

    /// Tear down an existing port pair.
    fn destroy_port(control: Self::Handle, companion_index: u32) -> napi::Result<()>;

    /// Enumerate all currently-allocated port pairs.
    fn list_ports(control: Self::Handle) -> napi::Result<Vec<GcomPortInfo>>;

    /// Query the driver's reported version + protocol version.
    fn get_version(control: Self::Handle) -> napi::Result<GcomVersionInfo>;

    // ── Companion-device operations (synchronous) ────────────────

    /// Snapshot the current signal state on the COM side.
    fn get_signals(companion: Self::Handle) -> napi::Result<GcomSignalState>;

    /// Assert companion-side output lines (DTR, RTS). Through null-modem
    /// crossover these appear on the COM side as DSR+DCD / CTS.
    fn set_signals(companion: Self::Handle, dtr: bool, rts: bool) -> napi::Result<()>;

    // ── Error injection (testing) ────────────────────────────────

    /// Latch RX error bits for the COM-side app to observe on its next
    /// `ClearCommError` / `IOCTL_SERIAL_GET_COMMSTATUS`, and optionally
    /// fire `SERIAL_EV_*` events via `WaitCommEvent`.
    ///
    /// `error_mask` uses the `SERIAL_ERROR_*` constants from [`crate::wire`].
    /// `fire_event_mask` uses the `SERIAL_EV_*` constants. Pass 0 for
    /// `fire_event_mask` to only latch the error bits without waking any
    /// `WaitCommEvent` waiter.
    fn inject_rx_errors(
        companion: Self::Handle,
        error_mask: u32,
        fire_event_mask: u32,
    ) -> napi::Result<()>;

    /// Cap the bytes the companion→COM ring may hold. Writes past this
    /// cap are dropped silently from the writer's side but latch
    /// `SERIAL_ERROR_QUEUEOVERRUN` + fire `SERIAL_EV_ERR` for the reader.
    /// 0 disables the cap (default — blocking backpressure).
    fn set_drop_policy(companion: Self::Handle, max_rx_queued: u32) -> napi::Result<()>;

    // ── Per-thread I/O contexts ──────────────────────────────────

    /// Create a per-thread I/O context for the blocking operations.
    /// Called once per worker thread at startup.
    fn new_io_context() -> napi::Result<Self::IoContext>;

    // ── Companion-device operations (blocking, cancellable) ──────

    /// Block until the COM side changes any signal, or `cancel_pending_io`
    /// is invoked on the handle.
    fn wait_signal_change_blocking(
        companion: Self::Handle,
        ctx: &mut Self::IoContext,
    ) -> napi::Result<IoOutcome<GcomSignalState>>;

    /// Block until data is available, reading into `buf`. Returns the
    /// number of bytes read.
    fn read_blocking(
        companion: Self::Handle,
        ctx: &mut Self::IoContext,
        buf: &mut [u8],
    ) -> napi::Result<IoOutcome<usize>>;

    /// Write some or all of `data`. May write fewer bytes than requested
    /// when the kernel buffer is nearly full — callers must loop until
    /// all bytes are written.
    ///
    /// Unlike reads, writes are not expected to be cancellable in the
    /// middle; partial writes still return `Completed(n)`.
    fn write_blocking(
        companion: Self::Handle,
        ctx: &mut Self::IoContext,
        data: &[u8],
    ) -> napi::Result<usize>;
}

/// Stop a worker thread that may be blocked in a cancellable wait,
/// re-issuing the cancel until the thread actually exits.
///
/// ## The race this exists to close
///
/// Every worker here has the shape:
///
/// ```ignore
/// loop {
///     if shutdown.load(Acquire) { break; }   // (A)
///     Backend::read_blocking(...)            // (B)
/// }
/// ```
///
/// and teardown used to be:
///
/// ```ignore
/// shutdown.store(true, Release);
/// Backend::cancel_pending_io(handle);        // one shot
/// thread.join();                             // forever
/// ```
///
/// `CancelIoEx` only cancels I/O that is *already pending*. If the worker
/// evaluates (A) as false and is then preempted, the cancel lands with
/// nothing pending and does nothing; the worker resumes, issues (B), and
/// that operation pends with no one left to cancel it. If the peer never
/// writes — the normal case at teardown — the wait is infinite and
/// `join()` blocks the JS thread forever. The event loop is gone at that
/// point, so no test timeout, no reporter flush, no process exit: the
/// whole run wedges at 0% CPU.
///
/// Measured on a virtual COM port: ~1 run in 7 of `compat.test.ts`, in
/// the `afterEach` following the test that deliberately leaves a pending
/// overlapped read. Adding tracing to the teardown made it disappear,
/// which is the signature of exactly this kind of narrow window.
///
/// ## Why retrying is sufficient
///
/// The worker re-checks the flag before *every* operation, so once the
/// flag is set it can issue at most one more I/O. Re-issuing the cancel
/// until the thread is observed finished is therefore guaranteed to
/// catch that last operation, whenever it lands.
///
/// The bound is a diagnostic, not a correctness device: exceeding it
/// means the I/O was not cancellable at all, which is a different bug.
/// We fall through to `join()` so the failure stays visible rather than
/// being silently converted into a leaked thread.
pub fn cancel_and_join<T>(
    handle: <Backend as PortBackend>::Handle,
    thread: std::thread::JoinHandle<T>,
    what: &str,
) {
    const POLL: std::time::Duration = std::time::Duration::from_millis(2);
    const LIMIT: std::time::Duration = std::time::Duration::from_secs(10);

    let start = std::time::Instant::now();
    while !thread.is_finished() {
        Backend::cancel_pending_io(handle);
        if start.elapsed() > LIMIT {
            eprintln!(
                "ghostcom: {what} did not exit within {:?} of repeated cancellation; \
                 joining anyway (its I/O may not be cancellable)",
                LIMIT
            );
            break;
        }
        std::thread::sleep(POLL);
    }
    let _ = thread.join();
}
