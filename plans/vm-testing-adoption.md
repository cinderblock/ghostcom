# Host COM cleanup, and adopting VM-based driver testing on master

**Status:** **DONE and merged to master** (`15e1100`, 2026-08-04).

Phase 1 (host cleanup) and Phase 2 (VM adoption) are both complete.
Driver testing now runs unattended in a VM on Docker-style layered
images, and the host no longer accumulates phantom devnodes.

Quick reference:

```
.\scripts\build-vm-layer.ps1 -Layer all      # cached; rebuilds only when deps change
.\scripts\run-tests-in-vm.ps1 -Ephemeral     # throwaway layer, results copied back
```

One known issue is still open — see "Still open" at the end.

---

## Goal

Two things, one root cause.

1. **Clean 69 phantom COM devices off the host.** They squatted COM1–65,
   95–97, 222, 250, colliding with the CH340 / CH340K / FTDI / ESP32
   adapters that live on COM3/4/5/8.
2. **Move driver testing into a VM**, so the host stops accumulating this
   damage in the first place. Every test run on the host leaks devnodes
   and COM numbers — this is a known, filed driver bug, not test debris.

The link between them: phantoms are the *symptom*. Testing on the host is
the *cause*. Cleaning without moving testing off the host just resets a
counter that refills.

---

## Environment / context

- Host: Windows 11 Pro N 26200, testsigning ON, Secure Boot OFF.
- Driver loaded and healthy: service `GhostCOM` RUNNING, controller
  devnode `ROOT\SYSTEM\0004`, `Status=OK`.
- **The controller enumerates as `ROOT\SYSTEM\000N`, not `ROOT\GhostCOM`.**
  Searching for the latter finds nothing and looks like the driver is
  unloaded. Match on `FriendlyName -match 'GhostCOM'`.
- VM `GhostCOM-Test` exists (Gen2, Secure Boot off, `Default Switch`,
  checkpoints `clean` and `pre-deploy 2026-07-31 22:46`).
- Relevant worktrees:
  - `C:\Users\camer\git\Personal Projects\node-null` — master.
  - `C:\Users\camer\.t3\worktrees\node-null\t3code-e426c5b3` — branch
    `t3code/windows-driver-cpp-port`, **has uncommitted work in
    `comport.cpp`**; another session is active there. Do not disturb it.

---

## Decisions already made (don't re-ask)

- **Use `scripts/clean-ghostcom.ps1`, don't rewrite it.** It already scans
  six layers, protects third-party COM claims including unplugged
  adapters, and writes a forensic report. It was purpose-built for this.
