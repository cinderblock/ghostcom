# ghostcom

Virtual COM port creation for Windows, backed by the GhostCOM KMDF
kernel driver.

Create fake serial ports that appear as real COM ports to the operating
system. External applications open and use them as if they were physical
serial devices, while your Python code controls the other end.

> ### ⚠️ Requires a kernel driver, installed separately
>
> GhostCOM needs a Windows kernel-mode driver. It is **not bundled with
> this package** — it is a system-wide, administrator-installed
> singleton shared by every GhostCOM binding, so it ships once as its
> own asset rather than four times inside four packages.
>
> Without it, every operation fails with a message telling you this.
>
> **The driver is not code-signed yet.** Current builds are test-signed,
> which means loading one requires `bcdedit /set testsigning on` (a
> reboot, and Secure Boot off). Until production signing is in place
> this is a development-only package. Progress:
> [Signing](https://github.com/cinderblock/ghostcom#signing).

## Pure Python, no compiled extension

This binding is `ctypes` over the Win32 API. There is no C extension,
no PyO3, no build step — so it ships as **one universal wheel** rather
than a matrix of Python version × ABI × architecture. The driver is the
only architecture-specific piece, and ARM64 comes free.

## Usage

```python
from ghostcom import Control, Port

with Control.open() as control:
    info = control.create_port(10)          # 0 auto-assigns
    print(f"created COM{info.port_number}")

    with Port.open(info.companion_index, info.port_number) as port:
        writer = port.writer()
        reader = port.reader()

        writer.write(b"hello from python\r\n")
        data = reader.read()                # blocks until bytes arrive
        print("got", data)

    control.destroy_port(info.companion_index)
```

Watching what the external application does to the port:

```python
with Port.open(companion_index) as port:
    watcher = port.watcher()
    while (state := watcher.wait()) is not None:
        print(ghostcom.signals.summary(state))
        # #16 [baud] 115200 8n1 dtr=1 rts=0 break=0
```

Setting companion-side signals (null-modem crossover — DTR here shows
up as DSR + DCD on the COM side, RTS as CTS):

```python
port.set_signals(dtr=True, rts=True)
```

## Port lifetime

A port made with `create_port` lasts no longer than the process that made
it: it is created on a control handle the binding keeps open for the
process's lifetime, with the driver's owned-by-handle flag. It goes away
when you call `destroy_port`, when its companion closes after being opened,
or when the process exits or is killed, whichever comes first, so a crash
cannot leak it. `create_persistent_port` makes one that outlives the process
instead (what `ghostcom create` uses); it stays until destroyed or until a
companion that opened it closes.

`destroy_port` also removes the device record Windows keeps for the port
(its non-present PnP devnode and its COM Name Arbiter claim), so destroyed
ports don't pile up as phantom devices or exhaust COM numbers. Creating
and destroying ports, and opening a port's companion (`Port.open`,
`--attach`), need Administrator rights; listing ports doesn't. Any user
can open the COM side, with plain `open()` too.

## Command line

The package installs a `ghostcom` script, and also runs as
`python -m ghostcom`. It mirrors the Rust crate's CLI exactly — same
subcommands, same flags, same output — so documentation transfers
between bindings.

```
ghostcom status                   # is the driver installed and reachable?
ghostcom version                  # driver and protocol version
ghostcom list                     # active virtual ports
ghostcom create [--number N]      # create a port
ghostcom destroy <companion-idx>  # tear one down
ghostcom install-driver --from DIR  # install the driver (needs Admin)
ghostcom [--number N]             # create a port, then pipe bytes through
```

```console
$ ghostcom create --number 70
Created COM70 (companion index 70)
Destroy it with:  ghostcom destroy 70

$ ghostcom list
PORT     COMPANION  COM-OPEN  COMPANION-OPEN
COM70    70         no        no
```

With no subcommand it creates a port and pipes bytes straight through:
stdin to the port, port to stdout. **Status output goes to stderr**, so
stdout carries port bytes and nothing else:

```bash
ghostcom --number 53 > capture.bin      # record what the app sends
producer | ghostcom --number 53         # feed the app
```

| Flag | Effect |
|------|--------|
| `--number N` | COM number to create (0 auto-assigns) |
| `--attach N` | Use an existing port by companion index |
| `--no-input` | Receive only; never write stdin to the port |
| `--signals` | Report serial configuration changes |
| `--format` | `raw` (default), `framed`, or `json` |
| `--dtr` / `--rts` | Assert companion-side DTR/RTS at startup |

`--signals` in raw mode logs to stderr, keeping stdout byte-exact.
`--format json` emits newline-delimited records instead:

```json
{"t": "signal", "seq": 16, "changed": ["baud"], "baud": 115200, ...}
{"t": "data", "len": 7, "hex": "505954484f4e21"}
```

`--format framed` emits `[u8 kind][u32-le length][payload]`, byte-identical
to the Rust CLI's framing.

## Notes

- The driver releases a port when its companion handle closes, so a
  port does **not** outlive the process holding it — including one
  reached with `--attach`. That is driver behaviour, not a binding
  choice. See [Port lifetime](#port-lifetime) for one never opened.
- The driver's `changed_mask` is approximate: one `SetCommState` from
  the COM side produces several notifications, and a parity change can
  arrive flagged `baud`. The full snapshot in each record is the
  reliable part.
- Importing the package verifies its `ctypes` structure sizes against
  the driver's protocol and fails loudly on a mismatch, rather than
  silently misparsing every field.

## Other platforms

The package imports on Linux and macOS, where `SUPPORTED` is `False`
and every operation raises `UnsupportedPlatform`. GhostCOM is
Windows-only today; see `plans/linux-macos-implementation.md`.

## License

MIT
