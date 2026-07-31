# ghostcom

Virtual COM port creation for Windows, backed by the GhostCOM KMDF
kernel driver.

## Status: control ops and the data path work; signals still to come

Implemented and verified against a running driver:

- [`Control`] — open the control device, query the driver version,
  list ports, create and destroy ports
- [`wire`] — the `#[repr(C)]` request/response payloads
- [`ioctl`] — the `IOCTL_GCOM_*` control codes
- [`error`] — the crate's error type
- a `ghostcom` CLI (see below)

- [`Port`] — open a port's companion device and read/write bytes,
  with separate reader and writer halves for concurrent use

**Not implemented yet**: watching signal changes (baud, DTR/RTS, flow
control) and the framed output modes that carry them alongside data.
Those are being extracted incrementally from the Node binding's
napi-rs addon, which today holds the complete implementation. Progress
is tracked in `plans/rust-cli.md`.

**If you need a full GhostCOM integration right now, use the Node.js
package** — see [`src/node`](../node/) in the repository.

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

> The driver releases a port when its companion handle closes, so a
> port does **not** outlive the `ghostcom` process — including one you
> reached with `--attach`. That is driver behaviour, not a CLI choice.

Framed and JSON output modes carrying signal changes alongside the data
are not implemented yet (phase 3 of `plans/rust-cli.md`).

### Other platforms

The crate and the CLI build and run on Linux and macOS, where they
compile against an `unsupported` backend: every operation returns
`Error::UnsupportedPlatform`, and the CLI exits with code 3 and a clear
message. This keeps the platform-neutral layers honest and is enforced
in CI — it does not mean GhostCOM works there. See
`plans/linux-macos-implementation.md`.

## Driver binaries

> **Not published yet.** This crate is not on crates.io. Publishing is
> blocked on driver code signing, which has not been set up — a driver
> bundled today would be test-signed and would not load without
> `bcdedit /set testsigning on`.

The packaging mechanism exists: `bun run scripts/build.ts stage:driver`
copies driver binaries into `driver/<arch>/` at pack time, and
`Cargo.toml`'s `include` ships them. They are absent from a source
checkout — build them with `bun run build:driver` at the repository
root.

## Protocol

`src/driver/src/ioctls.h` in the monorepo is the canonical definition of
the protocol. The types in this crate mirror it by hand, as does
`src/node/addon/src/wire.rs`. Any change must be applied to all three,
and an incompatible change must bump `wire::GCOM_PROTOCOL_VERSION_MAJOR`.

`wire.rs` and `ioctl.rs` here are deliberately kept textually close to
the addon's copies so that the eventual convergence — where the addon
depends on this crate rather than duplicating it — is a clean diff.

## License

MIT
