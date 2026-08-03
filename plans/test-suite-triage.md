# Test-suite triage — attributing the failing files

## Goal

The full suite reports a count of failing files but, until now, could not
say *which* files failed. Fix the reporting, then attribute every failure
to a cause: a real product bug, a known-and-tracked limitation, or test
flake. The suite is the gate for the release work, so "4 files failed,
unknown which" is not an acceptable resting state.

## Environment / context

- Repo: `C:\Users\camer\git\Personal Projects\node-null` (published as
  `github.com/cinderblock/ghostcom`), branch `master`.
- **The repo path contains a space** (`Personal Projects`). This has
  caused four separate bugs so far and is the single most common failure
  mode in this codebase's tooling — see *Findings*.
- Runner: `scripts/run-tests.ts`, invoked as `bun run test`. Files run
  strictly sequentially; the driver is global mutable state.
- Reports: JUnit XML per file → `allure-results/` → `allure-report/`,
  served by a pre-existing "Allure Server" scheduled task on port 4040.
- Driver must be installed and test-signed for any of this to work
  (`bun run node/tests/list.js` prints `driver: true` when it is).

## Decisions already made (don't re-ask)

- **Debug delays are dev-only and default to zero.** The user was
  explicit: "long term, delays are not allowed, but fine for dev/debug".
  A test that passes only with pacing enabled is a bug to file, not a
  default to raise.
- **Node is excluded from the API-parity check** (`scripts/check-api-parity.ts`)
  — its event-driven API predates the other three by design.
- `serialport-pkg.bun.test.ts` is *expected* to fail today (Bun's loop
  isn't woken by `uv_async_send` from a `CreateThread` thread). It is
  kept in the suite deliberately so we notice when Bun fixes it.

## Pacing knobs (dev/debug only)

| Env var | Read by | Effect |
|---|---|---|
| `GCOM_TEST_SETTLE_MS` | `scripts/run-tests.ts` | Pause after each cleanup and before each per-file leak diff. |
| `GCOM_TEST_CREATE_DELAY_MS` | `node/tests/port-scaling.test.ts` | Pause between individual `createPort`/`destroyPort` calls. |

Both default to `0`. The runner scales its per-file and per-test timeout
budgets from these values (`FILE_TIMEOUT_MS`, `TEST_TIMEOUT_MS`) — without
that, enabling pacing times `port-scaling` out and manufactures exactly
the kind of failure the knobs were set to clarify.

Invocation used for triage:

```
GCOM_TEST_SETTLE_MS=2000 GCOM_TEST_CREATE_DELAY_MS=100 bun run test
```

## Findings / gotchas

### Unquoted paths under `shell: true` — hit four times

`spawnSync(cmd, args, { shell: true })` joins argv into one string and
hands it to `cmd.exe`, which re-parses it. Any path containing a space
splits into two arguments. With this repo living under
`C:\Users\camer\git\Personal Projects\`, every such call truncates to
`C:\Users\camer\git\Personal`.

Observed consequences:

```
JUnitReportFailed: Failed to write JUnit report to C:\Users\camer\git\Personal
Error: EISDIR: illegal operation on a directory, open 'C:\Users\camer\git\Personal'
converted 0 test cases from JUnit XML → Allure JSON
Report successfully generated to C:\Users\camer\git\Personal
```

`allure generate --clean` **created a stray `C:\Users\camer\git\Personal\`
directory** next to the repo holding 2.5 MB of report output. `--clean`
means it would have wiped that directory's contents had anything already
been there. Removed after verifying it held only generated Allure files.

Sites fixed: `scripts/build.ts` (`python -c`), `scripts/check-api-parity.ts`
(Rust CLI path — fixed with `shell: false`, since it's an absolute exe),
`scripts/run-tests.ts` (`--reporter-outfile`, `--test-reporter-destination`),
`scripts/generate-allure-report.ts` (`-o`).

Rule going forward: **quote every path argument in a `shell: true` spawn,
or pass `shell: false` when the executable doesn't need a PATH shim.**

### Leak tracking was silently disabled

`run-tests.ts` resolved the addon at `ROOT/addon/ghostcom.node` — the
pre-restructure location. The monorepo restructure moved it to
`node/addon/`. The sweep that rewrote `src/node/...` references missed it
because the path is built from *quoted segments* (`path.resolve(ROOT,
"addon", ...)`), not a slash-joined string.

It failed silently: `existsSync` returned false → `listPortsSafe()`
returned `[]` → every per-file leak diff was empty. The hygiene test then
reported `no .hygiene-leaks.json found` instead of actually checking.
Same blind spot bit the driver-path resolvers in Python and Rust.

### The COM-port notification storm is genuine, not duplicated events

Tests call `createPort(0)`, and the driver auto-assigns the **lowest free
COM number** — so with nothing else allocated it takes COM1, COM2, COM4…
`port-scaling` creates 10, then 25, then 50, then 64 ports back-to-back.
Each create and destroy is a real `WM_DEVICECHANGE` broadcast to every
process on the machine, so a flat-out run emits several hundred
arrival/removal events in a couple of minutes. This makes Device Manager
and third-party COM-port notifiers unusable while the suite runs.

That is what `GCOM_TEST_CREATE_DELAY_MS` exists to soften. It does not
change what the driver does; it only spaces the broadcasts out.

### Transient COM_OPEN failure in e2e

One `e2e.test.ts` run failed on COM_OPEN, then passed 8/8 on re-run with
no code change. Not yet reproduced deterministically. Suspected to be the
async-PDO-teardown race (`destroyPort` returns before Windows finishes
retiring the child PDO and the `\DosDevices\COM<N>` symlink), but
unproven.

## Progress log

- [x] Fix unquoted-path spawns in all four scripts; verify JUnit XML now
      lands in `allure-results/` and no stray directory reappears.
- [x] Fix the addon path so per-file leak tracking actually runs.
- [x] Remove the stray `C:\Users\camer\git\Personal\` directory.
- [x] Confirm `e2e.test.ts` passes 8/8 and the `createPort` driver
      pre-check did not regress the hot path.
- [x] Add dev-only pacing knobs with scaled timeout budgets.
- [ ] **Current step:** clean full run with pacing → read the Allure
      report → name the failing files and classify each.
- [ ] Decide per failure: product bug / known limitation / flake.
- [ ] Push the backlog of commits so CI runs for the first time.

## Open questions for the user

1. Once the failures are named, do we gate the release workflow on a
   green suite, or allow the known `serialport-pkg.bun` failure as an
   expected-failure entry? *Recommendation: allow it explicitly, so an
   unexpected failure still breaks the build.*

## Things not to do

- Don't run the suite casually while the user is working — it floods the
  machine with COM-port device-change broadcasts.
- Don't `tail` the suite output. That is how the failing-file list was
  lost the first time. Redirect to a file and read the whole thing.
- Don't raise the pacing defaults above zero to make a test pass.
- Don't `sc.exe delete GhostCOM` or `sc.exe stop GhostCOM` (see
  `.claude/CLAUDE.md` — both create unrecoverable zombie state).
