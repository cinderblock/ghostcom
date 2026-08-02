# COM-Number Decoupling

**Status: DEFERRED — not planned (2026-08-02).** Not rejected as bad
design; deferred because the problem it solves turned out to be
unreachable. The design below is kept intact as the reference for
anyone who picks this up. See "Why this is deferred" immediately below
before reading further — several statements in the Motivation section
are now known to be wrong.

## Why this is deferred

**The Device Manager rename path does not exist for our ports.**

The Motivation section below asserts the three-way match "breaks the
moment a user changes the COM number via Device Manager → Advanced →
COM Port Number". A user cannot do that. Our PDO has no **Port
Settings** tab, so there is no Advanced button and no COM-number
selector. Verified 2026-08-02 on a live COM54:

| Device | `Service` | Port Settings tab |
|---|---|---|
| FTDI COM3 | `FTSER2K` | yes |
| GhostCOM COM54 | *(empty)* | **no** |

Device Manager reports *"No drivers are installed for this device"* —
the expected consequence of the null-service raw PDO that
`ghostcom-port.inf` deliberately installs. The Port Settings page comes
from `MsPorts.Dll,PortsClassInstaller`, registered class-wide for all of
Ports; it is **not** a per-device registration our INF is missing (FTDI
declares no `EnumPropPages32` either, and the class-level value is
empty). msports simply declines to add the page to a device with no
function driver.

So the "footgun" motivating this work is not latent — it is gated shut.
Nothing a user does in Device Manager can trigger the divergence.

**Decision: renaming is not a feature we're pursuing.** COM numbers are
chosen at port creation, which already works in every binding. Changing
one means destroy and recreate. If demand appears, we welcome an issue
for an API/CLI rename, for Device Manager support, or both.

