# Driver test VM: reproducible Hyper-V rig

**Status:** Built and in use. The golden image
(`ghostcom-base-10.0.26100.1742.1742.vhdx`) exists on this host.

**2026-10-03:** the persistent `GhostCOM-Test` VM and its four checkpoints
(74.8 GB) were deleted during a disk cleanup; the ephemeral path
(`run-tests-in-vm.ps1 -Ephemeral`) is the validated one and needs no
persistent VM. To get the persistent VM back: `.\scripts\new-test-vm.ps1`.

Adopted onto master via the `vm-test-automation` branch on 2026-08-03,
which added the pieces this rig was missing: `run-tests-in-vm.ps1`, the
checkpoint/restore lifecycle, result copy-back, exit codes, and a
single-VM concurrency guard. See `plans/vm-testing-adoption.md`.

## Goal

A disposable Windows VM to load `ghostcom.sys` into, so kernel work
never bugchecks the developer's workstation. Two properties matter more
than anything else:

1. **Cheap to recreate.** Kernel debugging wedges guests constantly —
   bugchecks, zombie services, marked-for-delete PnP state. Recovery
   should be "throw it away and make another", not "nurse it back".
2. **Reproducible on a different machine.** This rig is expected to
   move hosts. Nothing may depend on this workstation's drive letters,
   installed SDK paths, or existing VM inventory.

## Environment / context

- Host: Windows 11 Pro N 26200, Hyper-V enabled, `Default Switch`
  present. Also `VLAN-vSwitch` (External) and a WSL switch.
- Windows media available locally (no download needed):
  - `S:\Official Software Downloads\Microsoft\Windows\26100.1742.240906-0331.ge_release_svc_refresh_CLIENTENTERPRISEEVAL_OEMRET_x64FRE_en-us.iso`
    - 5.02 GB, Windows 11 **24H2 / build 26100** Enterprise Evaluation.
    - Contains exactly one edition, index 1, "Windows 11 Enterprise
      Evaluation" - which is the script's default, so no `-Edition`
      needed.
  - `P:\sort-me\26200.6584.250915-1905.25h2_...CLIENTENTERPRISEEVAL...iso`
    - 6.61 GB, **25H2 / build 26200**.
- `S:` and `P:` are mapped to the same uberfall/TWILL pool. Mounting the
  ISO directly off the share works - no local copy needed.

## Decisions already made (don't re-ask)

- **Build the image from an ISO; do not download a prebuilt VHD.**
  Microsoft's "Windows 11 development environment" VMs were pulled in
  October 2024 and the download page now 301-redirects to generic docs.
  They also carried a 90-day expiry and a Visual Studio payload we do
  not want. Building from Enterprise Evaluation media avoids all three.
- **24H2 / build 26100, not 25H2.** It matches the driver project's
  `WindowsTargetPlatformVersion` (10.0.26100.0) and WDK exactly. 25H2 is
  available if we later want to test forward.
- **Apply the WIM directly with DISM; never run Windows Setup.** No GUI
  to drive, no TPM/CPU compatibility gate to satisfy, no OOBE clicks.
  Makes the whole build headless and scriptable.
- **Golden image + differencing disks.** The expensive install happens
  once; each throwaway VM is a differencing child costing a few MB and
  about a second. The golden image is marked read-only, because a
  differencing child is invalidated if its parent changes.
- **Test signing is baked into the image's BCD offline**
  (`bcdedit /store <esp>\EFI\Microsoft\Boot\BCD /set {default}
  testsigning on`), so the guest is ready on first boot with no extra
  reboot in the provisioning path. Secure Boot must still be off on the
  VM firmware; `new-test-vm.ps1` does that.
- **PowerShell Direct for host->guest control.** It runs over VMBus, so
  the guest needs no working network and no WinRM. The image bakes in a
  known local admin for this.

## The scripts

| Script | Runs | Cost | Purpose |
|---|---|---|---|
| `scripts/build-vm-image.ps1` | once per Windows build | minutes | ISO -> bootable golden VHDX, fully unattended |
| `scripts/new-test-vm.ps1` | per throwaway VM | ~1s | golden VHDX -> running Gen2 VM via differencing disk |

Both require elevation. `build-vm-image.ps1 -ListEditions` inspects an
ISO without building anything.

These supersede `scripts/setup-test-vm.ps1`, which required an
interactive Windows install.

## Findings / gotchas

- **Non-ASCII characters must never appear inside a PowerShell string
  in this repo.** The scripts have no BOM (matching every other script
  here), so Windows PowerShell 5.1 reads them as CP1252. A UTF-8 em-dash
  `-` is `E2 80 94`, which decodes to `a"..."` - and PowerShell treats
  the resulting `"` (U+201D) as a **string delimiter**, so the string
  terminates early and the file fails to parse with a misleading
  "Unexpected token" several lines away. Box-drawing characters in
  *comments* are fine and are the existing house style; strings must
  stay ASCII. This bit once already.
  - Note this does NOT reproduce under `pwsh` 7, which reads UTF-8
    correctly. Always sanity-check scripts with
    `powershell -NoProfile -File ...`, not just pwsh.
