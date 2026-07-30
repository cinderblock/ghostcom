---
name: run-tests
description: Run the GhostCOM driver test suite and recover from interruptions (BSODs, orphan bun processes, stuck driver state, marked-for-delete services). Use when the user asks to run tests, when a previous run didn't complete, when a new session starts after a reboot, or when diagnosing why `bun run test` is hanging.
---

# Running the GhostCOM test suite

Kernel driver tests are hazardous. A bug can BSOD the host, losing
all in-memory state — including which test was running when it crashed.
This skill is the checklist for starting a run safely, recovering
from an interrupted one, and not losing context across Claude sessions.

## Why a skill exists for this

We have six test files that exercise `ghostcom.sys` under Driver
Verifier. Each file can:

- **BSOD the host** (access violation, IRQL, pool corruption, Verifier
  check). The runner dies instantly; Bun's JUnit XMLs never get written
  because the reporter writes on process-exit only.
- **Orphan a bun child** holding `\\.\GhostCOMControl`. The next file
  can't make a clean start (see ATTEMPTS.md "killing orphan bun processes").
- **Leak a port** (driver entry survives the test). The next file
  starts with polluted state.
- **Mark the service for delete** (error 1072 — never recovers without
  a reboot).

This skill codifies the safe order of operations and the forensic
trail you need to diagnose what went wrong.

## Step 1 — Before starting a new run

### 1a. Check ATTEMPTS.md
Open `ATTEMPTS.md` in the project root and scan the latest 2-3 entries.
If the last entry is an unresolved crash, the driver may still be in
the state that triggered it. Decide whether to:
- Investigate the dump first (`windbg -z C:\Windows\Minidump\<file>.dmp`,
  then `!analyze -v`), OR
- Skip the specific test file that caused it (pass `--` to bun with a
  filter), OR
- Just re-run and see if it's deterministic.

### 1b. Check the driver state
```powershell
sc.exe query GhostCOM                              # Should be RUNNING
pnputil /enum-devices /deviceid "Root\GhostCOM"    # Should list the FDO
```
If the service isn't installed or is marked-for-delete (error 1072),
stop and install: `bun run install:driver` (with elevated shell).
**A zombie service is only cleared by a reboot** — don't waste cycles
trying to delete/reinstall it.

### 1c. Check for zombie ports
```bash
bun run scripts/check-zombies.ts           # report-only
bun run scripts/check-zombies.ts --clean   # destroy any found
```
A zombie is a port the driver knows about but no process has open.
These leak across sessions — clean them before a test run or the
hygiene test will fail.

### 1d. Check whether the previous run crashed
If a previous `bun run test` was interrupted, the breadcrumb file
`allure-results/.current-run.json` will still be present. Run:
```bash
bun run scripts/detect-crash.ts
```
It reports one of three outcomes:

- **"No previous-run breadcrumb found"** — last run exited cleanly, go.
- **"Previous run was interrupted, but no BugCheck event was logged"** —
  runner was killed some other way (Ctrl+C, task-kill, bun itself
  crashed). Safe to proceed, but worth noting.
- **Red "PREVIOUS TEST RUN CRASHED THE SYSTEM" banner** — the system
  BSOD'd mid-run. `scripts/run-tests.ts` will show the same banner on
  startup and auto-append a stub to `ATTEMPTS.md`. Fill in the stub
  after analyzing the dump.

## Step 2 — Run the suite

```bash
bun run test
```

What this does under the hood (see `scripts/run-tests.ts`):
1. Detects any crash from the previous run (Step 1d happens
   automatically).
2. Wipes `allure-results/` (keeps `history/`).
3. Writes `.current-run.json` as a breadcrumb.
4. Snapshots every pre-existing port into `GCOM_FOREIGN_PORTS` —
   cleanup.js will spare these for the rest of the run, so the
   developer's own virtual ports (or zombies from a prior crashed
   run they want to inspect) aren't touched.
5. For each file in `TESTS`:
   - Runs `src/node/tests/cleanup.js` (destroys zombies this run created,
     spares live ports AND pre-existing foreign ports).
   - Snapshots the current port list.
   - Updates breadcrumb with `currentFile`.
   - Runs the file under `bun test`, JUnit output to
     `allure-results/<file>.xml`.
   - On non-zero exit: kills orphan bun processes that are
     **descendants of the runner** (never unrelated bun.exe you
     have open elsewhere).
   - Diffs the post-file port list against the snapshot → records
     leaks to `allure-results/.hygiene-leaks.json`.
6. Runs `src/node/tests/suite-hygiene.test.ts` as the final check — it asserts
   the leak file is empty.
7. Deletes the breadcrumb.
8. Regenerates the Allure report (served at `http://localhost:4040`).

Expected: 23/23 core tests green (plus the known-failing
serialport-pkg Bun regression tests, which track an upstream bug).

## Step 3 — When the suite finishes

- **All green**: nothing to do. The Allure report at
  http://localhost:4040 is auto-refreshed.
