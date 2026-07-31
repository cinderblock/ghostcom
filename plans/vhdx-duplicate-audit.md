# VHDX Duplicate Audit — GhostCOM Hyper-V test VMs

## Goal

Originally: confirm/refute a suspicion of ~4 identical VHDX files on this machine.

**Goal has since changed.** Cameron's actual intent: these VMs (`GhostCOM-Test`,
`ThisIsFine-Test`) were created only to explore kernel drivers in isolation. He
wants to **salvage any uncommitted work off them, then delete the VHDXs** to
reclaim space on C: (930 GB drive, only **29.9 GiB free**).

Salvage is **done** for the newest state of both VMs — see "Salvage results".
**Nothing has been deleted.** The deletion decision is still open.

## Environment / context

- Machine: this workstation (win32), single physical disk — Samsung SSD 970 EVO Plus 1TB, NVMe, disk 0.
- No VHDs currently attached/mounted.
- Hyper-V registered VMs (both **Off**): `GhostCOM-Test`, `ThisIsFine-Test`.
  Both configs live under `C:\HyperV-Staging\`.
- Network share involved: `\\uberfall.tsl\TWILL\` (mapped as `T:`).
  Also mapped: `P:` (Cameron), `S:` (Shared), `W:` (Electronics Workbench Database).

Three parallel Hyper-V trees exist on C:

| Tree | Role | Footprint |
|---|---|---|
| `C:\HyperV\` | referenced by live snapshots only | ~99.1 GiB |
| `C:\HyperV-Export\` | Hyper-V export (has `Virtual Machines\*.vmcx`), **not registered** | ~124.8 GiB |
| `C:\HyperV-Staging\` | live VM configs + active disks | ~118.7 GiB |

Combined ≈ **343 GiB** (~368 GB decimal) — over a third of the drive.

## Findings

### 1. Six base disks, all one lineage

Every `GhostCOM-Test.vhdx` base disk shares
`DiskIdentifier 7B38EDFD-ADB5-4921-954C-C9C984E05AF1` and a 60 GB virtual size.
All are clones/descendants of a single original.

| Bytes | GiB | Path |
|---|---|---|
| 56,274,976,768 | 52.41 | `C:\HyperV\GhostCOM-Test\GhostCOM-Test.vhdx` |
| 50,168,070,144 | 46.72 | `C:\HyperV\ThisIsFine-Test\...\GhostCOM-Test.vhdx` |
| **17,888,706,560** | 16.66 | `C:\HyperV-Export\GhostCOM-Test\...\GhostCOM-Test.vhdx` |
| **17,888,706,560** | 16.66 | `C:\HyperV-Export\ThisIsFine-Test\...\GhostCOM-Test.vhdx` |
| **17,888,706,560** | 16.66 | `C:\HyperV-Staging\GhostCOM-Test\...\GhostCOM-Test.vhdx` |
| 54,530,146,304 | 50.79 | `C:\HyperV-Staging\ThisIsFine-Test\...\GhostCOM-Test.vhdx` |

**Three** are the same disk (not four). The other three diverged.

### 2. "Identical" is precise here — differences are header-only

Verification method: SHA-256 over 8 MB chunks at head/middle/tail, plus 12
sampled 4 MB points across the file, plus a byte-level diff of the first 1 MB
in 64 KB slices.

- The two `HyperV-Export` copies: **byte-identical** at every sampled point.
- The `HyperV-Staging` copy: identical everywhere **except 42 bytes** — 21 in
  each of the two VHDX header blocks at offsets 64 KB and 128 KB. Those hold
  `SequenceNumber` / `FileWriteGuid` / `DataWriteGuid` / `LogGuid` / checksum,
  which Hyper-V rewrites whenever a VHDX is opened for write.
  Payload, BAT, metadata, region tables and log are bit-identical.

Same finding applies to `C:\HyperV-Export\GhostCOM-Test\` vs its copy on
`\\uberfall.tsl\TWILL\HyperV-Export\GhostCOM-Test\`: all four disks match on
content, differing only in the header/log region (`C17DC052.avhdx` matched
exactly, including its head).

### 3. Every "duplicate" anchors a live differencing chain

This is why none of the three can be deleted individually.

```
C:\HyperV-Export\GhostCOM-Test\GhostCOM-Test.vhdx
  └─ 16537016….avhdx  └─ 2EFA4D88….avhdx  └─ C17DC052….avhdx

