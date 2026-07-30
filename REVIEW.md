# REVIEW.md — Project Review Findings and Action Plan

**Created**: 2026-04-21
**Scope**: full project audit (driver, addon, TS API, docs, tests, IPC/security).
**Companion docs**: `ATTEMPTS.md` (what was tried and how it went),
`ISSUES.md` (known bugs — some entries here are already tracked there),
`TODO.md` (nearly empty; planned future work).

---

## How to Use This Document

1. **Read this file before starting new driver work.** Pair with the
   pre-flight in `.claude/CLAUDE.md` (check loaded driver version, zombie
   services, PnP status, and the latest `ATTEMPTS.md` entries).
2. **Work top-down by phase.** Each phase is self-contained and can be
   finished in one session — even if a reboot interrupts mid-driver-rebuild,
   the remaining checkboxes stay in place.
3. **Tick checkboxes as you finish them.** If a finding turns out to be
   wrong or already fixed, replace the checkbox with `[x]` and append a
   one-line note explaining why (don't delete the entry — it's the record
   that we looked).
4. **Don't delete items without evidence they're resolved.** Verify by
   reading the referenced file:line; if the code already implements the
   fix, check it off with a commit-hash reference.
5. **Append-only between phase boundaries.** New findings discovered
   during execution should go in their respective section as new
   checkboxes, not overwrite existing ones.
6. **When a phase completes**, update the Dashboard at the top and
   drop a summary into `ATTEMPTS.md` per project convention.

---

## Quick Status Dashboard

| Area | Findings | Severity | Status |
|---|---|---|---|
| A. Kernel driver pitfalls | 13 | 3 CRITICAL / 4 HIGH / 3 MEDIUM / 3 LOW | 🔴 Not started |
| B. IPC/security | 9 | 2 CRITICAL / 4 HIGH / 3 MEDIUM | 🔴 Not started |
| C. Documentation drift | 12 | MEDIUM — cosmetic but user-visible | 🟡 Quick wins |
| D. Feature completeness | 5 | MIXED — roadmap vs shipped | 🟢 Already complete against README |
| E. Lingering TODOs/stubs | 2 | LOW — single TODO.md entry | 🟢 Clean |
| F. Test coverage | 10 | MEDIUM — gaps, infra is excellent | 🟡 Room to grow |

**Top blockers if we ship tomorrow**: A-1 ring buffer, A-2 work-item unload race, A-4 signal-change clear race, B-1 control-device SDDL, B-2 companion-device SDDL.

---

## Phased Execution Plan

Phases are ordered so **reboots don't lose progress**: start with the zero-reboot phases, then do driver-rebuild phases together to minimize the install/reboot tax.

### Phase 0 — Safety net (no code changes, ~30 min)
- [ ] Read the current state of ATTEMPTS.md to confirm nothing's changed since 2026-04-21.
- [ ] Record current git HEAD and driver version in the matching `ATTEMPTS.md` entry so this review has a clear baseline.
- [ ] Take a `git stash create` safety snapshot (see `safety-stash` skill).

### Phase 1 — Documentation cleanup (no rebuild needed, ~1 hr)
Pure text changes. Zero risk of breaking anything. Good warm-up task for
a fresh session or when the driver state is dubious.
- [ ] README fixes (C-1 through C-4)
- [ ] ISSUES.md resolved items flipped to `[x]` (C-6, C-7, C-8)
- [ ] ATTEMPTS.md / CLAUDE.md version-drift updates (C-9, C-10)
- [ ] `\\.\GhostCOMControl` → `\\.\GCOMControl` naming fix (C-11)
- [ ] Pick one canonical test-cert name (C-12)

### Phase 2 — Test hygiene (no rebuild, ~1 hr)
Source-of-truth cleanup; doesn't touch the driver.
- [ ] Move diag scripts out of `src/node/tests/` root (F-9)
- [ ] Add missing JSDoc to undocumented exports (C-5)

### Phase 3 — TypeScript-layer fixes (no rebuild, ~2 hr)
Pure addon-free code. Add tests as you go.
- [ ] Fix `isComOpen` (B-7)
- [ ] Add input validation in TS (B-6)
- [ ] Add tests for the 7 missing `SignalChanged.*` bits (F-1)
- [ ] Add tests for `injectErrors`, `setDropPolicy`, `healZombies`,
      `destroy()` idempotency, `decodeSignalState` branches (F-2 through F-6)

