# GhostCOM — Claude Instructions

## ATTEMPTS.md — READ IT FIRST

**Before making any driver changes, read `ATTEMPTS.md` in the project root.**

This project involves Windows kernel driver development which requires frequent
reboots. Sessions get interrupted, context is lost, and the same mistakes get
repeated. ATTEMPTS.md is the institutional memory.

### Before starting work:
1. Read the latest entries in ATTEMPTS.md
2. Check what version of the driver is currently loaded (`sc.exe query GhostCOM`)
3. Check for zombie services (`sc.exe qc GhostCOM` — look for `START_TYPE: 4 DISABLED` or errors)
4. Check the PnP device status: `pnputil /enum-devices /deviceid "Root\GhostCOM"`

### After completing work:
1. Update ATTEMPTS.md with what was tried and what happened
2. Include the specific error codes and their meanings
3. Note whether a reboot is needed and why

### When debugging driver issues:
1. Check ATTEMPTS.md for whether this exact error has been seen before
2. Don't guess at NTSTATUS codes — look them up in the WDK headers
3. `0xC020020F` is NOT `STATUS_WDF_INCOMPATIBLE_FRAMEWORK_VERSION` — it's `STATUS_WDF_PARENT_ASSIGNMENT_NOT_ALLOWED`. We wasted hours on this.

## Critical Rules

### NEVER call `sc.exe delete GhostCOM`
It creates an unstoppable zombie service that blocks all future installs until
reboot. Use `pnputil /remove-device` + `pnputil /delete-driver /uninstall` instead.
The `scripts/uninstall-driver.ps1` does this correctly.

### NEVER call `sc.exe stop GhostCOM`
PnP kernel drivers return error 1052 ("control not valid") even when marked
STOPPABLE. Use `devcon restart` or `pnputil /remove-device` instead.

### Driver update sequence (no reboot needed if done correctly):
```
1. pnputil /remove-device <instance-id>     # tears down PnP device
2. pnputil /delete-driver oem##.inf /uninstall  # removes from store
3. Build new driver
4. pnputil /add-driver ghostcom.inf /install    # or devcon install
```

If step 1 or 2 creates a zombie → reboot is the only fix.

### The build system
This is a Bun **workspace monorepo**. Root scripts delegate to
`scripts/build.ts` — run `bun run scripts/build.ts help` for the list.
- Everything: `bun run build` (driver → node → rust)
- Driver: `bun run build:driver` → `scripts/build-driver.ps1`
  (handles MSBuild + signing + catalog)
- Node binding: `bun run build:node`, or inside `node/`:
  `bunx napi build --manifest-path addon/Cargo.toml --release -o addon`
  followed by `bunx tsc -p tsconfig.json`
- Rust crate: `bun run build:rust`
- Typecheck: `bun run typecheck`

Each top-level package is independently buildable; `cd node && bun run
build` works standalone.

### Signing
- The self-signing in `scripts/build-driver.ps1` is test-mode dev signing only. It is
  not, and will never become, the production path; keep the two distinct in docs.
- Production signing runs only in CI, with keys delivered over the network from a
  cloud HSM (see `docs/CODE-SIGNING.md`; shared with ThisIsFine). Never propose a
  local signing device, or production keys on a workstation, as a fix.
- Don't claim releases are signed until a CI job actually signs them.
- Test cert name: `NodeNullTest` (or `GhostCOMTestCert` from build script)
- Test signing must be enabled: `bcdedit /set testsigning on`
- Secure Boot must be OFF for test signing
- BitLocker must be suspended before toggling Secure Boot

## Architecture

The README has the repository layout, where OS-specific code lives, and the
architecture. Three things there are deliberate, so don't "fix" them:

- The Rust, Python and Go bindings are **pure**: no compiled extension, no cgo,
  so each ships as one universal artifact. The driver is the only
  architecture-specific piece.
- Only `driver/` splits by OS into directories. Each binding uses its own
  toolchain's mechanism, and Go says `darwin` where Rust says `macos`.
- The packages sit at the repo root, with no `src/` wrapper, so the Go module path
  stays `github.com/cinderblock/ghostcom/go`.

`driver/windows/src/ioctls.h` is the canonical IOCTL protocol definition.
`node/addon/src/wire.rs` and `rust/src/wire.rs` are hand-kept
mirrors of it — change all three together.

The driver creates two device types per virtual port:
- COM port device (`\\.\COM<N>`) — external apps open this
- Companion device (`\\.\GCOM<N>`) — our addon opens this

Plus one control device (`\\.\GCOMControl`) for management IOCTLs.
