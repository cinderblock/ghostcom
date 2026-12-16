"""``ghostcom`` command line interface.

Deliberately mirrors the Rust crate's CLI — same subcommands, same
flags, same output shapes — so that documentation and muscle memory
transfer between bindings.

    ghostcom status                   is the driver installed?
    ghostcom version                  driver and protocol version
    ghostcom list                     active virtual ports
    ghostcom create [--number N]      create a port
    ghostcom destroy <companion-idx>  tear one down
    ghostcom install-driver           install the driver from a local copy
    ghostcom                          create a port and pipe bytes through

Status output goes to stderr, so stdout carries port bytes and nothing
else in raw mode.
"""

from __future__ import annotations

import argparse
import json
import struct
import sys
import threading

from . import SUPPORTED, signals
from ._win import GhostComError, UnsupportedPlatform
from .control import Control
from .port import Port

EXIT_OK = 0
EXIT_FAIL = 1
EXIT_NO_DRIVER = 2
EXIT_UNSUPPORTED = 3

# Framed record kinds, matching the Rust CLI.
KIND_DATA = 0x01
KIND_SIGNAL = 0x02


def _stderr(msg: str) -> None:
    print(f"ghostcom: {msg}", file=sys.stderr, flush=True)


# ── output sinks ──────────────────────────────────────────────


class _Sink:
    """Serialises records onto stdout from several threads."""

    def __init__(self, fmt: str) -> None:
        self.fmt = fmt
        self._lock = threading.Lock()
        self._out = sys.stdout.buffer

    def data(self, payload: bytes) -> None:
        with self._lock:
            if self.fmt == "raw":
                self._out.write(payload)
            elif self.fmt == "framed":
                self._out.write(bytes([KIND_DATA]) + struct.pack("<I", len(payload)) + payload)
            else:  # json
                line = json.dumps(
                    {"t": "data", "len": len(payload), "hex": payload.hex()}
                )
                self._out.write(line.encode() + b"\n")
            # Unbuffered on purpose: a passthrough that batches bytes is
            # useless for watching an interactive protocol.
            self._out.flush()

    def signal(self, state) -> None:
        with self._lock:
            if self.fmt == "raw":
                return  # raw stdout stays pure data; caller logs to stderr
            if self.fmt == "framed":
                payload = bytes(memoryview(state).cast("B"))
                self._out.write(
                    bytes([KIND_SIGNAL]) + struct.pack("<I", len(payload)) + payload
                )
            else:  # json
                record = {"t": "signal"}
                record.update(signals.to_dict(state))
                self._out.write(json.dumps(record).encode() + b"\n")
            self._out.flush()


# ── commands ──────────────────────────────────────────────────


def cmd_status(_args) -> int:
    print(f"backend:   {'windows-kmdf' if SUPPORTED else 'unsupported'}")
    print(f"supported: {SUPPORTED}")
    if not SUPPORTED:
        raise UnsupportedPlatform("GhostCOM requires Windows")
    try:
        with Control.open() as control:
            print("driver:    reachable")
            _print_version(control.version())
            print(f"ports:     {len(control.list_ports())}")
        return EXIT_OK
    except OSError:
        print("driver:    NOT reachable")
        raise


def cmd_version(_args) -> int:
    with Control.open() as control:
        _print_version(control.version())
    return EXIT_OK


def cmd_list(_args) -> int:
    with Control.open() as control:
        ports = control.list_ports()
    if not ports:
        print("No virtual ports.")
        return EXIT_OK
    print("PORT     COMPANION  COM-OPEN  COMPANION-OPEN")
    for p in ports:
        print(
            f"COM{p.port_number:<5} {p.companion_index:<10} "
            f"{'yes' if p.com_side_open else 'no':<9} "
            f"{'yes' if p.companion_side_open else 'no'}"
        )
    return EXIT_OK


def cmd_create(args) -> int:
    with Control.open() as control:
        # Persistent: the port must outlive this command.
        info = control.create_persistent_port(args.number)
    print(f"Created COM{info.port_number} (companion index {info.companion_index})")
    print(f"Destroy it with:  ghostcom destroy {info.companion_index}")
    return EXIT_OK


def cmd_destroy(args) -> int:
    with Control.open() as control:
        control.destroy_port(args.companion_index)
    print(f"Destroyed companion index {args.companion_index}")
    return EXIT_OK