### Phase 4 — Rust addon hardening (rebuild addon, no driver rebuild, ~2 hr)
Rebuild `src/node/addon/ghostcom.node` only — no reboot, no driver install.
- [ ] Add compile-time struct-layout assertions between Rust and C (B-8)
- [ ] Add `bytes_returned` sanity checks in `list_ports` (B-5)
- [ ] Add minimal Rust unit tests under `src/node/addon/__test__/` (F-10)

### Phase 5 — Driver fixes, session 1 (rebuild driver, reboot likely, ~3 hr)
Batch all CRITICAL and HIGH driver fixes into ONE rebuild to minimize
reboot churn. Budget an extra hour for the reinstall dance.
- [ ] Tighten control-device SDDL (B-1)
- [ ] Tighten companion-device SDDL + record creator SID (B-2, B-3)
- [ ] Fix `GcomSignalChanged` ChangedMask race (A-4)
- [ ] Flush work items before FDO teardown (A-2)
- [ ] Ring-buffer refactor to unmasked counters + drop "lock-free" claim (A-1)
- [ ] Refactor drain-under-spinlock (A-5)
- [ ] Cap `WaitSignalChange` pending IRPs (A-6)

### Phase 6 — Driver fixes, session 2 (rebuild driver, reboot likely, ~2 hr)
MEDIUM severity driver issues — OK to split out if Phase 5 overruns.
- [ ] Validate IOCTL_SERIAL_SET_* inputs (A-8)
- [ ] `GcomHandleListPorts` truncation semantics (A-9)
- [ ] `GcomPortPairCreate` leak paths (A-10)
- [ ] Set `PortPair->PnpPdo` (A-3)
- [ ] Drop `WDFWAITLOCK` before `ZwOpenSymbolicLinkObject` (A-7)
- [ ] Mask user-supplied bitmasks in `INJECT_RX_ERRORS` (B-4)

### Phase 7 — Low-severity polish (driver rebuild, ~1 hr)
- [ ] Demote data-path `KdPrintEx` (A-11)
- [ ] Gate `GcomDiagWriteStatus` by DBG macro (A-12)
- [ ] Stub `EvtDeviceD0Entry/Exit` queue stop/start (A-13)
- [ ] Add `EvtDeviceSurpriseRemoval` / `QueryRemove` handlers (low risk)

### Phase 8 — Ops hygiene (small scripts, ~1 hr)
- [ ] Auto-bump `DriverVer` in `build-driver.ps1` (ISSUES.md)
- [ ] Investigate `devcon install` duplicate devnode bug (ISSUES.md)
- [ ] Document `WdfDeviceInitSetExclusive(FALSE)` workaround (ISSUES.md)

### Phase 9 — Roadmap (open-ended)
Not blocking; track separately when ready to begin.
- [ ] Linux backend skeleton beyond `compile_error!`
- [ ] macOS backend skeleton beyond `compile_error!`
- [ ] UMDF v2 port exploration

---

# A. Kernel Driver Pitfalls

Findings from `src/driver/src/*.c` and `*.h`. Severity preserved from the audit.

## CRITICAL

### A-1. Ring buffer: unmasked counters, wrap ambiguity, wrong ARM64 fences
- [ ] **Refactor `ringbuf.h` to use unmasked monotonic counters, mask only at indexing time.**
- **Files**: `src/driver/src/ringbuf.h:143, 158, 179, 194` (stores), `:100` (subtraction).
- **Why**: `WritePos`/`ReadPos` are stored pre-masked into `[0, Size)`, so `full` and `empty` are mathematically indistinguishable; the "leave one byte unused" convention at `ringbuf.h:112` is the only thing keeping it working. Fragile — any change to `GcomRingWriteAvailable` silently breaks the invariant.
- **Also**: `InterlockedCompareExchange(&Ring->WritePos, 0, 0)` does not provide correct acquire-load semantics on ARM64. The `napi` config targets `aarch64-pc-windows-msvc` (`src/node/package.json:34`), so this matters.
- **Fix**: store raw 32-bit counters that increment unbounded; mask only when indexing (`Buffer[wp & Mask]`). Replace CAS-as-load with `ReadAcquire`/`WriteRelease` or explicit `MemoryBarrier()`.
- [ ] **Drop the "lock-free SPSC" claim from `ringbuf.h:1-18`** or restrict it to the data-copy, since every caller holds `DataLock`.

