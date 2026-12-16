"""Win32 device layer, via ctypes.

There is no compiled extension in this package by design: everything the
binding needs is a handful of kernel32 calls, so a pure-Python
implementation ships as one universal wheel instead of an ABI matrix.

Two things here are easy to get wrong and expensive to debug:

* **argtypes/restype must be declared.** Without them ctypes assumes
  ``int`` and truncates 64-bit handles on 64-bit Python, producing
  invalid-handle errors that look like permission problems.
* **The control device is opened synchronously; companion devices are
  opened overlapped.** Issuing a synchronous ``DeviceIoControl`` against
  an overlapped handle is undefined and hangs rather than failing. Use
  :meth:`Device.ioctl` only on the control device and
  :meth:`Device.ioctl_overlapped` for companions.
"""

from __future__ import annotations

import ctypes
from ctypes import wintypes
from typing import Optional

__all__ = [
    "DRIVER_NOT_INSTALLED_HELP",
    "Device",
    "DeviceRecordError",
    "DriverNotInstalled",
    "GhostComError",
    "UnsupportedPlatform",
]

_IS_WINDOWS = hasattr(ctypes, "WinDLL")


class GhostComError(OSError):
    """Something went wrong talking to the driver."""


#: Guidance shown when the driver is missing. Kept as a module constant
#: so the library error, the CLI and any downstream tool all agree.
DRIVER_NOT_INSTALLED_HELP = """GhostCOM driver is not installed.

The driver is a separate, system-wide component - this package does not
bundle it. Install it once, as Administrator:

  1. Download ghostcom-driver-<version>-<arch>.zip from
     https://github.com/cinderblock/ghostcom/releases
  2. Unpack it, then run:
     pnputil /add-driver ghostcom.inf /install

Builds are currently TEST-SIGNED, so the machine also needs:
     bcdedit /set testsigning on      (reboot required)"""


class DriverNotInstalled(GhostComError):
    r"""The GhostCOM driver is not installed on this machine.

    Opening ``\\.\GCOMControl`` failed with "file not found", which for
    a device path means the object is simply not there.

    Separated from a plain :class:`GhostComError` because the raw
    message ("The system cannot find the file specified") tells a user
    nothing about what to do.
    """

    def __init__(self) -> None:
        super().__init__(DRIVER_NOT_INSTALLED_HELP)


class DeviceRecordError(GhostComError):
    """A port was destroyed, but removing the device record Windows keeps
    for it (its non-present PnP devnode and COM Name Arbiter claim)
    failed. Needs administrator rights."""


class UnsupportedPlatform(GhostComError):
    """This platform has no GhostCOM driver.

    GhostCOM is Windows-only today; see
    ``plans/linux-macos-implementation.md``.
    """


if _IS_WINDOWS:
    _k32 = ctypes.WinDLL("kernel32", use_last_error=True)

    GENERIC_READ = 0x80000000
    GENERIC_WRITE = 0x40000000
    FILE_SHARE_READ = 0x00000001
    FILE_SHARE_WRITE = 0x00000002
    OPEN_EXISTING = 3
    FILE_ATTRIBUTE_NORMAL = 0x00000080
    FILE_FLAG_OVERLAPPED = 0x40000000
    INVALID_HANDLE_VALUE = wintypes.HANDLE(-1).value

    ERROR_IO_PENDING = 997
    ERROR_OPERATION_ABORTED = 995
    WAIT_OBJECT_0 = 0
    INFINITE = 0xFFFFFFFF

    ULONG_PTR = ctypes.c_ulonglong if ctypes.sizeof(ctypes.c_void_p) == 8 else wintypes.DWORD

    class OVERLAPPED(ctypes.Structure):
        """Win32 OVERLAPPED."""

        _fields_ = [
            ("Internal", ULONG_PTR),
            ("InternalHigh", ULONG_PTR),
            ("Offset", wintypes.DWORD),
            ("OffsetHigh", wintypes.DWORD),
            ("hEvent", wintypes.HANDLE),
        ]

    LPOVERLAPPED = ctypes.POINTER(OVERLAPPED)

    _k32.CreateFileW.argtypes = [
        wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
        wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
    ]
    _k32.CreateFileW.restype = wintypes.HANDLE

    _k32.CloseHandle.argtypes = [wintypes.HANDLE]
    _k32.CloseHandle.restype = wintypes.BOOL

    _k32.DeviceIoControl.argtypes = [
        wintypes.HANDLE, wintypes.DWORD,
        wintypes.LPVOID, wintypes.DWORD,
        wintypes.LPVOID, wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD), LPOVERLAPPED,
    ]
    _k32.DeviceIoControl.restype = wintypes.BOOL

    _k32.ReadFile.argtypes = [
        wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD), LPOVERLAPPED,
    ]
    _k32.ReadFile.restype = wintypes.BOOL

    _k32.WriteFile.argtypes = [
        wintypes.HANDLE, wintypes.LPCVOID, wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD), LPOVERLAPPED,
    ]
    _k32.WriteFile.restype = wintypes.BOOL

    _k32.CreateEventW.argtypes = [
        wintypes.LPVOID, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR,
    ]
    _k32.CreateEventW.restype = wintypes.HANDLE

    _k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    _k32.WaitForSingleObject.restype = wintypes.DWORD

    _k32.GetOverlappedResult.argtypes = [
        wintypes.HANDLE, LPOVERLAPPED, ctypes.POINTER(wintypes.DWORD), wintypes.BOOL,
    ]
    _k32.GetOverlappedResult.restype = wintypes.BOOL

    _k32.CancelIoEx.argtypes = [wintypes.HANDLE, LPOVERLAPPED]
    _k32.CancelIoEx.restype = wintypes.BOOL


