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
- Driver: `powershell -Command "cmd /c 'build-driver.cmd'"` (needs VS dev env)
- Build script: `scripts/build-driver.ps1` (handles MSBuild + signing + catalog)
- Addon: `bunx napi build --manifest-path addon/Cargo.toml --release -o addon`
- TypeScript: `bunx tsc`

### Signing
- Test cert name: `NodeNullTest` (or `GhostCOMTestCert` from build script)
- Test signing must be enabled: `bcdedit /set testsigning on`
- Secure Boot must be OFF for test signing
- BitLocker must be suspended before toggling Secure Boot

## Architecture

Three layers:
1. **KMDF kernel driver** (`driver/src/`) — creates virtual COM ports
2. **Rust native addon** (`addon/src/`) — bridges driver to Node.js via N-API
3. **TypeScript API** (`src/`) — user-facing API

The driver creates two device types per virtual port:
- COM port device (`\\.\COM<N>`) — external apps open this
- Companion device (`\\.\GCOM<N>`) — our addon opens this

Plus one control device (`\\.\GCOMControl`) for management IOCTLs.

## Current test status (from ATTEMPTS.md)
- 23/23 core tests passing as of v0.48.3
- PDO enumeration working (COM ports appear in Device Manager)
- Signal notifications working
- Data streaming working
