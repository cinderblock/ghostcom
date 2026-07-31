//! Linux backend — **not yet implemented**.
//!
//! See `plans/linux-macos-implementation.md` for the design.
//!
//! The plan is a PTY-based userspace implementation (no kernel module
//! required for the first version) with `TIOCMIWAIT` for modem-line
//! change notification, driven by a small control daemon or an
//! in-process registry.

compile_error!(
    "The Linux backend for ghostcom-addon is not yet implemented. \
     See plans/linux-macos-implementation.md for the design and \
     scope of work. To experiment, `impl PortBackend for LinuxBackend` \
     in this module and remove this compile_error."
);

/// Zero-sized marker type that will carry the `PortBackend` impl once
/// the Linux backend is implemented. Exported here so shared code can
/// reference `platform::Backend` by type.
pub struct LinuxBackend;
