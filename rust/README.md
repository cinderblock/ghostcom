# ghostcom

Virtual COM port creation for Windows, backed by the GhostCOM KMDF
kernel driver.

## Status: control, data, and signals all work

Implemented and verified against a running driver:

- [`Control`] — open the control device, query the driver version,
  list ports, create and destroy ports
- [`wire`] — the `#[repr(C)]` request/response payloads
- [`ioctl`] — the `IOCTL_GCOM_*` control codes
- [`error`] — the crate's error type
- a `ghostcom` CLI (see below)

- [`Port`] — open a port's companion device and read/write bytes,
  with separate reader and writer halves for concurrent use
- [`SignalWatcher`] — block until the COM side changes baud, parity,
  DTR/RTS, flow control, or opens/closes the port; plus reading a
  snapshot and setting companion-side DTR/RTS

- fault injection — latch RX errors and cap the COM-side queue

That is **full coverage of the driver's IOCTL protocol**; the crate no
longer trails the Node binding.

**If you need a full GhostCOM integration right now, use the Node.js
package** — see [`node`](../node/) in the repository.

## Port lifetime

A port made with `Control::create_port` lasts no longer than the process that made
it: it is created on a control handle the binding keeps open for the
process's lifetime, with the driver's owned-by-handle flag. It goes away
when you call `Control::destroy_port`, when its companion closes after being opened,
or when the process exits or is killed, whichever comes first, so a crash
cannot leak it. `Control::create_persistent_port` makes one that outlives the process
instead (what `ghostcom create` uses); it stays until destroyed or until a
companion that opened it closes.

`Control::destroy_port` also removes the device record Windows keeps for the port
(its non-present PnP devnode and its COM Name Arbiter claim), so destroyed
ports don't pile up as phantom devices or exhaust COM numbers. Creating
and destroying ports, and opening a port's companion (`Port::open`,
`--attach`), need Administrator rights; listing ports doesn't. Any user
can open the COM side.

## CLI

A small binary for trying GhostCOM by hand. It sits behind the `cli`
feature so library consumers don't inherit `clap`:

```bash
cargo install ghostcom --features cli
```

```
ghostcom status                   # is the driver installed and reachable?
ghostcom version                  # driver and protocol version
ghostcom list                     # active virtual ports
ghostcom create [--number N]      # create a port (0 = auto-assign)
ghostcom destroy <companion-idx>  # tear one down
ghostcom install-driver --from DIR  # install the driver (needs Admin)
```

```console
$ ghostcom create --number 51
Created COM51 (companion index 51)
Destroy it with:  ghostcom destroy 51

$ ghostcom list
PORT     COMPANION  COM-OPEN  COMPANION-OPEN
COM51    51         no        no
```

### Passthrough (the default)

Run with no subcommand and it creates a port, then pipes bytes straight
through — stdin to the port, port to stdout:

```console
$ ghostcom --number 53
ghostcom: created COM53 (companion 53)
ghostcom: passthrough — stdin -> port, port -> stdout. Ctrl-C to stop.
```

**stdout carries port bytes and nothing else** — all status goes to
stderr — so redirection and pipelines do the obvious thing:

```bash
ghostcom --number 53 > capture.bin      # record what the app sends
producer | ghostcom --number 53         # feed the app
```

| Flag | Effect |
|------|--------|
| `--number N` | COM number to create (0 auto-assigns) |
| `--attach N` | Use an existing port by companion index instead of creating one |
| `--no-input` | Receive only; never write stdin to the port |
| `--signals` | Report serial configuration changes |
| `--format` | `raw` (default), `framed`, or `json` |
| `--dtr` / `--rts` | Assert companion-side DTR/RTS at startup |

> The driver releases a port when its companion handle closes, so a
> port does **not** outlive the `ghostcom` process — including one you
> reached with `--attach`. That is driver behaviour, not a CLI choice.

### Watching signals

The COM side configures the port as if it were real hardware. None of
that affects how bytes move, but all of it is observable — which is
often the whole reason to reach for a virtual port.

With `--signals` in raw mode, changes go to **stderr**, so stdout stays
byte-exact:

```console
$ ghostcom --number 61 --signals --no-input > capture.bin
ghostcom: signal #1 [com-open] 9600 8n1 dtr=0 rts=0 break=0
ghostcom: signal #2 [baud] 19200 8n1 dtr=0 rts=0 break=0
ghostcom: signal #16 [baud] 57600 8n1 dtr=0 rts=0 break=0
ghostcom: signal #29 [wait-mask] 57600 8n1 dtr=1 rts=0 break=0
```

That is the out-of-band option. To get everything on **one** stream
instead, pick a format that wraps the data:

`--format json` — newline-delimited JSON:

```json
{"t":"signal","seq":16,"changed":["baud"],"baud":115200,"dataBits":8,"parity":"even","stopBits":"1","dtr":true,"rts":true,"break":false,"waitMask":507}
{"t":"data","len":5,"hex":"4441544121"}
{"t":"signal","seq":44,"changed":["com-close"],"baud":115200,...}
```

`--format framed` — length-prefixed binary, for programs rather than
people:

```
[u8 kind][u32-le length][payload]

kind 0x01  DATA    payload = raw bytes from the port
kind 0x02  SIGNAL  payload = GcomSignalState exactly as the driver sent it
```

Records never interleave: the port reader and the signal watcher run on
separate threads but serialise through one sink.

### Other platforms

The crate and the CLI build and run on Linux and macOS, where they
compile against an `unsupported` backend: every operation returns
`Error::UnsupportedPlatform`, and the CLI exits with code 3 and a clear
message. This keeps the platform-neutral layers honest and is enforced
in CI — it does not mean GhostCOM works there. See
`plans/linux-macos-implementation.md`.

## Driver binaries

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

The packaging mechanism exists: `bun run scripts/build.ts stage:driver`
copies driver binaries into `driver/<arch>/` at pack time, and
`Cargo.toml`'s `include` ships them. They are absent from a source
checkout — build them with `bun run build:driver` at the repository
root.

## Protocol

`driver/windows/src/ioctls.h` in the monorepo is the canonical definition of
the protocol. The types in this crate mirror it by hand, as does
`node/addon/src/wire.rs`. Any change must be applied to all three,
and an incompatible change must bump `wire::GCOM_PROTOCOL_VERSION_MAJOR`.

`wire.rs` and `ioctl.rs` here are deliberately kept textually close to
the addon's copies so that the eventual convergence — where the addon
depends on this crate rather than duplicating it — is a clean diff.

## License

MIT
