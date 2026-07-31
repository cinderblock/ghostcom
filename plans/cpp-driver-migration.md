# KMDF Driver: Incremental Migration to Modern C++

**Status:** Planned — not yet started. The driver currently compiles as C
(`driver/windows/src/*.c`) and passes 23/23 core tests as of v0.48.3.

---

## Baseline metrics (C version)

Captured before migration begins, for direct comparison against the
eventual C++ version. Recapture each metric after each migration step to
see the trajectory.

**Commit:** `3060bc7` (driver tip: `947a926` — "driver: close secondary
destroy-path races (v0.49.1.4)")
**Date captured:** 2026-04-21
**Test status:** 23/23 core tests passing
**Toolchain:** MSVC / WDK (x64 Release, test-signed)

### Source size

Measured with `wc -l` on `driver/windows/src/`:

| File            | Lines |
|-----------------|-------|
| `comport.c`     | 1,291 |
| `driver.c`      |   837 |
| `portpair.c`    |   817 |
| `companion.c`   |   656 |
| `control.c`     |   380 |
| `driver.h`      |   348 |
| `ioctls.h`      |   226 |
| `ringbuf.h`     |   210 |
| **Total**       | **4,765** |

File count: 5 `.c` + 3 `.h` = 8 source files.

### Build output size

Two numbers are recorded: the original build (before release-flag audit)
and the current build (after enabling `/GL`, `/LTCG`, `/Gy`, `/GF`,
`/Ot`, `/Oi`, `/OPT:REF`, `/OPT:ICF`).

| Artifact       | Pre-opt (2026-04-21) | Optimized (2026-04-21) | Δ        |
|----------------|---------------------:|-----------------------:|---------:|
| `ghostcom.sys` | 57,216 bytes         | **47,488 bytes**       | **−17.0%** |
| `ghostcom.pdb` | 921,600 bytes        | 987,136 bytes          | +7.1%   |
| `ghostcom.cat` | 2,368 bytes          | 2,368 bytes            | 0       |
| `ghostcom.inf` | 2,613 bytes          | 2,613 bytes            | 0       |

PDB growth is expected: LTCG records additional cross-TU inlining
decisions, which the linker emits as extra debug metadata. Driver
payload (`.sys`) is what matters for runtime.

Path: `driver/windows/build/x64/Release/`.

**The "optimized" column is the baseline for C++ migration comparisons.**
If the C++ port grows the `.sys` past ~50 KB without a clear reason
(e.g. one more translation unit's worth of code), investigate —
candidates include accidental RTTI, EH tables, or template instantiation
bloat.

### Bug-surface-area counts

Each of these is a mechanical hotspot where a forgotten pair or forgotten
early-return cleanup causes a kernel bug. The migration should drive most
of these to zero (replaced by RAII wrappers) or at least keep them
stable while reducing bug density.

| Pattern                                  | Count | Notes |
|------------------------------------------|-------|-------|
| `WdfSpinLockAcquire` call sites          | 40    | Must each pair with `Release` on every exit path. RAII target (step 1). |
| `WdfWaitLockAcquire` call sites          | 9     | Same hazard as spinlocks, plus waitable. RAII target (step 1). |
| `WdfRequestComplete*` call sites         | 113   | Each a potential leak if early return skips it. RAII target (step 2). |
| `GcomPortPairAddRef`/`Release` call sites| 16    | Must pair across call boundaries. RAII target (step 3). |
| `goto fail_*` labels                     | 6     | All in `portpair.c` `GcomPortPairCreate`. Target of step 5. |
| `NT_SUCCESS(...)` checks                 | 100   | Proxy for error-path density. `[[nodiscard]]` on `NTSTATUS`-returning functions would enforce. |
| `WdfObjectDelete` + `ExFreePool*` + `WdfDeviceInitFree` | 24 | Explicit-cleanup call sites. Should shrink as RAII wrappers take over. |
| `ExAllocatePool2` call sites             | 4     | Custom `operator new` would route these. |
| `Interlocked*` call sites                | 23    | Not all RAII-able (protocol primitives), but some (ref-count, latch) become method calls. |

### Function count (rough)

Approximately 51 function definitions across the driver sources (grep
heuristic: line starting with a type then a line starting with an
identifier and `(`). Treat as an order-of-magnitude figure; the exact
count will become precise once C++ makes function boundaries syntactic.

### What to recapture after each step

- **Source LoC:** Expected to grow modestly in early steps (added
  wrappers), then shrink in step 5 when the `goto` ladder and explicit
  cleanup blocks collapse into member destructors.
- **Binary size:** `ghostcom.sys` should stay within ~10% of 56 KB.
  Investigate if it jumps more — likely a sign that exceptions/RTTI
  slipped in, or a template instantiation explosion.
- **PDB size:** Expected to grow (template symbols, more inlining
  decisions) — not a concern unless it balloons past a few MB.
- **Bug-surface counts:** `WdfSpinLockAcquire`, `WdfRequestComplete*`,
  and `AddRef/Release` call sites should trend to zero as RAII wrappers
  absorb them. `goto fail_*` should hit zero after step 5.
- **Test count + pass rate:** Must stay 23/23 (or higher). A step that
  regresses tests is rolled back; no step lands with regressions.

---

## Motivation

The driver's C code is disciplined, but several bug classes keep appearing
in `ATTEMPTS.md` that are precisely the kind that RAII and stronger types
eliminate by construction:

- Lock-release-on-every-exit-path bugs (deadlocks, WDF_VIOLATION).
- `AddRef`/`Release` pairing bugs across file-handle lifetimes.
- `WdfRequestComplete` leaks when an early return skips completion.
- Multi-step resource-allocation cleanup (the `goto fail_cleanup` ladder).

The goal is **not** a rewrite. It is an **incremental migration** that keeps
tests green at every step and reduces a documented source of bugs.

---

## What works in kernel C++

Microsoft officially supports C++ in KMDF drivers. The WDK samples
increasingly use it (NetAdapterCx, newer USB samples). The following
features work:

- Classes, references, namespaces, `constexpr`, `consteval`.
- Templates (including C++20 concepts).
- RAII for any handle with an explicit destructor (`WDFMEMORY`,
  `WDFSPINLOCK`, `WDFREQUEST`, pool allocations).
- `[[nodiscard]]` on every function returning `NTSTATUS` — compile-time
  enforcement that status is checked.
- Windows Implementation Library (WIL) has kernel-mode support.

## What does NOT work in kernel C++

- **No exceptions.** Build with `/EHs-c-`. All error handling stays
  `NTSTATUS`-based. Factory functions return `NTSTATUS` + an out-param,
  not a thrown exception.
- **No RTTI.** `/GR-`.
- **No STL, mostly.** No `std::vector`, no `std::string`. Some
  header-only, allocation-free pieces of `<type_traits>`, `<utility>`,
  `<algorithm>` are usable.
- **No global constructors.** The CRT init code does not run in kernel
  mode, so static objects with non-trivial constructors will not
  initialize. Use `constexpr` statics, or explicit init in `DriverEntry`.
- **Custom `operator new`/`delete`** required, wrapping `ExAllocatePool2`
  with `GCOM_POOL_TAG`.
- **KMDF callbacks need `extern "C"`** — name mangling breaks the function
  pointer signatures that the framework expects.
- **IRQL rules do not relax.** RAII destructors still cannot allocate or
  page-fault at `DISPATCH_LEVEL`.

---

## Concrete bug-class wins (from reading the current code)

Each of these maps to a specific part of the current codebase where RAII or
a stronger type would have prevented a bug class.

### 1. The `goto fail_cleanup` ladder — `driver/windows/src/portpair.c:219–339`

`GcomPortPairCreate` allocates a port pair, two ring buffers, and two
spinlocks in sequence. The error paths unwind via `goto fail_cleanup` /
`goto fail_alloc`:

```c
fail_cleanup:
    WdfWaitLockAcquire(DevCtx->PortTableLock, NULL);
    DevCtx->Ports[slotIndex] = NULL;
    DevCtx->PortCount--;
    WdfWaitLockRelease(DevCtx->PortTableLock);
fail_alloc:
    if (pp->DataLock) WdfObjectDelete(pp->DataLock);
    if (pp->SignalLock) WdfObjectDelete(pp->SignalLock);
    GcomRingFree(&pp->CompanionToCom);
    GcomRingFree(&pp->ComToCompanion);
    if (DevCtx->Ports[slotIndex] == GCOM_PORT_RESERVED) { ... }
    ExFreePoolWithTag(pp, GCOM_POOL_TAG);
```

Every resource has to be remembered to be cleaned up on every error path,
and the cleanup has to correctly handle partially-initialized state (thus
the `if (pp->DataLock)` guards). Adding a new resource means touching this
block.

**In C++, members destruct in reverse construction order automatically:**

```cpp
class PortPair {
    PortPairSlot slot_;             // RAII: undoes reservation on failure
    RingBuffer   com_to_comp_;      // RAII: ExFreePool in dtor
    RingBuffer   comp_to_com_;
    WdfSpinLock  signal_lock_;      // RAII: WdfObjectDelete in dtor
    WdfSpinLock  data_lock_;
    // ...
};
```

Since exceptions are disabled, construction uses a two-phase
`NTSTATUS Init(...)` pattern or a static factory returning
`NTSTATUS + unique_ptr<PortPair>`. Either way, the `goto` ladder goes away
and each resource owns its own lifetime.

**Highest-value, highest-risk refactor in the codebase. Do it last.**

### 2. Lock-release duplication — `driver/windows/src/comport.c:511, 525, 554, 562, 603, 617, 628`

`GcomComEvtRead` and `GcomComEvtWrite` each have 3+ exit paths, every one
of which must call `WdfSpinLockRelease(pp->DataLock)` before returning or
completing the request. Miss one branch → deadlock or `WDF_VIOLATION`
under load.

```cpp
{
    WdfSpinLockGuard guard{pp->data_lock()};
    ULONG bytesRead = pp->comp_to_com().Read(...);
    if (bytesRead > 0) { /* ... */ return; }   // guard releases automatically
    // all other branches: guard releases automatically
}
```

`WdfSpinLockGuard` is `WDFSPINLOCK` + `Acquire` in ctor + `Release` in dtor.
This is the single most common class of kernel bug, and where RAII has the
most mechanical value.

**Immediate payoff, zero behavioral risk.** Do this first.

### 3. `WdfRequestComplete` leak trap — `driver/windows/src/control.c:128–176` and similar

Every handler has multiple `WdfRequestComplete(Request, ...)` calls on
different branches. If any branch returns without completing the request,
it leaks forever — WDF never auto-completes it.

```cpp
class WdfRequestCompleter {
    WDFREQUEST req_;
    NTSTATUS   status_ = STATUS_UNSUCCESSFUL;
    size_t     info_   = 0;
    bool       done_   = false;
  public:
    explicit WdfRequestCompleter(WDFREQUEST r) : req_(r) {}
    ~WdfRequestCompleter() {
        if (!done_) WdfRequestCompleteWithInformation(req_, status_, info_);
    }
    void Complete(NTSTATUS s, size_t info = 0) {
        status_ = s; info_ = info; done_ = true;
        WdfRequestCompleteWithInformation(req_, s, info);
    }
    void Forward(WDFQUEUE q) {
        done_ = true;
        NTSTATUS fs = WdfRequestForwardToIoQueue(req_, q);
        if (!NT_SUCCESS(fs)) WdfRequestComplete(req_, fs);
    }
};
```

The invariant "a request entering this function is completed exactly once"
becomes compiler-enforced — you cannot leak a request by early return.

### 4. Ref-count `AddRef` / `Release` pairing — `driver/windows/src/control.c:222, 247` and `driver/windows/src/comport.c:53, 97`

`GcomHandleDestroyPort` takes an extra ref inside the table lock, then
must `GcomPortPairRelease(portPair)` on every exit path.

`GcomComEvtFileCreate` AddRefs; `GcomComEvtFileClose` Releases — these are
separated by the entire lifetime of a user file handle, so a bug there is
harder to catch.

The comment at `portpair.c:210–221` explains *exactly* why the extra ref
is needed ("without this reference, the subsequent ... would touch freed
memory"). That is institutional knowledge that should be compiler-enforced:

```cpp
auto pp_ref = port_pair->AddRef();   // returns PortPairRef; Release in dtor
// ... do work with pp_ref.get() ...
// automatic Release at scope end, even on early return
```

`PortPairRef` is `std::unique_ptr<PortPair, PortPairReleaser>` or
equivalent — one place in the codebase where you cannot forget.

### 5. Ring buffer — `driver/windows/src/ringbuf.h`

`GcomRingInit` / `GcomRingFree` is a class waiting to happen. Right now it
is all `static inline` in a header, and the port pair has to remember to
call `GcomRingFree` on the correct error paths. As a proper `RingBuffer`
class, the member handles its own lifetime. The power-of-2 invariant can
become a `consteval` check or a template non-type parameter.

Low-risk, isolated refactor.

---

## Where RAII does NOT help

These bugs are protocol-level and would not be fixed by a C → C++
migration:

- **The `Destroying` single-shot latch** (`portpair.c:372`) — a race
  between two legitimate destroy triggers. C++ does not fix that.
- **PnP `WdfChildListUpdateChildDescriptionAsMissing` ordering**
  (`portpair.c:398–423`) — pure protocol bug territory.
- **The `g_DevCtx` singleton in `control.c:27`** — architectural choice,
  not a language issue.
- **Queue-handle NULL-under-lock before delete** (`portpair.c:439–449`) —
  the hazard is visibility ordering between CPUs, not cleanup forgetting.

---

## Incremental migration plan

Do **not** do a big-bang rewrite. The 23/23 test suite is valuable; keep
it green at every step. Each step below should end with a full test run
before starting the next.

### Step 0: Rename `.c` → `.cpp`, get it compiling

- Rename `driver/windows/src/*.c` to `*.cpp`, update `driver/windows/ghostcom.vcxproj`.
- Add `extern "C"` to all KMDF callback declarations (`EVT_WDF_*` and
  `DRIVER_INITIALIZE`).
- Add `/EHs-c-`, `/GR-` to the driver project.
- Define a custom `operator new(size_t, POOL_FLAGS, ULONG tag)` for
  explicit-pool allocations; leave the default `new`/`delete` as
  compile-errors to force deliberate choice.
- Fix whatever strict-C-isms surface (C++ is pickier about implicit
  conversions, `void*` casts, designated initializers in older modes).
- **Do not change any behavior.** Goal: the existing `.c` code compiles
  as C++ and passes 23/23.

Estimated effort: weekend.

### Step 1: `WdfSpinLockGuard`

- Add a small header `driver/windows/src/cxx/wdf_spinlock_guard.h`.
- Convert the lock-acquire/release pairs in:
  - `comport.c`: `GcomComEvtRead`, `GcomComEvtWrite`
  - `portpair.c`: `GcomSignalChanged`, `GcomCheckWaitMask`
  - any other `WdfSpinLockAcquire` call site.
- Run tests. Behavior should be identical.

Risk: low. The guard is a mechanical rewrite.

### Step 2: `WdfRequestCompleter`

- Add `driver/windows/src/cxx/wdf_request_completer.h`.
- Convert the IOCTL handlers in `control.c` and `comport.c` (serial
  IOCTL dispatch) to use it.
- Choose the default status deliberately (probably
  `STATUS_INVALID_DEVICE_REQUEST`) so a forgotten `Complete` is a loud
  failure, not a silent success.

Risk: low–medium. The default-status choice matters; test each handler.

### Step 3: `PortPairRef` (ref-count RAII)

- Wrap `GcomPortPairAddRef` / `GcomPortPairRelease` in a
  `unique_ptr<PortPair, PortPairReleaser>`-style handle.
- Convert `GcomHandleDestroyPort` (the easy one — all in one function).
- Convert `GcomComEvtFileCreate` / `GcomComEvtFileClose` (harder — the
  ref lives across calls, stored in the file context).
- These are the ATTEMPTS.md-era bugs. Test thoroughly.

Risk: medium. Touching ref-count logic is how you get BSODs.

### Step 4: `RingBuffer` class

- Convert `GCOM_RING_BUFFER` struct + `GcomRing*` free functions into a
  `RingBuffer` class in `driver/windows/src/cxx/ring_buffer.h`.
- Move the power-of-2 check to `consteval` or a template parameter.
- Update `PortPair` struct to hold two `RingBuffer` members.

Risk: low. Isolated, pure refactor.

### Step 5: `GcomPortPairCreate` factory + constructor

- Convert `GCOM_PORT_PAIR` struct to a `PortPair` class.
- Replace `GcomPortPairCreate` with a static factory
  `PortPair::Create(...) -> NTSTATUS, unique_ptr<PortPair>`.
- Member destructors handle cleanup; the `goto fail_cleanup` ladder goes
  away.
- Keep the `Destroying` single-shot latch — it is a protocol invariant,
  not a lifetime bug.

Risk: highest. This touches the lifecycle that ATTEMPTS.md shows has
caused many past BSODs. Do this last, when everything else is stable.

---

## What success looks like

After all five steps:

- Every `WDFSPINLOCK` acquire is scope-guarded.
- Every `WDFREQUEST` entering a handler is completed exactly once,
  enforced by destructor.
- Every `PortPair` reference is held by a `PortPairRef` type; no bare
  `AddRef`/`Release` call pairs remain.
- `PortPair::Create` has no `goto` cleanup — resources are owned by
  members.
- Test count is still 23/23 (or higher, if new tests were added along
  the way).
- `ATTEMPTS.md` has entries for each step, including any cases where a
  refactor surfaced a latent bug.

## Stopping conditions

Stop and reassess if:

- A step causes a test regression that is not trivially explainable.
- A step requires changing behavior to land, rather than just changing
  structure.
- An unexpected kernel-mode C++ limitation appears (e.g. a
  compiler/linker bug in the specific WDK version).

The plan is "leave if you lose" — every completed step must independently
improve the codebase, so partial completion is still a win.