- **`Get-WindowsImage -ImagePath <wim>` returns a summary object with
  only `ImageIndex` and `ImageName`.** `Version` / `SPBuild` exist only
  on the per-index detail object
  (`Get-WindowsImage -ImagePath <wim> -Index <n>`). Reading `.Version`
  off the summary is a hard error under `Set-StrictMode -Version
  Latest`. Both scripts run StrictMode deliberately, so this class of
  typo fails loudly instead of silently producing `ghostcom-base-.vhdx`.
- **Mounted ISOs and VHDXs survive a failed script** and then block the
  next run with sharing violations, so `build-vm-image.ps1` does its
  cleanup in a `finally`.
- **The image's own `bcdboot.exe` cannot make the image bootable.**
  Running `<image>\Windows\System32\bcdboot.exe` against the offline
  target fails with exit code `0xC0E90002` and prints *nothing at all*,
  which makes it look like the tool never ran. The **host's**
  `%SystemRoot%\System32\bcdboot.exe` handles the same command fine
  ("Boot files successfully created."). The script now uses the host
  copy and keeps the image copy only as a fallback for a host older
  than the image. This cost a full image rebuild to find.
- **`Initialize-Disk -PartitionStyle GPT` already creates a 16 MB MSR.**
  Creating another explicitly produced a disk with two Reserved
  partitions. Harmless, but not the standard layout; the explicit one
  was removed.
- **Heartbeat "OK" does not mean the guest is ready.** It goes OK about
  45 seconds in, while the guest is still inside OOBE, logged on as the
  temporary `defaultuser0` account, with the FirstLogonCommands still
  sitting unexecuted in `HKLM\...\RunOnce` as `Unattend000000000N{GUID}`
  entries. Real readiness was ~4 minutes. `new-test-vm.ps1` now waits
  for `C:\ghostcom-image-ready.txt`, written by the last
  FirstLogonCommand, so "ready" means OOBE finished, the real account is
  logged on, and every provisioning command ran.
  - Corollary for debugging: seeing `defaultuser0` in `query user` is
    normal mid-OOBE and is not a sign the unattend failed.
- **Claude cannot see or verify any GUI it launches on this host.**
  Processes spawned from the agent's shell land on a non-interactive
  window station: a plain `notepad.exe` started that way reports
  `MainWindowHandle = 0` and never appears on the desktop, even though
  the process runs fine and screen *capture* of the real desktop works.
  Do not waste time re-testing GUI visibility from an agent shell; it
  will always look broken. Get a human to look instead:

        powershell -NoProfile -ExecutionPolicy Bypass -File scripts\show-drive-notice.ps1 -DemoMode

  `-DemoMode` fills the list with clearly-marked `[example]` rows so the
  window can be judged without running a real image build.
  **Status: confirmed rendering and accepted by the user (2026-07-31).**
  Two things only a human could catch, both since fixed:
  - The live area was a read-only multiline TextBox rewritten wholesale
    every tick - it flickered and read as an editable field. Now a
    double-buffered `ListView` that is only touched when rows actually
    change.
  - Passing `-IsoPath` looked like it did nothing, because with no ISO
    mounted there was genuinely nothing to list and the window was
    byte-identical either way. Now there is a "Watching ISO/disk" line
    and an explicit empty state.

## The previous rig was lost

