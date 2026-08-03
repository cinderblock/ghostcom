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

### The suite was reporting failures as passes — twice over

**(a) The runner trusted the child's exit code.** Seven test files end
with:

```js
afterAll(() => { setTimeout(() => process.exit(0), 2000); });
```

The hack is necessary — the addon's thread-safe functions keep the event
loop alive, so the process would hang after the last test (and
`robustness.test.ts` notes that removing it "caused stale symlinks").
But it hard-codes status **0** and races bun's own shutdown. A failing
file spends longer printing diagnostics and flushing the JUnit reporter,
so the 2-second timer is *more* likely to win exactly when it must not.

`error-injection.test.ts` failed **9 of 9** tests, printed no summary,
wrote no JUnit XML at all, and was counted as a pass.

The idiom cannot be repaired in place — verified against bun 1.3.0:

```
PROBE process.exitCode = undefined
 1 fail
```

`process.exitCode` is still `undefined` inside `afterAll`, so a test file
has no way to learn its own verdict before forcing the exit.

Fix: the runner reads the JUnit XML the reporter actually wrote and
treats a **missing** XML as a failure. It counts `<testcase>` /
`<failure>` / `<error>` *elements* rather than scraping the `tests=""` /
`failures=""` attributes — bun nests `<testsuite>` inside `<testsuite>`
and repeats those attributes at every level (a naive scrape
triple-counts), while node's reporter leaves the root `<testsuites>`
bare and puts them on the children. Element counts are unambiguous under
both.

**(b) The hygiene check had silently no-op'd since the restructure.**
`suite-hygiene.test.ts` resolved its report file via
`path.resolve(import.meta.dir, "..", "allure-results", ...)`. That was
correct when the tests lived at `tests/`; since they moved to
`node/tests/` it points at `node/allure-results/`, which never exists.
Every run therefore took the "standalone invocation" skip branch and
reported green without checking anything.

Fix: the runner passes the authoritative path in `GCOM_HYGIENE_FILE`,
and a missing file *under the runner* is now a hard failure rather than
a skip. The fallback derivation was corrected to two levels of `..`.

Both bugs share a root cause with the `Personal Projects` path bugs:
**a failure mode whose symptom is silence.** The suite's summary now
names each failing file and the reason, instead of printing a bare count.

### Transient COM_OPEN failure in e2e

One `e2e.test.ts` run failed on COM_OPEN, then passed 8/8 on re-run with
no code change. Not yet reproduced deterministically. Suspected to be the
async-PDO-teardown race (`destroyPort` returns before Windows finishes
retiring the child PDO and the `\DosDevices\COM<N>` symlink), but
unproven.

## The actual failures (paced run, 2026-08-02)

Files: 9 bun + 1 node + hygiene. Genuine failures below; everything else
green (`e2e` 8/8, `compat` 5/5, `enumeration` 5/5, `robustness` 5/5,
`port-selection` 3/3, `port-scaling` 6/6, `serialport-pkg.node` 4/4).

### 1. `error-injection.test.ts` — RESOLVED, 11/11 pass (`74e34ff`)

**Not a driver bug.** All four bindings shipped the Win32 `CE_*` numbers
under the kernel's `SERIAL_ERROR_*` names, so `injectErrors({framing})`
actually injected a queue overrun. Originated in `ioctls.h`, which
documented the `CE_*` values while attributing them to `ntddser.h`;
every binding and the test mirrored it. Full detail, including the raw
inject→read table that identified it, is in the ATTEMPTS.md entry dated
2026-08-02. Two further test-only bugs in the same file: `rxQueuedBytes()`
consumed the latched errors via its own read-and-clear `ClearCommError`,
and the `process.exit(0)` hard exit suppressed the JUnit XML entirely.

Original symptoms retained below for searchability.

### 1a. `error-injection.test.ts` — 9 of 9 fail (was invisible)

Every injected error reads back as **0** on the COM side:

```
expect(errors & SERIAL_ERROR_FRAMING).toBe(SERIAL_ERROR_FRAMING)
  Expected: 8   Received: 0
expect(errors & SERIAL_ERROR_QUEUEOVERRUN).toBe(SERIAL_ERROR_QUEUEOVERRUN)
  Expected: 1   Received: 0
```

