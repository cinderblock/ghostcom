"""Remove the PnP devnode a destroyed port leaves behind, via ctypes.

When a port is destroyed the driver reports its child PDO missing, and
PnP removes the device. But a removed device is only *non-present*: its
devnode (the ``Enum\\GCOM\\COMPORT\\...`` key) stays, and so does the COM
number msports claimed for it in the COM Name Arbiter database (ComDB).
For a virtual port that will never come back, that burns one of ComDB's
256 numbers per distinct port number ever used.

The kernel has no supported way to uninstall a devnode, so this is done in
user mode, with the call Device Manager's "Uninstall device" and
``pnputil /remove-device`` use: ``DiUninstallDevice``. It runs the Ports
class installer's DIF_REMOVE, which releases the ComDB claim. Not
``CM_Uninstall_DevNode``: that skips the class installer, so the claim
would survive.

A port of the Node addon's ``platform/windows/devnode.rs``; keep the two in
step. Needs administrator rights, which destroying a port already requires
(the control device's ACL).
"""

from __future__ import annotations

import ctypes
import time
from ctypes import wintypes
from typing import Optional

from . import _win
from ._win import _IS_WINDOWS, DeviceRecordError

__all__ = ["remove_port_device"]

#: How long to let PnP finish removing the device the driver just reported
#: missing, before uninstalling it regardless (DiUninstallDevice removes a
#: present device too, it just has more to do).
REMOVAL_WAIT = 3.0

#: How long to let a pending install (the Ports class installer claiming
#: the COM number) finish, so the uninstall does not race it.
INSTALL_WAIT_MS = 10_000

DIGCF_ALLCLASSES = 0x00000004
ERROR_NO_MORE_ITEMS = 259
CR_SUCCESS = 0

if _IS_WINDOWS:

    class GUID(ctypes.Structure):
        _fields_ = [
            ("Data1", wintypes.DWORD),
            ("Data2", wintypes.WORD),
            ("Data3", wintypes.WORD),
            ("Data4", ctypes.c_ubyte * 8),
        ]

    class SP_DEVINFO_DATA(ctypes.Structure):
        """Win32 SP_DEVINFO_DATA. ``Reserved`` is a ULONG_PTR."""

        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("ClassGuid", GUID),
            ("DevInst", wintypes.DWORD),
            ("Reserved", ctypes.c_size_t),
        ]

    _PDATA = ctypes.POINTER(SP_DEVINFO_DATA)

    _setupapi = ctypes.WinDLL("setupapi", use_last_error=True)
    _cfgmgr32 = ctypes.WinDLL("cfgmgr32", use_last_error=True)
    _newdev = ctypes.WinDLL("newdev", use_last_error=True)

    _setupapi.SetupDiGetClassDevsW.argtypes = [
        wintypes.LPVOID, wintypes.LPCWSTR, wintypes.HWND, wintypes.DWORD,
    ]
    _setupapi.SetupDiGetClassDevsW.restype = wintypes.HANDLE

    _setupapi.SetupDiEnumDeviceInfo.argtypes = [wintypes.HANDLE, wintypes.DWORD, _PDATA]
    _setupapi.SetupDiEnumDeviceInfo.restype = wintypes.BOOL

    _setupapi.SetupDiGetDeviceInstanceIdW.argtypes = [
        wintypes.HANDLE, _PDATA, wintypes.LPWSTR, wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
    ]
    _setupapi.SetupDiGetDeviceInstanceIdW.restype = wintypes.BOOL

    _setupapi.SetupDiDestroyDeviceInfoList.argtypes = [wintypes.HANDLE]
    _setupapi.SetupDiDestroyDeviceInfoList.restype = wintypes.BOOL

    _cfgmgr32.CM_Get_DevNode_Status.argtypes = [
        ctypes.POINTER(wintypes.ULONG), ctypes.POINTER(wintypes.ULONG),
        wintypes.DWORD, wintypes.ULONG,
    ]
    _cfgmgr32.CM_Get_DevNode_Status.restype = wintypes.DWORD

    _cfgmgr32.CMP_WaitNoPendingInstallEvents.argtypes = [wintypes.DWORD]
    _cfgmgr32.CMP_WaitNoPendingInstallEvents.restype = wintypes.DWORD

    _newdev.DiUninstallDevice.argtypes = [
        wintypes.HWND, wintypes.HANDLE, _PDATA, wintypes.DWORD,
        ctypes.POINTER(wintypes.BOOL),
    ]
    _newdev.DiUninstallDevice.restype = wintypes.BOOL


