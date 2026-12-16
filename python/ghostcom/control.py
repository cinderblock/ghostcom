"""The control device (``\\\\.\\GCOMControl``).

Management operations that are not tied to a single port: querying the
driver, listing ports, and creating or destroying them.

Port lifetime: :meth:`Control.create_port` creates every port on one
control handle that lives as long as this process, with
``GCOM_CREATE_FLAG_OWNED_BY_HANDLE``. Until the port's companion is
opened that handle owns it, so if the process dies in between (killed,
crashed) the OS closes the handle and the driver destroys the port. Once
a companion is open its handle owns the port instead, and closing it
destroys the port. Use :meth:`Control.create_persistent_port` for a port
that must outlive this process, as ``ghostcom create`` does.

:meth:`Control.destroy_port` also removes the device record Windows keeps
for the port (its PnP devnode and COM-number claim), so destroyed ports
don't pile up as phantom devices.

    >>> from ghostcom import Control
    >>> with Control.open() as control:              # doctest: +SKIP
    ...     v = control.version()
    ...     print(f"driver {v.major}.{v.minor}.{v.patch}")
    ...     for port in control.list_ports():
    ...         print(f"COM{port.port_number}")
"""

from __future__ import annotations

import ctypes
import threading
from dataclasses import dataclass
from typing import Optional

from . import _ioctl
from ._devnode import remove_port_device
from ._win import Device, GhostComError
from ._wire import (
    GCOM_CREATE_FLAG_OWNED_BY_HANDLE,
    GCOM_PROTOCOL_VERSION_MAJOR,
    MAX_PORTS,
    GcomCreatePortRequest,
    GcomCreatePortResponse,
    GcomDestroyPortRequest,
    GcomListPortsHeader,
    GcomPortInfo,
    GcomVersionInfo,
)

__all__ = ["Control", "PortInfo"]


@dataclass(frozen=True)
class PortInfo:
    """One virtual port, as reported by :meth:`Control.list_ports`."""

    port_number: int
    companion_index: int
    com_side_open: bool
    companion_side_open: bool


def _as_bytes(struct) -> bytes:
    return bytes(memoryview(struct).cast("B"))


# The process-lifetime control handle that owns ports until their
# companion opens (see the module docs). Opened on first use and never
# closed by this module: process exit closes it, which is the point.
_owner: Optional[Device] = None
_owner_lock = threading.Lock()


def _owner_device() -> Device:
    global _owner
    with _owner_lock:
        if _owner is None:
            _owner = Device.open_control()
        return _owner


def _create(device: Device, port_number: int, flags: int) -> PortInfo:
    request = GcomCreatePortRequest(port_number=port_number, flags=flags)
    size = ctypes.sizeof(GcomCreatePortResponse)
    raw = device.ioctl(_ioctl.IOCTL_GCOM_CREATE_PORT, _as_bytes(request), size)
    if len(raw) < size:
        raise GhostComError(
            0, f"short create-port response: {len(raw)} bytes, expected {size}"
        )
    response = GcomCreatePortResponse.from_buffer_copy(raw)
    return PortInfo(
        port_number=response.port_number,
        companion_index=response.companion_index,
        com_side_open=False,
        companion_side_open=False,
    )


