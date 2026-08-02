# COM-Number Decoupling -- Progress

**Status:** Investigation in progress. Design exists, experiment tooling
exists and is now **fixed and verified against a live driver**. The
first empirical run was inconclusive; its cause has since been
re-diagnosed (see "What the first run told us" -- the original write-up
was wrong). Experiment 0 is unblocked and needs one interactive run.

**Immediate next action:** run `scripts\experiment-rename.ps1` from an
elevated shell. It needs an operator at the keyboard for the Device
Manager rename in the middle. Nothing else is blocking.

**Parent design:** `plans/com-number-decoupling.md`. That doc stays the
design; this one is a rolling status of "need / can / want" and
next-step decisions.

---

## The question, restated

Today the driver forces three numbers to agree at port creation:

1. **InternalId** -- `PortNumber` in `GCOM_PORT_PAIR`. Owns
   `\Device\GCOMSerial<N>`, `\DosDevices\COM<N>`, SERIALCOMM, and
   everything else the driver names itself.
2. **CompanionIndex** -- forced equal to InternalId in
   `driver/src/portpair.c:202-207`.
3. **msports COM number** -- allocated from ComDB, persisted as
   `PortName` under the PDO's Device Parameters. Forced equal to
   InternalId at create via the v0.48 PnP preprocess hook.

The three-way agreement holds at creation and breaks the instant the
user opens Device Manager -> Ports -> GhostCOM -> Advanced -> COM Port
Number and changes it. msports rewrites `PortName` and ComDB; nothing
observes that write and propagates it, so our SERIALCOMM entry,
`\DosDevices\COM<N>` symlink, and the FriendlyName diverge.

The user's framing for this investigation:

- **Need** -- is this divergence a real bug worth fixing?
- **Can** -- is it technically feasible to let the three numbers move
  independently while keeping kernel/userspace rendezvous working?
- **Want** -- is it the right priority right now, given the cost
  (kernel registry callback, IOCTL protocol bump, TS API break)?

---

## Need -- is it a real problem?

**Preliminary: yes, but severity is unmeasured.**

The failure mode is latent until a user touches the Advanced dialog.
Our test suite never has. But:

- We ship as a developer-facing package. Developers routinely rename
  COM ports to keep mental maps stable across hardware swaps.
- `.NET's SerialPort.GetPortNames()` reads SERIALCOMM. Apps opening
  `\\.\COM<newname>` go through `\DosDevices\COM<newname>`. After
  a rename, one path reaches our device and the other hits a stale or
  missing symlink -- failure mode depends on which path the app uses.
- The v0.48 pre-write work was spent specifically to make
  creation-time naming match. Investment already says we care.

A confirming empirical test is pending the experiment unblock: create
port, rename via Device Manager, try to open both `\\.\COM<old>` and
`\\.\COM<new>`. If they hit different endpoints (or one errors), the
bug is directly observable and "need" flips to a solid yes.

---

## Can -- is it feasible?

**Preliminary: yes, but the shape depends on Experiment 0's answers.**

The parent plan's mirroring architecture (`CmRegisterCallbackEx` on
the PDO's Device Parameters key, `PASSIVE_LEVEL` work item rewriting
our symlink + SERIALCOMM entry when `PortName` changes) is feasible
from first principles. Known kernel risks, flagged in the parent:

- Callback runs at arbitrary IRQL -- work-item dispatch errors are a
  BSOD class.
- Callback cookie lifecycle vs. driver unload.
- Rename-storm coalescing.

**Experiment 0 can still flip the architecture.** If msports turns out
to rewrite SERIALCOMM or `\DosDevices\COM<N>` for our null-service PDO
on its own (contrary to our prediction), the driver should *yield*
those artifacts rather than fight for them. Different code path,
different risk profile. That is the whole reason the experiment runs
before any kernel changes.

---

## Want -- is it the right priority now?

**Held open.** Depends on:

- The "Need" answer coming back as a confirmed observable failure.
- Whether the driver reaches stable 23/23 tests and stays there long
  enough to take on a protocol-breaking change.
- Competing priorities (zombie lifecycle already documented in
  ISSUES.md; Unix backends in `plans/linux-macos-implementation.md`).

The parent plan bumps IOCTL major 1 -> 2 and TS API 0.1.0 -> 0.2.0 --
a breaking-change bookmark. That argues for either doing it now
(before downstream consumers exist) or deferring until it ships with
a larger v1.0 cut. Mid-way release timing is the worst option.

---

