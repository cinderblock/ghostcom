"""IOCTL codes.

Mirrors ``driver/windows/src/ioctls.h``. The values are produced by the
Win32 ``CTL_CODE`` macro; they are plain arithmetic, so this module
imports fine on any platform even though the driver is Windows-only.
"""

from __future__ import annotations

#: Private device type for GCOM IOCTLs.
GCOM_DEVICE_TYPE = 0x8001

METHOD_BUFFERED = 0
FILE_READ_ACCESS = 1
FILE_WRITE_ACCESS = 2


def ctl_code(device_type: int, function: int, method: int, access: int) -> int:
    """Reproduce the Win32 ``CTL_CODE`` macro."""
    return (device_type << 16) | (access << 14) | (function << 2) | method


# ── Control device ────────────────────────────────────────────

IOCTL_GCOM_CREATE_PORT = ctl_code(
    GCOM_DEVICE_TYPE, 0x800, METHOD_BUFFERED, FILE_WRITE_ACCESS
)
IOCTL_GCOM_DESTROY_PORT = ctl_code(
    GCOM_DEVICE_TYPE, 0x801, METHOD_BUFFERED, FILE_WRITE_ACCESS
)
IOCTL_GCOM_LIST_PORTS = ctl_code(
    GCOM_DEVICE_TYPE, 0x802, METHOD_BUFFERED, FILE_READ_ACCESS
)
IOCTL_GCOM_GET_VERSION = ctl_code(
    GCOM_DEVICE_TYPE, 0x803, METHOD_BUFFERED, FILE_READ_ACCESS
)

# ── Companion device ──────────────────────────────────────────

IOCTL_GCOM_WAIT_SIGNAL_CHANGE = ctl_code(
    GCOM_DEVICE_TYPE, 0x810, METHOD_BUFFERED, FILE_READ_ACCESS
)
IOCTL_GCOM_GET_SIGNALS = ctl_code(
    GCOM_DEVICE_TYPE, 0x811, METHOD_BUFFERED, FILE_READ_ACCESS
)
IOCTL_GCOM_SET_SIGNALS = ctl_code(
    GCOM_DEVICE_TYPE, 0x812, METHOD_BUFFERED, FILE_WRITE_ACCESS
)
IOCTL_GCOM_INJECT_RX_ERRORS = ctl_code(
    GCOM_DEVICE_TYPE, 0x813, METHOD_BUFFERED, FILE_WRITE_ACCESS
)
IOCTL_GCOM_SET_DROP_POLICY = ctl_code(
    GCOM_DEVICE_TYPE, 0x814, METHOD_BUFFERED, FILE_WRITE_ACCESS
)
