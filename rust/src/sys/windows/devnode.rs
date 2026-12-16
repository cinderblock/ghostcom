//! Remove the PnP devnode a destroyed port leaves behind.
//!
//! When a port is destroyed the driver reports its child PDO missing, and
//! PnP removes the device. But a removed device is only *non-present*: its
//! devnode (the `Enum\GCOM\COMPORT\...` key) stays, and so does the COM
//! number msports claimed for it in the COM Name Arbiter database (ComDB).
//! For a virtual port that will never come back, that burns one of ComDB's
//! 256 numbers per distinct port number ever used.
//!
//! The kernel has no supported way to uninstall a devnode, so this is done
//! in user mode, with the call Device Manager's "Uninstall device" and
//! `pnputil /remove-device` use: `DiUninstallDevice`. It runs the Ports
//! class installer's DIF_REMOVE, which releases the ComDB claim. Not
//! `CM_Uninstall_DevNode`: that skips the class installer, so the claim
//! would survive.
//!
//! A port of the Node addon's `platform/windows/devnode.rs`; keep the two
//! in step. Needs administrator rights, which destroying a port already
//! requires (the control device's ACL).

use std::time::{Duration, Instant};

use windows::core::w;
use windows::Win32::Devices::DeviceAndDriverInstallation::{
    CMP_WaitNoPendingInstallEvents, CM_Get_DevNode_Status, DiUninstallDevice,
    SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInfo, SetupDiGetClassDevsW,
    SetupDiGetDeviceInstanceIdW, CM_DEVNODE_STATUS_FLAGS, CM_PROB, CR_SUCCESS, DIGCF_ALLCLASSES,
    HDEVINFO, SP_DEVINFO_DATA,
};
use windows::Win32::Foundation::{ERROR_NO_MORE_ITEMS, HWND};

use super::os_error;
use crate::error::{Error, Result};

/// How long to let PnP finish removing the device the driver just reported
/// missing, before uninstalling it regardless (DiUninstallDevice removes a
/// present device too, it just has more to do).
const REMOVAL_WAIT: Duration = Duration::from_secs(3);

/// How long to let a pending install (the Ports class installer claiming
/// the COM number) finish, so the uninstall does not race it.
const INSTALL_WAIT_MS: u32 = 10_000;

/// Closes the device information set on every exit path.
struct DevInfoSet(HDEVINFO);

impl Drop for DevInfoSet {
    fn drop(&mut self) {
        // SAFETY: the set came from SetupDiGetClassDevsW and is destroyed once.
        unsafe {
            let _ = SetupDiDestroyDeviceInfoList(self.0);
        }
    }
}

/// The driver gives each port's PDO the port number as its instance ID
/// (`driver.c`, `WdfPdoInitAssignInstanceID`). PnP may prefix it with the
/// parent's ID (`GCOM\COMPORT\1&431A56F&1&30`), so match the last
/// `&`-separated field of the last path component.
fn instance_port_number(instance_id: &str) -> Option<u32> {
    let leaf = instance_id.rsplit('\\').next()?;
    leaf.rsplit('&').next()?.parse().ok()
}

fn instance_id(set: HDEVINFO, data: &SP_DEVINFO_DATA) -> Option<String> {
    let mut buf = [0u16; 512];
    let mut needed = 0u32;
    // SAFETY: buf and needed outlive the call; data came from this set.
    unsafe { SetupDiGetDeviceInstanceIdW(set, data, Some(&mut buf), Some(&mut needed)) }.ok()?;
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..len]))
}

fn is_present(dev_inst: u32) -> bool {
    let mut status = CM_DEVNODE_STATUS_FLAGS(0);
    let mut problem = CM_PROB(0);
    // SAFETY: both out-pointers are live locals.
    unsafe { CM_Get_DevNode_Status(&mut status, &mut problem, dev_inst, 0) == CR_SUCCESS }
}

fn record_error(port_number: u32, step: String, e: &windows::core::Error) -> Error {
    Error::DeviceRecord {
        port_number,
        step,
        source: os_error(e),
    }
}

/// Uninstall every `GCOM\COMPORT` devnode for `port_number`. Finding none is
/// success: PnP may never have enumerated a port destroyed right after it
/// was created.
pub fn remove_port_device(port_number: u32) -> Result<()> {
    // SAFETY: a static enumerator string and no parent window.
    let set = unsafe { SetupDiGetClassDevsW(None, w!("GCOM"), None, DIGCF_ALLCLASSES) }
        .map_err(|e| record_error(port_number, "SetupDiGetClassDevs(GCOM)".into(), &e))?;
    let set = DevInfoSet(set);

    let mut matches = Vec::new();
    for index in 0.. {
        let mut data = SP_DEVINFO_DATA {
            cbSize: std::mem::size_of::<SP_DEVINFO_DATA>() as u32,
            ..Default::default()
        };
        // SAFETY: data is a live, correctly sized SP_DEVINFO_DATA.
        match unsafe { SetupDiEnumDeviceInfo(set.0, index, &mut data) } {
            Ok(()) => {}
            Err(e) if e.code() == ERROR_NO_MORE_ITEMS.to_hresult() => break,
            Err(e) => return Err(record_error(port_number, "SetupDiEnumDeviceInfo".into(), &e)),
        }
        if let Some(id) = instance_id(set.0, &data) {
            if instance_port_number(&id) == Some(port_number) {
                matches.push((id, data));
            }
        }
    }

    if matches.is_empty() {
        return Ok(());
    }

    let deadline = Instant::now() + REMOVAL_WAIT;
    while matches.iter().any(|(_, d)| is_present(d.DevInst)) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(25));
    }
    // SAFETY: no pointers involved.
    unsafe {
        CMP_WaitNoPendingInstallEvents(INSTALL_WAIT_MS);
    }

    for (id, data) in &matches {
        // SAFETY: data came from this set, which is still open.
        unsafe { DiUninstallDevice(HWND::default(), set.0, data, 0, None) }
            .map_err(|e| record_error(port_number, format!("DiUninstallDevice({id})"), &e))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::instance_port_number;

    #[test]
    fn parses_prefixed_and_bare_instance_ids() {
        assert_eq!(instance_port_number(r"GCOM\COMPORT\1&431A56F&1&30"), Some(30));
        assert_eq!(instance_port_number(r"GCOM\COMPORT\7"), Some(7));
        assert_eq!(instance_port_number(r"GCOM\COMPORT\1&431A56F&1&X"), None);
    }
}