def _instance_port_number(instance_id: str) -> Optional[int]:
    """The driver gives each port's PDO the port number as its instance ID
    (``driver.c``, ``WdfPdoInitAssignInstanceID``). PnP may prefix it with
    the parent's ID (``GCOM\\COMPORT\\1&431A56F&1&30``), so match the last
    ``&``-separated field of the last path component."""
    leaf = instance_id.rsplit("\\", 1)[-1].rsplit("&", 1)[-1]
    return int(leaf) if leaf.isdigit() else None


def _record_error(port_number: int, step: str) -> DeviceRecordError:
    code = ctypes.get_last_error()
    return DeviceRecordError(
        code,
        f"COM{port_number} was destroyed, but removing its device record failed "
        f"({step}; needs administrator): {ctypes.FormatError(code).strip()}",
    )


def _instance_id(devs, data) -> Optional[str]:
    buf = ctypes.create_unicode_buffer(512)
    needed = wintypes.DWORD(0)
    if not _setupapi.SetupDiGetDeviceInstanceIdW(
        devs, ctypes.byref(data), buf, len(buf), ctypes.byref(needed)
    ):
        return None
    return buf.value


def _is_present(dev_inst: int) -> bool:
    status = wintypes.ULONG(0)
    problem = wintypes.ULONG(0)
    return (
        _cfgmgr32.CM_Get_DevNode_Status(
            ctypes.byref(status), ctypes.byref(problem), dev_inst, 0
        )
        == CR_SUCCESS
    )


def remove_port_device(port_number: int) -> None:
    """Uninstall every ``GCOM\\COMPORT`` devnode for ``port_number``.

    Finding none is success: PnP may never have enumerated a port destroyed
    right after it was created. Does nothing off Windows.
    """
    if not _IS_WINDOWS:
        return

    devs = _setupapi.SetupDiGetClassDevsW(None, "GCOM", None, DIGCF_ALLCLASSES)
    if not devs or devs == _win.INVALID_HANDLE_VALUE:
        raise _record_error(port_number, "SetupDiGetClassDevs(GCOM)")
    try:
        matches = []
        index = 0
        while True:
            data = SP_DEVINFO_DATA()
            data.cbSize = ctypes.sizeof(SP_DEVINFO_DATA)
            if not _setupapi.SetupDiEnumDeviceInfo(devs, index, ctypes.byref(data)):
                if ctypes.get_last_error() == ERROR_NO_MORE_ITEMS:
                    break
                raise _record_error(port_number, "SetupDiEnumDeviceInfo")
            index += 1
            instance_id = _instance_id(devs, data)
            if instance_id is not None and _instance_port_number(instance_id) == port_number:
                matches.append((instance_id, data))

        if not matches:
            return

        deadline = time.monotonic() + REMOVAL_WAIT
        while any(_is_present(d.DevInst) for _, d in matches) and time.monotonic() < deadline:
            time.sleep(0.025)
        _cfgmgr32.CMP_WaitNoPendingInstallEvents(INSTALL_WAIT_MS)

        for instance_id, data in matches:
            if not _newdev.DiUninstallDevice(None, devs, ctypes.byref(data), 0, None):
                raise _record_error(port_number, f"DiUninstallDevice({instance_id})")
    finally:
        _setupapi.SetupDiDestroyDeviceInfoList(devs)