def cmd_install_driver(args) -> int:
    """Hand the driver package to pnputil.

    No elevation is attempted: silently re-launching elevated from a CLI
    is worse than telling the user what to run. pnputil reports access
    denied clearly enough, so the failure path only adds the context it
    lacks.

    Takes a path rather than downloading. A tool that fetches a kernel
    driver over the network and installs it is a supply-chain surface
    worth being deliberate about, and today's builds are test-signed and
    would not load anyway.
    """
    if not SUPPORTED:
        raise UnsupportedPlatform("GhostCOM requires Windows")

    import os
    import subprocess

    directory = args.from_dir or os.environ.get("GHOSTCOM_DRIVER_PATH")
    if not directory:
        print(
            "ghostcom: no driver directory given.\n"
            "Pass --from <dir>, or set GHOSTCOM_DRIVER_PATH, pointing at an\n"
            "unpacked ghostcom-driver-<version>-<arch>.zip from the GitHub Release.",
            file=sys.stderr,
        )
        return EXIT_FAIL

    inf = os.path.join(directory, "ghostcom.inf")
    if not os.path.isfile(inf):
        print(f"ghostcom: no ghostcom.inf in {directory}", file=sys.stderr)
        return EXIT_FAIL

    print(f"Installing driver from {inf}")
    print("(requires an elevated prompt)\n")
    result = subprocess.run(["pnputil", "/add-driver", inf, "/install"])
    if result.returncode == 0:
        print("\nDriver installed. Check with: ghostcom status")
        return EXIT_OK

    print(
        f"\npnputil failed (exit {result.returncode}).\n\n"
        "Most likely:\n"
        "  - not running as Administrator\n"
        "  - the driver is test-signed and this machine lacks test signing:\n"
        "      bcdedit /set testsigning on   (reboot required)",
        file=sys.stderr,
    )
    return EXIT_FAIL


def cmd_passthrough(args) -> int:
    """Byte-for-byte passthrough: stdin -> port, port -> stdout."""
    if not SUPPORTED:
        raise UnsupportedPlatform("GhostCOM requires Windows")

    control = Control.open()
    owned = args.attach is None
    if owned:
        info = control.create_port(args.number)
        companion_index, port_number = info.companion_index, info.port_number
    else:
        match = next(
            (p for p in control.list_ports() if p.companion_index == args.attach), None
        )
        if match is None:
            raise GhostComError(
                0, f"no port with companion index {args.attach}; try `ghostcom list`"
            )
        companion_index, port_number = match.companion_index, match.port_number

    port = Port.open(companion_index, port_number)
    _stderr(
        f"{'created' if owned else 'attached to'} COM{port_number} "
        f"(companion {companion_index})"
    )

    if args.dtr or args.rts:
        port.set_signals(args.dtr, args.rts)
        _stderr(
            f"asserted dtr={args.dtr} rts={args.rts} (COM side sees DSR+DCD / CTS)"
        )

    # ASCII only in runtime output: Python encodes stderr with the
    # console codepage, and a default cp1252 console mojibakes an
    # em-dash. Not worth reconfiguring stdio over.
    _stderr("passthrough - stdin -> port, port -> stdout. Ctrl-C to stop.")

    try:
        _pump(port, args)
    finally:
        port.close()
        if owned:
            try:
                control.destroy_port(companion_index)
                _stderr(f"destroyed COM{port_number}")
            except OSError as exc:
                # Already reaped via the companion-close path — expected,
                # not a failure.
                _stderr(f"COM{port_number} already released ({exc})")
        else:
            _stderr(
                f"detached from COM{port_number} "
                "(the driver releases a port when its companion closes)"  # noqa: E501
            )
        control.close()
    return EXIT_OK