## What we've built

Two tools, both in `scripts/`:

- **`scripts/experiment-rename-helper.ts`** -- bun shim exposing
  `nativeCreatePort / Destroy / List / IsAvailable` as JSON-printing
  subcommands. Keeps the experiment on the same IOCTL path the rest
  of the codebase uses rather than reimplementing driver-talk.
- **`scripts/experiment-rename.ps1`** -- PowerShell orchestrator.
  Per-run artifact directory `experiments\rename-<timestamp>\`.
  Snapshots: SERIALCOMM full dump; ComDB bitmap + claimed numbers;
  every `GCOM\COMPORT\*` PDO with `Device Parameters`; `\GLOBAL??\COM1..256`
  and `\GLOBAL??\GCOM1..256` via P/Invoke to `QueryDosDeviceW`;
  driver-side `listPorts`; setupapi.dev.log byte-delta; Kernel-PnP
  and UserPnp events since experiment start.

Post first-run, the orchestrator gained a **Step 1b readiness poll**:
after the `helper create` IOCTL returns, poll up to 20s for the live
PDO to appear, reach `Status=OK`, and have its `PortName` populated. If
not, abort with a diagnostic dump rather than prompting the operator to
rename a device that isn't usable. The poll resolves the PnP-composed
InstanceId once and reuses it for the AFTER snapshot, so the rename
(which moves `PortName`, not the devnode name) can't desynchronise the
comparison.

Both scripts are parse-clean under pwsh 7 and `powershell.exe` 5.1
(pure ASCII -- no em-dashes / box-drawing, which broke the initial
version under ANSI codepage interpretation). Helper is smoke-tested
against a live driver. As of 2026-07-31 the orchestrator's device
matching has been validated against a real live PDO, including a
negative test that `*&90` does not collide with `&190`.

---

## What the first run told us

Run: `experiments/rename-20260422-002027/`.

> **This section was rewritten on 2026-07-31.** The original write-up
> claimed "no PDO, no PortName -- PnP never created the devnode." That
> is contradicted by the run's own `before.json`. The corrected account
> follows; the erroneous one is not preserved, because a wrong
> diagnosis left in a plan is worse than no diagnosis.

1. `helper create 54` returned success. Driver wrote SERIALCOMM
   `\Device\GCOMSerial54 = "COM54"`.
2. BEFORE snapshot -- the devnode **did** exist:
   ```
   instanceId   : GCOM\COMPORT\1&431A56F&0&54
   status       : Error          <-- present, but failed to start
   class        : null           <-- Ports class installer never ran
   friendlyName : null
   devParams    : { PortName: "COM54" }   <-- our QUERY_ID hook DID fire
   ```
3. Operator saw no usable COM54 in Device Manager -- correctly, because
   a device in `Error` with no `Ports` class has no Port Settings tab
   and thus no Advanced dialog. Pressed Enter without renaming.
4. AFTER snapshot: the devnode had dropped to `Unknown` (non-present)
   and the SERIALCOMM entry was gone. PnP events during the window: 0.
5. Cleanup destroy returned `0x80070490` (ERROR_NOT_FOUND) -- consistent
   with the port having already collapsed.

**Corrected interpretation.** PDO creation, ID assignment, and our
`PortName` write all succeeded. What failed was the device **starting**
and the msports class installer running on it. The port then tore down
during the operator's window.

**Why the original write-up got it wrong.** Two independent tooling
bugs, both since fixed (see "Tooling defects found and fixed"). The
script probed for an instance ID PnP never uses, so its readiness check
reported "no PDO" for a devnode that was sitting right there.

**This was still a separate bug from the rename question**, and it is
now resolved -- see "Verified current state" below.

---

## Tooling defects found and fixed (2026-07-31)

Both were silent, and either alone would have failed a re-run in a way
that looked like a fresh driver bug.

**1. Helper import path, dead since the `src/` hoist.**
`scripts/experiment-rename-helper.ts` imported
`../src/node/ts/control.js`; commit 9292264 moved that to
`node/ts/control.ts`. The file is **untracked**, so the repo-wide path
sweep done at hoist time never rewrote it. Fixed to
`../node/ts/control.js` (bun resolves the `.js` specifier to the `.ts`
source). Lesson worth keeping: *a grep-and-rewrite refactor only covers
what git knows about; untracked work-in-progress silently rots.*

**2. The PDO instance ID is PnP-composed, not what the driver assigns.**
`driver/windows/src/driver.c:357` assigns the bare port number as the
instance ID. PnP does not use it verbatim:

```
GCOM\COMPORT\1&431A56F&1&90
             ^^^^^^^^^ ^ ^^
             parent    | port number (what the driver assigned)
             hash      install generation, increments per driver reinstall
