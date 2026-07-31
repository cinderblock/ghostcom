# GhostCOM Rust CLI

## Goal

A small standalone binary for trying GhostCOM out by hand — create a
port, watch what an external app does to it, pump bytes through it —
without writing any code or booting Node.

Building it necessarily lifts `src/rust` out of skeleton status: the
crate currently has zero I/O, so the CLI's foundation *is* the crate's
real implementation (control device, companion device, signals). That
is deliberate — it is also the work that later lets the napi addon
depend on this crate instead of duplicating `wire.rs`.

## Environment / context

- Crate: `src/rust`, package name `ghostcom`, currently protocol types
  only (`wire.rs`, `ioctl.rs`, `error.rs`), zero dependencies.
- Reference implementation to mirror: the napi addon's Windows backend
  at `src/node/addon/src/platform/windows/` (~800 lines across
  `mod.rs`, `overlapped.rs`, `handle.rs`, `error.rs`). It is proven
  against the driver and should be followed rather than reinvented.
- Driver is installed on this dev machine, so every stage can be
  verified for real rather than only compiled.
- `src/driver/src/ioctls.h` remains canonical for the protocol.

## Decisions already made (don't re-ask)

1. **Scope: the full stack** — control ops, signal notifications, and
   data bytes, all selectable by CLI options.
2. **Default behaviour**: a short startup print (what port was created /
   attached, driver version), then straight into **byte-for-byte
   passthrough** — stdin → port, port → stdout, nothing added.
3. **Optional wrapped modes**: flags that frame the stream so signal
   and control events travel alongside the data, instead of needing a
   fully in-band/out-of-band split. Raw passthrough stays the default.
4. **Cross-platform**: compiles and runs on Linux/macOS/Windows, and is
   built for all three in CI. Functional only on Windows; elsewhere it
   exits with a clear "Windows-only today, Unix backends planned"
   message. Matches the `PortBackend` roadmap in
   `plans/linux-macos-implementation.md`.
5. **Placement**: inside `src/rust` as an optional `cli` feature with a
   `[[bin]]` gated by `required-features = ["cli"]`. Rationale: one
   crate to publish, `cargo install ghostcom --features cli` works, and
   library consumers do not inherit `clap` in their dependency tree.
   A separate `src/cli` package was considered and rejected as a fourth
   thing to version and publish for no benefit.
6. **Dependencies**: the crate stops being dependency-free. `windows`
   0.58 (target-gated to Windows, same version and features as the
   addon so behaviour matches) and `clap` 4 (behind the `cli` feature).
   This is exactly the condition `Cargo.toml` said it was waiting for.

## Design

### Crate layout

```
src/rust/src/
  lib.rs          re-exports; feature-gated module wiring
  error.rs        Error/Result  (extended with Unsupported, DeviceError)
  wire.rs         protocol payloads      (unchanged, mirrored from addon)
  ioctl.rs        IOCTL codes            (unchanged, mirrored from addon)
  sys/
    mod.rs        cfg dispatch + the small trait the upper layers use
    windows/      handle, overlapped, device open, DeviceIoControl
    unsupported.rs every op returns Error::UnsupportedPlatform
  control.rs      GCOMControl: status, version, list, create, destroy
  port.rs         companion device: open, read, write
  signals.rs      signal snapshot, set, and the inverted-call watcher
  bin/
    ghostcom.rs   the CLI (feature = "cli")
    framing.rs    output framing for the non-raw modes
```

### CLI surface

```
ghostcom                          # default: create a port, passthrough
ghostcom status                   # is the driver loaded? version?
ghostcom list                     # active virtual ports
ghostcom create [--number N]      # create and print, then exit
ghostcom destroy <companion-idx>  # tear one down
ghostcom attach <companion-idx>   # passthrough on an existing port
```

Passthrough options (apply to the default command and `attach`):

| Flag | Effect |
|------|--------|
| *(none)* | Raw byte-for-byte passthrough |
| `--format framed` | Length-prefixed binary records carrying data + signals |
| `--format json` | Newline-delimited JSON, human-readable |
| `--signals` | Include signal-change records (implied by non-raw formats) |
| `--no-input` | Receive only; never write stdin to the port |
| `--hex` | Render data as hex rather than raw bytes (implies non-raw) |