class Control:
    """An open connection to the driver's control device."""

    def __init__(self, device: Device) -> None:
        self._device = device

    @classmethod
    def open(cls) -> "Control":
        """Open the control device.

        Raises if the driver is not installed, or if another process
        currently holds the control device open.
        """
        return cls(Device.open_control())

    @staticmethod
    def is_driver_available() -> bool:
        """Whether the control device can be opened at all."""
        try:
            Control.open().close()
            return True
        except OSError:
            return False

    def version(self) -> GcomVersionInfo:
        """Query the driver's version and protocol information."""
        size = ctypes.sizeof(GcomVersionInfo)
        raw = self._device.ioctl(_ioctl.IOCTL_GCOM_GET_VERSION, None, size)
        if len(raw) < size:
            raise GhostComError(
                0, f"short version response: {len(raw)} bytes, expected {size}"
            )
        return GcomVersionInfo.from_buffer_copy(raw)

    def check_protocol(self) -> GcomVersionInfo:
        """Verify the driver speaks a protocol major version we know.

        Major versions are incompatible by definition, so run this once
        after opening rather than discovering a layout mismatch later as
        garbled fields.
        """
        info = self.version()
        if info.protocol_major != GCOM_PROTOCOL_VERSION_MAJOR:
            raise GhostComError(
                0,
                f"protocol mismatch: driver speaks v{info.protocol_major}, "
                f"this binding expects v{GCOM_PROTOCOL_VERSION_MAJOR}",
            )
        return info

    def list_ports(self) -> list[PortInfo]:
        """List every virtual port the driver currently has."""
        header_size = ctypes.sizeof(GcomListPortsHeader)
        entry_size = ctypes.sizeof(GcomPortInfo)
        raw = self._device.ioctl(
            _ioctl.IOCTL_GCOM_LIST_PORTS, None, header_size + MAX_PORTS * entry_size
        )
        if len(raw) < header_size:
            # An empty table returns an empty payload rather than an error.
            return []

        header = GcomListPortsHeader.from_buffer_copy(raw[:header_size])
        # Trust the smaller of what the header claims and what actually
        # arrived; a malformed count must not read past the buffer.
        by_bytes = (len(raw) - header_size) // entry_size
        count = min(header.count, by_bytes, MAX_PORTS)

        ports = []
        for i in range(count):
            start = header_size + i * entry_size
            entry = GcomPortInfo.from_buffer_copy(raw[start : start + entry_size])
            ports.append(
                PortInfo(
                    port_number=entry.port_number,
                    companion_index=entry.companion_index,
                    com_side_open=bool(entry.com_side_open),
                    companion_side_open=bool(entry.companion_side_open),
                )
            )
        return ports

    def create_port(self, port_number: int = 0) -> PortInfo:
        """Create a virtual COM port that lives no longer than this process.

        ``port_number`` of 0 asks the driver to auto-assign the lowest
        free number.

        The port is owned by a control handle this process holds open for
        its whole lifetime (not by this ``Control``), so it survives
        closing this one. It is destroyed by :meth:`destroy_port`, by
        closing its companion once one has been opened, or by this process
        exiting or being killed, whichever comes first.
        """
        return _create(_owner_device(), port_number, GCOM_CREATE_FLAG_OWNED_BY_HANDLE)

    def create_persistent_port(self, port_number: int = 0) -> PortInfo:
        """Create a virtual COM port that outlives this process.

        It stays until :meth:`destroy_port` is called (from any process)
        or a companion that opened it closes. This is what
        ``ghostcom create`` uses; prefer :meth:`create_port` otherwise, so
        a crash cannot leak the port.
        """
        return _create(self._device, port_number, 0)

    def destroy_port(self, companion_index: int) -> None:
        """Destroy a virtual COM port by its companion index, and the device
        record Windows keeps for it (its PnP devnode and COM-number claim).

        Destroying a port that is already gone succeeds (the driver may
        have reaped it when its companion closed), and still removes the
        record. Removing the record needs administrator rights, as
        destroying does; if only that part fails this raises
        :class:`~ghostcom.DeviceRecordError`.
        """
        request = GcomDestroyPortRequest(companion_index=companion_index)
        self._device.ioctl(_ioctl.IOCTL_GCOM_DESTROY_PORT, _as_bytes(request), 0)
        # The companion index is the port number: the driver pairs COM<N>
        # with GCOM<N> (driver/windows/src/portpair.c).
        remove_port_device(companion_index)

    def close(self) -> None:
        """Close the control device."""
        self._device.close()

    def __enter__(self) -> "Control":
        return self

    def __exit__(self, *exc) -> None:
        self.close()
