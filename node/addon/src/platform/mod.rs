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
/// Platforms report a stop (via `request_stop`) or an otherwise cancelled
/// operation as a distinct variant, so callers can tell "no data, try
/// again" from "we were asked to shut down".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IoOutcome<T> {
    /// Operation completed with a payload (bytes transferred, signal state, ...).
    Completed(T),
    /// Operation was cancelled, typically because stop was requested.
    /// By the time this is returned the operation has fully finished, so
    /// any buffer it was writing into is free. The caller should check
    /// `is_stop_requested` and loop or exit.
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
///
/// ## Blocking / stop contract
///
/// The three blocking operations (`read_blocking`, `write_blocking`,
/// `wait_signal_change_blocking`) take a [`PortBackend::StopSignal`] and
/// hold the calling thread until they either complete or the stop signal
/// is set from another thread. A stop returns `Ok(IoOutcome::Cancelled)`
/// rather than an error: stopping is a normal shutdown path, not a failure.
///
/// The stop signal is *level-triggered*: once set it stays set, and a
/// blocking call started after `request_stop` returns `Cancelled` at once.
/// That is what makes shutdown race-free. The earlier design (a flag plus
/// a one-shot `CancelIoEx`) lost the race whenever the worker issued its
/// next I/O just after the cancel: that I/O pended forever and the join
/// wedged the JS thread (see ATTEMPTS.md, 2026-08 and 2026-12-08).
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

    /// Level-triggered stop request shared between a worker thread and
    /// whoever stops it (a Windows manual-reset event, a Unix eventfd or
    /// self-pipe). One per worker group; wrap it in an `Arc` to share.
    type StopSignal: Send + Sync;

    // ── Device lifecycle ─────────────────────────────────────────

    /// Open the driver's control device.
    ///
    /// Used for `create_port`, `destroy_port`, `list_ports`, `get_version`.
    fn open_control() -> napi::Result<Self::Handle>;

    /// Open the control device for queries only (`list_ports`,
    /// `get_version`). Where the control device is access-controlled,
    /// this works for callers that may not create or destroy ports.
    fn open_control_read() -> napi::Result<Self::Handle> {
        Self::open_control()
    }

    /// Open a per-port companion device.
    ///
    /// The companion index is the value returned in
    /// `GcomCreatePortResponse::companion_index`.
    fn open_companion(companion_index: u32) -> napi::Result<Self::Handle>;

    /// Close a device handle. Best-effort; errors are swallowed.
    fn close(handle: Self::Handle);

    /// Is this handle still open / usable?
    fn is_valid(handle: Self::Handle) -> bool;

    // ── Stopping worker threads ──────────────────────────────────

    /// Create a stop signal, initially not set.
    fn new_stop_signal() -> napi::Result<Self::StopSignal>;

    /// Set the stop signal. Every blocking call waiting on it, now or
    /// later, returns `IoOutcome::Cancelled`. Safe from any thread.
    fn request_stop(stop: &Self::StopSignal);

    /// Has `request_stop` been called?
    fn is_stop_requested(stop: &Self::StopSignal) -> bool;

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

    /// Allocate a new virtual COM port pair in the driver. `flags` are
    /// `GCOM_CREATE_FLAG_*` from [`crate::wire`].
    fn create_port(control: Self::Handle, port_number: u32, flags: u32)
        -> napi::Result<GcomCreatePortResponse>;

    /// Tear down an existing port pair.
    fn destroy_port(control: Self::Handle, companion_index: u32) -> napi::Result<()>;

    /// After a port is destroyed, remove whatever OS device record it
    /// leaves behind (on Windows, the non-present PnP devnode and its COM
    /// Name Arbiter claim). Default: nothing to remove.
    fn remove_port_device(_port_number: u32) -> napi::Result<()> {
        Ok(())
    }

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

    // ── Companion-device operations (blocking, stoppable) ────────

    /// Block until the COM side changes any signal, or `stop` is set.
    fn wait_signal_change_blocking(
        companion: Self::Handle,
        ctx: &mut Self::IoContext,
        stop: &Self::StopSignal,
    ) -> napi::Result<IoOutcome<GcomSignalState>>;

    /// Block until data is available, reading into `buf`, or `stop` is
    /// set. Returns the number of bytes read.
    fn read_blocking(
        companion: Self::Handle,
        ctx: &mut Self::IoContext,
        stop: &Self::StopSignal,
        buf: &mut [u8],
    ) -> napi::Result<IoOutcome<usize>>;

    /// Write some or all of `data`, or give up when `stop` is set. May
    /// write fewer bytes than requested when the kernel buffer is nearly
    /// full: callers must loop until all bytes are written.
    fn write_blocking(
        companion: Self::Handle,
        ctx: &mut Self::IoContext,
        stop: &Self::StopSignal,
        data: &[u8],
    ) -> napi::Result<IoOutcome<usize>>;
}