### Framing (`--format framed`)

Little-endian, no magic/version header on every record — the mode is
chosen by the caller, so per-record overhead stays minimal:

```
[u8 kind][u32 length][payload ...]

kind 0x01 DATA    payload = raw bytes from the port
kind 0x02 SIGNAL  payload = GcomSignalState, as sent by the driver
kind 0x03 EVENT   payload = u8 event id (com-open / com-close)
```

`--format json` emits one object per line instead:
`{"t":"data","bytes":"<hex>"}`, `{"t":"signal","baud":115200,...}`,
`{"t":"event","event":"com-open"}`.

## Plan / steps

Staged so each phase is independently verifiable against the live
driver, rather than one big unverifiable drop.

- [x] **Phase 1 — foundation + control ops.** DONE.
      `sys/` layer (device open, `DeviceIoControl`, unsupported stub),
      `control.rs`, extended error type, and the CLI's `status` /
      `version` / `list` / `create` / `destroy`.
      **Verified against the running driver**: `create --number 51`
      produced COM51, `list` showed it, Windows' own
      `[System.IO.Ports.SerialPort]::getportnames()` enumerated COM51
      (so it is a real port, not just a driver-table entry), `destroy`
      removed it, and the zombie check came back clean.
      Also verified: `cargo check` passes for
      `x86_64-unknown-linux-gnu` and `x86_64-apple-darwin`, and clippy
      is clean with `--all-targets --all-features -D warnings`.
- [x] **Phase 2 — data passthrough.** DONE.
      `Overlapped` context, `Device::read`/`write_all`/`cancel_io`,
      `port.rs` with split reader/writer halves, and the default
      passthrough mode with `--number` / `--attach` / `--no-input`.
      **Verified bidirectionally against the running driver**: stdin
      `PING2` reached a `System.IO.Ports.SerialPort` opened on COM59,
      that port's `PONG2` came back out of the CLI's stdout, and stdout
      contained *exactly* those 5 bytes and nothing else. Clean
      teardown, no zombies.
- [x] **Phase 3 — signals + framed/json modes.** DONE.
      `signals.rs` (inverted-call watcher, snapshot, set DTR/RTS),
      `framing.rs` (raw/framed/json sinks), and
      `--format` / `--signals` / `--dtr` / `--rts`.
      **Verified against the running driver** by driving a
      `System.IO.Ports.SerialPort` from PowerShell:
      - `--format json` captured `com-open`, baud 9600→115200, parity
        →even, `dtr`, `rts`, a `data` record (`hex":"4441544121"` =
        `DATA!`), and `com-close`, correctly interleaved.
      - `--signals` in raw mode put the signal log on stderr while
        stdout held *exactly* the 8 bytes `RAWBYTES` — the out-of-band
        option.
      - `--format framed` decoded to 15 records consuming
        **865/865 bytes exactly**, 56-byte signal payloads
        (`sizeof(GcomSignalState)`), `0x100` com-open → `0x1` baud →
        DATA → `0x200` com-close.
      `--hex` from the original sketch was dropped: `json` already
      renders data as hex, so it would have been a second way to say
      the same thing.
- [ ] **Phase 4 — cross-platform + CI.** `unsupported.rs`, build the
      binary for Linux/macOS/Windows in CI, ship it in the release
      bundles.

## Findings / gotchas

- The addon's `SendHandle` exists because the `windows` crate does not
  impl `Send`/`Sync` for `HANDLE`. The CLI will need the same thing as
  soon as the reader runs on its own thread (Phase 2).
- `list_ports` uses a fixed 64-entry buffer because that is the driver's
  `GCOM_MAX_PORTS` cap. Mirror that constant rather than guessing.
- The control device is opened **synchronously**, the companion device
  **overlapped** — see `open_device_sync` vs `open_device_overlapped`.
  Mixing these up produces hangs, not errors.
- Adding `windows` + `clap` means `cargo package` output grows and the
  crate is no longer trivially auditable; keep `clap` strictly behind
  the `cli` feature so library consumers are unaffected.

### Phase 2 findings

