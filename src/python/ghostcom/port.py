"""A virtual port's companion device (``\\\\.\\GCOM<N>``).

The companion is the end *you* hold. Bytes written here surface at
``\\\\.\\COM<N>`` for whatever external application has it open, and
bytes that application writes arrive here.

Reading and writing use separate I/O contexts so both directions can run
at once:

    >>> from ghostcom import Port                     # doctest: +SKIP
    >>> with Port.open(10, 10) as port:
    ...     reader = port.reader()
    ...     writer = port.writer()
    ...     data = reader.read()
    ...     writer.write(data)          # echo it back
"""

from __future__ import annotations

import ctypes

from . import _ioctl
from ._win import Device, GhostComError, Overlapped
from ._wire import GcomSetSignals, GcomSignalState

__all__ = ["Port", "PortReader", "PortWriter", "SignalWatcher"]

DEFAULT_READ_SIZE = 64 * 1024


class Port:
    """An open companion device for one virtual port."""

    def __init__(self, device: Device, companion_index: int, port_number: int) -> None:
        self._device = device
        self.companion_index = companion_index
        self.port_number = port_number

    @classmethod
    def open(cls, companion_index: int, port_number: int = 0) -> "Port":
        """Open the companion device for ``companion_index``.

        ``port_number`` is carried purely so callers can report it; the
        driver identifies the device by companion index.
        """
        return cls(Device.open_companion(companion_index), companion_index, port_number)

    def reader(self) -> "PortReader":
        """Take a reading half."""
        return PortReader(self._device)

    def writer(self) -> "PortWriter":
        """Take a writing half."""
        return PortWriter(self._device)

    def watcher(self) -> "SignalWatcher":
        """Take a watcher that blocks until the COM side changes something."""
        return SignalWatcher(self._device)

    def signals(self) -> GcomSignalState:
        """Read the current serial signal state."""
        ov = Overlapped()
        try:
            size = ctypes.sizeof(GcomSignalState)
            raw = self._device.ioctl_overlapped(
                ov, _ioctl.IOCTL_GCOM_GET_SIGNALS, None, size
            )
            if len(raw) < size:
                raise GhostComError(
                    0, f"short get-signals response: {len(raw)} bytes, expected {size}"
                )
            return GcomSignalState.from_buffer_copy(raw)
        finally:
            ov.close()

    def set_signals(self, dtr: bool = False, rts: bool = False) -> None:
        """Set the companion-side output signals.

        Null-modem crossover applies: DTR set here appears as DSR + DCD
        on the COM side, RTS appears as CTS.
        """
        ov = Overlapped()
        try:
            request = GcomSetSignals(dtr_state=int(bool(dtr)), rts_state=int(bool(rts)))
            self._device.ioctl_overlapped(
                ov,
                _ioctl.IOCTL_GCOM_SET_SIGNALS,
                bytes(memoryview(request).cast("B")),
                0,
            )
        finally:
            ov.close()

    def cancel_io(self) -> None:
        """Cancel in-flight I/O on this device.

        A reader blocked in :meth:`PortReader.read` waits indefinitely
        for bytes that may never come. Call this during shutdown.

        Note this races a reader that has not yet issued its read — pair
        it with a stop flag, as the CLI does.
        """
        self._device.cancel_io()

    def close(self) -> None:
        """Close the companion device.

        The driver releases the port when its companion handle closes,
        so the port does not outlive this.
        """
        self._device.close()

    def __enter__(self) -> "Port":
        return self

    def __exit__(self, *exc) -> None:
        self.close()


class PortReader:
    """The reading half of a :class:`Port`."""

    def __init__(self, device: Device) -> None:
        self._device = device
        self._ov = Overlapped()

    def read(self, size: int = DEFAULT_READ_SIZE) -> bytes:
        """Block until bytes arrive from the COM side.

        Returns empty ``bytes`` at end-of-stream, which is also what a
        cancelled read reports — shutdown and genuine EOF look the same,
        which is usually what callers want.
        """
        return self._device.read(self._ov, size)

    def close(self) -> None:
        self._ov.close()


class PortWriter:
    """The writing half of a :class:`Port`."""

    def __init__(self, device: Device) -> None:
        self._device = device
        self._ov = Overlapped()

    def write(self, data: bytes) -> None:
        """Write the whole buffer to the COM side."""
        self._device.write_all(self._ov, data)

    def close(self) -> None:
        self._ov.close()


class SignalWatcher:
    """Blocks until the COM side changes something, then reports it.

    Uses its own I/O context, so it can run on its own thread alongside
    a reader and a writer on the same port.
    """

    def __init__(self, device: Device) -> None:
        self._device = device
        self._ov = Overlapped()

    def wait(self) -> GcomSignalState | None:
        """Wait for the next change.

        Returns ``None`` when the wait was cancelled — the normal
        shutdown path — so callers can end their loop without treating
        teardown as an error.
        """
        size = ctypes.sizeof(GcomSignalState)
        raw = self._device.ioctl_overlapped(
            self._ov, _ioctl.IOCTL_GCOM_WAIT_SIGNAL_CHANGE, None, size
        )
        if not raw:
            return None
        if len(raw) < size:
            raise GhostComError(
                0, f"short signal-change response: {len(raw)} bytes, expected {size}"
            )
        return GcomSignalState.from_buffer_copy(raw)

    def close(self) -> None:
        self._ov.close()