```

`Wait-PortReady` tested `InstanceId -eq "GCOM\COMPORT\<N>"`, which can
never match; the headline block used `-like "*\<N>"`, same problem. Both
now suffix-match `GCOM\COMPORT\*&<N>` **and** filter to `-PresentOnly`.
The `-PresentOnly` filter is not optional: phantom devnodes from earlier
install generations share the `&<N>` suffix and would otherwise be
matched instead of the live device. There are 24 such phantoms on this
machine right now.

The readiness check also now requires `Status -eq "OK"`, not merely that
`PortName` exists. The first run's failure case *passed* the old check.
**`Status=Error` is not `not found`.**

Both scripts re-verified parse-clean under pwsh 7 and Windows
PowerShell 5.1.

### Design consequence for the parent plan

The mirroring architecture wants a `CmRegisterCallbackEx` filter on this
devnode's `Device Parameters` key. **The driver cannot compose that
registry path from the port number alone** -- the parent hash and
generation segments are PnP's, not ours, and the generation changes on
every driver reinstall. Get the key from KMDF instead:

- `WdfDeviceOpenRegistryKey(device, PLUGPLAY_REGKEY_DEVICE, ...)` returns
  exactly that key with no path construction.
- `ZwQueryKey` with `KeyNameInformation` then yields the canonical name
  to compare against inside the callback.

This removes a whole class of path-construction bug from the parent
plan's riskiest component, and should be folded into it before any
kernel work starts.

---

## Verified current state (2026-07-31)

PDO enumeration is healthy. `create 90` via the helper produces:

```
Status             : OK
Class              : Ports
FriendlyName       : GhostCOM Virtual Serial Port (COM90)
InstanceId         : GCOM\COMPORT\1&431A56F&1&90
Problem            : CM_PROB_NONE
Device Parameters  : PortName = COM90
SERIALCOMM         : \Device\GCOMSerial90 = COM90
Enum key           : ClassGUID {4d36e978-...} (Ports), Service (none)
```

Destroy is clean; `list` returns `[]`. Driver service is RUNNING from
`ghostcom.inf_amd64_f4016491befcc25d`. No reboot needed.

**Attribution caveat:** a prior session reported running a clean
`uninstall:driver` / `install:driver` cycle before this, which is the
most likely cause of the recovery (stale-driver-state, the leading
hypothesis). That was not independently re-verified here. The one
observable difference is that the April devnodes carry `class: null`
while today's carry `Ports` -- consistent with the class installer
having been unable to run against the old driver package.

---

## Adjacent bug found while cleaning up (2026-08-02)

Not part of Experiment 0, but it changes the machine state the experiment
runs against, so it belongs here.

**Every clean port destroy leaks a PnP devnode and a permanent ComDB
claim.** No crash required -- it reproduces on `create N` / `destroy N`:

```
create 30 -> destroy 30   =>  ComDB: 3,4,5,7,8,30      devnodes: 1
create 31 -> destroy 31   =>  ComDB: 3,4,5,7,8,30,31   devnodes: 2
```

The driver's own artifacts (SERIALCOMM entry, `\DosDevices` symlink) are
cleaned correctly; the child devnode is not removed, and it holds the COM
number reserved. Filed in ISSUES.md. Tooling: `bun run clean:ghostcom`
(`scripts/clean-ghostcom.ps1`) diagnoses and clears it.

**Why this matters to Experiment 0.** The 27 phantoms found on this
machine were previously assumed to be crash debris. They were not. That
also means a rename experiment run against a machine with an existing
phantom for the target number is starting from a devnode that already has
`PortName` written -- worth knowing when reading a BEFORE snapshot. The
machine is currently cleaned to zero GhostCOM devnodes, so the next run
starts from a genuinely virgin state.

**Relevance to the parent design.** Q4 asks what msports does when the
rename target is already claimed in ComDB. On a machine that has been
used for a while, *our own leaked claims* are a large share of what is
claimed -- so a Q4 answer collected without cleaning first could be
measuring our bug rather than msports' behaviour. Clean before running.

---

## What's still unanswered

Experiment 0's four questions from the parent plan, all still open:

- **Q1** -- Does msports rewrite SERIALCOMM for `\Device\GCOMSerial<N>`
  on rename?
- **Q2** -- Does msports create `\DosDevices\COM<new>` for us, or
  leave the namespace alone?
- **Q3** -- Is there any PnP / WMI notification beyond the `PortName`
  registry write?
- **Q4** -- What happens when the rename target is claimed in ComDB
  by another driver?

Experiment tooling is ready. Answers unlock the parent plan's
step 2 onwards.

---

## Next moves, in order

1. ~~**Clear the PDO-enumeration issue.**~~ **DONE 2026-07-31.**
   Enumeration verified healthy by live create/destroy of COM90 --
   `Status=OK`, `Class=Ports`, FriendlyName and `PortName` both written.
   Recorded in ATTEMPTS.md. Two experiment-tooling bugs were fixed at
   the same time; without those fixes a re-run would have failed again
   for reasons unrelated to the driver.
2. **Re-run `scripts\experiment-rename.ps1`** -- *this is the current
   step, and it needs an operator.* From an **elevated** shell:
   ```
   powershell -ExecutionPolicy Bypass -File scripts\experiment-rename.ps1
   ```
   The script pauses at Step 3 and waits for a manual Device Manager
   rename (Ports -> GhostCOM Virtual Serial Port (COM54) -> Properties
   -> Port Settings -> Advanced -> COM Port Number). This cannot be
   automated away: the Advanced dialog is an msports.dll property page
   in an MMC snap-in with no scriptable surface, and driving the
   registry directly would bypass msports -- which is precisely the
   component under test.

   While in the dialog, also do the **Q4** probe: attempt a rename to a
   number the dropdown marks "in use" and note whether msports refuses,
   warns, or allows it.
3. **Capture Q1-Q4 answers.** `diff.txt`, `pnp-events.json`, and the
   on-screen headline are the deliverable. Commit the experiment
   directory (or a summary of it) as evidence.
4. **Decision point.** Re-read parent plan's "Risks & open questions"
   against the captured evidence. Adjust execution order if Risk 1
   (mirroring invalidated) or Risk 6 (ComDB auto-assignment) flipped.
5. **If design still holds:** proceed with parent plan's steps 2-3
   (kernel split of InternalId/ComNumber, registry callback,
   work-item mirroring) behind the current IOCTL protocol. Steps 4-8
   (protocol bump, addon rewrite, TS API change, rename test, version
   cut) are a separate later PR cluster.
6. **Update this document** after each decision point. The intent is
   that reading this file gives the next session a correct picture
   of state without re-deriving it from shell scrollback.

---

## How this document changes under each Experiment 0 outcome

| Outcome of Q1 (SERIALCOMM rewritten by msports?) | Architectural consequence |
|---|---|
| No rewrite (prediction) | Parent plan stands: mirror PortName -> SERIALCOMM ourselves via work item. |
| msports rewrites | Yield SERIALCOMM. Remove our `ZwSetValueKey` in `comport.c:252-283`. We still own `\DosDevices\COM<N>` probably, so still need partial mirroring -- scope shrinks, risk surface shrinks. |

| Outcome of Q2 (\DosDevices\COM<new> created by msports?) | Architectural consequence |
|---|---|
| Not created (prediction) | We must create it in the rename work item. Delete old, create new, atomic-enough pattern. |
| Created | Detect and reconcile collision; this becomes a race against msports. Messier. |

| Outcome of Q3 (PnP notification exists?) | Architectural consequence |
|---|---|
| Only registry write (prediction) | Commit to `CmRegisterCallbackEx`. Accept its IRQL-class risk. |
| Some PnP/WMI event fires | `IoRegisterPlugPlayNotification` is cleaner. Revise. |

| Outcome of Q4 (rename to claimed number?) | Architectural consequence |
|---|---|
| msports refuses in UI (prediction) | Driver can trust incoming PortName values as unique. |
| msports allows collision | Driver needs collision detection before applying the rename. |

---

## Pointers

- Main design: `plans/com-number-decoupling.md`
- Experiment tooling: `scripts/experiment-rename.ps1`,
  `scripts/experiment-rename-helper.ts`
- Driver lifecycle conventions: root `CLAUDE.md`
- Reboot / zombie institutional memory: `ATTEMPTS.md`
- First-run artifacts: `experiments/rename-20260422-002027/`
- Related open-issue tracker: `ISSUES.md` (zombie-on-abnormal-termination
  is adjacent to this work but orthogonal)
- Unix equivalent (separate): `plans/linux-macos-implementation.md`
