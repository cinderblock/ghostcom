# ghostcom (Go)

Virtual COM port creation for Windows, backed by the GhostCOM KMDF
kernel driver.

Create fake serial ports that appear as real COM ports to the operating
system. External applications open and use them as if they were physical
serial devices, while your Go code drives the other end.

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

```bash
go get github.com/cinderblock/ghostcom/go
```

> The trailing `/go` is the repo's top-level `go/` directory. A vanity
> domain would not shorten it further — the `go-import` meta tag maps a
> prefix to a repository *root*, so a subdirectory always survives into
> the import path.

## Pure Go, no cgo, no dependencies

`go.mod` has no `require` block. Everything the binding needs is
`syscall` plus a few kernel32, setupapi, cfgmgr32 and newdev entry points
resolved with `LazyDLL`, so
there is no cgo toolchain to arrange and nothing to vendor. It
cross-compiles to every target — verified for `linux/amd64`,
`darwin/arm64` and `windows/arm64` — and ARM64 comes free.

## Usage

```go
control, err := ghostcom.OpenControl()
if err != nil { return err }
defer control.Close()

created, err := control.CreatePort(10)      // 0 auto-assigns
if err != nil { return err }
defer control.DestroyPort(created.CompanionIndex)

port, err := ghostcom.OpenPort(created.CompanionIndex, created.PortNumber)
if err != nil { return err }
defer port.Close()

writer, _ := port.Writer()
defer writer.Close()
writer.Write([]byte("hello from go\r\n"))

reader, _ := port.Reader()
defer reader.Close()
buf := make([]byte, 4096)
n, err := reader.Read(buf)                  // blocks until bytes arrive
```

Watching what the external application does to the port:

```go
watcher, _ := port.Watcher()
defer watcher.Close()
for {
    state, err := watcher.Wait()
    if err != nil || state == nil {         // nil == cancelled
        break
    }
    fmt.Println(state.Summary())
    // #16 [baud] 57600 8n1 dtr=0 rts=1 break=0
}
```

Setting companion-side signals (null-modem crossover — DTR here shows up
as DSR + DCD on the COM side, RTS as CTS):

```go
port.SetSignals(true, true)
```

## Port lifetime

A port made with `CreatePort` lasts no longer than the process that made
it: it is created on a control handle the binding keeps open for the
process's lifetime, with the driver's owned-by-handle flag. It goes away
when you call `DestroyPort`, when its companion closes after being opened,
or when the process exits or is killed, whichever comes first, so a crash
cannot leak it. `CreatePersistentPort` makes one that outlives the process
instead (what `ghostcom create` uses); it stays until destroyed or until a
companion that opened it closes.

`DestroyPort` also removes the device record Windows keeps for the port
(its non-present PnP devnode and its COM Name Arbiter claim), so destroyed
ports don't pile up as phantom devices or exhaust COM numbers. Creating
and destroying ports, and opening a port's companion (`OpenPort`,
`--attach`), need Administrator rights; listing ports doesn't. Any user
can open the COM side.

## Command line

```bash
go install github.com/cinderblock/ghostcom/go/cmd/ghostcom@latest
```

Mirrors the Rust and Python CLIs exactly — same subcommands, same flags,
same output — so documentation transfers between bindings.

```
ghostcom status                   # is the driver installed and reachable?
ghostcom version                  # driver and protocol version
ghostcom list                     # active virtual ports
ghostcom create [--number N]      # create a port
ghostcom destroy <companion-idx>  # tear one down
ghostcom install-driver --from DIR  # install the driver (needs Admin)
ghostcom [--number N]             # create a port, then pipe bytes through
```

With no subcommand it creates a port and pipes bytes through: stdin to
the port, port to stdout. **Status output goes to stderr**, so stdout
carries port bytes and nothing else:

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
`--format framed` emits `[u8 kind][u32-le length][payload]`, byte-identical
to the Rust and Python CLIs.

## Notes

- **Do not marshal the wire structs with `encoding/binary`.** They carry
  unexported padding fields to match the driver's C layout, and
  `binary.Read` panics on those ("reflect.Value.SetUint using value
  obtained using unexported field"). `SignalState` implements
  `encoding.BinaryMarshaler`/`BinaryUnmarshaler`; use those.
- The driver releases a port when its companion handle closes, so a port
  does not outlive the process holding it — including one reached with
  `--attach`. See [Port lifetime](#port-lifetime) for one never opened.
- The driver's `changed_mask` is approximate: one `SetCommState` from the
  COM side produces several notifications, and a parity change can arrive
  flagged `baud`. The snapshot in each record is the reliable part.
- `init()` asserts every wire struct's size against the driver's protocol
  and panics on a mismatch, rather than silently misparsing.

## Other platforms

The package and command build and run on Linux and macOS, where
`Supported` is `false` and every operation returns
`ErrUnsupportedPlatform`. GhostCOM is Windows-only today; see
`plans/linux-macos-implementation.md`.

## License

MIT