CONTROL_DEVICE_PATH = r"\\.\GCOMControl"


def _win_error(what: str) -> GhostComError:
    code = ctypes.get_last_error()
    return GhostComError(code, f"{what}: {ctypes.FormatError(code).strip()}")


class Overlapped:
    """An OVERLAPPED plus its completion event.

    One per in-flight operation. Two concurrent operations on the same
    handle must not share one, or the kernel writes completion status
    into a structure the other operation believes it owns.
    """

    def __init__(self) -> None:
        if not _IS_WINDOWS:
            raise UnsupportedPlatform("GhostCOM requires Windows")
        # Manual reset, initially unsignalled.
        event = _k32.CreateEventW(None, True, False, None)
        if not event:
            raise _win_error("CreateEventW")
        self._event = event
        self._ov = OVERLAPPED()
        self._ov.hEvent = event

    def _reset(self) -> None:
        event = self._event
        ctypes.memset(ctypes.byref(self._ov), 0, ctypes.sizeof(OVERLAPPED))
        self._ov.hEvent = event

    def close(self) -> None:
        if getattr(self, "_event", None):
            _k32.CloseHandle(self._event)
            self._event = None

    def __del__(self) -> None:  # pragma: no cover - best effort
        try:
            self.close()
        except Exception:
            pass


