//! Error type for the GhostCOM crate.

use std::fmt;

/// Errors produced while talking to the GhostCOM driver.
///
/// Deliberately hand-rolled rather than derived with `thiserror`: the
/// crate's only other dependencies are `windows` (platform) and `clap`
/// (CLI feature), and one enum does not justify a third. Swap in
/// `thiserror` if the variant count grows much further.
#[derive(Debug)]
#[non_exhaustive]
pub enum Error {
    /// This build has no GhostCOM backend. The driver is Windows-only
    /// today; see `plans/linux-macos-implementation.md`.
    UnsupportedPlatform,

    /// The GhostCOM driver is not installed on this machine.
    ///
    /// Opening `\\.\GCOMControl` failed with "file not found", which
    /// for a device path means the object simply is not there — the
    /// driver has never been installed, or has been removed.
    ///
    /// This is separated from [`Error::DeviceOpen`] because the raw
    /// message ("The system cannot find the file specified") tells a
    /// user nothing about what to do. See [`Error`]'s Display impl for
    /// the guidance shown instead.
    DriverNotInstalled,

    /// A device could not be opened for some other reason — most often
    /// another process already holds the control device.
    DeviceOpen {
        /// The device path that failed to open.
        path: String,
        /// Underlying OS error.
        source: std::io::Error,
    },

    /// A `DeviceIoControl` call failed.
    Ioctl {
        /// The IOCTL code that failed.
        code: u32,
        /// Underlying OS error.
        source: std::io::Error,
    },

    /// The driver returned less data than the protocol requires.
    ShortResponse {
        /// What was being requested, for the message.
        what: &'static str,
        /// Bytes the driver actually returned.
        got: usize,
        /// Bytes the protocol requires.
        expected: usize,
    },

    /// The driver speaks a protocol major version this crate does not
    /// understand.
    ProtocolMismatch {
        /// Major version the driver reported.
        driver: u16,
        /// Major version this crate was built against.
        expected: u16,
    },

    /// The port was destroyed, but removing the device record Windows
    /// keeps for it (its non-present PnP devnode and COM Name Arbiter
    /// claim) failed. Needs administrator rights.
    DeviceRecord {
        /// The destroyed port's COM number.
        port_number: u32,
        /// The setup call that failed, for the message.
        step: String,
        /// Underlying OS error.
        source: std::io::Error,
    },

    /// An underlying OS call failed.
    Io(std::io::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedPlatform => write!(
                f,
                "GhostCOM is only implemented for Windows; this build has no driver backend"
            ),
            Self::DriverNotInstalled => write!(f, "{}", crate::DRIVER_NOT_INSTALLED_HELP),
            Self::DeviceOpen { path, source } => {
                write!(f, "could not open {path}: {source}")
            }
            Self::Ioctl { code, source } => {
                write!(f, "IOCTL 0x{code:08X} failed: {source}")
            }
            Self::ShortResponse {
                what,
                got,
                expected,
            } => write!(
                f,
                "driver returned a short {what} response: {got} bytes, expected at least {expected}"
            ),
            Self::ProtocolMismatch { driver, expected } => write!(
                f,
                "GhostCOM protocol mismatch: driver speaks v{driver}, this crate expects v{expected}"
            ),
            Self::DeviceRecord {
                port_number,
                step,
                source,
            } => write!(
                f,
                "COM{port_number} was destroyed, but removing its device record failed \
                 ({step}; needs administrator): {source}"
            ),
            Self::Io(e) => write!(f, "GhostCOM I/O error: {e}"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(e)
            | Self::DeviceOpen { source: e, .. }
            | Self::Ioctl { source: e, .. }
            | Self::DeviceRecord { source: e, .. } => Some(e),
            _ => None,
        }
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

/// Convenience alias for results from this crate.
pub type Result<T> = std::result::Result<T, Error>;