def _pump(port: Port, args) -> None:
    sink = _Sink(args.format)
    signals_on_stdout = args.format != "raw"
    watch_signals = args.signals or signals_on_stdout

    stop = threading.Event()
    reader = port.reader()

    def pump_out() -> None:
        while not stop.is_set():
            chunk = reader.read()
            if not chunk:
                return  # EOF, or cancelled during shutdown
            sink.data(chunk)

    def pump_signals() -> None:
        watcher = port.watcher()
        try:
            while not stop.is_set():
                state = watcher.wait()
                if state is None:
                    return  # cancelled during shutdown
                if signals_on_stdout:
                    sink.signal(state)
                else:
                    _stderr(f"signal {signals.summary(state)}")
        finally:
            watcher.close()

    threads = [threading.Thread(target=pump_out, daemon=True)]
    if watch_signals:
        threads.append(threading.Thread(target=pump_signals, daemon=True))
    for t in threads:
        t.start()

    if args.no_input:
        # Receive-only: there is no stdin to end the session, so wait on
        # the reader. Signalling a stop here would exit immediately and
        # receive nothing.
        _stderr("--no-input, receive only - Ctrl-C to stop.")
        try:
            while any(t.is_alive() for t in threads):
                for t in threads:
                    t.join(0.2)
        except KeyboardInterrupt:
            pass
        stop.set()
        port.cancel_io()
    else:
        writer = port.writer()
        try:
            while True:
                # read1, not read: read(n) blocks until it has all n
                # bytes or EOF, which would stall a passthrough until
                # 64KB accumulated. read1 returns whatever one raw read
                # yields, so bytes flow as they arrive.
                chunk = sys.stdin.buffer.read1(64 * 1024)
                if not chunk:
                    break  # stdin closed
                writer.write(chunk)
        except KeyboardInterrupt:
            pass
        finally:
            # A lone cancel races a reader that has not yet issued its
            # read: nothing would be pending, and the read that follows
            # would block forever. Set the flag AND keep cancelling
            # until the threads actually stop.
            stop.set()
            while any(t.is_alive() for t in threads):
                port.cancel_io()
                for t in threads:
                    t.join(0.01)
            writer.close()
    reader.close()


def _print_version(v) -> None:
    print(f"driver:    {v.major}.{v.minor}.{v.patch}")
    from ._wire import GCOM_PROTOCOL_VERSION_MAJOR

    print(
        f"protocol:  {v.protocol_major}.{v.protocol_minor} "
        f"(this build expects {GCOM_PROTOCOL_VERSION_MAJOR}.x)"
    )


# ── entry point ───────────────────────────────────────────────


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ghostcom",
        description="Create and inspect virtual COM ports (GhostCOM)",
    )
    parser.add_argument(
        "--number", type=int, default=0,
        help="port number to create for passthrough (0 auto-assigns)",
    )
    parser.add_argument(
        "--attach", type=int, metavar="COMPANION_INDEX",
        help="attach to an existing port instead of creating one. Note this "
             "does not keep the port alive: the driver releases a port when "
             "its companion handle closes.",
    )
    parser.add_argument(
        "--no-input", action="store_true",
        help="receive only; never write stdin to the port",
    )
    parser.add_argument(
        "--format", choices=("raw", "framed", "json"), default="raw",
        help="how to render the port's output on stdout (default: raw)",
    )
    parser.add_argument(
        "--signals", action="store_true",
        help="report serial signal changes. In raw mode these go to stderr, "
             "so stdout stays pure data; in framed/json they are records on "
             "stdout and this flag is implied.",
    )
    parser.add_argument("--dtr", action="store_true", help="assert companion-side DTR")
    parser.add_argument("--rts", action="store_true", help="assert companion-side RTS")

    sub = parser.add_subparsers(dest="command")
    sub.add_parser("status", help="report whether the driver is reachable")
    sub.add_parser("version", help="print the driver and protocol version")
    sub.add_parser("list", help="list active virtual ports")

    create = sub.add_parser("create", help="create a virtual COM port and exit")
    create.add_argument("--number", type=int, default=0,
                        help="COM port number to request (0 auto-assigns)")

    destroy = sub.add_parser("destroy", help="destroy a port by companion index")
    destroy.add_argument("companion_index", type=int)

    install = sub.add_parser(
        "install-driver", help="install the kernel driver from a local copy"
    )
    install.add_argument(
        "--from", dest="from_dir", metavar="DIR",
        help="directory holding ghostcom.inf; defaults to GHOSTCOM_DRIVER_PATH",
    )

    return parser


_COMMANDS = {
    "status": cmd_status,
    "version": cmd_version,
    "list": cmd_list,
    "create": cmd_create,
    "destroy": cmd_destroy,
    "install-driver": cmd_install_driver,
}


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    handler = _COMMANDS.get(args.command, cmd_passthrough)
    try:
        return handler(args)
    except UnsupportedPlatform as exc:
        print(f"ghostcom: {exc}", file=sys.stderr)
        return EXIT_UNSUPPORTED
    except GhostComError as exc:
        print(f"ghostcom: {exc}", file=sys.stderr)
        return EXIT_FAIL
    except OSError as exc:
        print(f"ghostcom: {exc}", file=sys.stderr)
        return EXIT_NO_DRIVER


if __name__ == "__main__":
    sys.exit(main())
