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
src/python/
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

src/go/
  go.mod                 module github.com/cinderblock/node-null/src/go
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

- [ ] 1. Python: wire structs + size assertions, verified against the
      known-good sizes (`GcomSignalState` == 56).
- [ ] 2. Python: `_win.py` device layer (sync control handle, overlapped
      companion handle — mixing these up hangs; see plans/rust-cli.md).
- [ ] 3. Python: `Control`, `Port`, signals, CLI.
- [ ] 4. Python: verify against the live driver — create/list/destroy,
      bidirectional bytes, signal capture.
- [ ] 5. Go: same sequence.
- [ ] 6. Wire both into `scripts/build.ts` (`build:python`, `build:go`,
      `pack:*`) and into CI.
- [ ] 7. Publish plumbing: PyPI metadata, Go module path/tagging.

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

## Things not to do

- Don't add a compiled extension to either binding. See decision 1.
- Don't invent a new API vocabulary per language.
- Don't publish anything: signing is not ready, and nothing here is
  publishable until it is.
