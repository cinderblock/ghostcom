"""Driver-backed integration tests: they create real virtual ports.

They need the GhostCOM driver installed and loaded, so they run only when
``GHOSTCOM_DRIVER_TESTS=1``; otherwise every test is skipped with that
reason. CI sets it in the blackhole throwaway VM
(``.github/workflows/ci.yml``, ``driver-tests``)::

    GHOSTCOM_DRIVER_TESTS=1 python -m unittest discover -s python/tests -v

Don't run them on a workstation: every create/destroy cycle leaves a
phantom devnode behind (ISSUES.md, "Destroying a port leaves its PnP
devnode and ComDB claim behind").

The scenario matches ``rust/tests/driver.rs`` and ``go/driver_test.go``;
keep the three in step.
"""

from __future__ import annotations

import os
import sys
import threading
import time
import unittest

from ghostcom import GCOM_PROTOCOL_VERSION_MAJOR, Control, Port
from ghostcom._wire import GCOM_CHANGED_COM_OPEN

TIMEOUT = 5.0

ENABLED = os.environ.get("GHOSTCOM_DRIVER_TESTS") == "1"


class ComFile:
    """The COM side, opened with CreateFileW as serial libraries do.

    Not Python's ``open()``: on the CI VM it fails with EACCES on
    ``\\\\.\\COM<N>`` even where Rust's file API succeeds (see ISSUES.md,
    "Python's open() on a GhostCOM port fails with EACCES"). Shares read
    and write, as node/tests/e2e.test.ts does: no sharing fails on
    GhostCOM devices too (ISSUES.md, "fs.openSync fails with EUNKNOWN").
    The handle is synchronous, with a fresh handle's all-zero
    COMMTIMEOUTS.
    """

    GENERIC_READ = 0x80000000
    GENERIC_WRITE = 0x40000000
    FILE_SHARE_READ_WRITE = 0x3
    OPEN_EXISTING = 3

    def __init__(self, port_number: int) -> None:
        import ctypes
        from ctypes import wintypes

        self._ctypes = ctypes
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateFileW.argtypes = [
            wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
            wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
        ]
        k32.CreateFileW.restype = wintypes.HANDLE
        k32.ReadFile.argtypes = [
            wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID,
        ]
        k32.ReadFile.restype = wintypes.BOOL
        k32.WriteFile.argtypes = [
            wintypes.HANDLE, wintypes.LPCVOID, wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID,
        ]
        k32.WriteFile.restype = wintypes.BOOL
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.CloseHandle.restype = wintypes.BOOL
        self._k32 = k32
        self._dword = wintypes.DWORD

        path = rf"\\.\COM{port_number}"
        h = k32.CreateFileW(
            path,
            self.GENERIC_READ | self.GENERIC_WRITE,
            self.FILE_SHARE_READ_WRITE,
            None,
            self.OPEN_EXISTING,
            0,
            None,
        )
        if h is None or h == wintypes.HANDLE(-1).value:
            raise ctypes.WinError(ctypes.get_last_error(), f"CreateFileW({path})")
        self._h = h

    def read_exactly(self, size: int) -> bytes:
        """Read until ``size`` bytes arrive; a single ReadFile can come back
        short (all-zero COMMTIMEOUTS return on the first data here)."""
        got = b""
        while len(got) < size:
            chunk = self.read(size - len(got))
            if not chunk:
                raise AssertionError(f"COM read returned 0 bytes after {len(got)}")
            got += chunk
        return got

    def read(self, size: int) -> bytes:
        buf = self._ctypes.create_string_buffer(size)
        got = self._dword(0)
        if not self._k32.ReadFile(self._h, buf, size, self._ctypes.byref(got), None):
            raise self._ctypes.WinError(self._ctypes.get_last_error(), "ReadFile(COM)")
        return buf.raw[: got.value]

    def write(self, data: bytes) -> int:
        done = self._dword(0)
        if not self._k32.WriteFile(self._h, data, len(data), self._ctypes.byref(done), None):
            raise self._ctypes.WinError(self._ctypes.get_last_error(), "WriteFile(COM)")
        return done.value

    def close(self) -> None:
        if self._h is not None:
            self._k32.CloseHandle(self._h)
            self._h = None