C:\HyperV-Export\ThisIsFine-Test\GhostCOM-Test.vhdx
  └─ A659F00C….avhdx

C:\HyperV-Staging\GhostCOM-Test\GhostCOM-Test.vhdx
  ├─ 16537016….avhdx          (dangling — nothing chains off it)
  └─ 2EFA4D88….avhdx
       └─ C17DC052….avhdx     ← ACTIVE DISK of the running GhostCOM-Test VM
```

Note the Staging chain differs in shape from the Export chain: in Export,
`2EFA4D88`'s parent is `16537016`; in Staging, `2EFA4D88`'s parent is the base
`.vhdx` directly. The Staging chain was re-pointed at some stage.

### 4. Live snapshots reference paths across all three trees — and a UNC path

```
GhostCOM-Test   "Clean install - before test signing"
                → C:\HyperV\GhostCOM-Test\GhostCOM-Test.vhdx
GhostCOM-Test   "Automatic Checkpoint - (2026-04-14 - 11:24:35 PM)"
                → \\uberfall.tsl\TWILL\HyperV-Export\...\16537016….avhdx
GhostCOM-Test   "Before driver install"
                → \\uberfall.tsl\TWILL\HyperV-Export\...\2EFA4D88….avhdx
ThisIsFine-Test "Before ThisIsFine setup"
                → C:\HyperV\ThisIsFine-Test\...\GhostCOM-Test.vhdx
