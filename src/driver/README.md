# GhostCOM kernel driver

The KMDF kernel-mode driver that backs every GhostCOM language binding.

This is **shared infrastructure, not a published package**. Bindings
bundle binaries built from this directory — see
[Driver distribution](../../README.md#driver-distribution) in the root
README.

> No code signing solution is set up yet. Builds are self-signed with a
> throwaway test certificate and require `bcdedit /set testsigning on`,
> which is why nothing is published to a registry.

## Devices

The driver creates three kinds of device:

| Device | Path | Who opens it |
|--------|------|--------------|
| Control | `\\.\GCOMControl` | The binding, for management IOCTLs |
| COM port | `\\.\COM<N>` | External applications (PuTTY, firmware tools, …) |
| Companion | `\\.\GCOM<N>` | The binding, as the other end of the port |

Each virtual port is a **pair**: one COM-side PDO enumerated into
Device Manager, plus one companion device. Data crosses between them
through two 64 KB ring buffers, and serial configuration changes on the
COM side are surfaced to the companion via an inverted-call IOCTL.

## Source layout

| File | Purpose |
|------|---------|
| `src/ioctls.h` | **Canonical** IOCTL protocol definition — every binding mirrors this |
| `src/driver.c`, `src/driver.h` | Driver entry, device-add, child list |
| `src/control.c` | Control device and management IOCTLs |
| `src/comport.c` | COM-side device: serial IOCTLs, read/write |
| `src/companion.c` | Companion-side device: data path and signal notification |
| `src/portpair.c` | Port pair lifetime, slot table, PDO publication |
| `src/ringbuf.h` | SPSC ring buffer used for both data directions |
| `src/ghostcom.rc` | Version resource |
| `ghostcom.inf` | Root-enumerated function driver INF |
| `ghostcom-port.inf` | INF for the enumerated COM port PDOs |
| `ghostcom.vcxproj` | MSBuild project (WDK 10.0.26100, KMDF 1.33) |

## Building

Requires Visual Studio 2022 with "Desktop development with C++" and the
[Windows Driver Kit](https://learn.microsoft.com/en-us/windows-hardware/drivers/download-the-wdk)
(10.0.26100, KMDF 1.33 — the versions the `.vcxproj` pins).

From the repository root:

```powershell
bun run build:driver
```

That runs [`scripts/build-driver.ps1`](../../scripts/build-driver.ps1),
which locates MSBuild via `vswhere`, builds, self-signs the `.sys` with
a test certificate, generates a catalog with `Inf2Cat`, and signs that
too. Output lands in `build/<Platform>/Release/`.

## Installing

Test signing must be enabled and Secure Boot off:

```powershell
bcdedit /set testsigning on   # reboot required
```

Then, as Administrator:

```powershell
bun run install:driver
bun run uninstall:driver
```

### Critical rules

Two commands look reasonable and are not. Both are documented in
[`ATTEMPTS.md`](../../ATTEMPTS.md); the short version:

- **Never `sc.exe delete GhostCOM`.** It creates an unstoppable zombie
  service that blocks every future install until reboot. Use
  `pnputil /remove-device` followed by
  `pnputil /delete-driver <oem##.inf> /uninstall` instead — which is
  what `scripts/uninstall-driver.ps1` does.
- **Never `sc.exe stop GhostCOM`.** PnP kernel drivers return error 1052
  ("control not valid") even when marked STOPPABLE. Use
  `devcon restart` or `pnputil /remove-device`.

The update sequence that avoids a reboot:

```
1. pnputil /remove-device <instance-id>
2. pnputil /delete-driver oem##.inf /uninstall
3. build the new driver
4. pnputil /add-driver ghostcom.inf /install
```

If step 1 or 2 leaves a zombie behind, rebooting is the only fix.

## Protocol changes

`src/ioctls.h` is canonical. Its Rust mirrors live at
`src/node/addon/src/wire.rs` (+ `platform/windows/ioctls.rs`) and
`src/rust/src/wire.rs` (+ `ioctl.rs`). A change here must be applied to
all of them, and an incompatible change must bump
`GCOM_PROTOCOL_VERSION_MAJOR`.