### A-2. Work-item vs. driver-unload race in deferred destroy
- [ ] **Flush pending work items in `EvtSelfManagedIoCleanup` before FDO teardown.**
- **Files**: `src/driver/src/companion.c:99-111` (schedules deferred destroy), `src/driver/src/portpair.c:710-739` (work item body), `src/driver/src/driver.c` (`EvtSelfManagedIoCleanup`).
- **Why**: deferred destroy work items are parented to `FdoDevice`. On unload, the FDO teardown races with any work item already dequeued onto a worker thread. That work item can end up touching a freed `DevCtx`.
- **Fix**: `WdfWorkItemFlush`-equivalent before returning from `EvtSelfManagedIoCleanup`, or keep `DevCtx` alive via a refcount until all work items drain.

### A-3. `PortPair->PnpPdo` declared but never assigned
- [ ] **Set `PortPair->PnpPdo` in `GcomEvtChildListCreateDevice` and use it for explicit removal.**
- **Files**: `src/driver/src/driver.h:91` (field decl, no writer), `src/driver/src/portpair.c:408-423` (destroy path), `src/driver/src/driver.c` (child-list callback).
- **Why**: destroy calls `WdfChildListUpdateChildDescriptionAsMissing` by description, not by PDO handle. Re-add of the same port during a heal-zombie retry can race with an in-flight unpublish and return `STATUS_OBJECT_NAME_EXISTS` silently (see ATTEMPTS.md 2026-04-18 entry on the same error class).

## HIGH

### A-4. `GcomSignalChanged` ChangedMask clear is racy
- [ ] **Move the `ChangedMask &= ~snapshot.ChangedMask` into the first critical section, right after taking the snapshot.**
- **File**: `src/driver/src/portpair.c:513-551`.
- **Why**: current code snapshots under lock, releases, walks queue, re-acquires, then clears. A concurrent `GcomSignalChanged(bitX)` between release and re-acquire has its bit wiped before any waiter sees it. This is almost certainly the cause of the historical flaky signal-event tests referenced in ATTEMPTS.md (2026-04-19, 2026-04-20).
- **Also**: the accumulator semantics (clearing bits that were already present before this call) should be reviewed — you may want to track `delivered` vs. `accumulated` separately.

### A-5. Draining the ring while holding `DataLock` (DISPATCH-level spinlock)
- [ ] **Refactor `GcomDrainRingToReads` / `GcomDrainWritesToRing` to drop `DataLock` before calling `WdfRequestComplete...`.**
- **Files**: `src/driver/src/portpair.c:569-594` (body), callers at `src/driver/src/comport.c:612` and `src/driver/src/companion.c:434`.
- **Why**: KMDF spinlocks are not recursive. Any completion callback (on us or another driver in the stack) that re-enters this path deadlocks. Also, request completion at DISPATCH_LEVEL is a paged-pool landmine for any completion routine that touches paged resources.
- **Suggested approach**: snapshot the work to be done under lock, release, do the completions outside the lock, take the lock again if more work is needed.

### A-6. `WaitSignalChange` has no pending-IRP cap
- [ ] **Bound the companion's `SignalWaitQueue` depth (suggest 8) and reject extras with `STATUS_DEVICE_BUSY`.**
- **File**: `src/driver/src/companion.c:495-511`.
- **Why**: a single handle can queue unlimited overlapped waits, each pinning a FILE_OBJECT reference + ULONG of kernel state. Combined with B-2 (world-writable companion SDDL), an unprivileged squatter on an idle port can allocate kernel memory without limit.

### A-7. Table lock held across `ZwOpenSymbolicLinkObject`
- [ ] **Drop `PortTableLock` around the namespace probe in `GcomFindFreePortNumber`, re-acquire to commit the slot.**
- **File**: `src/driver/src/portpair.c:33-115`, called from `:194`.
- **Why**: `ZwOpenSymbolicLinkObject` can block (PASSIVE_LEVEL synchronous kernel I/O). Holding the table WDFWAITLOCK across it serializes all concurrent port creates behind arbitrary kernel work. Legal (both are PASSIVE_LEVEL) but gratuitously slow.

## MEDIUM