class Device:
    """An open handle to one of the driver's devices."""

    def __init__(self, handle: int, path: str) -> None:
        self._handle = handle
        self.path = path

    # ── opening ───────────────────────────────────────────────

    @classmethod
    def open_control(cls) -> "Device":
        """Open ``\\\\.\\GCOMControl`` synchronously."""
        return cls._open(CONTROL_DEVICE_PATH, FILE_ATTRIBUTE_NORMAL)

    @classmethod
    def open_companion(cls, companion_index: int) -> "Device":
        """Open ``\\\\.\\GCOM<N>`` overlapped."""
        return cls._open(
            rf"\\.\GCOM{companion_index}",
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OVERLAPPED,
        )

    @classmethod
    def _open(cls, path: str, flags: int) -> "Device":
        if not _IS_WINDOWS:
            raise UnsupportedPlatform("GhostCOM requires Windows")
        handle = _k32.CreateFileW(
            path,
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            flags,
            None,
        )
        if handle == INVALID_HANDLE_VALUE or not handle:
            raise _win_error(f"opening {path}")
        return cls(handle, path)

    # ── IOCTLs ────────────────────────────────────────────────

    def ioctl(self, code: int, in_buf: Optional[bytes], out_len: int) -> bytes:
        """Issue an IOCTL on a **synchronously** opened handle.

        Only correct for the control device.
        """
        out = ctypes.create_string_buffer(out_len) if out_len else None
        returned = wintypes.DWORD(0)
        ok = _k32.DeviceIoControl(
            self._handle,
            code,
            ctypes.c_char_p(in_buf) if in_buf else None,
            len(in_buf) if in_buf else 0,
            ctypes.cast(out, wintypes.LPVOID) if out else None,
            out_len,
            ctypes.byref(returned),
            None,
        )
        if not ok:
            raise _win_error(f"IOCTL 0x{code:08X}")
        return out.raw[: returned.value] if out else b""

    def ioctl_overlapped(
        self, ov: Overlapped, code: int, in_buf: Optional[bytes], out_len: int
    ) -> bytes:
        """Issue an IOCTL on an **overlapped** handle and wait for it.

        Returns an empty ``bytes`` if the operation was cancelled, which
        is how the inverted-call signal wait ends during shutdown.
        """
        ov._reset()
        out = ctypes.create_string_buffer(out_len) if out_len else None
        returned = wintypes.DWORD(0)
        ok = _k32.DeviceIoControl(
            self._handle,
            code,
            ctypes.c_char_p(in_buf) if in_buf else None,
            len(in_buf) if in_buf else 0,
            ctypes.cast(out, wintypes.LPVOID) if out else None,
            out_len,
            None,
            ctypes.byref(ov._ov),
        )
        if not ok:
            err = ctypes.get_last_error()
            if err != ERROR_IO_PENDING:
                raise GhostComError(
                    err, f"IOCTL 0x{code:08X}: {ctypes.FormatError(err).strip()}"
                )
        n = self._await(ov)
        if n is None:
            return b""
        return out.raw[:n] if out else b""

    # ── data path ─────────────────────────────────────────────

    def read(self, ov: Overlapped, size: int) -> bytes:
        """Block until bytes arrive. Empty result means EOF/cancelled."""
        ov._reset()
        buf = ctypes.create_string_buffer(size)
        ok = _k32.ReadFile(
            self._handle, ctypes.cast(buf, wintypes.LPVOID), size, None, ctypes.byref(ov._ov)
        )
        if not ok:
            err = ctypes.get_last_error()
            if err != ERROR_IO_PENDING:
                raise GhostComError(err, f"ReadFile: {ctypes.FormatError(err).strip()}")
        n = self._await(ov)
        if n is None:
            return b""
        return buf.raw[:n]

    def write_all(self, ov: Overlapped, data: bytes) -> None:
        """Write the whole buffer."""
        view = memoryview(data)
        while view:
            ov._reset()
            chunk = bytes(view)
            ok = _k32.WriteFile(
                self._handle, chunk, len(chunk), None, ctypes.byref(ov._ov)
            )
            if not ok:
                err = ctypes.get_last_error()
                if err != ERROR_IO_PENDING:
                    raise GhostComError(
                        err, f"WriteFile: {ctypes.FormatError(err).strip()}"
                    )
            n = self._await(ov)
            if not n:
                raise GhostComError(0, "device accepted no bytes")
            view = view[n:]

    # ── plumbing ──────────────────────────────────────────────

    def _await(self, ov: Overlapped) -> Optional[int]:
        """Wait for completion. ``None`` means the op was cancelled."""
        if _k32.WaitForSingleObject(ov._event, INFINITE) != WAIT_OBJECT_0:
            raise _win_error("WaitForSingleObject")
        transferred = wintypes.DWORD(0)
        ok = _k32.GetOverlappedResult(
            self._handle, ctypes.byref(ov._ov), ctypes.byref(transferred), False
        )
        if not ok:
            err = ctypes.get_last_error()
            if err == ERROR_OPERATION_ABORTED:
                # Normal shutdown via cancel_io, not a failure.
                return None
            raise GhostComError(
                err, f"GetOverlappedResult: {ctypes.FormatError(err).strip()}"
            )
        return transferred.value

    def cancel_io(self) -> None:
        """Cancel every pending operation on this handle."""
        if _IS_WINDOWS and self._handle:
            _k32.CancelIoEx(self._handle, None)

    def close(self) -> None:
        if getattr(self, "_handle", None):
            _k32.CloseHandle(self._handle)
            self._handle = None

    def __enter__(self) -> "Device":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def __del__(self) -> None:  # pragma: no cover - best effort
        try:
            self.close()
        except Exception:
            pass
