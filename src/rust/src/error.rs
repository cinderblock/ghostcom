//! Error type for the GhostCOM crate.

use std::fmt;

/// Errors produced while talking to the GhostCOM driver.
///
/// Deliberately hand-rolled rather than derived with `thiserror`: this
/// crate has no dependencies yet, and one enum does not justify adding
/// the first one. Swap in `thiserror` when the variant count grows.
#[derive(Debug)]
#[non_exhaustive]
pub enum Error {
    /// The driver is not installed, or the control device could not be
    /// opened.
    DriverUnavailable,

    /// The driver speaks a protocol major version this crate does not
    /// understand.
    ProtocolMismatch {
        /// Major version the driver reported.
        driver: u16,
        /// Major version this crate was built against.
        expected: u16,
    },

    /// An underlying OS call failed.
    Io(std::io::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::DriverUnavailable => {
                write!(f, "GhostCOM driver is not installed or not reachable")
            }
            Self::ProtocolMismatch { driver, expected } => write!(
                f,
                "GhostCOM protocol mismatch: driver speaks v{driver}, this crate expects v{expected}"
            ),
            Self::Io(e) => write!(f, "GhostCOM I/O error: {e}"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(e) => Some(e),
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