- **A file exited non-zero**: open the Allure report, find the failure,
  read the test source and driver source in parallel, decide.
- **The hygiene test failed**: some file leaked a port but the runner
  couldn't reap it. `cat allure-results/.hygiene-leaks.json` shows
  which file + which COM numbers.

## Step 4 — Recovery scenarios

### Scenario A — BSOD mid-run
You'll notice this when:
- The system rebooted while `bun run test` was running.
- OR the next `bun run test` starts with a red crash banner.

What to do:
1. Let `scripts/run-tests.ts` (or `scripts/detect-crash.ts`) tell you
   which file was active and what the bugcheck code was.
2. Check `C:\Windows\Minidump\*.dmp` — the path is in the banner.
3. Open in WinDbg: `windbg -z <path>`, then `!analyze -v`.
4. The auto-appended ATTEMPTS.md stub has placeholder sections for
   "Analysis", "Root cause", "Fix" — fill them in as you go.
5. If the crash is reliable, consider reducing test scope:
   `bun test src/node/tests/<file>.test.ts -t "<pattern>"` to isolate the
   specific `it(...)` that crashes.

### Scenario B — Run hangs, no progress
Check:
- `tasklist | findstr bun` — multiple stuck bun processes? Kill them
  manually with `taskkill /F /IM bun.exe` (beware: kills YOUR bun too
  if you run it from a bun shell).
- The driver may be wedged. `devcon restart Root\GhostCOM` will
  restart the FDO and clear its child list. This is the blessed
  recovery path (see ATTEMPTS.md "sc stop GhostCOM fails with error 1052").
- **Never** try `sc.exe stop GhostCOM` — it fails with error 1052
  and doesn't do anything useful.

### Scenario C — Lost context (new Claude session after reboot)
You won't remember what you were working on. Recovery:
1. Read `ATTEMPTS.md` latest entries — the auto-appended stub from
   any crash will be there.
2. Run `bun run scripts/detect-crash.ts` — confirms whether the
   previous session ended in a BSOD.
3. Check git status / git log for recent driver changes.
4. Check `allure-results/.hygiene-leaks.json` for any leaked ports.
5. Then resume by running the suite per Step 2.

### Scenario D — `ERROR_ALREADY_EXISTS` on createPort
A previous run left `\DosDevices\COM<N>` symlinks in the NT namespace.
The TS wrapper's `tryHealZombie` retry handles this automatically by
destroying the zombie and retrying once. If the test is using the raw
native addon (bypassing the wrapper), you'll need to destroy manually:
```bash
bun run scripts/check-zombies.ts --clean
```

## Critical rules (never violate)

These are from `.claude/CLAUDE.md` but repeated here because they
apply directly to test-suite operations:

1. **NEVER run `sc.exe delete GhostCOM`**. Creates an unkillable
   zombie service; reboot is the only fix. Use
   `pnputil /remove-device` + `pnputil /delete-driver /uninstall`
   (or just `scripts/uninstall-driver.ps1`).
2. **NEVER run `sc.exe stop GhostCOM`**. Fails with 1052 and doesn't
   achieve anything. Use `devcon restart Root\GhostCOM` to reset
   driver state without uninstall.
3. **NEVER skip reading ATTEMPTS.md** at the start of a session.
   Windows kernel development is memory-intensive and the same
   mistakes take hours every time they're re-litigated.
4. **NEVER blame the driver for an IOCTL return before verifying the
   test is sending the right IOCTL code**. See the IOCTL-constants
   gotcha in ATTEMPTS.md (v0.48.3 fix).

## Key files reference

| File | Purpose |
| --- | --- |
| `ATTEMPTS.md` | Append-only log of what's been tried. **Read first, update last.** |
| `scripts/run-tests.ts` | The test runner. Writes breadcrumbs, tracks leaks, generates Allure. |
| `scripts/detect-crash.ts` | Post-mortem BSOD detection. Invoked by run-tests.ts automatically; also runnable standalone as a diagnostic. |
| `scripts/check-zombies.ts` | Reports/destroys leaked ports from previous runs. |
| `scripts/enable-kernel-debug.ps1` | One-time setup: Driver Verifier + complete memory dumps. |
| `allure-results/.current-run.json` | Breadcrumb — which test file is running right now. Deleted on clean suite exit. |
| `allure-results/.hygiene-leaks.json` | Per-file port-leak report, read by `src/node/tests/suite-hygiene.test.ts`. |
| `C:\Windows\Minidump\*.dmp` | BSOD dumps. Open with `windbg -z <path>`. |

## When to update this skill

After any of:
- A new test file is added → update Step 2 description.
- The test runner's recovery semantics change → update Step 4.
- A new crash scenario is diagnosed and the recovery steps are
  different from what's documented above → add a sub-scenario to
  Step 4 and cross-reference the ATTEMPTS.md entry.
- A new "never do this" is discovered → add to Critical rules.
