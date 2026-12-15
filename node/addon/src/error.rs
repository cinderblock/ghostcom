//! Platform-neutral error helpers for the napi surface.
//!
//! Platform-specific error conversions (e.g. `win_err` for Windows HRESULT)
//! live in each platform module.

use napi::Status;

/// Create a `napi::Error` for when the driver is not available.
pub fn driver_not_found() -> napi::Error {
    napi::Error::new(
        Status::GenericFailure,
        "The GhostCOM virtual COM port driver is not installed. \
         Install it with `bun run install:driver` (requires administrator).",
    )
}

/// Create a `napi::Error` for a caller that may query the driver but not
/// create or destroy ports.
pub fn needs_admin(detail: &str) -> napi::Error {
    napi::Error::new(
        Status::GenericFailure,
        format!(
            "Creating or destroying GhostCOM ports requires administrator rights \
             (the control device opened read-only, but not read-write: {detail})."
        ),
    )
}

/// Create a `napi::Error` for an invalid companion index.
pub fn invalid_companion(index: u32) -> napi::Error {
    napi::Error::new(
        Status::InvalidArg,
        format!("Invalid companion device index: {index}"),
    )
}
