# GhostCOM kernel driver

The KMDF kernel-mode driver that backs every GhostCOM language binding.

This is **shared infrastructure, not a published package**. Bindings
bundle binaries built from this directory — see
[Driver distribution](../README.md#driver-distribution) in the root
README.

> No code signing solution is set up yet. Builds are self-signed with a
> throwaway test certificate and require `bcdedit /set testsigning on`,
> which is why nothing is published to a registry.

## Layout

This directory partitions by operating system, because a kernel-level
component is inherently OS-specific:

```
driver/
└── windows/     KMDF driver — the only one that exists today
```

There is deliberately no `darwin/`: kexts are effectively dead on modern
macOS, so the roadmap puts macOS support in a userspace PTY backend
inside the bindings instead. A `linux/` sibling is plausible eventually —
`plans/linux-macos-implementation.md` lists a `tty0tty`-style
char-device module as an optional Phase 4 — but Linux support starts
userspace too, so it may never be needed.

The language bindings do **not** mirror this scheme; each uses its own
toolchain's mechanism for platform code. See the root
[README](../README.md#where-os-specific-code-lives).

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
| `windows/src/ioctls.h` | **Canonical** IOCTL protocol definition — every binding mirrors this |
| `windows/src/driver.c`, `windows/src/driver.h` | Driver entry, device-add, child list |
| `windows/src/control.c` | Control device and management IOCTLs |
| `windows/src/comport.c` | COM-side device: serial IOCTLs, read/write |
| `windows/src/companion.c` | Companion-side device: data path and signal notification |
| `windows/src/portpair.c` | Port pair lifetime, slot table, PDO publication |
| `windows/src/ringbuf.h` | SPSC ring buffer used for both data directions |
| `windows/src/ghostcom.rc` | Version resource |
| `windows/ghostcom.inf` | Root-enumerated function driver INF |
| `windows/ghostcom-port.inf` | INF for the enumerated COM port PDOs |
| `windows/ghostcom.vcxproj` | MSBuild project (WDK 10.0.26100, KMDF 1.33) |

## Building

Requires Visual Studio 2022 with "Desktop development with C++" and the
[Windows Driver Kit](https://learn.microsoft.com/en-us/windows-hardware/drivers/download-the-wdk)
(10.0.26100, KMDF 1.33 — the versions the `.vcxproj` pins).

From the repository root:

```powershell
bun run build:driver
```

That runs [`scripts/build-driver.ps1`](../scripts/build-driver.ps1),
which locates MSBuild via `vswhere`, builds, self-signs the `.sys` with
a test certificate, generates a catalog with `Inf2Cat`, and signs that
too. Output lands in `windows/build/<Platform>/Release/`. The INF copies there
get a new `DriverVer` on every build, so installing a rebuild replaces the
installed driver.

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
[`ATTEMPTS.md`](../ATTEMPTS.md); the short version:

- **Never `sc.exe delete GhostCOM`.** It creates an unstoppable zombie
  service that blocks every future install until reboot. Use
  `pnputil /remove-device` followed by
  `pnputil /delete-driver <oem##.inf> /uninstall` instead — which is
  what `scripts/uninstall-driver.ps1` does.
- **Never `sc.exe stop GhostCOM`.** PnP kernel drivers return error 1052
  ("control not valid") even when marked STOPPABLE. Use
  `bun run uninstall:driver` or `pnputil /remove-device`.

The update sequence that avoids a reboot:

```
1. pnputil /remove-device <instance-id>
2. pnputil /delete-driver oem##.inf /uninstall
3. build the new driver
4. pnputil /add-driver ghostcom.inf /install
```

If step 1 or 2 leaves a zombie behind, rebooting is the only fix.

## Protocol changes

`windows/src/ioctls.h` is canonical. Its Rust mirrors live at
`node/addon/src/wire.rs` (+ `platform/windows/ioctls.rs`) and
`rust/src/wire.rs` (+ `ioctl.rs`). A change here must be applied to
all of them, and an incompatible change must bump
`GCOM_PROTOCOL_VERSION_MAJOR`.
