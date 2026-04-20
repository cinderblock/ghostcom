//! macOS backend — **not yet implemented**.
//!
//! See `plans/linux-macos-implementation.md` for the design.
//!
//! The plan is a PTY-based userspace implementation with a launch
//! daemon providing `/dev/cu.GhostCOM<N>` symlinks for discoverability
//! by serial-port-aware applications. A kext is explicitly **not** on
//! the roadmap due to Apple's deprecation of kernel extensions.

compile_error!(
    "The macOS backend for ghostcom-addon is not yet implemented. \
     See plans/linux-macos-implementation.md for the design and \
     scope of work. To experiment, `impl PortBackend for MacosBackend` \
     in this module and remove this compile_error."
);

/// Zero-sized marker type that will carry the `PortBackend` impl once
/// the macOS backend is implemented. Exported here so shared code can
/// reference `platform::Backend` by type.
pub struct MacosBackend;