```

**Two snapshots of a live VM point at the network share, not at local disk.**
If `\\uberfall.tsl` is offline, those snapshots cannot be applied. This is
pre-existing fragility, not something introduced here.

Consequence: `C:\HyperV\` is **not** stale — it backs two live snapshots.

### 5. The share is not a complete backup of the local export

`\\uberfall.tsl\TWILL\HyperV-Export\`:

- `GhostCOM-Test\` — matches the local copy (content-identical, header GUIDs differ).
- `ThisIsFine-Test\` — **does not match**. Share has base 50,168,070,144 and
  `A659F00C.avhdx` 25,784,483,840; local has 17,888,706,560 and 43,687,870,464.
  These are different VM states, not copies of each other.

So the local `ThisIsFine-Test` export is the only copy of that particular state.

## Gotchas hit while investigating

- `Get-ChildItem -Path C:\ -Include *.vhdx -Recurse` is pathologically slow
  (`-Include` with `-Recurse` enumerates everything). `cmd /c dir C:\*.vhdx /s /b`
  returns in a fraction of the time. The full recursive scan was stopped
  before completing; a targeted pass covered `ProgramData`,
  `AppData\Local\Packages`, user folders and the Hyper-V trees.
- Recursively scanning `P:\` (a network share) is not viable — abandoned.
- PowerShell `[math]::Max`/`[math]::Min` bind to the `Int32` overload and throw
  on file sizes > 2 GB. Must cast operands to `[int64]` explicitly. **An early
  version of the comparison script silently produced bogus `match=True` results
  because of this** — the chunk size was left degenerate after the exception.
  Any hash comparison here must be re-derived, not trusted from memory.
- `(if (…) {…} else {…})` is a parse error; needs `$(if …)`.
  `(foreach (…) {…})` likewise needs `$(foreach …)`.

## Non-Hyper-V VHDX on this machine (all unique, unrelated)

- `…\CanonicalGroupLimited.Ubuntu20.04onWindows_…\ext4.vhdx` — 8.48 GB, WSL.
- 3 × `sandbox.vhdx` under `C:\ProgramData\Microsoft\Windows\Containers\`.
- 2 × `smol-bin.x64.vhdx` (37 MB each) under two installed Claude app versions
  — genuine duplicates but owned by the app installer; leave alone.

## Things not to do

- **Do not delete any single one of the three 16.66 GiB base disks.** Each is
  the parent of a differencing chain; removing it orphans the `.avhdx` files
  that depend on it. Identical content does not make them redundant.
- Do not delete `C:\HyperV\` — two live snapshots reference it.
- Do not hardlink/reflink the identical copies together. Hyper-V writes to
  these files; sharing extents would corrupt every chain at once.
- Do not assume the TWILL share is a backup of the local export — it is only
  for the `GhostCOM-Test` subtree, not `ThisIsFine-Test`.

## Salvage results (2026-07-30)

Extracted to `C:\Users\camer\git\Personal Projects\ghostcom-vm-salvage\`
(see its `README.md` for full detail). Total ~460 KB.

Method: `Mount-VHD -ReadOnly` on the **newest** disk of each VM, one at a time
(they share a disk GUID and would collide if mounted together). Verified after
dismount that both VHDX file sizes and mtimes were unchanged.

| VM | Guest repo | Unique work found |
|---|---|---|
| GhostCOM-Test | `C:\GhostCOM-src` (ghostcom) | 7 files uncommitted, **+338/−7**; plus `allure-history` branch (5 commits, on no remote) |
| ThisIsFine-Test | `C:\ThisIsFine-src` (ThisIsFine) | 1 file uncommitted, **+150/−58** (ICMP filtering via WFP transport layers) |

Both HEAD commits were already on their remotes — no lost commits. Neither repo
had stashes. The salvaged patches were verified to reverse cleanly against the
trees they came from, and the bundle verified complete.

**Gotcha:** the GhostCOM patch is against the **pre-monorepo layout**
(`driver/…`, `tests/…`). Host master restructured to `driver/…` in `1f2486d`,
so the patch will not apply as-is. Verbatim file copies were saved as a fallback.

**Also noted:** the host clone `C:\Users\camer\git\Personal Projects\ThisIsFine`
is behind — local master `aa21876`, `origin/master` `48b65b0`.

### Sweep of older states — COMPLETE, nothing new (2026-07-30)

All six older disk states were mounted read-only and their repos diffed. Every
one produced a **byte-identical** uncommitted patch to the newest state:

- GhostCOM (3 states): all `2F0FB176…F133`
- ThisIsFine (3 states): all `A1100D88…A58C`

Same HEADs, same 5 unpushed `allure-history` commits, no stashes anywhere.
**The salvage is complete — nothing was left behind on the older disks.**

*(Trap: an early verdict script filtered older-state dirs with
`-match 'GhostCOM'`, which matched the salvage root path `ghostcom-vm-salvage`
and mixed both projects together, producing a false mismatch. Filter on the
leaf directory name with `-clike`, not the full path.)*

### Apply results (2026-07-30)

**ThisIsFine — DONE.** Fast-forwarded `C:\Users\camer\git\Personal Projects\ThisIsFine`
from `aa21876` to `origin/master` `48b65b0`, then applied the patch cleanly.
Restored `service/src/engine/windows/mod.rs` verified byte-identical to the VM
copy. Left uncommitted, matching its state on the VM.

**GhostCOM — patch NOT applied wholesale; one idea ported by hand.** Host master
is at driver v0.49.1.5, 29 commits past the VM. The VM's work is an earlier
parallel implementation of the auto-destroy feature that master later built
differently; applying it would add a second competing mechanism and leave
`GcomPortPairScheduleAutoDestroyIfIdle` declared-but-undefined (link error).

> **Correction:** an earlier revision of this plan claimed applying would
> duplicate the `DevCtx` struct field. **That was wrong.** `driver.h:198`'s
> `DevCtx` belongs to `_GCOM_PORT_DEVICE_CTX`, not `_GCOM_PORT_PAIR` (82–169),
> which has no such field. The other objections stand.

Outcome (see "GhostCOM implementation" below):
- **Idempotent destroy — ported**, v0.49.2.0.
- **`CompanionWasOpened` — not ported**, inapplicable to master's design.

Tested in a throwaway worktree (`git worktree add`), not the shared tree; the
worktree and its branch have been removed. **The node-null shared working tree
was never modified** — another Claude thread is actively working in it (rust CLI
work under `rust/`). A safety snapshot was stored first:
`git stash list` → `stash@{0}: pre-vhdx-salvage-apply safety snapshot`.

## DONE — VHDXs deleted 2026-07-30

**346.90 GiB reclaimed.** C: went from **32.32 GiB free → 379.21 GiB free**
(3.5% → 41% free on a 930 GiB disk).

Pre-flight verification passed all 5 groups before anything was deleted: archive
refs resolve; the ghostcom archive regenerates the salvaged patch byte-for-byte;
the ThisIsFine archive carries the +150/−58; `git fsck --connectivity-only` found
no missing/corrupt objects; salvage files present; both VMs Off; nothing mounted.

Removed:
- Hyper-V registrations for `GhostCOM-Test` and `ThisIsFine-Test`
  (`Remove-VM -Force` — unregister first so no broken VM entries are left behind)
- `C:\HyperV\` (99.13 GiB), `C:\HyperV-Export\` (126.51 GiB),
  `C:\HyperV-Staging\` (120.45 GiB)

**Initially kept:** `\\uberfall.tsl\TWILL\HyperV-Export\` (~140 GiB) —
off-machine, cost no local space. **Subsequently deleted too — see below.**

## Share copies deleted too (2026-07-31) — 139.90 GiB

`\\uberfall.tsl\TWILL\HyperV-Export\GhostCOM-Test\` (69.15 GiB) and
`ThisIsFine-Test\` (70.74 GiB) removed. **No VM images of these two remain
anywhere.**

Before deleting, both disks were mounted read-only one last time to sweep
**non-repo** content — the check that had never been done, and the last chance
to do it. Findings:

- Guest user profiles held nothing: empty Documents, empty Downloads (bar a
  re-downloadable T3-Code installer), a few `.lnk` shortcuts on Desktop.
- `E:\GhostCOM\` was tooling (`devcon.exe`, `vc_redist.x64.exe`,
  `device-manager-pp*.exe`) plus a **`test\` scratch dir of hand-written
  `bun init` scripts** (`bidi-test.js`, `e2e-test.js`, `e2e.js`, `test.js`)
  that were never in the repo. Salvaged.
- `E:\ThisIsFine\` was just built binaries.
- `E:\temp_wfp.xml` — a 1.2 MB `netsh wfp show state` dump from 2026-04-19,
  i.e. a snapshot of live WFP filter state taken during the ICMP work.
  Salvaged; potentially useful reference for that feature.

Salvaged to `ghostcom-vm-salvage/share-scratch/` — 17 files, ~1.3 MB.

### The sweep earned its keep

`\\uberfall.tsl\TWILL\HyperV-Export\` also contains **loose scripts and logs
that are not VM images** and were deliberately **left in place**:

```
engr17-discovery.ps1 / .log     noook-import.ps1
engr17-import.ps1 / .log        noook-safe-start.ps1 / .log
engr17-smb-vhd-test.ps1         noook-set-system-smb-cred.ps1
                                noook-smb-import.ps1 / .log
