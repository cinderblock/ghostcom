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
keep the three in step. The COM side is opened with plain ``open()``, and
``test_com_is_a_character_device`` is Python-only: it covers how the C
runtime behind ``open()`` types the handle.
"""

from __future__ import annotations

import os
import stat
import sys
import threading
import unittest

from ghostcom import GCOM_PROTOCOL_VERSION_MAJOR, Control, Port
from ghostcom._wire import GCOM_CHANGED_COM_OPEN

TIMEOUT = 5.0

ENABLED = os.environ.get("GHOSTCOM_DRIVER_TESTS") == "1"


def read_exactly(com, size: int) -> bytes:
    """Read until ``size`` bytes arrive; a single read can come back short
    (with all-zero COMMTIMEOUTS GhostCOM returns on the first data)."""
    got = b""
    while len(got) < size:
        chunk = com.read(size - len(got))
        if not chunk:
            raise AssertionError(f"COM read returned 0 bytes after {len(got)}")
        got += chunk
    return got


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

    def open_com(self, info):
        """Open ``\\\\.\\COM<N>`` with plain ``open()``, as a Python script
        talking to a serial port would. Unbuffered, so each read and write
        is one ReadFile/WriteFile; the handle has a fresh port's all-zero
        COMMTIMEOUTS."""
        com = open(rf"\\.\COM{info.port_number}", "r+b", buffering=0)
        self.addCleanup(com.close)
        return com

    def test_com_is_a_character_device(self) -> None:
        # The C runtime behind open() rejects a handle whose GetFileType()
        # is FILE_TYPE_UNKNOWN with EACCES; serial.sys ports, and GhostCOM
        # ones, are FILE_TYPE_CHAR (ISSUES.md, "Python's open() on a
        # GhostCOM port fails with EACCES").
        info = self.create_port()
        self.open_companion(info)
        com = self.open_com(info)
        self.assertTrue(stat.S_ISCHR(os.fstat(com.fileno()).st_mode))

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
        got = within("COM read", lambda: read_exactly(com, len(msg)))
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

        # Open the COM side before any wait is pending: the driver latches
        # the change, so the first wait must still report it.
        self.open_com(info)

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