- **A lone `cancel_io()` is not a shutdown mechanism.** It races the
  reader: if the cancel lands before the reader thread has issued its
  first `ReadFile`, nothing is pending, the cancel is a no-op, and the
  read that follows blocks forever. This hung reproducibly with
  `printf x | ghostcom --attach N`, where stdin EOFs almost instantly;
  a 25-second producer masked it completely. Shutdown now sets an
  `AtomicBool` *and* re-issues `cancel_io()` until the thread reports
  finished, so whichever side wins the race, one path catches it.
  Verified 5/5 clean exits after the fix.
- **A cancelled read reports `ERROR_OPERATION_ABORTED` (995), not
  success with zero bytes.** Mapped to `Ok(0)` so the normal shutdown
  path stops printing an alarming error on every exit.
- **The driver releases a port when its companion handle closes.**
  Confirmed directly: create COM55 with `ghostcom create` (which only
  touches the control device), attach to it, exit — the port is gone.
  So `--attach` cannot "leave the port alone", and the CLI no longer
  claims it does. The upside is that Ctrl-C does not leak ports.
- **`windows::core::Error` carries an HRESULT, not a Win32 code.**
  Passing it straight to `io::Error::from_raw_os_error` prints
  "os error -2147023728" where a reader expects 1168. `os_error()` now
  unwraps `HRESULT_FROM_WIN32`.
- `Overlapped` is `Send` but deliberately **not** `Sync` — two threads
  sharing one OVERLAPPED would race the kernel's completion write.
  Each half of a `Port` owns its own.

### Phase 3 findings

- **Companion IOCTLs must go through an overlapped path.**
  `Device::ioctl` passes a null OVERLAPPED, which is only correct for a
  handle opened synchronously (the control device). Doing that to a
  handle opened `FILE_FLAG_OVERLAPPED` — every companion device — is
  undefined and hangs. Added `ioctl_overlapped`; `get_signals`,
  `set_signals` and the inverted-call wait all use it.
- **`cargo` auto-discovers every `src/bin/*.rs` as its own binary**, so
  a helper module beside `ghostcom.rs` was compiled as a second crate
  and failed with "main function not found". The CLI now lives in
  `src/bin/ghostcom/{main.rs,framing.rs}`.
- **The driver's `changed_mask` is approximate.** A single
  `SetCommState` from the COM side produces several notifications, and
  a parity change can arrive flagged `baud`. Sequence numbers also skip
  values. Report the mask as-is rather than trying to normalise it —
  the full snapshot in each record is the reliable part.
- Signal records and data records share one stdout, so both threads
  emit through a single mutex-guarded sink. The framed decode
  consuming exactly 865/865 bytes is what proves records never
  interleave.

## Not implemented

The Node binding still exposes two things this crate does not:
`IOCTL_GCOM_INJECT_RX_ERRORS` (error injection) and
`IOCTL_GCOM_SET_DROP_POLICY`. Neither is needed for "trying basic
things", so they are deliberately left out for now.

## Progress log

- [x] Design settled with the user (scope, default behaviour,
      cross-platform meaning, placement).
- [x] Phase 1 — control ops, verified end to end against the driver.
- [x] Phase 2 — data passthrough, verified bidirectionally.
- [x] Phase 3 — signals + framed/json modes, all three verified.
- [x] Phase 4 (CI half) — `check-rust-portability` job builds the crate
      and CLI on ubuntu + macOS and asserts the binary exits 3 with an
      "unsupported" message. The CLI is also uploaded as a CI artifact.
      Still to do: include it in the release bundles.

## Verified vs unverified

Verified locally against the live driver: everything in Phase 1 (see
above). Verified by cross-compilation only: the Linux/macOS builds
typecheck — the *runtime* assertion that the CLI exits 3 there has
never actually run, and will first execute in CI.

## Things not to do

- Don't reinvent the Windows I/O layer — mirror the addon's, which is
  proven against this driver.
- Don't put `clap` in the crate's unconditional dependencies.
- Don't make the default mode do anything clever to the byte stream.
  Raw means raw; framing is opt-in.
- Don't leave ports behind when the CLI exits — the test suite's zombie
  problem (see ATTEMPTS.md) applies here too.
