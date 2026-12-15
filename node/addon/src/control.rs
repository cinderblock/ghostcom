//! Control device operations — create, destroy, list virtual ports.
//!
//! These functions communicate with the driver's control device through
//! the platform `Backend`. Most open the control device, perform a single
//! operation, and close: queries read-only, destroy read-write.
//!
//! `create_port` is the exception. It creates every port on one control
//! handle that lives as long as this process, with
//! `GCOM_CREATE_FLAG_OWNED_BY_HANDLE`: until the port's companion is
//! opened, that handle owns it, so if the process dies in between (killed,
//! crashed) the OS closes the handle and the driver destroys the port.
//! Once the companion is open its handle owns the port instead.

use std::sync::Mutex;

use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::error;
use crate::platform::{Backend, PortBackend};
use crate::wire::{
    GCOM_CREATE_FLAG_OWNED_BY_HANDLE, GCOM_PROTOCOL_VERSION_MAJOR, GCOM_PROTOCOL_VERSION_MINOR,
};

type Handle = <Backend as PortBackend>::Handle;

/// Result of creating a new virtual port.
#[napi(object)]
pub struct CreatePortResult {
    pub port_number: u32,
    pub companion_index: u32,
}

/// Information about an active virtual port.
#[napi(object)]
pub struct PortInfoJs {
    pub port_number: u32,
    pub companion_index: u32,
    pub com_side_open: bool,
    pub companion_side_open: bool,
}

/// Open the control device read-write, for creating and destroying ports.
///
/// That needs administrator rights. If the driver answers read-only opens
/// but not this one, say so rather than claiming it is not installed.
fn open_control_rw() -> napi::Result<Handle> {
    Backend::open_control().map_err(|e| {
        if Backend::open_control_read().map(Backend::close).is_ok() {
            error::needs_admin(&e.reason)
        } else {
            error::driver_not_found()
        }
    })
}

/// Helper: open the control device read-write, run `f`, close the device,
/// return `f`'s result.
fn with_control<T>(f: impl FnOnce(Handle) -> napi::Result<T>) -> napi::Result<T> {
    let handle = open_control_rw()?;
    let result = f(handle);
    Backend::close(handle);
    result
}

/// Helper: like [`with_control`] but read-only, for queries.
fn with_control_read<T>(f: impl FnOnce(Handle) -> napi::Result<T>) -> napi::Result<T> {
    let handle = Backend::open_control_read().map_err(|_| error::driver_not_found())?;
    let result = f(handle);
    Backend::close(handle);
    result
}

/// The process-lifetime control handle that owns ports until their
/// companion opens (see the module docs). Opened on first use and never
/// closed: process exit closes it, which is the point.
static OWNER_CONTROL: Mutex<Option<Handle>> = Mutex::new(None);

fn owner_control() -> napi::Result<Handle> {
    let mut owner = OWNER_CONTROL.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(handle) = *owner {
        return Ok(handle);
    }
    let handle = open_control_rw()?;
    *owner = Some(handle);
    Ok(handle)
}

/// Create a new virtual COM port pair.
///
/// `port_number`: 0 for auto-assignment, or a specific COM port number.
#[napi]
pub fn create_port(port_number: u32) -> Result<CreatePortResult> {
    let response =
        Backend::create_port(owner_control()?, port_number, GCOM_CREATE_FLAG_OWNED_BY_HANDLE)?;
    Ok(CreatePortResult {
        port_number: response.port_number,
        companion_index: response.companion_index,
    })
}

/// Destroy a virtual COM port pair, and the device record Windows keeps
/// for it (its PnP devnode and COM-number claim).
///
/// Destroying a port that is already gone succeeds (the driver may have
/// reaped it when its companion closed), and still removes the record.
#[napi]
pub fn destroy_port(companion_index: u32) -> Result<()> {
    with_control(|handle| Backend::destroy_port(handle, companion_index))?;
    // The companion index is the port number: the driver pairs COM<N>
    // with GCOM<N> (driver/windows/src/portpair.c).
    Backend::remove_port_device(companion_index)
}

/// List all active virtual COM port pairs.
#[napi]
pub fn list_ports() -> Result<Vec<PortInfoJs>> {
    with_control_read(|handle| {
        let ports = Backend::list_ports(handle)?;
        Ok(ports
            .into_iter()
            .map(|p| PortInfoJs {
                port_number: p.port_number,
                companion_index: p.companion_index,
                com_side_open: p.com_side_open != 0,
                companion_side_open: p.companion_side_open != 0,
            })
            .collect())
    })
}

/// Check whether the driver is installed and accessible.
#[napi]
pub fn is_driver_available() -> bool {
    Backend::is_available()
}

/// Query the installed driver version.
///
/// Returns a version string like "0.1.0", or null if the driver
/// is not available.
#[napi]
pub fn get_driver_version() -> Result<Option<String>> {
    let handle = match Backend::open_control_read() {
        Ok(h) => h,
        Err(_) => return Ok(None),
    };
    let version = Backend::get_version(handle);
    Backend::close(handle);

    Ok(version
        .ok()
        .map(|v| format!("{}.{}.{}", v.major, v.minor, v.patch)))
}

/// Check that the driver's protocol version is compatible with this
/// addon. Returns an error message if incompatible, or null if compatible.
#[napi]
pub fn check_driver_compatibility() -> Result<Option<String>> {
    let handle = match Backend::open_control_read() {
        Ok(h) => h,
        Err(_) => return Ok(Some("Driver not installed".to_string())),
    };
    let version = Backend::get_version(handle);
    Backend::close(handle);

    match version {
        Ok(v) => {
            if v.protocol_major != GCOM_PROTOCOL_VERSION_MAJOR {
                Ok(Some(format!(
                    "Driver protocol version {}.{} is incompatible with addon protocol version {}.{}. \
                     Please update the {} to match.",
                    v.protocol_major,
                    v.protocol_minor,
                    GCOM_PROTOCOL_VERSION_MAJOR,
                    GCOM_PROTOCOL_VERSION_MINOR,
                    if v.protocol_major < GCOM_PROTOCOL_VERSION_MAJOR {
                        "driver"
                    } else {
                        "addon (npm package)"
                    }
                )))
            } else {
                Ok(None) // Compatible
            }
        }
        Err(_) => Ok(Some("Failed to query driver version".to_string())),
    }
}
