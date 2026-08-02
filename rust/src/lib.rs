//! # GhostCOM
//!
//! Virtual COM port creation for Windows, backed by the GhostCOM KMDF
//! kernel driver.
//!
//! ## Status
//!
//! This crate is a **skeleton**. It currently publishes only the
//! protocol surface — the `#[repr(C)]` request/response payloads in
//! [`wire`] and the `IOCTL_GCOM_*` codes in [`ioctl`] — which is enough
//! to drive the device by hand via `DeviceIoControl`.
//!
//! The high-level API (`Port`, `PortStream`, signal watching) is being
//! extracted from the Node binding's napi addon incrementally. Until
//! that lands, the Node package (`ghostcom` on npm) is the complete
//! implementation.
//!
//! ## Relationship to the driver
//!
//! `driver/windows/src/ioctls.h` in the monorepo is the canonical protocol
//! definition. The types here mirror it by hand; any change to one must
//! be mirrored in the other, and an incompatible change must bump
//! [`wire::GCOM_PROTOCOL_VERSION_MAJOR`].
//!
//! ## Driver binaries
//!
//! Published copies of this crate bundle signed driver binaries under
//! `driver/<arch>/`, staged at pack time by
//! `bun run scripts/build.ts stage:driver`. They are absent from a
//! source checkout — build them with `bun run build:driver`.

#![doc(html_root_url = "https://docs.rs/ghostcom")]

/// Guidance shown when the driver is missing.
///
/// The driver is a separate, system-wide component; this crate does not
/// bundle it. Kept as a public constant so the CLI, library errors and
/// any downstream tool all say the same thing.
pub const DRIVER_NOT_INSTALLED_HELP: &str = "GhostCOM driver is not installed.

The driver is a separate, system-wide component - this package does not
bundle it. Install it once, as Administrator:

  1. Download ghostcom-driver-<version>-<arch>.zip from
     https://github.com/cinderblock/ghostcom/releases
  2. Unpack it, then run:
     pnputil /add-driver ghostcom.inf /install

Builds are currently TEST-SIGNED, so the machine also needs:
     bcdedit /set testsigning on      (reboot required)";

pub mod control;
pub mod error;
pub mod port;
pub mod signals;
pub mod sys;

// `ioctl` and `wire` are hand-kept mirrors of the napi addon's
// equivalents (and, through them, of the driver's `ioctls.h`). They
// document their constants in grouped `//` sections rather than with a
// `///` on every item, so `missing_docs` is scoped off here instead of
// editing the copies — keeping them textually close to their source
// makes the eventual convergence a clean diff. New hand-written modules
// in this crate stay covered by the lint.
#[allow(missing_docs)]
pub mod ioctl;
#[allow(missing_docs)]
pub mod wire;

pub use control::{Control, MAX_PORTS};
pub use error::{Error, Result};
pub use port::{Port, PortReader, PortWriter};
pub use signals::{InjectErrors, SignalWatcher};
pub use sys::{BACKEND, SUPPORTED};