### A-8. `IOCTL_SERIAL_SET_*` handlers don't validate user input
- [ ] **Validate `DataBits ∈ {5..8}`, `StopBits ∈ {0..2}`, `Parity ∈ {0..4}`, sane `BaudRate`, etc.**
- **Files**: `src/driver/src/comport.c:687-743, 859-877, 901-921, 947-971`.
- **Why**: user values are mirrored into `SignalState` and back out through `WaitCommEvent`. Current impact is limited to confusing user-mode clients, but violates driver-input-validation hygiene.

### A-9. `GcomHandleListPorts` silently truncates
- [ ] **Return `STATUS_BUFFER_OVERFLOW` with `Information = required_size` when the caller's buffer can't hold all ports.**
- **File**: `src/driver/src/control.c:274-301`.
- **Why**: caller currently gets `STATUS_SUCCESS` with a partial list and no way to know.

### A-10. `GcomPortPairCreate` leak paths
- [ ] **On `GcomComPortCreate` partial-success-then-fail paths, call `GcomComPortDestroy(pp)` in the cleanup before `goto fail_cleanup`.**
- **Files**: `src/driver/src/portpair.c:287-314` (cleanup), `src/driver/src/comport.c:217` (example partial-success site where manual queue create can fail after `ComDevice` is stored).
- **Why**: a partially-created control device, symlink buffer, and SERIALCOMM registry entry leak. Only hits on failure paths, but those are exactly the paths that need robust teardown.

## LOW

### A-11. `KdPrintEx(DPFLTR_ERROR_LEVEL)` on the data path
- [ ] **Demote to `DPFLTR_TRACE_LEVEL` or gate with `#if DBG`.**
- **Files**: `src/driver/src/portpair.c:565-567`, `src/driver/src/comport.c:551-567`, `src/driver/src/companion.c:430-432`.
- **Why**: floods the debugger under throughput load; measurable perf cost even with no debugger attached.
- **Also**: `src/driver/src/driver.c:13` explicitly marks WPP tracing as a stub — the real fix is to adopt WPP properly.

### A-12. `GcomDiagWriteStatus` runs unconditionally
- [ ] **Gate by `#if DBG` (or a build-time flag).**
- **Files**: `src/driver/src/driver.c:19-41` and every caller.
- **Why**: writes every PnP/IOCTL event to `HKLM\SOFTWARE\GhostCOMDiag` — minor info leak, constant registry chatter.

### A-13. Power transitions are no-ops
- [ ] **Stub `WdfIoQueueStop` / `WdfIoQueueStart` in `EvtDeviceD0Exit` / `Entry`.** Add `EvtDeviceSurpriseRemoval` and `EvtDeviceQueryRemove` handlers.
- **File**: `src/driver/src/driver.c:585-607, 729-734`.
- **Why**: pending reads survive suspend/resume with possibly stale state; `pnputil /remove-device` while handles are open doesn't proactively fail them. Low impact for a root-enum pseudo-bus but cheap hygiene.

---

# B. IPC Structure — Security and Reasonableness

## CRITICAL

### B-1. Control device is world-writable
- [ ] **Split SDDL: `LIST_PORTS` / `GET_VERSION` world-readable; `CREATE_PORT` / `DESTROY_PORT` System+Administrators only.**
- **File**: `src/driver/src/control.c:59` (`SDDL_DEVOBJ_SYS_ALL_ADM_RWX_WORLD_RW_RES_R`).
- **Combined with**: IOCTLs use `FILE_WRITE_ACCESS` (`src/driver/src/ioctls.h:22-27`).
- **Impact**: any unprivileged user can exhaust the 64-port table, destroy ports created by other users (no ownership check in `GcomHandleDestroyPort` at `control.c:181-248`), or squat COM1–COM9 / COM255.
- **Fix options**:
  - **Option A (easiest)**: use a stricter SDDL like `D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;WD)` — World gets GENERIC_READ only; SYSTEM and Administrators get GENERIC_ALL.
  - **Option B (cleanest)**: two separate control devices — a read-only `\\.\GCOMQuery` (world-readable) and an admin-only `\\.\GCOMControl`.
  - Note: already tracked in `ISSUES.md:212-215`.

### B-2. Companion device is world-writable
- [ ] **Apply per-instance SDDL keyed to creator's SID, or deny opens when caller's token SID doesn't match the creator.**
- **File**: `src/driver/src/companion.c:141`.
- **Why**: only gate today is `InterlockedCompareExchange(&pp->CompanionSideOpen, 1, 0)` at `:43` — another user can grab the companion as soon as the legitimate owner closes it, or win a race against the addon's `openPort`.

