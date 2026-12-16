"""GhostCOM — virtual COM port creation for Windows.

Create fake serial ports that appear as real COM ports to the operating
system. External applications open and use them as if they were physical
serial devices, while your code controls the other end.

This is a **pure-Python** binding: it drives the GhostCOM kernel driver
through ``ctypes`` and the Win32 API, with no compiled extension. That
means one universal wheel rather than a per-version, per-architecture
build matrix — the driver is the only architecture-specific piece.

    >>> from ghostcom import Control, Port            # doctest: +SKIP
    >>> with Control.open() as control:
    ...     info = control.create_port(10)
    ...     print(f"created COM{info.port_number}")
    ...     with Port.open(info.companion_index, info.port_number) as port:
    ...         port.writer().write(b"hello")
    ...     control.destroy_port(info.companion_index)

GhostCOM is Windows-only today; every operation raises
:class:`UnsupportedPlatform` elsewhere. See
``plans/linux-macos-implementation.md``.
"""

from __future__ import annotations

import sys

from ._win import (
    DRIVER_NOT_INSTALLED_HELP,
    DeviceRecordError,
    DriverNotInstalled,
    GhostComError,
    UnsupportedPlatform,
)
from ._wire import (
    GCOM_PROTOCOL_VERSION_MAJOR,
    GCOM_PROTOCOL_VERSION_MINOR,
    MAX_PORTS,
    GcomSignalState,
    GcomVersionInfo,
)
from .control import Control, PortInfo
from .driver_path import (
    DriverPackage,
    current_driver_arch,
    find_driver_package,
    require_driver_package,
)
from .port import Port, PortReader, PortWriter, SignalWatcher

__all__ = [
    "DriverPackage",
    "Control",
    "GCOM_PROTOCOL_VERSION_MAJOR",
    "GCOM_PROTOCOL_VERSION_MINOR",
    "GcomSignalState",
    "GcomVersionInfo",
    "DRIVER_NOT_INSTALLED_HELP",
    "DeviceRecordError",
    "DriverNotInstalled",
    "GhostComError",
    "MAX_PORTS",
    "Port",
    "PortInfo",
    "PortReader",
    "PortWriter",
    "SUPPORTED",
    "SignalWatcher",
    "UnsupportedPlatform",
    "__version__",
    "current_driver_arch",
    "find_driver_package",
    "require_driver_package",
    "signals",
]

__version__ = "0.1.0"

#: Whether this build can actually talk to a driver.
SUPPORTED = sys.platform == "win32"

from . import signals  # noqa: E402  (re-exported for `ghostcom.signals.*`)
