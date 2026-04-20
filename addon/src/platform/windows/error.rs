//! Windows-specific error conversions.

use napi::Status;
use windows::core::Error as WinError;

/// Convert a Windows API error into a `napi::Error` with a descriptive message.
pub fn win_err(context: &str, err: WinError) -> napi::Error {
    napi::Error::new(
        Status::GenericFailure,
        format!("{context}: {err} (HRESULT 0x{:08X})", err.code().0),
    )
}