## HIGH

### B-3. No creator identity recorded on port pairs
- [ ] **Store creator SID (and optionally PID) in `PORT_PAIR` struct at create time, via `SeCaptureSubjectContext` / `PsGetCurrentProcessId`.**
- **File**: `src/driver/src/portpair.c` (struct), `control.c` (IOCTL_GCOM_CREATE_PORT handler).
- **Why**: prerequisite for B-1 / B-2 ownership checks.

### B-4. `INJECT_RX_ERRORS` accepts arbitrary bitmasks
- [ ] **Mask `ErrorMask &= SERIAL_ERROR_VALID_MASK (0x1F)` and `FireEventMask &= SERIAL_EV_ALL (0x1FF)`.**
- **File**: `src/driver/src/companion.c:594-649`.
- **Why**: currently any ULONG feeds straight into `pp->PendingErrors`, then surfaces through `ClearCommError` in Win32 apps. Harmless to the kernel, but contract violation.
- **Also**: `SET_DROP_POLICY` — `max_rx_queued` is unbounded `u32`. Consider a reasonable cap.

### B-5. Addon trusts `bytes_returned` structurally
- [ ] **In `list_ports`, after reading `header.count`, assert `count <= (bytes_returned - sizeof(header)) / sizeof(entry)`.**
- **File**: `src/node/addon/src/platform/windows/mod.rs:190-207`.
- **Why**: a garbage/corrupted `header.count` produces garbage ports in the JS list. Bounded by `buf_size` (no UAF), but still worth a guard.

### B-6. TypeScript layer has no input validation
- [ ] **Validate `portNumber` is an integer in `[0, 255]` in `src/node/ts/port.ts` / `src/node/ts/control.ts`.**
- [ ] **Validate `maxRxQueued >= 0`.**
- [ ] **Validate `InjectableErrors` fields are booleans.**
- **Files**: `src/node/ts/port.ts:384-421` (createPort), `src/node/ts/control.ts:73-88` (listPorts / destroyPort), plus injectErrors / setDropPolicy wrappers.
- **Why**: JS coercion silently converts `-1`, `1e12`, `NaN`, non-integers into ULONG garbage. The driver bounds-checks, but surfacing nicer errors at the TS boundary is cheap.

### B-7. `isComOpen` implementation doesn't match its JSDoc
- [ ] **Track the flag from `COM_OPEN` / `COM_CLOSE` events instead of reading DTR.**
- **File**: `src/node/ts/port.ts:178-183`.
- **Why**: documented as "whether an external application currently has the COM port open"; implemented as `this.#signalState?.dtr === true`. A connected app without DTR asserted reads as "not open"; a disconnected app whose last DTR state was high reads as "open". The class already subscribes to the right events — just maintain an internal `#isComOpen: boolean` and flip it on those events.

## MEDIUM

### B-8. No compile-time struct-layout assertion between Rust and C
- [ ] **Add `const _: () = assert!(mem::size_of::<GcomSignalState>() == <expected>);` in Rust and `C_ASSERT(sizeof(GCOM_SIGNAL_STATE) == <expected>);` in C.**
- **Files**: `src/node/addon/src/wire.rs:89-127`, `src/driver/src/ioctls.h:140-173`.
- **Why**: C uses `#pragma pack(push, 1)`; Rust uses `#[repr(C)]` with natural alignment. The structs line up today via hand-inserted `_Pad` bytes. A future field addition on either side is silent data corruption.
- **Even better**: add a one-shot test that `DeviceIoControl`s a known struct and asserts the decoded Rust view matches the C view byte-for-byte.

### B-9. Companion's `getSignals` returns a semantically overloaded struct
- [ ] **Document or rename: `DtrState`/`RtsState` mean different things on the two sides.**
- **File**: `src/driver/src/companion.c:527-538`.
- **Why**: round-trip correctness is intentional (companion reads back its own assertions), but sharing the `GcomSignalState` struct across sides where fields have side-dependent meaning invites confusion.

---

# C. Documentation Drift

## README.md