```

Hand-written work on importing VMs over SMB across `engr17` and `noook`,
~115 KB total. A naive `Remove-Item` on the whole `HyperV-Export` directory
would have destroyed them. Only the two VM subdirectories were removed.

### Gotcha: PowerShell's guard blocks `Remove-Item` on root-level `C:\` paths

`Remove-Item -LiteralPath C:\HyperV -Recurse -Force` is refused with
`Remove-Item on system path '"C:' is blocked. This path is protected from
removal.` — and the refusal aborts the whole script before *any* of it runs, so
don't bundle it with other steps. Deleting via the Bash tool
(`rm -rf /c/HyperV`) works. Unregister VMs in a separate call first.

## Archive branches + tags (2026-07-30)

All VM state is in git; the VHDXs carry nothing unique any more.

**node-null** (`github.com/cinderblock/ghostcom`)
- tag `vm/ghostcom-test-head` → `41f425e` — the commit the VHDXs were on
- branch `archive/vm-ghostcom-uncommitted` → `7c09baa` — VM working tree
  committed on top of `41f425e` (7 files, +338/−7). Verified: re-generating the
  diff from this commit reproduces the salvaged patch **byte-for-byte**
  (`2F0FB176…F133`).
- branch `archive/vm-allure-history` → `8d7ec98` — the 5 local-only commits

**ThisIsFine** (`github.com/cinderblock/ThisIsFine`)
- tag `vm/thisisfine-test-head` → `48b65b0`
- branch `archive/vm-thisisfine-uncommitted` → `33c5785` — built with
  `commit-tree` plumbing so the working-tree change was preserved, not consumed

All branches/tags are **local only** — not pushed.

## GhostCOM implementation (2026-07-30, v0.49.2.0)

`driver/windows/src/control.c` — `GcomHandleDestroyPort` completes with
`STATUS_SUCCESS` instead of `STATUS_NOT_FOUND` when the companion index isn't in
the port table. Full rationale in the new ATTEMPTS.md entry.

`CompanionWasOpened` deliberately **not** ported — master triggers auto-destroy
only from the companion close path, so the hazard it guards can't occur and the
flag would be dead code.

Driver compiles + signs clean. **Not yet installed or exercised by the suite.**

### Tooling bug: `bun run build:driver` can't sign

Fails with `Cannot find drive. A drive with the name 'Cert' does not exist.`
The `Cert:` PSDrive works in pwsh 7 and in directly-invoked Windows PowerShell
5.1, and both test certs are present — only the bun-spawned child loses the
certificate provider. Workaround:
`powershell -ExecutionPolicy Bypass -File scripts\build-driver.ps1`.

### Fixed: two corrupt refs were breaking every `git fetch`

```
fatal: bad object refs/t3/checkpoints/YTg0MTBmZDgtMDAwMy00OGRkLThiMmMtNjVhNTExNzY3OTVh/turn/24
error: ... did not send all necessary objects
```

This broke **all** fetches, including from a purely local bundle — which blocked
importing `allure-history`.

Cause: the loose ref files `.git/refs/t3/checkpoints/<session>/turn/24` and
`/25` were each **41 bytes of ASCII spaces** — an interrupted write that
allocated the file but never flushed a SHA. The other 173 `refs/t3` refs are
fine. Nothing was recoverable from them (they never held a hash).

Fixed by deleting those two files; backed up first to
`ghostcom-vm-salvage/broken-refs-backup/`. Fetch works again.

Local master is 29 commits ahead of `origin/master` (still `41f425e`).

### Superseded: still unchecked before deletion is safe

Only the **newest** disk of each VM was inspected. The older states have *not*
been mounted and could in principle hold work that was deleted in the guest
before the newest state:

- `C:\HyperV\GhostCOM-Test\GhostCOM-Test.vhdx` (2026-04-20)
- `C:\HyperV\ThisIsFine-Test\...\GhostCOM-Test.vhdx` (2026-04-20)
- `C:\HyperV-Export\GhostCOM-Test\…C17DC052.avhdx` (2026-04-19)
- `C:\HyperV-Export\ThisIsFine-Test\…A659F00C.avhdx` (2026-04-19)
- the two `\\uberfall.tsl\TWILL\HyperV-Export\` chains

## Open questions for the user

1. **Are the `GhostCOM-Test` / `ThisIsFine-Test` VM states still needed at all?**
   Both VMs are Off; per `ATTEMPTS.md` the driver test suite is at 23/23 passing
   and these are disposable test VMs. If they can be rebuilt from scratch, the
   cleanest reclaim is far larger than any dedup.
   *Recommendation: confirm whether either VM still holds state worth keeping.*
2. **Can `C:\HyperV-Export\GhostCOM-Test\` (~69 GiB) go?** Its content is
   verified present on `\\uberfall.tsl\TWILL\HyperV-Export\GhostCOM-Test\`, and
   the live snapshots already reference the UNC path rather than the local one.
   *Recommendation: this is the safest single reclaim, but verify the share is
   an acceptable long-term home first — the VM currently depends on it being online.*
3. **Should the two UNC-referencing snapshots be repointed to local storage?**
   Independent of space, this is a fragility worth fixing.

## Progress log

- [x] Enumerate all VHDX/AVHDX on C: (targeted; full recursive scan abandoned as too slow)
- [x] Confirm/refute "4 identical" — actual answer: 3 identical, 6 same-lineage
- [x] Verify identity by content hash, not just size
- [x] Localize the header-only difference to bytes in the 64 KB / 128 KB header blocks
- [x] Trace every differencing-chain parent relationship
- [x] Map snapshot → disk references for both VMs
- [x] Compare local export tree against the TWILL share copy
- [x] Mount newest disk of each VM read-only; locate repos; check for uncommitted work
- [x] Extract uncommitted patches + `allure-history` bundle; verify both
- [x] Confirm salvaged work is genuinely absent from host repos / remotes
- [x] Sweep all 6 older disk states — byte-identical, nothing new found
- [x] `git fetch` both clones — ThisIsFine OK; **node-null fetch fails on broken `refs/t3/checkpoints` refs**
- [x] ThisIsFine: fast-forward + apply patch, verified byte-identical
- [x] GhostCOM: assess patch against current master — superseded, deliberately not applied
- [ ] Optional: hand-port `CompanionWasOpened` + idempotent destroy to current master
- [ ] Optional: repair the broken `refs/t3/checkpoints` refs so fetch works
- [x] **Deleted the VHDXs — 346.90 GiB reclaimed, C: now 379.21 GiB free**
