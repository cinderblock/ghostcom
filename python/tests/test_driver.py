"""Driver-backed integration tests: they create real virtual ports.

They need the GhostCOM driver installed and loaded, so they run only when
``GHOSTCOM_DRIVER_TESTS=1``; otherwise every test is skipped with that
reason. CI sets it in the blackhole throwaway VM
(``.github/workflows/ci.yml``, ``driver-tests``)::

    GHOSTCOM_DRIVER_TESTS=1 python -m unittest discover -s python/tests -v

Don't run them on a workstation: they create and uninstall real devices,
kill child processes and need administrator rights, and the driver only
ever runs in the CI VM.

The scenario matches ``rust/tests/driver.rs`` and ``go/driver_test.go``;
keep the three in step. The devnode-cleanup and process-exit cases mirror
``node/tests/devnode-cleanup.test.ts`` and ``node/tests/process-exit.test.ts``.
"""

from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path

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


def within(what: str, fn, timeout: float = TIMEOUT):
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
    t.join(timeout)
    if t.is_alive():
        raise AssertionError(f"{what} did not finish within {timeout}s")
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

    # ── devnode cleanup ───────────────────────────────────────

    def test_destroy_removes_devnode_and_comdb_claim(self) -> None:
        info = self.control.create_port(0)
        n = info.port_number
        destroyed = False
        try:
            # Let PnP enumerate it and msports install it (that is what
            # claims the COM number), so there is something to leak.
            self.assertTrue(wait_for(20.0, lambda: installed_in_ports(n)), f"COM{n} was never installed")
            self.assertIn(n, devnode_ports(), f"COM{n} has no devnode")
            self.assertTrue(comdb_claims(n), f"COM{n} is not claimed in ComDB")

            self.control.destroy_port(info.companion_index)
            destroyed = True

            self.assertTrue(
                wait_for(5.0, lambda: n not in devnode_ports()),
                f"COM{n}'s devnode survived destroy",
            )
            self.assertFalse(comdb_claims(n), f"COM{n}'s ComDB claim survived destroy")
        finally:
            if not destroyed:
                self.control.destroy_port(info.companion_index)

    # ── process exit ──────────────────────────────────────────

    def run_and_kill(self, open_companion: bool) -> int:
        """Run a child that creates a port (and opens its companion if
        asked), wait for it to report the port, then kill it
        (TerminateProcess: no atexit, no destroy). Returns the companion
        index."""
        child = subprocess.Popen(
            [sys.executable, "-c", CHILD],
            cwd=str(PACKAGE_ROOT),
            env={**os.environ, "GHOSTCOM_TEST_OPEN": "1" if open_companion else "0"},
            stdout=subprocess.PIPE,
            text=True,
        )
        try:
            line = within("the child reporting its port", child.stdout.readline, 15.0)
        finally:
            child.kill()
            child.wait()
            child.stdout.close()
        if not line.startswith(CHILD_MARK):
            raise AssertionError(f"child exited early: {line!r}")
        return int(line[len(CHILD_MARK):])

    def is_listed(self, companion_index: int) -> bool:
        return any(p.companion_index == companion_index for p in self.control.list_ports())

    def wait_gone(self, companion_index: int) -> bool:
        return wait_for(5.0, lambda: not self.is_listed(companion_index), poll=0.1)

    def test_unattached_port_dies_with_its_killed_creator(self) -> None:
        ci = self.run_and_kill(False)
        self.addCleanup(self.control.destroy_port, ci)
        self.assertTrue(
            self.wait_gone(ci),
            "a port whose companion was never opened outlived its killed creator",
        )

    def test_attached_port_dies_with_its_killed_owner(self) -> None:
        ci = self.run_and_kill(True)
        self.addCleanup(self.control.destroy_port, ci)
        self.assertTrue(self.wait_gone(ci), "a port with an open companion outlived its killed owner")

    def test_created_port_stays_while_its_process_lives(self) -> None:
        # Created through a Control that is then closed: that must not
        # destroy it either.
        with Control.open() as other:
            info = other.create_port(0)
        self.addCleanup(self.control.destroy_port, info.companion_index)
        time.sleep(0.3)
        self.assertTrue(
            self.is_listed(info.companion_index),
            "a port this process created vanished while the process lives",
        )


# ── helpers for the devnode and process-exit tests ─────────────

PACKAGE_ROOT = Path(__file__).resolve().parent.parent

CHILD_MARK = "GHOSTCOM_TEST_CHILD_PORT "

#: Child for the process-exit tests: create a port, open its companion if
#: asked, report the companion index, then idle until killed.
CHILD = f"""
import os, sys, time
from ghostcom import Control, Port
info = Control.open().create_port(0)
keep = Port.open(info.companion_index, info.port_number) if os.environ["GHOSTCOM_TEST_OPEN"] == "1" else None
print("{CHILD_MARK}" + str(info.companion_index), flush=True)
while True:
    time.sleep(3600)
"""


def ps(script: str) -> str:
    """Run a PowerShell script and return its trimmed stdout. These checks
    read PnP and the registry independently of the binding."""
    r = subprocess.run(
        [
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
            "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script,
        ],
        capture_output=True,
        text=True,
    )
    return r.stdout.strip()


def devnode_ports() -> list[int]:
    """Port numbers of every ``GCOM\\COMPORT`` devnode, present or not. The
    driver makes the port number the PDO's instance ID; PnP may prefix it."""
    out = ps(
        r"Get-PnpDevice -ErrorAction SilentlyContinue |"
        r" Where-Object { $_.InstanceId -like 'GCOM\COMPORT\*' } |"
        r" ForEach-Object { $_.InstanceId }"
    )
    ports = []
    for line in out.splitlines():
        leaf = line.strip().rsplit("\\", 1)[-1].rsplit("&", 1)[-1]
        if leaf.isdigit():
            ports.append(int(leaf))
    return ports


def installed_in_ports(n: int) -> bool:
    """Is COM<n> installed in the Ports class (which is what claims its
    number)?"""
    return "OK" in ps(
        r"Get-PnpDevice -Class Ports -Status OK -ErrorAction SilentlyContinue |"
        rf" Where-Object {{ $_.FriendlyName -match '\(COM{n}\)' }} |"
        r" ForEach-Object { 'OK' }"
    )


def comdb_claims(n: int) -> bool:
    """Is COM<n> claimed in the COM Name Arbiter database?"""
    out = ps(
        r"(Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\COM Name Arbiter'"
        r" -Name ComDB).ComDB -join ','"
    )
    data = [int(b) for b in out.split(",") if b.strip().isdigit()]
    i = n - 1
    return i >> 3 < len(data) and (data[i >> 3] >> (i & 7)) & 1 == 1


def wait_for(limit: float, check, poll: float = 0.5) -> bool:
    deadline = time.monotonic() + limit
    while True:
        if check():
            return True
        if time.monotonic() > deadline:
            return False
        time.sleep(poll)


if __name__ == "__main__":
    unittest.main()