### C-1. `build:driver` flag documented incorrectly
- [ ] **Update `README.md:114` to remove the fictional `-Sign` flag.**
- **Current**: `bun run build:driver -- -Sign` (doesn't exist).
- **Reality**: `scripts/build-driver.ps1` signs by default; use `-NoSign` to skip.

### C-2. `isComOpen` documentation describes behavior the code doesn't implement
- [ ] **Fix `README.md:151` and `src/node/ts/port.ts:178-183` JSDoc once B-7 is fixed.** After B-7 the docs become accurate; this checkbox is just the paired doc update.

### C-3. API table missing implemented features
- [ ] **Add to `README.md` API section**:
  - `injectErrors(errors: InjectableErrors)` (`src/node/ts/port.ts:233`)
  - `injectRawErrors(errorMask, fireEventMask?)` (`src/node/ts/port.ts:262`)
  - `setDropPolicy(policy: DropPolicy)` (`src/node/ts/port.ts:278`)
  - `CreatePortOptions.healZombies` (`src/node/ts/types.ts:25`)
  - Driver protocol-version handshake exposed via `checkDriverCompatibility` (`src/node/addon/src/control.rs:107-138`)

### C-4. Examples list incomplete
- [ ] **Add `src/node/examples/loopback.ts` to `README.md:210-219`.**

### C-5. Undocumented re-exports
- [ ] **Add a "Types" or "Advanced" section listing: `SerialError`, `SerialEvent`, `CompanionSignals`, `DropPolicy`, `InjectableErrors`, `HandFlow`, `Parity`, `PortInfo`, `SignalChangedBit`, `SpecialChars`, `StopBits`, `VirtualPortEventMap`, `VirtualPortStream`.**
- **Source**: `src/node/ts/index.ts:39-62`.

## ISSUES.md

### C-6. ReadIntervalTimeout item marked fixed but left as `[ ]`
- [ ] **Flip `ISSUES.md:21-33` to `[x]`.**
- **Evidence**: code at `src/driver/src/comport.c:546` has the fix; driver version is already well past v0.49.1.4.

### C-7. Port-pair-leak-on-abnormal-exit marked fixed in code but left as `[ ]`
- [ ] **Flip `ISSUES.md:81-110` to `[x]`.**
- **Evidence**: `GcomCompEvtFileClose` auto-destroys via deferred work item (`src/driver/src/companion.c:64-120`, `portpair.c:700+`). Refcount-driven destroy is in `portpair.c:805`. The "Real fix (kernel)" section of the issue is done.

### C-8. `createPort` no-child-PDO item obsolete
- [ ] **Flip `ISSUES.md:122-151` to `[x]`**, cross-reference the v0.47 breakthrough in ATTEMPTS.md.
- **Evidence**: PDO publication works; enumeration tests are green (per ATTEMPTS.md 2026-04-19 "BREAKTHROUGH" entry).

## ATTEMPTS.md / CLAUDE.md

### C-9. "23/23 tests / v0.48.3" is stale
- [ ] **Update `.claude/CLAUDE.md:82` to reflect current driver version and test count (57 `it` blocks across 11 files).**
- [ ] **Add an ATTEMPTS.md entry noting the expansion to the new test matrix and the current pass/fail distribution.**

### C-10. Cert-name ambiguity
- [ ] **Pick one canonical name** (`NodeNullTest` vs `GhostCOMTestCert`), update:
  - `scripts/build-driver.ps1:148` (currently `GhostCOMTestCert`)
  - `scripts/deploy-to-vm.ps1:60-62, 93-95` (currently `NodeNullTest`)
  - `.claude/CLAUDE.md:55` (mentions both).

### C-11. `\\.\GhostCOMControl` naming typo
- [ ] **Replace with `\\.\GCOMControl`** (actual driver symlink at `src/driver/src/control.c:18`) across:
  - `ATTEMPTS.md` (multiple spots including `:41, :422, :810`)
  - `scripts/run-tests.ts`
  - `src/node/tests/cleanup.js`
  - `.claude/skills/run-tests/SKILL.md`

## TODO.md

### C-12. Nearly-empty file
- [ ] **Either flesh out "Add true synchronous bi-directional test" to an actionable item with references, or delete TODO.md entirely.** `src/node/tests/throughput.test.ts` and `src/node/tests/worker-sync-reader.js` arguably already satisfy it; if not, state what "true" means here.

---

# D. Feature Completeness

All README-claimed features are implemented, not stubbed. This section is
a **confirmation**, not a backlog — each box represents "verified shipping"
rather than "TODO".

- [x] Byte-agnostic data flow (ring buffer + stream)
- [x] Tappable control signals (`src/node/ts/port.ts:144-159`)
- [x] Null-modem crossover (`comport.c` / `companion.c`)
- [x] `setSignals`, `destroy`, `signal` / `com-open` / `com-close` / `error` events
- [x] `listPorts`, `isDriverInstalled`, `driverVersion`

**Bonus features not in README** (see C-3 for doc fixes):
- [x] `injectErrors`, `injectRawErrors`, `setDropPolicy`
- [x] `healZombies` option
- [x] Driver protocol-version handshake

**Roadmap (intentionally unstarted, tracked in Phase 9)**:
- [ ] Linux backend beyond `compile_error!` stub
- [ ] macOS backend beyond `compile_error!` stub
- [ ] UMDF v2 exploration

---

# E. Lingering TODOs and Stubs

Exceptionally clean — almost nothing here.

- [ ] `TODO.md:1-3` — single "Add true synchronous bi-directional test" item. Same as C-12.
- [ ] `src/driver/src/driver.c:13` — explicit `WPP Tracing stub — replace with real WPP for production` comment. Low priority; tied to A-11.

No other `TODO` / `FIXME` / `XXX` / `HACK` / `unimplemented!()` / `panic!("TODO")` markers in the entire codebase (driver, addon, src, tests, scripts).

---

# F. Test Coverage

Infrastructure is excellent; breadth is good; specific gaps to fill.

## Untested paths (top 10, priority order)

### F-1. 7 of 10 `SignalChanged.*` bits never asserted
- [ ] **Add at least one test per missing bit**: `LINE_CONTROL`, `DTR`, `RTS`, `BREAK`, `HANDFLOW`, `CHARS`, `WAIT_MASK`.
- **Source**: `src/node/ts/types.ts:144-174`. Existing coverage only checks `BAUD`, `COM_OPEN`, `COM_CLOSE`.

### F-2. `VirtualPort.injectErrors` TS translation layer
- [ ] **Test the 5-flag → mask mapping, default `fireEvent`, and early-return on `errorMask === 0`.**
- **Source**: `src/node/ts/port.ts:233-255`. Current tests bypass via raw native.

### F-3. `healZombies: false` branch
- [ ] **Test that setting `healZombies: false` surfaces raw `0x800700B7` (`STATUS_OBJECT_NAME_COLLISION`) instead of retrying.**
- **Source**: `src/node/ts/port.ts:359-411`.

### F-4. `destroy()` idempotency and post-destroy errors
- [ ] **Test calling `setSignals` / `injectErrors` / `setDropPolicy` / `destroy` after `destroy` — each should throw "Port has been destroyed".**
- **Source**: `src/node/ts/port.ts:202, 234, 263, 279, 294`.

### F-5. `isDriverInstalled` / `driverVersion`
- [ ] **Add a basic assertion for each** (current happy path; exercise the `catch` branch by momentarily hiding the driver — lower priority).
- **Source**: `src/node/ts/control.ts:94-111`.

### F-6. `decodeSignalState` non-default branches
- [ ] **Test `one-five`, `two` stop-bits; `odd`, `even`, `mark`, `space` parity.**
- **Source**: `src/node/ts/signals.ts:41-101`.

### F-7. `VirtualPortStream` backpressure + error-forwarding
- [ ] **Test `this.push(chunk) === false → pauseReading()` and `onReadError → destroy(err)` paths.**
- **Source**: `src/node/ts/stream.ts:72-82`.

### F-8. Rust addon `Drop` and re-entrant close
- [ ] **Add a test that drops a `PortStreamNative` mid-read; verify no hangs, proper cleanup.**
- **Source**: `src/node/addon/src/port.rs:153`, `stream.rs:281-285`.

### F-9. Test directory cruft
- [ ] **Move these 25 unreferenced files out of `src/node/tests/` root** (to `src/node/tests/diag/` or `scripts/diag/` — do NOT delete, per CLAUDE.md "don't delete from non-git" / institutional-record principle):
  - `src/node/tests/diag.js`, `diag2.js` through `diag13-sleepex.js`
  - `src/node/tests/diag9-readfileex.js`, `diag10-worker-apc.js`, `diag11-worker.js`, `diag12-worker-simple.js`
  - `src/node/tests/worker-simple.js`, `worker-com-reader.js`, `worker-sleepex-test.js`, `worker-sync-reader.js`
  - `src/node/tests/com-reader.js`, `testport.js`, `checkregistry.js`, `ring-full-probe.js`
  - `src/node/tests/read-com.ps1`, `read-com-simple.ps1`, `read-com-sync.ps1`, `ps-read-test.ps1`
  - `src/node/tests/test-readfileex.py`
- **Keep in `src/node/tests/` root**: `cleanup.js`, `list.js`, all `*.test.ts` / `*.test.mjs`.

### F-10. Zero Rust unit tests
- [ ] **Create `src/node/addon/__test__/` with at minimum**:
  - Struct-layout assertions (B-8)
  - `wire.rs` encode/decode round-trips
  - Basic `PortBackend` trait-object construction (no device I/O)
- **Source**: `src/node/addon/src/` has no `#[test]` blocks anywhere.

## Infrastructure assessment (no action needed)

Confirmed working well:
- Sequential test execution via `scripts/run-tests.ts:35-57`.
- 3×-retry cleanup (`run-tests.ts:173-183`).
- Descendants-only orphan-bun killer (`run-tests.ts:125-171` — commit `ea57716`).
- Per-file pre/post leak snapshots → `allure-results/.hygiene-leaks.json`.
- Cross-cutting `suite-hygiene.test.ts` that fails on the aggregate.
- BSOD detection auto-appends to ATTEMPTS.md (`detect-crash.ts` — commit `1d1951a`).
- `afterAll` force-exit pattern (documented; not a bug).

---

# Cross-references to `ISSUES.md`

Some items above are already tracked in `ISSUES.md`; capturing the
overlap so we don't duplicate work:

| REVIEW item | ISSUES.md entry |
|---|---|
| B-1 (control SDDL) | `ISSUES.md:212-215` |
| C-6 (ReadIntervalTimeout) | `ISSUES.md:21-33` — mark `[x]` |
| C-7 (port-pair leak) | `ISSUES.md:81-110` — mark `[x]` |
| C-8 (PDO not published) | `ISSUES.md:122-151` — mark `[x]` |

**Still-open ISSUES.md entries not reshaped into REVIEW checkboxes** (they live in Phase 8):
- `ISSUES.md:35-61` — `serialport` + Bun `uv_async_send` (Bun upstream bug).
- `ISSUES.md:116-121` — `devcon install` duplicate devnodes.
- `ISSUES.md:155-158` — driver-store caching, manual `DriverVer` bump.
- `ISSUES.md:160-163` — `WdfDeviceInitSetExclusive(FALSE)` workaround.
- `ISSUES.md:165-170` — `fs.openSync` + `FILE_SHARE_NONE` (Bun issue).
- `ISSUES.md:174-179` — parallel `bun test` conflicts (documented workaround).

---

# Session Handoff Protocol

If this review's work stretches across multiple sessions (likely, given
the driver-rebuild + reboot cadence), use this protocol to hand off
cleanly.

