# Python and Go bindings

## Goal

Have every language binding built and working **before** the code
signing keys arrive, so that the day they land the only remaining work
is signing + publishing, not writing code.

## Decisions already made (don't re-ask)

1. **Both bindings are "pure" — no compiled artifact of their own.**
   - Python: `ctypes` over the Win32 API. No C extension, no PyO3.
   - Go: `golang.org/x/sys/windows`. No cgo.

   This is the single most important choice here. The driver is the
   only thing that needs signing and the only thing that is
   architecture-specific. If a binding also shipped a compiled
   extension it would drag in a build matrix (Python ABI × version ×
   arch; cgo toolchains) for no benefit — all these bindings do is
   `DeviceIoControl` against a device the driver already published.
   Pure bindings mean **one universal artifact each**, and ARM64 comes
   free.

2. **Each binding mirrors the Rust crate's shape**: a `Control` for the
   control device, a `Port` for a companion device, signal watching,
   and a small CLI. Same vocabulary everywhere so the docs transfer.

3. **Each binding asserts its struct sizes at import/init time.** This
   is the cheap half of the protocol-sync check the monorepo plan asked
   for and never got. `GcomSignalState` is 56 bytes; a mismatch means
   the binding was built against a different `ioctls.h` and should fail
   loudly rather than silently misparse.

4. Driver binaries stage into each package's gitignored `driver/`, the
   same as npm and Cargo.

## Layout

```
python/
  pyproject.toml         pure wheel, os marker win32
  README.md
  ghostcom/
    __init__.py          public API
    _wire.py             ctypes Structures mirroring ioctls.h
    _ioctl.py            CTL_CODE + IOCTL_GCOM_* constants
    _win.py              CreateFileW / DeviceIoControl / overlapped
    control.py, port.py, signals.py
    __main__.py          `python -m ghostcom` CLI
  driver/                staged at publish (gitignored)

go/
  go.mod                 module github.com/cinderblock/node-null/go
  README.md
  ghostcom.go            public API
  wire_windows.go        struct definitions + size asserts
  ioctl_windows.go       CTL_CODE + constants
  sys_windows.go         syscall wrappers
  sys_other.go           build-tagged stub for non-Windows
  cmd/ghostcom/main.go   CLI
  driver/                staged at publish (gitignored)
```

## Plan / steps

- [x] 1–4. **Python binding.** DONE. ctypes wire structs with size
      assertions, `_win.py` device layer, `Control`/`Port`/signals, and
      a CLI mirroring the Rust one.
      **Verified against the live driver**: create/list/destroy with
      Windows enumerating COM70; JSON capture of com-open, baud
      9600→115200, dtr, a data record (`505954484f4e21` = `PYTHON!`)
      and com-close; bidirectional passthrough with stdin reaching the
      COM side and stdout holding exactly `BACK-TO-GO`.
- [x] 5. **Go binding.** DONE. Same surface, no cgo, no module
      dependencies. Verified: COM80 enumerated by Windows;
      bidirectional passthrough; signals on stderr showing
      baud 9600→57600 and rts; framed output decoding to 11 records
      consuming exactly 623/623 bytes.
- [x] 6a. Wired into `scripts/build.ts`: `build:python`, `build:go`,
      `pack:python`, `pack:go`, and `stage:driver` now covers all four
      packages. Verified the Python binding resolves the *staged*
      bundle (`from_source_tree: False`), which validates the publish
      layout end to end.
- [x] 6c. **Full protocol parity.** All four bindings now expose
      fault injection and the RX drop policy, so every binding covers
      the driver's complete IOCTL set. Verified against the live driver
      in all three new bindings; Rust and Go compute identical masks
      (error=0x0c, event=0x80) from the same ergonomic input, which is
      the cross-binding consistency check.
- [ ] 6b. CI: add Python and Go to `build.yml`. **Next.**
- [ ] 7. Publish plumbing: PyPI trusted publishing, Go module tagging.

## Findings / gotchas

- **The control device is opened synchronously, the companion device
  overlapped.** A synchronous `DeviceIoControl` on an overlapped handle
  is undefined and hangs rather than erroring. This cost real time in
  the Rust crate; both new bindings must get it right from the start.
- `GcomSignalState` is **56 bytes**, confirmed empirically: the Rust
  CLI's framed output produced 56-byte signal payloads.
- The driver releases a port when its companion handle closes, so no
  binding can hand out a port that outlives its process.
- The driver's `changed_mask` is approximate — one `SetCommState`
  produces several notifications and a parity change can arrive flagged
  `baud`. Surface it as-is.

### Found while building

- **Go's `encoding/binary` panics on structs with unexported fields**
  ("reflect.Value.SetUint using value obtained using unexported
  field"). The wire structs carry explicit padding to match the
  driver's C layout, so `binary.Read` blew up the instant the first
  signal arrived. Replaced with direct memory copies — also more
  correct, since `binary.Read` would byte-swap on a big-endian host but
  the driver emits native-endian structs, not a defined-endian wire
  format. `SignalState` implements `encoding.BinaryMarshaler` so
  callers have a safe way to forward a snapshot.
- **`syscall.CreateEvent` is not exported on Windows** — it lives in
  `golang.org/x/sys`. Resolved through `LazyDLL` instead, which kept
  the module dependency-free.
- **Python's `sys.stdin.buffer.read(n)` blocks until it has all n
  bytes.** That would stall a passthrough until 64KB accumulated;
  `read1` returns what one raw read yields.
- **`spawnSync(..., {shell: true})` mangles quoted arguments on
  Windows** — cmd.exe re-parses the command line. `scripts/build.ts`
  now takes a `shell` parameter so `python -c "..."` can bypass it.
- Python encodes stderr with the console codepage, so an em-dash
  mojibakes on a default cp1252 console. CLI runtime output is ASCII.

## Things not to do

- Don't add a compiled extension to either binding. See decision 1.
- Don't invent a new API vocabulary per language.
- Don't publish anything: signing is not ready, and nothing here is
  publishable until it is.