A `GhostCOM-Test` VM existed before (see
`C:\Users\camer\Desktop\plans\hyperv-vm-restore.md`). **Both copies of
its disks are gone**: the local working set at `C:\HyperV-Staging` is
deleted, and `T:\HyperV-Export`
(`\\uberfall.tsl\TWILL\HyperV-Export`) retains only small scripts and
logs - the `GhostCOM-Test\` and `ThisIsFine-Test\` disk trees are
absent. `Get-VM` returns nothing and both Hyper-V storage roots are
empty. Nothing is in the Recycle Bin.

That restore plan explicitly warned at line 342 not to delete the export
folder until the VMs were confirmed healthy, and it ends marked "Task
complete" - so the deletion happened afterward and is unrecorded. The
only untried recovery avenue is server-side on uberfall (ZFS/btrfs
snapshots, or whatever `plans\uberfall-timemachine.md` describes);
nothing is recoverable from the Windows/SMB side.

Rebuilding is cheap now, which is the point of this plan.

## Progress log

- [x] Confirm Microsoft's prebuilt VM download is retired, not just down
- [x] Locate usable Windows 11 Enterprise Evaluation media locally
- [x] Write `build-vm-image.ps1` (ISO -> golden VHDX, unattended)
- [x] Write `new-test-vm.ps1` (golden -> VM via differencing disk)
- [x] Parse-check both under Windows PowerShell 5.1
- [x] Validate the embedded `unattend.xml` is well-formed
- [x] Verify the ISO mounts from the network share and exposes
      `install.wim` with the expected edition
- [x] Build the golden image end to end - 10.22 GB, read-only,
      `ghostcom-base-10.0.26100.1742.1742.vhdx` under the Hyper-V host's
      virtual hard disk path
- [x] Boot a VM from it and confirm autologon + `testsigning=on`.
      Verified in-guest over PowerShell Direct: `GHOSTCOM-TEST\gcom`
      logged on, Windows 11 Enterprise Evaluation build 26100,
      `testsigning Yes`, `SecureBoot False`, all four FirstLogonCommands
      applied. Boot to heartbeat 47s; boot to fully provisioned ~4 min.
      Differencing disk was 4.0 MB at creation.
- [x] Take a `clean` checkpoint to roll back to after bugchecks
- [x] Have the drive-notice window confirmed visible by a human -
      done 2026-07-31; two real defects found and fixed as a result
- [x] Rework `scripts/deploy-to-vm.ps1`
- [x] Provision the guest for the real bun suite
      (`scripts/provision-test-vm.ps1`) and run it - see the baseline
      comparison below

## Real bun suite in the guest: results and baseline

`scripts/provision-test-vm.ps1` installs bun, the VC++ runtime and the
repo, so the actual acceptance suite runs in the guest rather than only
the Go smoke test.

Results against the C++23 + step-1 driver, and - crucially - against a
driver built from **master's pre-migration C sources** for comparison:

| File | C++23 driver | baseline C driver |
|---|---|---|
| `e2e` | 8 pass | - |
| `compat` | 5 pass | - |
| `enumeration` | 3 pass, 2 fail | (known-expected, see below) |
| `robustness` | 5 pass | - |
| `port-selection` | 3 pass | - |
| `port-scaling` | 6 pass | - |
| `error-injection` | 0 pass, 9 fail | **0 pass, 9 fail - identical** |
| `throughput` | 0 pass, 5 fail | **0 pass, 5 fail - identical** |

**The migration caused zero regressions.** The two failing files fail
byte-identically on the pre-migration C driver, down to the assertion
values (`Expected: 8, Received: 0`). Verified by building master's
driver in a temporary worktree, deploying it, running the same files,
then restoring.

Do not attribute these to the C++ work:

- **`enumeration` (2 fail)** is *documented as expected*. The file's own
  header says "STATUS: expected to FAIL with the current control-device
  architecture" - the driver exposes a `\DosDevices\COM<N>` symlink but
  no child PDO in the Ports class with `GUID_DEVINTERFACE_COMPORT`. The
  passing three show SERIALCOMM, `GetPortNames()` and `SerialPort.Open()`
  all work. Note this contradicts `.claude/CLAUDE.md`'s claim that "PDO
  enumeration working (COM ports appear in Device Manager)" - that line
  is optimistic relative to this test file.
- **`error-injection` (9 fail)** - every injected error reads back as 0
  through `IOCTL_SERIAL_GET_COMMSTATUS`. Pre-existing; worth a real
  investigation, but it is not migration fallout.
- **`throughput` (5 fail)** - asserts sustained 1 MB/s and 10 MB/s
  floors. Fails identically on both drivers. Plausibly the VM is simply
  too slow for the floors, but that is unconfirmed - the numbers were
  not captured, only the pass/fail.

**"23/23" in the older docs predates these files.** `error-injection`,
`throughput`, `port-scaling` and `suite-hygiene` all arrived after that
figure was recorded, so it is not the right target any more. The honest
current baseline is **30 passing, 16 failing, none of the failures
caused by the migration**.

## Things not to do

- Do not boot or edit the golden image. Every differencing child breaks
  if the parent changes. It is set read-only for this reason.
- Do not put non-ASCII inside PowerShell strings (see Findings).
- Do not assume `S:` / `P:` exist. They are this host's mapped shares;
  pass `-IsoPath` explicitly on any other machine.

## Resolved: the deploy-to-vm.ps1 rework

This section used to list five defects in `scripts/deploy-to-vm.ps1`
(wrong build path, `ghostcom.dll`→`.sys` copy, hardcoded toolchain
paths, `Get-Credential` prompt, manual `devcon install` epilogue). **All
five are fixed** — the rework is recorded in this file's own progress
log, and `Get-Credential` appears nowhere in `scripts/` any more. The
list was left standing after the work landed and misled a later reading
of the repo into thinking the deploy path was broken.

Kept as a marker rather than deleted, because "the plan says it's
broken, the code says it isn't" cost real time to re-derive.