Affects framing, parity, UART overrun, queue overrun, break, the
multi-error OR, latch-across-injections, clear-on-read, and the RX drop
policy. `clearCommErrors` returns 0 in all cases, so nothing injected
via the companion is reaching the COM side's error mask at all. Not yet
root-caused. Note `.claude/CLAUDE.md` records "23/23 core tests passing
as of v0.48.3", so this may be a regression rather than never-worked.

### 2. `throughput.test.ts` — RESOLVED except one flake (`769ac0d`, `769488d`)

Four separate defects, two of them real driver bugs.

**Driver — silent data loss (companion → COM).** `GcomCompEvtWrite`
completed with `requested` whenever *any* bytes entered the ring. Correct
only for the drop policy (deliberately lossy, latches `CE_RXOVER`);
without one, a partially-accepted write reported full success and the
surplus was discarded. Proof:

```
[writer] companion wrote ALL 2097152 bytes
[drain]  off=2097136 want=16 rem=16 gor=false gorErr=995 n=0
```

**Driver — short writes to Win32 (COM → companion).** `GcomComEvtWrite`
completed with the honest-but-short count. Serial semantics forbid it;
`serial.sys` never does. Both paths now pend the remainder via a new
per-request `GCOM_WRITE_CTX` and complete only with the full count.
Installed as **0.49.3.2 / oem190.inf**.

**Addon — a thread per write.** `PortStreamNative::write` spawned an OS
thread per call — 320 for a 20 MB transfer. Replaced with one persistent
writer thread fed by a channel (one, not a pool: writes must stay
ordered). companion → COM 2 MB: 5.92 → 14.00 MB/s.

**Test — swapped assertions and timer-bound measurement.** The
bidirectional test compared each side's received data against the *other*
side's payload; same lengths, so only the content check failed, and it
failed regardless of driver health. Separately, both drain loops polled
with `setTimeout(poll, 1)` / `sleep(2)` from *inside the timed region* —
Windows timer granularity is ~1–15 ms, so the tests largely measured
timers (9.54 / 102.77 / 11.59 MB/s on three consecutive identical runs).
`setImmediate` removed the floor: companion → COM 20 MB now 47–407 MB/s.

**Still flaky, not fixed:** `COM → companion sustained ≥ 10 MB/s (20 MB)`
measures 14.69 / 3.24 / 9.22 across runs and often misses the floor. That
path is bounded by threadsafe-function delivery into JS competing with
the writer's own `setImmediate` loop for event-loop turns — a harness
property, not the driver. **The floor was deliberately not lowered to
make it green.** Proper fix is to stop measuring driver throughput
through the JS event loop (e.g. time the transfer inside the addon, or
drain on a thread and report elapsed from there).

Original symptoms retained below.

### 2a. `throughput.test.ts` — 5 of 5 fail, two distinct symptoms

**Short write, always exactly one byte:**

```
COM WriteFile short: wrote 32767/32768 at offset 327680
```

Traced to the ring buffer. `driver/windows/src/driver.h:48` sets
`GCOM_RING_BUFFER_SIZE` to 64 KB, and `ringbuf.h:112` is the classic
wasted-slot circular buffer:

```c
/* Leave one byte unused to distinguish full from empty. */
return Ring->Size - 1 - GcomRingReadAvailable(Ring);
```

So real capacity is 65535, not 65536. When the reader is one 32 KiB
chunk behind, free space is `65535 - 32768 = 32767` — one byte short,
deterministically, because both the ring and the chunk are powers of
two. The driver is reporting honestly; a short write is legal for a
serial port and a robust writer must loop. So this is **primarily a test
bug** (the test treats any short write as fatal).

There is a genuine product wart alongside it though:
`comport.c:1068-1069` advertise `MaxTxQueue`/`MaxRxQueue` as
`GCOM_RING_BUFFER_SIZE` (65536) when only 65535 is ever usable.

**Missing tail bytes, then a stall:**

```
drain timeout: got 2097136/2097152 bytes in 15000ms      (16 short of 2 MiB)
drain timeout: got 20971361/20971520 bytes in 30000ms   (159 short of 20 MiB)
```

Opposite direction (companion → COM) from the short-write symptom, so
not obviously the same cause. Fifteen seconds to not deliver the last 16
bytes reads like a missed wakeup on a final partial fragment rather than
slowness. **Not root-caused — do not assume the short-write explanation
covers this one.**