def within(what: str, fn):
    """Run ``fn`` on a thread; fail if it doesn't finish in time.

    A driver that never completes a request then fails the test instead
    of hanging CI. The thread is a daemon, so it can't keep the process
    alive after a failure.
    """
    result: dict = {}

    def run() -> None:
        try:
            result["value"] = fn()
        except BaseException as e:  # re-raised on the test thread
            result["error"] = e

    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(TIMEOUT)
    if t.is_alive():
        raise AssertionError(f"{what} did not finish within {TIMEOUT}s")
    if "error" in result:
        raise result["error"]
    return result["value"]


@unittest.skipUnless(sys.platform == "win32", "GhostCOM is Windows-only")
@unittest.skipUnless(ENABLED, "needs the GhostCOM driver; set GHOSTCOM_DRIVER_TESTS=1 (CI VM only)")
class DriverTests(unittest.TestCase):
    def setUp(self) -> None:
        self.control = Control.open()
        self.addCleanup(self.control.close)

    def create_port(self):
        """Create a port that is destroyed even if the test fails."""
        info = self.control.create_port(0)
        self.addCleanup(self.control.destroy_port, info.companion_index)
        return info

    def open_companion(self, info) -> Port:
        port = Port.open(info.companion_index, info.port_number)
        self.addCleanup(port.close)
        return port

    def open_com(self, info) -> ComFile:
        """Open ``\\\\.\\COM<N>`` the way a serial application would."""
        com = ComFile(info.port_number)
        self.addCleanup(com.close)
        return com

    def test_protocol_matches(self) -> None:
        v = self.control.check_protocol()
        self.assertEqual(v.protocol_major, GCOM_PROTOCOL_VERSION_MAJOR)

    def test_create_list_destroy(self) -> None:
        info = self.control.create_port(0)
        try:
            listed = {(p.companion_index, p.port_number) for p in self.control.list_ports()}
            self.assertIn((info.companion_index, info.port_number), listed)
        finally:
            self.control.destroy_port(info.companion_index)
        listed = {(p.companion_index, p.port_number) for p in self.control.list_ports()}
        self.assertNotIn((info.companion_index, info.port_number), listed)

    def test_companion_to_com(self) -> None:
        info = self.create_port()
        port = self.open_companion(info)
        com = self.open_com(info)

        msg = b"companion->COM from python"
        port.writer().write(msg)

        # With a fresh handle's all-zero COMMTIMEOUTS, GhostCOM returns on
        # the first data rather than waiting for the full count (ISSUES.md),
        # so read until the whole message is in.
        got = within("COM read", lambda: com.read_exactly(len(msg)))
        self.assertEqual(got, msg)

    def test_com_to_companion(self) -> None:
        info = self.create_port()
        port = self.open_companion(info)
        com = self.open_com(info)

        msg = b"COM->companion from python"
        com.write(msg)

        reader = port.reader()

        def read_all() -> bytes:
            got = b""
            while len(got) < len(msg):
                chunk = reader.read(256)
                if not chunk:
                    raise AssertionError(f"companion read hit end-of-stream after {len(got)} bytes")
                got += chunk
            return got

        self.assertEqual(within("companion read", read_all), msg)

    def test_com_open_signal(self) -> None:
        info = self.create_port()
        port = self.open_companion(info)
        watcher = port.watcher()

        def wait_for_open():
            while True:
                s = watcher.wait()
                if s is None:
                    raise AssertionError("wait cancelled")
                if s.changed_mask & GCOM_CHANGED_COM_OPEN:
                    return s

        result: dict = {}

        def run() -> None:
            try:
                result["value"] = wait_for_open()
            except BaseException as e:
                result["error"] = e

        t = threading.Thread(target=run, daemon=True)
        t.start()
        # Changes with no pending waiter are lost (ISSUES.md, "Signal
        # changes with no pending waiter are lost"), so let the wait reach
        # the driver first.
        time.sleep(0.2)

        self.open_com(info)
        t.join(TIMEOUT)
        if t.is_alive():
            port.cancel_io()  # unblock the watcher so the port can close
            self.fail(f"no COM_OPEN signal within {TIMEOUT}s")
        if "error" in result:
            raise result["error"]

    def test_set_signals_round_trip(self) -> None:
        info = self.create_port()
        port = self.open_companion(info)

        for dtr, rts in [(True, True), (True, False), (False, True), (False, False)]:
            with self.subTest(dtr=dtr, rts=rts):
                port.set_signals(dtr, rts)
                s = port.signals()
                self.assertEqual((bool(s.dtr_state), bool(s.rts_state)), (dtr, rts))


if __name__ == "__main__":
    unittest.main()