## At the start of every session

1. Read this file (`REVIEW.md`) and note which phase you're in.
2. Read the most recent `ATTEMPTS.md` entries.
3. Check driver version + zombie state per `.claude/CLAUDE.md` pre-flight.
4. Pick ONE in-flight checkbox to resume, or one new checkbox from the
   current phase.

## While working

1. Edit only the sections for items you're actually touching.
2. If a checkbox you planned is already done (code has the fix), flip
   `[ ]` → `[x]` and append a short note like `(verified: already in src/driver/src/foo.c:123)` — **don't delete the entry**.
3. If a finding turns out to be wrong or obsolete, flip to `[x]` and note
   `(NOT A BUG: <reason>)`.
4. New findings discovered mid-work → add new checkboxes in the
   appropriate section, don't rewrite existing ones.

## At the end of a session

1. Tick completed checkboxes.
2. Update the Dashboard status column.
3. Append to `ATTEMPTS.md`: what you tried, what happened, what's next.
4. Commit `REVIEW.md` changes along with the code changes they document
   (same commit, so history is coherent).

## If you get stuck

- Check `ATTEMPTS.md` for whether this exact issue has been seen before.
- Don't guess at NTSTATUS codes — look them up in WDK headers.
- If 3 attempts fail, stop and document the dead end in `ATTEMPTS.md`
  before trying a 4th approach.
- For driver issues: verify the loaded version matches what you think
  you built (ATTEMPTS.md has several "wrong binary installed" war
  stories).

---

# Changelog

- **2026-04-21** — initial review created from full-project audit
  (5 parallel agent reports: driver pitfalls, IPC/security, docs,
  TODOs/stubs, test coverage).