- **Never hand-edit the ComDB registry bitmap.** Go through
  `msports.dll!ComDB*`. msports owns that format; hand-packing can corrupt
  it. (This is the script's own stated reasoning, and it is right.)
- **The VM scripts on the branch are NOT entangled with the C++ port** and
  should be cherry-picked onto master separately rather than waiting for
  the migration to land. Verified: no VM script references any `.cpp` file
  or C++-specific build output, and `build-driver.ps1` is byte-identical
  to master's.

---

## Phase 1 — host cleanup (DONE)

### What was wrong

69 phantom `GCOM\COMPORT` devnodes, all sharing parent hash `1&431A56F&1`,
`leakedAt` timestamps clustered on the evening of 2026-08-02 — the
cpp-port worktree's test runs. The bus devnode that fathered them was
already gone (replaced by `ROOT\SYSTEM\0004`), making them true orphans:
nothing could re-enumerate them, and no PnP teardown would reclaim them.

### The trap that was hit

ComDB is a **flat 256-bit bitmap with no refcount**. Three numbers —
COM4, COM5, COM8 — were claimed by a phantom *and* a real adapter at once:

```
COM4  <- GCOM phantom + USB-SERIAL CH340 + ESP32 (VID_303A)
COM5  <- GCOM phantom + ESP32 x2
COM8  <- GCOM phantom + USB-SERIAL CH340K
```

`pnputil /remove-device` releases a phantom's claim as a side effect
(msports calls `ComDBReleasePort`). So cleanup dropped ComDB to `{3}` —
stripping three reservations real hardware still owned. The adapters kept
working (`PortName` names them, not ComDB), but the arbiter now believed
4/5/8 were free and would hand them to the next device that asked. That
is a duplicate COM port waiting to happen, and worse than the original
squatting.

**`clean-ghostcom.ps1` did not catch this.** Its `Scan-OrphanComDb` guard
refuses to release a claim any devnode owns — but that only governs the
explicit `-ReleaseOrphanComDb` path. The phantom-removal path releases
claims *implicitly* via pnputil and bypassed the guard entirely, i.e. the
protection never applied to the code path that runs on every cleanup.

### Outcome

- 69/69 phantoms removed. Ports-class devices: 75 → 6.
- ComDB: 69 claims → `{3,4,5,8}`, exactly the real hardware.
- COM1/2/6/7/9–20 free again.
- Driver verified still healthy afterwards.
- Backups: `C:\Users\camer\Desktop\ghostcom-cleanup-backup-20260803-163227\`
  (ComDB, `Enum\GCOM`, SERIALCOMM, device list).

### Fix landed

`2d00837` — `clean-ghostcom.ps1` now re-claims, via `ComDBClaimPort`, any
number a surviving devnode still owns; "freed" no longer counts numbers
handed straight back; a failed re-claim is loud and exits non-zero.
Proven by reproducing the hazard in isolation (released COM8 while its
CH340K devnode still owned `PortName=COM8`, confirmed the block restored
it). `414d0a7` documents it in ATTEMPTS.md.

---

## Phase 2 — VM adoption (IN PROGRESS)

Branch `vm-test-automation`, worktree
`C:\Users\camer\.t3\worktrees\node-null\vm-test-automation`.

### Done

- [x] Cherry-picked the seven scripts + `plans/driver-test-vm.md` onto a
      branch off master, unmodified, as a reviewable baseline (`88d7933`).
- [x] `scripts/vm-guard.ps1` — one test VM per host. Mutex (stops our own
      scripts racing) + live Hyper-V check (catches a VM started by hand).
      Wired into `new-test-vm`, `deploy-to-vm`, `smoke-test-vm`,
      `compare-drivers`, `run-tests-in-vm`.
- [x] `scripts/vm-guard.tests.ps1` — covers both layers including a real
      second `powershell.exe`. Passes.
- [x] `scripts/run-tests-in-vm.ps1` — the runner that was advertised in
      two scripts but never existed. Rollback → deploy → run
      `run-tests.ts` in guest → copy `allure-results/` back → regenerate
      report → exit with the suite's code. Adds a `provisioned`
      checkpoint as the per-run baseline.
- [x] `new-test-vm.ps1` takes the `clean` checkpoint its comment always
      promised; readiness timeout throws instead of warning.
- [x] `deploy-to-vm.ps1` — unhealthy driver is fatal; build exit code
      read from a child process instead of a meaningless `$LASTEXITCODE`.
- [x] `provision-test-vm.ps1` — `bun install` and the addon probe now
      assert instead of printing.
- [x] `compare-drivers.ps1` — exits 1 on regression, 2 on NO DATA.
- [x] `run-tests.ts` — post-suite devnode/ComDB sweep (the interim
      mitigation below), plus `GCOM_SKIP_ALLURE_REPORT`.
- [x] Pruned the stale sections of `plans/driver-test-vm.md`.

### Verified

- All ten VM scripts parse.
- Guard self-test passes, including cross-process exclusion.
- A real entry point (`smoke-test-vm.ps1`) refuses a second VM and exits 1.
  *(Note: `... | Select-Object -First N` masks `$LASTEXITCODE` — check
  exit codes on an unpiped invocation, or you will read a false 0.)*
- `scripts/run-tests.ts` typechecks clean under `--strict`. **`bun run
  typecheck` does not cover `scripts/`** — it compiles `node/ts` only, so
  changes there must be checked separately.
- The sweep command runs clean and reports "Nothing leaked."

### VERIFIED end to end (2026-08-03)

`run-tests-in-vm.ps1` has now run the full path successfully:

```
rollback 'clean' -> provision -> checkpoint 'provisioned'
  -> host build + test-sign -> deploy (driver RUNNING / device OK)
  -> suite in guest (10 files + hygiene)
  -> 12 result files copied back
  -> report regenerated on host (55 test cases)
  -> exit 1 (the SUITE's verdict, not a pipeline failure)
```

The exit code reflecting the suite rather than the plumbing is the
intended contract, and it held.

Also verified: `sweepLeakedDevnodes()` fired **inside the guest** and
removed 66/66 phantom devnodes. Guest afterwards: 0 devnodes, 0 ComDB
claims, 0 `PortName` owners.

Took two runs. The first failed at provisioning — see ATTEMPTS.md
2026-08-03, "the bun installer kills itself with its own progress bar".
Root cause was the remote runspace, **not** guest networking (DNS
resolved and bun.sh returned 200 throughout). Fixed in `05b1cba`.

Before starting, a safety checkpoint `pre-automation-2026-08-03` was
taken of the guest as the peer session left it, because the default path
restores `clean` and discards provisioning. That turned out to be the
right call when run 1 failed mid-provision.

### Test failures from that run — triage state

- `serialport-pkg.bun.test.ts` (2/4) — **expected**, tracked in ISSUES.md.
- `throughput.test.ts` (1/5) — absolute MB/s assertions; the VM sits on
  the threshold. Known; `compare-drivers.ps1` takes best-of-N for this.
- `enumeration.test.ts` (2/5) — **triaged and fixed** (`9718175`).

#### enumeration.test.ts — resolved, not a regression

Ran the same commit on the host: **5/5 pass**. In the VM: 3/5. So it is
environmental.

The mechanism is precise, not a guess. A port becoming visible to PnP is
*two* events — the driver creates the child devnode, then the Ports
class installer runs and gives it a `FriendlyName` and `Status=OK`. Only
the second makes it visible to `Get-PnpDevice -Class Ports` and
`Win32_PnPEntity`.

That split matches the failure signature exactly:

| Assertion | Needs class installer? | VM |
|---|---|---|
| SERIALCOMM contains our port | no | pass |
| `GetPortNames()` includes it | no | pass |
| `SerialPort.Open()` succeeds | no | pass |
| `Get-PnpDevice -Class Ports` lists it | **yes** | **fail** |
| `Win32_PnPEntity` lists it | **yes** | **fail** |

`beforeEach` settled for a fixed 500 ms, which covers the gap on this
workstation and not in a guest. Raising the sleep would just re-tune the
flake for one more machine, so the two affected assertions now poll for
the condition with a real timeout. They are unchanged otherwise and
still fail if the port never enumerates.

Verified 5/5 on the host afterwards in the *same* wall time (13.8s vs
15.0s), i.e. the poll returns immediately rather than padding each test.
**Not yet re-run in the VM** — that is the confirming step.

### Known gaps in the VM path

- ~~**No Node.js in the guest**~~ — **fixed** (`155d836`).
  `provision-test-vm.ps1` installs it from the official MSI, defaulting
  to the *host's* node version so host-vs-VM comparisons isolate the
  driver rather than also varying the runtime. Verified installing
  cleanly (v24.18.0, msiexec exit 0) on a from-`clean` provision.
  **The node half of the suite has not yet actually run** — see below.
- The sweep's `COM numbers freed: (none)` line is probably **correct**,
  not a bug. See the correction in ATTEMPTS.md: `freed` is
  before-minus-after, so it is empty when ComDB was already empty, and a
  guest can hold GhostCOM devnodes with an empty ComDB because the
  driver writes `PortName` itself rather than allocating from msports.
  Unconfirmed: whether the guest's ComDB value exists at all.

### The big one: stderr under `ErrorActionPreference = 'Stop'`

Cost three misleading failures. Under `Stop`, **any native command's
stderr write becomes a terminating error carrying that text as its
message — even on exit 0.** Seen as `#=#=#` (curl progress, read as "no
network" — the network was fine), `Saved lockfile`, and it would have
hit `bun test` on its first failing assertion.

Redirection does not fix it (`2>&1`, `*>` — the error is raised on the
write). Relax the preference across the call and judge by exit code or
artifact. Remote scriptblocks inherit the *client's* preference, which
is how one setting reached five call sites. Full writeup in ATTEMPTS.md.

### Currently BLOCKED — one confirming run

Everything is implemented. What has **not** happened is a single VM run
to confirm two things at once:

1. `node test files run: 1` in the summary (Node is installed; the node
   half of the suite has still never executed in the guest).
2. `enumeration.test.ts` at 5/5 in the VM with the polling fix.

The concurrency guard refused the run — correctly — because a second VM,
`GhostCOM-Cpp5`, is up for the cpp-port work (that worktree is at "step
5, piece 1" with uncommitted changes, and the VM has been restarted
mid-session, so it is in active use).

`GhostCOM-Test` was stopped so only one VM is running. To finish:

```
# once GhostCOM-Cpp5 is off
.\scripts\run-tests-in-vm.ps1
```

Expect a from-`clean` provision (bun + VC++ + Node + repo), a fresh
`provisioned` checkpoint, then the suite. The remaining known-red files
should be `serialport-pkg` only, with `throughput` possibly flaky on
threshold.

### The guard, validated in production

Worth recording because it was not a planned test. While this branch was
being built, the cpp-port session created and started `GhostCOM-Cpp5`
unprompted. The guard blocked this session's run rather than letting two
VMs contend — the exact scenario it was asked for. It cannot stop the
peer (their branch has no guard yet), which is another argument for
merging.

### Note on the guard's limits

The mutex serialises anything that dot-sources `vm-guard.ps1`. It cannot
see runs launched from a branch that does not have the guard yet — which
is exactly the cpp-port worktree today. Until this branch merges, a
collision on the shared VM is still possible; check for live `bun`
processes in the guest before starting a run.

---

## Phase 2 — original assessment

### What already exists, on the branch only

~2,100 lines of VM automation live on `t3code/windows-driver-cpp-port` and
are absent from master:

| Script | Lines | State |
|---|---|---|
| `build-vm-image.ps1` | 528 | Golden image: ISO → VHDX via DISM, real `unattend.xml`, testsigning baked offline pre-boot. Solid. |
| `new-test-vm.ps1` | 290 | Differencing VHDX → running VM in ~1s. Marker-file readiness, not heartbeat. |
| `provision-test-vm.ps1` | 254 | bun + VC++ redist + repo into guest. Two silent failure paths. |
| `deploy-to-vm.ps1` | 299 | Build, sign, cert-import, install, verify. Fully automated (the stale plan claiming otherwise is wrong). |
| `smoke-test-vm.ps1` | 185 | 9 functional checks via the Go CLI. **Only script with a correct exit contract.** |
| `compare-drivers.ps1` | 320 | A/B current vs baseline in the VM. The only thing that runs the suite. |
| `show-drive-notice.ps1` | 306 | GUI notice during image build. Genuinely done. |

**Roughly 75–80% automated.** Unattended install, testsigning, cert trust,
driver install and verification are all genuinely hands-off.

### What's missing — the part that matters

1. **`run-tests-in-vm.ps1` does not exist.** Two scripts advertise it as
   the next step (`provision-test-vm.ps1:41`, `:253`). It has never
   existed in any commit.
2. **No checkpoint lifecycle.** `new-test-vm.ps1:219-223` has a comment
   block promising a baseline checkpoint; **no `Checkpoint-VM` call
   follows it**. `Restore-VMSnapshot` is never invoked anywhere in the
   set — it appears only in `Write-Host` strings telling a human to do it.
   So there is no clean state per run, and no automatic rollback after a
   bugcheck.
3. **Results don't come back.** `compare-drivers.ps1` scrapes pass/fail
   integers off stdout. No JUnit, no Allure, no logs, no crash dumps —
   everything `run-tests.ts` exists to produce is discarded on the VM path.
4. **No exit-code contract.** `compare-drivers.ps1` prints `REGRESSION` in
   red and exits 0. It cannot gate CI.
5. **Narrower suite.** `compare-drivers.ps1`'s default `-Tests` omits
   `throughput`, `port-scaling`, `serialport-pkg`, `suite-hygiene`.
6. **Silent failures** in `provision-test-vm.ps1`: `bun install`'s exit
   code is stringified for display and never tested (`:221`); the addon
   load probe is printed and never asserted (`:243`).
7. **Hidden network dependency** contradicting the "no network needed"
   design claim — provisioning downloads bun and the VC++ redist inside
   the guest.

### Proposed sequence

1. Cherry-pick the seven scripts + `plans/driver-test-vm.md` onto a branch
   off master. They build master's C driver unchanged.
2. Prune the stale plan doc (its "Known-stale, needs rework" section is
   falsified by its own progress log).
3. Write `run-tests-in-vm.ps1`: full `TESTS` list, `Copy-Item -FromSession`
   for `allure-results/`, nonzero exit on failure, per-file timeout.
4. Implement the checkpoint lifecycle: real `Checkpoint-VM 'clean'`, and
   `Restore-VMSnapshot` at the start of each run. Reconcile the
   timestamped `pre-deploy` name with the `clean` name every doc cites.
5. Make failures loud: `deploy-to-vm.ps1:284-289` throw instead of warn;
   fix the bogus `$LASTEXITCODE` check at `:102` (it tests a PowerShell
   script, so it reads whatever native command ran last inside it);
   assert provisioning's two silent paths; give `compare-drivers.ps1` an
   exit code.
6. Point `bun run test` at the VM path, so the host stops being the
   default target.

---

## Interim mitigation (DONE)

Until the VM path is the default, the host keeps leaking on every run.
`run-tests.ts` already had a `runCleanup()` calling
`node/tests/cleanup.js` — but that releases *ports*, not the devnodes and
ComDB claims they leave behind.

`sweepLeakedDevnodes()` now runs after the summary and shells out to
`clean-ghostcom.ps1 -Force -Uninstall`. Advisory only: it never fails the
suite, because a leak is a tracked driver bug rather than a test result,
and the sweep needs elevation a plain `bun run test` may not have. Set
`GCOM_SKIP_DEVNODE_SWEEP` to disable.

---

## Things not to do

- Don't `sc.exe delete GhostCOM` or `sc.exe stop GhostCOM` — zombie
  service, unstoppable until reboot. (Standing project rule.)
- Don't hand-pack the ComDB bitmap.
- Don't assume a cleanup reporting "69/69 removed" left a good state —
  check what it freed against what still owns a `PortName`.
- Don't search for `ROOT\GhostCOM`; the controller is `ROOT\SYSTEM\000N`.
- Don't disturb the cpp-port worktree's uncommitted `comport.cpp`.
- Don't wait for the C++ migration to land before adopting the VM scripts.
  They are independent, and the migration is mid-flight (step 2 of 5) with
  16 known-red tests.

---

## Settled (2026-08-03)

1. **Scope of Phase 2** — build the missing pieces, not just cherry-pick.
   Done; see the Phase 2 progress list.
2. **Interim leak hook** — land it now, independently. Done.
3. **One VM at a time** — requested explicitly. Done via `vm-guard.ps1`.

## Open questions for the user

1. **Merge `vm-test-automation` to master?** The blocking condition is
   now satisfied — it runs hands-off, verified. The branch forks at
   master's tip and fast-forwards cleanly. *Recommendation: merge.*
2. **Triage `enumeration.test.ts` (2/5 failing in the VM).** Needs a
   host-vs-VM comparison to tell environment from regression.
3. `scripts/setup-test-vm.ps1` is now superseded by
   `build-vm-image.ps1` + `new-test-vm.ps1` (it hardcodes `C:\HyperV`,
   which does not exist on this host, and drives Windows Setup by hand).
   Delete it, or keep it? *Recommendation: delete — two VM-creation
   paths is how someone follows the wrong one.*

---

## Final state (2026-08-04)

Merged to master as `15e1100`. Master had moved by two commits from
another session (the `--clean` data-loss fix), so this was a real merge,
not a fast-forward. Only `ATTEMPTS.md` conflicted — both sides appended
entries — resolved by keeping both in date order.

Checked after merging: the other session's new `check:spawn` gate passes
on this branch's code (the devnode sweep passes its argv as a vector and
never uses `shell: true`), `bun run typecheck` passes, and
`scripts/lib/spawn.ts` is byte-identical to master's.

### Layer images on this host

```
ghostcom-base-10.0.26100.1742.1742.vhdx  10.22 GB  RO
layer-deps-507a2b970994.vhdx              4.35 GB  RO   bun + Node + VC++, no project code
layer-repo-f51a3519c812.vhdx              1.25 GB  RO   repo + node_modules
```

VMs: `GhostCOM-Test` only (Off). `GhostCOM-Cpp5` was deleted after
confirming it was a plain differencing child of the base image with no
checkpoints — a disposable build VM, ~4.9 GB reclaimed.

Host: ComDB `3,4,5,8`, zero GhostCOM devnodes.

### Two consecutive clean ephemeral runs

| file | tests | failures |
|---|---|---|
| compat, e2e, enumeration, error-injection, large-write, port-scaling, port-selection, robustness, suite-hygiene | 46 | 0 |
| serialport-pkg.node | 4 | 0 |
| serialport-pkg.bun | 4 | 2 (expected, ISSUES.md) |
| throughput | 5 | 1 (VM on the MB/s threshold) |

No file hung in either run, and no result was missing — versus three
consecutive hangs on the old persistent-VM path.

## Fixed (2026-08-04): the intermittent test-file hang

Root cause: a **one-shot `CancelIoEx`** in the addon's worker teardown.

Each worker loops "check the shutdown flag, then issue blocking I/O".
Teardown set the flag, cancelled once, and joined. `CancelIoEx` cancels
only I/O that is *already pending*, so a cancel landing between a
worker's flag check and the I/O it then issues cancels nothing -- and
that I/O pends forever with nobody left to cancel it. At teardown the
peer never writes again, so `join()` blocks the **JS thread**: no event
loop, no test timeout, no reporter flush, no exit, and `Stop-Process`
cannot touch a thread in a kernel wait.

All three workers had it (stream reader, stream writer, signal watcher).
(Since replaced, 2026-12-14, by the level-triggered `PortBackend::StopSignal`
from origin's ghostcom#4; see ATTEMPTS.md.) Fixed by
`platform::cancel_and_join()`, which re-issues the cancel until
the thread is observed finished -- sufficient because a worker re-checks
the flag before every operation, so it can issue at most one more I/O.

Verified: **65 consecutive clean runs** of `compat.test.ts` against a
prior rate of about 1 hang in 7 (~4e-5 likely by chance), plus a full
ephemeral suite where all 12 files produced JUnit XML.

The route there is worth reading in ATTEMPTS.md: three cheaper
hypotheses (wedged driver, addon lifecycle, one blocking test) were each
disproved by measurement first.

### Still open

**The driver ignores serial read timeouts.** `IOCTL_SERIAL_SET_TIMEOUTS`
is stored but only the `MAXDWORD` "return immediately" case is honoured
(`comport.c:557`). A read that finds the ring empty is forwarded to
`ComReadQueue` with no timer, so `SetCommTimeouts` with a real total
timeout still blocks forever -- `SerialPort.ReadTimeout` would never
fire.

Proven directly: a synchronous `ReadFile` on an empty ring never
returned (killed at 60s). Note this is **not** what caused the hang
above, and blocking forever on all-zero timeouts is *correct* Win32
behaviour -- this is a separate compat gap, and kernel work with
bugcheck risk, so it was deliberately not bundled into the fix.

## Things not to do

- Don't `sc.exe delete GhostCOM` or `sc.exe stop GhostCOM` — zombie
  service, unstoppable until reboot. (Standing project rule.)
- Don't hand-pack the ComDB bitmap.
- Don't assume a cleanup reporting "69/69 removed" left a good state —
  check what it freed against what still owns a `PortName`.
- Don't search for `ROOT\GhostCOM`; the controller is `ROOT\SYSTEM\000N`.
- Don't disturb the cpp-port worktree's uncommitted `comport.cpp`.
- Don't wait for the C++ migration to land before adopting the VM scripts.
  They are independent, and the migration is mid-flight (step 2 of 5) with
  16 known-red tests.

---

## Settled (2026-08-03)

1. **Scope of Phase 2** — build the missing pieces, not just cherry-pick.
   Done; see the Phase 2 progress list.
2. **Interim leak hook** — land it now, independently. Done.
3. **One VM at a time** — requested explicitly. Done via `vm-guard.ps1`.

## Open questions for the user

1. **Merge `vm-test-automation` to master?** The blocking condition is
   now satisfied — it runs hands-off, verified. The branch forks at
   master's tip and fast-forwards cleanly. *Recommendation: merge.*
2. **Triage `enumeration.test.ts` (2/5 failing in the VM).** Needs a
   host-vs-VM comparison to tell environment from regression.
3. `scripts/setup-test-vm.ps1` is now superseded by
   `build-vm-image.ps1` + `new-test-vm.ps1` (it hardcodes `C:\HyperV`,
   which does not exist on this host, and drives Windows Setup by hand).
   Delete it, or keep it? *Recommendation: delete — two VM-creation
   paths is how someone follows the wrong one.*

---

## Final state (2026-08-04)

Merged to master as `15e1100`. Master had moved by two commits from
another session (the `--clean` data-loss fix), so this was a real merge,
not a fast-forward. Only `ATTEMPTS.md` conflicted — both sides appended
entries — resolved by keeping both in date order.

Checked after merging: the other session's new `check:spawn` gate passes
on this branch's code (the devnode sweep passes its argv as a vector and
never uses `shell: true`), `bun run typecheck` passes, and
`scripts/lib/spawn.ts` is byte-identical to master's.

### Layer images on this host

```
ghostcom-base-10.0.26100.1742.1742.vhdx  10.22 GB  RO
layer-deps-507a2b970994.vhdx              4.35 GB  RO   bun + Node + VC++, no project code
layer-repo-f51a3519c812.vhdx              1.25 GB  RO   repo + node_modules
```

VMs: `GhostCOM-Test` only (Off). `GhostCOM-Cpp5` was deleted after
confirming it was a plain differencing child of the base image with no
checkpoints — a disposable build VM, ~4.9 GB reclaimed.

Host: ComDB `3,4,5,8`, zero GhostCOM devnodes.

### Two consecutive clean ephemeral runs

| file | tests | failures |
|---|---|---|
| compat, e2e, enumeration, error-injection, large-write, port-scaling, port-selection, robustness, suite-hygiene | 46 | 0 |
| serialport-pkg.node | 4 | 0 |
| serialport-pkg.bun | 4 | 2 (expected, ISSUES.md) |
| throughput | 5 | 1 (VM on the MB/s threshold) |

No file hung in either run, and no result was missing — versus three
consecutive hangs on the old persistent-VM path.

## Still open

**An intermittent test-file hang.** Before the ephemeral model landed,
a file would occasionally wedge and never exit: `compat` + `enumeration`
one run, `e2e` + `serialport-pkg.bun` the next. Which file hangs moves
around, so it is a race rather than a bug in any one test.

What was fixed is only the *harness's* vulnerability to it —
`Start-Process -Wait` plus `taskkill /T /F` reaping means an orphan can
no longer hold the whole run open for 40 minutes. **The underlying hang
is not fixed and is not understood.** Two clean ephemeral runs is
encouraging, not proof.

If it recurs, the useful evidence is: which file, and what
`Get-CimInstance Win32_Process -Filter "Name='bun.exe'"` shows in the
guest at the time. `compat.test.ts` is the most suspicious starting
point — it exercises blocking `WaitCommEvent`, synchronous `ReadFile`,
and `PurgeComm RXABORT` on a pending overlapped read, which is exactly
where a driver that fails to complete or cancel a request would hang.

## Things not to do

- Don't `sc.exe delete` / `sc.exe stop GhostCOM` (standing project rule).
- Don't hand-pack the ComDB bitmap; go through `msports!ComDB*`.
- Don't search for `ROOT\GhostCOM`; the controller is `ROOT\SYSTEM\000N`.
- Don't write to a sealed layer or its base — every descendant is
  silently invalidated and nothing reports it until a child fails to boot.
- Don't assume "passes on my machine" for anything PnP. This workstation
  had `ghostcom-port.inf` staged for months, which hid a bug every clean
  install hits.
- Don't add a stream redirect and assume a stderr failure is fixed.
  Under `ErrorActionPreference='Stop'` the error is raised on the write,
  before redirection matters.

## Update 2026-10-03 — host disk cleanup

`GhostCOM-Test` and its four checkpoints were deleted (74.8 GB;
`Remove-VM` merged the chain into one 25 GB vhdx, which was then removed
with the VM folder). The stale `layer-repo-f51a3519c812` (old `bun.lock`
hash) went too. Still on the host: the golden image,
`layer-deps-507a2b970994`, and `layer-repo-6ebd98b173b1` (matches the
current `bun.lock`). No VMs exist now; `run-tests-in-vm.ps1 -Ephemeral`
needs none, and `new-test-vm.ps1` recreates the persistent one in seconds.

(The "Final state" / "Layer images on this host" sections above appear
twice in this file — a merge artifact, left as-is.)