**Why not just add the API rename anyway** — it was considered and is a
reasonable design (it would delete the riskiest part of the plan below,
since a rename we initiate needs no `CmRegisterCallbackEx` to observe
it). It is deferred only because no one has asked for it, and creation-
time selection covers the dominant need ("give me COM3, my app hardcodes
COM3").

**If someone implements this, read these first:**

- Opening the Device Manager path means shipping the Port Settings page,
  which also exposes Bits per second / Data bits / Parity / Stop bits /
  Flow control. For a null-service PDO those write registry defaults that
  `serial.sys` would consume, and there is no `serial.sys` here — six
  inert controls next to one that works. A custom property page showing
  only the COM number may be the better shape.
- Whether the page can be forced on with a per-device
  `EnumPropPages32 = "MsPorts.dll,SerialPortPropPageProvider"` is
  **untested**. `msports.dll` does export `SerialPortPropPageProvider`.
  If that works it is one `AddReg` line in `ghostcom-port.inf`; if it
  needs a real function driver, it is a much larger architectural change.
  That single test is the cheapest next step.
- `ComDBClaimPort` / `ComDBReleasePort` live in `msports.dll` and are
  **userspace-only** — the kernel cannot call them. Any rename must
  release the old number and claim the new one, so that bookkeeping has
  to live in the bindings. `scripts/clean-ghostcom.ps1` has working
  P/Invoke for the ComDB API to copy from.
- Experiment 0 below was written for the Device Manager path and was
  never completed. If the rename is API-initiated instead, the
  experiment shrinks to "when *we* write `PortName`, what else reacts?"
  — no human, no Device Manager, runnable in CI. Tooling for it exists
  at `scripts/experiment-rename.ps1` and is working as of 2026-08-02.

## Motivation

Since v0.48 we maintain a three-way match between:

1. Our internal port number (`PortNumber` in `GCOM_PORT_PAIR`, used for
   `\Device\GCOMSerial<N>`, `\DosDevices\COM<N>`, the SERIALCOMM entry,
   and the returned `portNumber` from `createPort()`).
2. Our companion device number (`CompanionIndex`, used for
   `\Device\GCOM<N>` and `\GLOBAL??\GCOM<N>`). Forced equal to #1 in
   `driver/windows/src/portpair.c:202-207`.
3. The msports-managed COM number shown in Device Manager
   (`(COM<N>)` in FriendlyName, allocated from ComDB, persisted as
   `PortName` under the PDO's Device Parameters key). Made equal to
   #1 at create time by pre-writing `PortName` from the PDO's
   `IRP_MN_QUERY_ID` preprocess hook (see `ATTEMPTS.md` — v0.48).

The pre-write makes #3 match #1 at creation. **The match breaks the
moment a user changes the COM number via Device Manager → Advanced →
COM Port Number.** msports rewrites `PortName` and ComDB; our
kernel-object names and SERIALCOMM entry do not update. The app that
called `createPort()` still sees the old number; the userspace world
shows the new number. `\\.\COM10` and `\\.\COM42` both reach the same
device (one via our stale symlink, one via whatever msports/ComDB
publishes), and the two numbers disagree about which one is "real."

This is a footgun that only stays hidden because nothing in our test
suite exercises the user-rename path. It will surface the moment a
user actually renames a port — and treating it like a bug instead of a
design flaw would just mean papering over the same conflation that
caused it.

## Design principle

Model what Windows actually does. Three distinct identities:

| Layer | Identity | Lifetime | Who owns it |
|---|---|---|---|
| Kernel — internal | `InternalId` | Unchangeable after port creation | Our driver |
| Kernel — userspace rendezvous | `ComNumber` | Changes when user renames | msports (we mirror) |
| User-facing API | `comNumber` | Derived from `ComNumber`, observable | Us (addon + TS) |

`InternalId` never crosses the kernel boundary. The TS/addon API
talks exclusively in `comNumber`. When the user renames, the driver
observes the change, updates the userspace-visible artifacts it owns
(`\DosDevices\COM<N>` symlink, SERIALCOMM entry), and fires a signal.
The addon emits a `renamed` event; the user's program can react. The
companion handle stays valid the whole time — the rename changes the
name users use to find the port, not the port itself.

## Current ownership (verified from source)

| Artifact | Who writes it | Where | Renamed by msports? |
|---|---|---|---|
| `\Device\GCOMSerial<InternalId>` | us | `comport.c:130-141` | No (immutable) |
| `\DosDevices\COM<ComNumber>` | us | `comport.c:228-250` | **Unknown — Experiment 0** |
| `\Device\GCOM<InternalId>` | us | `companion.c:147-156` | No (immutable) |
| `\GLOBAL??\GCOM<InternalId>` | us | `companion.c:252-270` | No (immutable) |
| SERIALCOMM: `\Device\GCOMSerial<InternalId> = "COM<N>"` | us | `comport.c:252-283` | **Unknown — Experiment 0** |
| PDO `Device Parameters\PortName` | us at creation, msports at rename | PnP preprocess hook (v0.48), msports class installer | **Yes** (that's how rename works) |
| ComDB allocation | msports | `HKLM\SYSTEM\CurrentControlSet\Control\COM Name Arbiter\ComDB` | **Yes** |
| FriendlyName `(COM<N>)` | msports | PDO's hardware key | **Yes** (derives from `PortName`) |

## Experiment 0 — Prerequisite verification

Before writing a line of new driver code, answer empirically:

**Q1.** When a user renames COM10 → COM42 in Device Manager, does
msports rewrite the SERIALCOMM entry for our `\Device\GCOMSerial10`,
or does it leave our value alone?

**Q2.** Does msports attempt to create `\DosDevices\COM42` for our
device, conflict with our existing `\DosDevices\COM10`, or leave the
symlink namespace untouched?

**Q3.** Does msports fire any PnP/WMI notification we can observe, or
is the only signal the registry write to `PortName` under the PDO's
Device Parameters key?

**Q4.** What happens if we rename to a number already claimed by another
driver's port in ComDB? (Expected: msports refuses, no PortName
change reaches us. Worth confirming.)

**Procedure:**
1. Create COM10 via `createPort({ portNumber: 10 })`.
2. Dump before-state:
   - `HKLM\HARDWARE\DEVICEMAP\SERIALCOMM` values
   - `\DosDevices\COM10` target via `winobj` or `Sysinternals WinObj`
   - `HKLM\SYSTEM\CurrentControlSet\Enum\GCOM\COMPort\<instance>\Device Parameters\PortName`
3. In Device Manager → Ports → GhostCOM → Advanced → change COM Port
   Number to 42. Click OK.
4. Dump after-state (same keys + namespace).
5. Also capture `setupapi.dev.log`, `CM_Get_DevNode_Property` for the
   PDO, and whether any Kernel-PnP event IDs fire.

**Expected results (my predictions):**
- SERIALCOMM: msports does NOT rewrite our entry. Rationale:
  msports' rename path writes `PortName` and expects the function
  driver (normally serial.sys) to propagate to SERIALCOMM. We have a
  null-service PDO so nothing propagates. Our entry stays at COM10.
- `\DosDevices\COM42`: msports does NOT create it for us. Same
  reasoning — serial.sys would, but there's no serial.sys here.
- Only signal: the registry write to `PortName`.
- Rename to a claimed number: msports refuses in UI before issuing
  any registry write.

**If predictions are wrong** (especially SERIALCOMM being rewritten),
the rename-mirroring code below needs to coordinate with msports
instead of doing the work itself. Design adjusts accordingly.

---

## Kernel-side design

### Data structure changes

`driver/windows/src/driver.h` — `GCOM_PORT_PAIR`:

```c
typedef struct _GCOM_PORT_PAIR {
    /* Identity — set once at creation, never changes */
    ULONG               InternalId;       /* was PortNumber */
    /* Current user-facing COM number (mirrors PortName). */
    ULONG               ComNumber;
    WDFSPINLOCK         ComNumberLock;    /* protects ComNumber + ComSymLink */

    /* Device objects — names baked on InternalId at creation */
    WDFDEVICE            ComDevice;        /* \Device\GCOMSerial<InternalId> */
    WDFDEVICE            CompanionDevice;  /* \Device\GCOM<InternalId> */
    WDFDEVICE            PnpPdo;           /* GCOM\COMPort PDO */

    /* Symbolic link — recreated on rename */
    UNICODE_STRING       ComSymLink;       /* \GLOBAL??\COM<ComNumber> */
    UNICODE_STRING       CompSymLink;      /* \GLOBAL??\GCOM<InternalId> — static */

    /* Registry-change callback for PortName on the PDO */
    PVOID                PortNameCallbackCookie;
    WDFWORKITEM          RenameWorkItem;   /* PASSIVE_LEVEL rename handler */

    /* ... existing fields unchanged ... */
} GCOM_PORT_PAIR;
```

`CompanionIndex` goes away. `PortNumber` is renamed to `InternalId`
and `ComNumber` is added. `CompanionIndex` in `GCOM_DEVICE_CTX` also
goes away — `NextCompanionIndex` becomes `NextInternalId` and is
actually used again (v0.47 stopped using it when we forced
`CompanionIndex = PortNumber`).

### IOCTL protocol changes

`driver/windows/src/ioctls.h`:

```c
/* CREATE_PORT — no more CompanionIndex in the response. */
typedef struct _GCOM_CREATE_PORT_REQUEST {
    ULONG RequestedComNumber;   /* 0 = auto-assign via ComDB */
} GCOM_CREATE_PORT_REQUEST;

typedef struct _GCOM_CREATE_PORT_RESPONSE {
    ULONG ComNumber;            /* assigned COM number */
} GCOM_CREATE_PORT_RESPONSE;

/* DESTROY_PORT — now takes ComNumber, not CompanionIndex. */
typedef struct _GCOM_DESTROY_PORT_REQUEST {
    ULONG ComNumber;
} GCOM_DESTROY_PORT_REQUEST;

/* New: look up the companion device path for a given COM number. */
#define IOCTL_GCOM_LOOKUP_COMPANION \
    CTL_CODE(GCOM_DEVICE_TYPE, 0x804, METHOD_BUFFERED, FILE_READ_ACCESS)

typedef struct _GCOM_LOOKUP_COMPANION_REQUEST {
    ULONG ComNumber;
} GCOM_LOOKUP_COMPANION_REQUEST;

typedef struct _GCOM_LOOKUP_COMPANION_RESPONSE {
    /* "\\.\GCOM<InternalId>" as a fixed-size NUL-terminated UTF-16 string. */
    WCHAR CompanionPath[32];
} GCOM_LOOKUP_COMPANION_RESPONSE;

/* LIST_PORTS — no CompanionIndex field; add ComNumber. */
typedef struct _GCOM_PORT_INFO {
    ULONG ComNumber;
    ULONG ComSideOpen;
    ULONG CompanionSideOpen;
} GCOM_PORT_INFO;

/* Companion-side: new signal bit for ComNumber changes. */
#define GCOM_CHANGED_COM_NUMBER  0x0400
```

The signal payload (`GCOM_SIGNAL_STATE`) gains a `ComNumber` field
appended at the end. Bump `GCOM_PROTOCOL_VERSION_MAJOR` from 1 → 2.

### Rename mirroring

When the PDO is published, register a registry-value-change callback
on the PDO's Device Parameters key:

```c
/* After WdfChildListRetrieveDeviceSuccess in GcomComPortCreate: */
HANDLE devParamsKey;
IoOpenDeviceRegistryKey(pdoWdm, PLUGPLAY_REGKEY_DEVICE,
                        KEY_NOTIFY | KEY_READ, &devParamsKey);
CmRegisterCallbackEx(GcomPortNameChangeCallback, ...,
                     &pp->PortNameCallbackCookie);
/* Filter in the callback for RegNtPostSetValueKey on
 * this specific key handle, value name "PortName". */
```

The callback runs at arbitrary IRQL and must be quick — it queues a
WDF work item and returns. The work item (at PASSIVE_LEVEL):

1. Reads `PortName` from the PDO's Device Parameters key.
2. Parses `COM<N>`. If unparseable, log and return.
3. Acquires `ComNumberLock`.
4. Deletes old `\GLOBAL??\COM<old>` symlink
   (`IoDeleteSymbolicLink`).
5. Creates new `\GLOBAL??\COM<new>` symlink
   (`IoCreateSymbolicLink`) targeting our existing
   `\Device\GCOMSerial<InternalId>`.
6. Rewrites SERIALCOMM: delete the old value,
   write `\Device\GCOMSerial<InternalId> = "COM<new>"`.
7. Updates `pp->ComNumber` and `pp->ComSymLink`.
8. Releases `ComNumberLock`.
9. Calls `GcomSignalChanged(pp, GCOM_CHANGED_COM_NUMBER)`.

Serialization against destroy is the same guarded pattern used by the
other signal paths: check `pp->Active`, hold `DataLock` around the
dangerous window. The callback cookie is unregistered in
`GcomPortPairDestroy` before `WdfObjectDelete`.

### Lookup IOCTL handler

`IOCTL_GCOM_LOOKUP_COMPANION` scans the port table under
`PortTableLock`, finds the pair with matching `ComNumber`, formats
`\\.\GCOM<InternalId>` into the response, completes. O(n) is fine for
`GCOM_MAX_PORTS = 64`.

Race: rename happens between the addon's lookup and `CreateFile`.
Handled at the addon layer — see below.

---

## Addon-side design

### napi API changes

`addon/src/control.rs`:

```rust
#[napi(object)]
pub struct CreatePortResult {
    pub com_number: u32,
    /* companion_index removed */
}

#[napi(object)]
pub struct PortInfoJs {
    pub com_number: u32,
    pub com_side_open: bool,
    pub companion_side_open: bool,
    /* companion_index removed */
}

#[napi]
pub fn create_port(requested_com_number: u32) -> Result<CreatePortResult> { ... }

#[napi]
pub fn destroy_port(com_number: u32) -> Result<()> { ... }

#[napi]
pub fn list_ports() -> Result<Vec<PortInfoJs>> { ... }

/// Open the companion device associated with a given COM number.
/// Internally: IOCTL_GCOM_LOOKUP_COMPANION → CreateFile on the
/// returned path. Returns the NativePortBinding handle.
#[napi]
pub fn open_port(com_number: u32) -> Result<NativePortBinding> { ... }
```

The addon's `open_port` replaces `openPort(companionIndex)`. It does
the lookup + `CreateFile` internally so the TS layer never sees
InternalId.

### Rename handling in the addon

The companion device's signal thread already reads
`GCOM_SIGNAL_STATE` on every change. Add a `com_number` field to the
wire struct (`addon/src/wire.rs`). When the worker sees
`CHANGED_COM_NUMBER`, it includes the new number in the callback
payload; `src/port.ts` emits a `renamed` event.

The HANDLE the addon holds is to `\Device\GCOM<InternalId>` (via the
lookup result at open time). It is **unaffected** by rename — the
companion device's name contains InternalId, not ComNumber. The
handle stays valid across any number of renames.

### Lookup race

`listPorts()` returns COM numbers; the user passes one to
`openPort(n)`; between those two calls the port might be destroyed or
renamed. The lookup IOCTL returns `STATUS_NOT_FOUND` if no port
matches, which surfaces as a clean napi error. No kernel risk — the
port table lock serializes us against destroy.

If the port is renamed between `listPorts` and `openPort`, the
openPort call just fails with not-found; the user retries
`listPorts` and sees the new number.

---

## TypeScript API changes

`src/types.ts`:

```ts
export interface CreatePortOptions {
  /** Specific COM port number to assign. Omit for auto-assign. */
  comNumber?: number;
  /** (Unchanged) heal zombies at this COM number. */
  healZombies?: boolean;
}

export interface PortInfo {
  comNumber: number;
  comSideOpen: boolean;
  companionSideOpen: boolean;
  /* portNumber and companionIndex removed */
}
```

`src/port.ts` — `VirtualPort`:

```ts
readonly #internalHandle: NativePortBinding;  // private

/** The current COM port name (e.g. "COM10"). Updates on rename. */
get portName(): string { return `COM${this.#comNumber}`; }

/** The current COM port number. Updates on rename. */
get comNumber(): number { return this.#comNumber; }

#comNumber: number;   // mutable; updated on 'renamed'

/* remove readonly portNumber: number */
```

Event map gains:

```ts
export interface VirtualPortEventMap {
  /** Emitted when the user (or another actor) changes the COM
   *  number via Device Manager. `from` is the previous number,
   *  `to` is the new one. The port handle remains valid. */
  renamed: [from: number, to: number];
  /* ... existing events ... */
}
```

`createPort(options)` returns `VirtualPort` with its `comNumber`
already set to the assigned number. No API for retrieving an
InternalId — it doesn't exist in the user's world.

### Attaching to an existing port

New API for the "I know the COM number, give me a handle" flow:

```ts
/** Attach to an existing virtual COM port by its current COM number.
 *  Fails if no such port exists. */
export async function attachPort(comNumber: number): Promise<VirtualPort>;
```

Backed by `openPort(comNumber)` in the addon (lookup + `CreateFile`).

---

## Test migration

### `tests/enumeration.test.ts`

Currently asserts `FriendlyName` contains `(COM${portNumber})` where
`portNumber` came from `createPort(0).portNumber`. New form:

```ts
const port = await createPort();
expect(friendlyName).toContain(`(COM${port.comNumber})`);
```

Tests that directly use the addon's old `openPort(companionIndex)`
surface (e.g. the `NativeAddon` interface in `enumeration.test.ts:29`)
need to switch to `openPort(comNumber)`.

### New test — `tests/rename.test.ts`

Create a port, programmatically invoke the msports rename path (via
`pnputil` + registry write, or by spawning a short-lived PowerShell
against the PDO's Device Parameters key), assert:

1. The `renamed` event fires with correct `(from, to)`.
2. `port.comNumber` updates.
3. `\\.\COM<new>` opens our device; `\\.\COM<old>` no longer does.
4. SERIALCOMM has the new mapping, not the old.
5. The existing companion handle still works (stream reads/writes).

This test is the whole reason for the refactor — without it, nothing
exercises the rename path and we re-regress.

### Every other test

Mechanical find-and-replace of `portNumber` → `comNumber` and
`companionIndex` → (remove / pass comNumber instead). The internal
names are gone from the TS surface; tests that poked at
`companionIndex` were exposing implementation detail anyway.

---

## Migration / versioning

- Bump IOCTL protocol major version: 1 → 2. `check_driver_compatibility`
  refuses mismatches cleanly.
- Addon is new-protocol-only. Publishing requires driver v0.49+.
- TS API version bump: 0.1.0 → 0.2.0 (breaking). `portNumber` getter
  is removed, not aliased — silent breakage is worse than loud.
- Old installations: `uninstall-driver.ps1` handles the old driver;
  `install-driver.ps1` installs the new one. No cross-version coexistence.
- ATTEMPTS.md entry documenting the migration + any experiment-0
  surprises.

---

## Risks & open questions

1. **Experiment 0 might invalidate the whole rename-mirroring design.**
   If msports DOES rewrite SERIALCOMM for our device, or tries to
   manage `\DosDevices\COM<N>`, we may need to yield those artifacts
   rather than own them. The kernel work estimate doubles.
2. **`CmRegisterCallbackEx` reentrancy / IRQL.** The callback fires at
   arbitrary IRQL. A buggy work-item dispatch here is a BSOD source.
   The existing `GcomSignalChanged` path is a good reference pattern;
   new work should mimic its spinlock discipline.
3. **Registry callback lifecycle vs driver unload.** Cookie must be
   unregistered before the `GCOM_PORT_PAIR` struct is freed. Add to
   `GcomPortPairDestroy` between `Active = FALSE` and
   `WdfObjectDelete`.
4. **Rename-storm.** User clicks Advanced rapidly. Each rename queues
   a work item; we must coalesce or tolerate back-to-back runs. The
   work item should read the current `PortName` fresh each time, not
   trust a cached copy.
5. **`Experiment 0 Q3`** — if there is no PnP/WMI notification other
   than the registry write, we're committed to `CmRegisterCallbackEx`
   (or polling, which is worse). If there IS a notification, a
   `IoRegisterPlugPlayNotification` on the PDO could be cleaner.
6. **ComDB auto-assignment in `createPort()`.** Today the driver
   picks the lowest free number by scanning its own port table +
   SERIALCOMM. If we let msports do the allocation (ComDB), we avoid
   conflicts with ports owned by OTHER drivers. But that means we
   can't know the COM number until AFTER the PDO is published and
   msports has run. `createPort()` becomes async-in-kernel: it has
   to wait for the PortName write before returning the response.
   The existing `WdfChildListRetrieveDeviceSuccess` wait loop
   (`comport.c:379-408`) is the template — extend it to also wait
   for `PortName` to appear.
7. **Companion-path leakage.** The lookup IOCTL returns a string
   containing InternalId (`\\.\GCOM<InternalId>`). A determined
   userspace caller can observe it. That's acceptable — it's a
   stable opaque identifier; nothing enforces it as an API contract,
   but if users start depending on it we've lost. Consider prefixing
   with a random per-boot nonce to make accidental stability harder:
   `\\.\GCOMInternal-<boot_nonce>-<id>`. Low priority.

---

## Out of scope for this refactor

- **Unix backends.** `plans/linux-macos-implementation.md` is
  independent. The TS API change here (drop `portNumber`, add
  `comNumber`) applies to Unix too — those backends just have their
  own mapping from "user-facing port identity" to "internal fd".
  No `CmRegisterCallbackEx` analog needed.
- **Renaming via our own API.** Could expose
  `port.setComNumber(n)` that writes `PortName` itself. Useful but
  orthogonal. Add in a later PR once mirroring works.
- **Multiple ports with the same COM number.** ComDB prevents this
  at the system level. The driver can trust that invariant.

---

## Execution order

1. Experiment 0 (above). Revise design if predictions were wrong.
2. Kernel: add `ComNumber` field + `ComNumberLock`, split from
   `PortNumber` internally. No behavior change yet.
3. Kernel: implement `PortName` registry callback + work item +
   symlink/SERIALCOMM rewrite. Add `GCOM_CHANGED_COM_NUMBER`.
   Still no protocol change — old IOCTLs use `InternalId`
   internally but present it as "PortNumber" on the wire.
4. Kernel: change IOCTL protocol (v1 → v2). Add `LOOKUP_COMPANION`.
   `create_port` response drops `CompanionIndex`.
5. Addon: rewrite `control.rs` and the openPort path against v2.
6. TS: remove `portNumber`, `companionIndex`; add `comNumber`,
   `renamed` event, `attachPort()`.
7. Write `tests/rename.test.ts`. Run full suite. Fix regressions.
8. Bump version, update ATTEMPTS.md + README.

Each step is a separately-reviewable PR. Steps 2–3 can ship behind
the old protocol; the protocol flip at step 4 is the breaking one.