### 3. `serialport-pkg.bun.test.ts` — 2 of 4 fail (known, expected)

Bun's loop isn't woken by `uv_async_send` from a `CreateThread` thread.
Tracked deliberately so we notice when Bun fixes it.

## Progress log

- [x] Fix unquoted-path spawns in all four scripts; verify JUnit XML now
      lands in `allure-results/` and no stray directory reappears.
- [x] Fix the addon path so per-file leak tracking actually runs.
- [x] Remove the stray `C:\Users\camer\git\Personal\` directory.
- [x] Confirm `e2e.test.ts` passes 8/8 and the `createPort` driver
      pre-check did not regress the hot path.
- [x] Add dev-only pacing knobs with scaled timeout budgets.
- [x] Clean full run with pacing; failing files named and classified
      (see *The actual failures* above).
- [x] Fix the two silent-green harness bugs; verify `judge()` against
      five cases including the exact masked one, and verify the hygiene
      test fails loudly on a bad path, skips standalone, and passes for
      real under the runner. Committed as `3e33ad0`.
- [x] Root-cause `error-injection`. Was wrong `SERIAL_ERROR_*` constants
      in all four bindings (a shipping bug, not just a test bug), plus a
      read-and-clear misuse and the XML-suppressing hard exit. 11/11 now
      pass. `74e34ff`, ATTEMPTS.md entry 2026-08-02.
- [x] Remove the forced `process.exit(0)` from all eight files, after
      measuring that nothing keeps the loop alive. Every file now writes
      XML and reports its real status. `a1bc0e6`.
- [ ] **Current step:** root-cause the throughput tail-byte stall
      (16 bytes short of 2 MiB, 159 short of 20 MiB, then a 15-30s
      stall). Do NOT assume the short-write finding explains it — it is
      the opposite direction.
- [ ] Decide whether the throughput short-write assertion is the test's
      bug (probably) and fix the advertised MaxTxQueue/MaxRxQueue.
- [ ] Push the backlog of commits so CI runs for the first time.

## Open questions for the user

1. Once the failures are named, do we gate the release workflow on a
   green suite, or allow the known `serialport-pkg.bun` failure as an
   expected-failure entry? *Recommendation: allow it explicitly, so an
   unexpected failure still breaks the build.*

## The `process.exit(0)` hack — REMOVED EVERYWHERE (`a1bc0e6`)

All eight remaining occurrences are gone. The premise (addon TSFNs keep
bun's loop alive) was measured before touching anything, using a script
that exercises every addon capability with full teardown and again with
**none at all**, relying only on the Drop impls:

```
create-only: exited rc=0 in 1s      signals:     exited rc=0 in 1s
open:        exited rc=0 in 1s      both:        exited rc=0 in 1s
stream:      exited rc=0 in 1s      no teardown: exited rc=0 in 1s
```

Nothing holds the loop open. `PortStreamNative::shutdown()` aborts its
TSFNs, `NativePort::close()` stops the signal watcher and joins its
thread, and both have `Drop` impls that run even if a test forgets.

`serialport-pkg.node.test.mjs` was the subtlest: its timer was
`.unref()`'d, so it could never keep the loop alive and could only ever
*fire* when something else had the process stuck — exiting 0 and hiding
precisely the hang it was written to guard against.

Each file verified individually (exits on its own, writes XML, correct
status), then the full suite. **All 11 files now produce XML — 57 Allure
cases, previously 0** — and `error-injection.test.xml` exists for the
first time.

### One unexplained observation

During per-file verification, `port-scaling` once exited **127 with no
XML** at 23s. It did not reproduce: two subsequent isolated runs and the
full-suite run all gave rc=0, 6/6, XML written. Cause unknown. If it
recurs, the runner will now catch it (missing XML is a failure) rather
than pass silently — but it is worth a second look rather than assuming
it was noise.

## Things not to do

- Don't run the suite casually while the user is working — it floods the
  machine with COM-port device-change broadcasts.
- Don't `tail` the suite output. That is how the failing-file list was
  lost the first time. Redirect to a file and read the whole thing.
- Don't raise the pacing defaults above zero to make a test pass.
- Don't `sc.exe delete GhostCOM` or `sc.exe stop GhostCOM` (see
  `.claude/CLAUDE.md` — both create unrecoverable zombie state).
