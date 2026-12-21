# ATTEMPTS.md

Append-only log of approaches tried, what failed, and why — so we don't
re-litigate the same dead ends. **Never rewrite history here.** If an
earlier note turns out to be wrong, add a new entry below correcting it.

Format: `## YYYY-MM-DD HH:MM — Problem / Question`, then `### Tried …`
and `### Result …` and `### Decision/Next`.

---

## 2026-04-18 — Test suite regresses from 23 visible tests to 10 tests

### Context
- Four test files: `e2e.test.ts`, `compat.test.ts`, `enumeration.test.ts`,
  `robustness.test.ts`. 23 tests total. Allure report on `http://host:4040`.
- `bun run test` → `scripts/run-tests.ts` runs each file sequentially.
- Two enumeration tests are expected failures until the PDO publication
  bug is fixed; the other 21 should pass.

### Tried: adding `afterAll(() => setTimeout(() => process.exit(0), 2000))` to every test file
- **Why**: The native addon keeps worker threads / N-API TSFNs alive
  after `shutdown()` / `close()`, which keeps bun's event loop alive past
  the end of the test suite. Bun's JUnit reporter only writes the XML on
  process exit, so without force-exit we lose the report.
- **Result**: Works for `e2e.test.ts` and `enumeration.test.ts`. Missing
  from `compat.test.ts` caused that file to time out silently (no XML).
- **Decision**: Add the same hook to `compat.test.ts`. **Do not remove** —
  there is no equivalent `process.exit` guardrail elsewhere.

### Tried: bumping per-file timeout in `run-tests.ts` from 120s → 180s
- **Why**: `e2e.test.ts` occasionally took >120s under Driver Verifier,
  getting killed before it could emit its XML.
- **Result**: Helped at the margin. Still not enough if a test file
  genuinely hangs on a driver handle.
- **Decision**: Keep 180s. Treat anything longer as a hang, not a
  slow test.

### Tried: killing orphan bun processes between test files
- **Why**: A test file that times out leaves a bun child holding
  `\\.\GhostCOMControl` via the native addon's open handle. The next
  file can't make a clean start because `native.listPorts()` blocks.
- **Approach**: After a test-file exit with non-zero status, enumerate
  `bun.exe` processes, exclude our own pid and the Allure server
  (port 4040), force-kill the rest.
- **Rejected placement**: initially called `killOrphanBun()` at the
  START of `runCleanup()` — this killed the **child** bun running
  `tests/cleanup.js` itself, since we can't distinguish it from an
  orphan. Moved the call to AFTER a non-zero test-file exit.
- **Decision**: Keep `killOrphanBun()` post-failure only.

### Tried: `process.exit(0)` at end of `tests/cleanup.js`
- **Why**: `cleanup.js` loads the addon to call `destroyPort()`. The
  addon's TSFNs keep bun alive after the script's top-level code
  finishes. The lingering bun holds the control-device handle,
  blocking the next test file's first `native.listPorts()`.
- **Result**: Fixed the cleanup-lingers-forever case. `cleanup.js` now
  exits promptly after destroying ports.
- **Decision**: Keep. Applies the same force-exit pattern as the test
  files themselves.

### Tried: full suite run after all three fixes in place
- **Result 1 (2026-04-19 00:25 UTC)**: Zero XMLs. `e2e.test.ts` hung at
  banner for 180s. Killed by script timeout.
- **Result 2 (2026-04-19 00:47 UTC)**: `bun run tests/cleanup.js`
  standalone works (exit 0, "destroyed 11"). Then
  `bun test tests/e2e.test.ts` alone — hangs at banner, 0 CPU.
- **Observation**: Running tests filtered by `-t "<pattern>"` works
  (e.g. `-t "ring boundary"` → 1 pass 1.3s; `-t "bidirectional"` matches
  the describe block and runs all 8 → all pass 10.5s). Full run
  without `-t` is flaky — sometimes hangs, sometimes passes 8/8.
- **Hypothesis**: Driver state gets into a bad mode across iterations.
  Restarting the FDO with `devcon restart Root\GhostCOM` clears it. The
  `sc stop GhostCOM` path fails with error 1052 ("not valid for this
  service") even though status says STOPPABLE.

---

## 2026-04-18 — Driver reports child PDO successfully, PnP never publishes it

### Context
- `WdfChildListAddOrUpdateChildDescriptionAsPresent` is called with a
  `GCOM_CHILD_ID { Header, PortNumber }` struct.
- `WDF_CHILD_LIST_CONFIG_INIT(&clc, sizeof(GCOM_CHILD_ID), callback)`
  — size includes header + PortNumber.
- Callback `GcomEvtChildListCreateDevice` returns STATUS_SUCCESS.
- Diagnostic values at `HKLM\SOFTWARE\GhostCOMDiag`:
  - `AddChild_HasList=1`
  - `AddChild_DescSize=8`
  - `AddChild_AddStatus=0x40000000` (STATUS_OBJECT_NAME_EXISTS —
    warning, not error; indicates we're re-adding a child that was
    never marked missing)
  - `AddChild_HasPhysDev=1`
  - `AddChild_InvalidatedRelations=1`
  - `Callback_Entry=<portNum>` (callback fires)
  - `Callback_AddHwId_Status=0`
  - `Callback_PdoCreate_Status=0`
  - `Callback_Interface_Status=0` (device interface registered OK)
  - `Callback_RegKey_Status=0xC0000184` (STATUS_INVALID_DEVICE_STATE —
    expected, can't open Device Parameters key pre-enumeration)
  - `Callback_Final_Status=0`
  - `Callback_Completed=<portNum>`
- `devcon findall "GCOM\*"` → no matching devices.
- `Get-PnpDevice -Class Ports` → no GCOM entries.
- `setupapi.dev.log` → no `GCOM\COMPort` install activity at all, not
  even an attempted match. PnP isn't even seeing the hardware IDs.

### Tried: `WdfPdoInitAssignRawDevice(ChildInit, &GUID_DEVCLASS_PORTS)`
- **Why**: Marks the PDO as raw (no function driver needed). Pair with
  `[GhostCOM_Port.NT.Services] AddService = ,0x00000002` (null service)
  in `ghostcom-port.inf`.
- **Result**: Callback succeeds, but PnP still doesn't enumerate the
  PDO. Hypothesis: raw devices bypass the class installer, so the PDO
  never gets published into the Ports class registry even though WDF
  created it.
- **Decision (pending)**: Try removing `WdfPdoInitAssignRawDevice` and
  let `ghostcom-port.inf` install the (null) function driver through
  the normal class-installer path.

### Tried: `IoInvalidateDeviceRelations(FdoPdo, BusRelations)` as belt-and-suspenders
- **Why**: Dynamic child-list `AddOrUpdateAsPresent` should auto-kick
  PnP, but some WDF versions require explicit invalidate.
- **Result**: Diagnostic confirms the call is made
  (`AddChild_InvalidatedRelations=1`). Doesn't change the outcome —
  PDO still not published.
- **Decision**: Keep it; it's cheap insurance. The bug is elsewhere.

### Not yet tried
- `WdfChildListBeginScan` / `EndScan` wrapping for the Add calls. The
  current code does a one-shot dynamic add, which the WDF docs say
  is valid — but worth trying if the current approach keeps failing.
- Calling `WdfDeviceSetPnpCapabilities(pdo, WdfTrue, …)` to mark the
  PDO as removable/silent/etc.
- Removing the FDO class from "System" and declaring it as a proper
  bus (class "HIDClass" won't work either — probably need
  `{4D36E97D-...}` System with explicit bus-extender device type).
- Running with !wdfkd / !wdftarget under WinDbg to see whether WDF
  thinks the child is "present" from PnP's viewpoint.

### Known side issue: destroy path never marks child as missing
- `GcomPortPairDestroy` never calls
  `WdfChildListUpdateChildDescriptionAsMissing`. So the child list
  accumulates entries across the driver's lifetime. Re-adding the
  same port number returns `STATUS_OBJECT_NAME_EXISTS`, and the
  callback is NOT re-invoked on the duplicate add (WDF short-circuits).
- This is likely a contributor to the enumeration tests being flaky,
  but it's not the root cause of "PDO never published": the FIRST
  add (no duplicate) also doesn't result in a published PDO.

### Tried: explicit `WDF_DEVICE_PNP_CAPABILITIES` on the PDO
- **Why**: Some WDF versions treat a PDO as "not physically present"
  if PnP capabilities aren't explicitly set. Set `Removable=TRUE`,
  `SurpriseRemovalOK=TRUE`, `NoDisplayInUI=FALSE`, and `Address`/
  `UINumber = portNumber`.
- **Result**: Diag confirms `Callback_PnpCapsSet=1`. No change —
  `DEVPKEY_Device_Children` on the FDO is still empty.
- **Decision**: Keep the call (it's correct hygiene) but it's not the
  bug.

### Tried: wrap AddChild in `WdfChildListBeginScan` / `EndScan`
- **Why**: Canonical KMDF pattern. EndScan internally triggers
  `IoInvalidateDeviceRelations(BusRelations)`, so PnP re-queries the
  FDO for its children.
- **Result**: Diag confirms `AddChild_EndScanDone=1`, PDO create fully
  succeeds (`Callback_PdoCreate_Status=0`, valid handle
  `Callback_PdoDeviceLow=0x55fc0ac8`, valid `PDEVICE_OBJECT`
  `Callback_PdoWdmLow=0xa98ac780`). FDO is `Status=OK, Problem=CM_PROB_NONE`.
  But `Get-PnpDeviceProperty -InstanceId ROOT\SYSTEM\0001 -KeyName
  DEVPKEY_Device_Children` returns empty string. `pnputil
  /enum-devicetree` shows zero children under ROOT\SYSTEM\0001.
  `setupapi.dev.log` still has zero GCOM\COMPort activity.
- **Decision**: Keep. The bug is not in the add path — it's that PnP
  either never queries BusRelations or WDF's response is empty.

### Current hypothesis: FDO has a `\Device\GhostCOM` name
- `GcomEvtDeviceAdd` calls `WdfDeviceInitAssignName(DeviceInit,
  L"\Device\GhostCOM")`. This was historical: before we had a
  separate control device, the FDO was opened directly by user-mode.
  It hasn't been needed since we switched to a dedicated
  `\Device\GCOMControl` control device.
- Named FDOs on bus drivers have been reported to cause PnP to skip
  BusRelations queries in some WDM paths. Bus-extender FDOs in the
  WDK samples (toaster, osrusbfx2, virtserial2) are all nameless.
- **To try next**: Remove `WdfDeviceInitAssignName` from the FDO.

---

## 2026-04-18 — `sc stop GhostCOM` fails with error 1052

### Context
- KMDF drivers using `EvtDriverDeviceAdd` get marked NOT_STOPPABLE by
  default. We added PnP power callbacks (`EvtDeviceD0Entry`,
  `EvtDeviceD0Exit`, `EvtDeviceSelfManagedIoCleanup`) to make the
  service stoppable.
- `sc query GhostCOM` now reports `STOPPABLE`.
- `sc stop GhostCOM` still fails: `[SC] ControlService FAILED 1052:
  The requested control is not valid for this service.`

### Tried: `sc stop GhostCOM`
- **Result**: Error 1052. Driver doesn't actually stop.

### Tried: `devcon restart Root\GhostCOM`
- **Result**: Success — the FDO restarts, child list is cleared,
  `listPorts()` returns `[]`. This is currently the only reliable
  way to reset driver state.
- **Decision**: Use `devcon restart Root\GhostCOM` between test runs
  if the driver is stuck. Don't rely on `sc stop`.

### Not yet tried
- Investigate what the `1052` really means. The KMDF docs say this
  can happen if `WdfControlDeviceInitAllocate`-created control devices
  aren't properly deleted before stop. Our
  `EvtSelfManagedIoCleanup` does `WdfObjectDelete(ControlDevice)`.
- The docs also mention that `WdfDeviceInitSetExclusive(false)` and
  a pending open handle from user-mode will block stop. We always
  have at least one handle open during tests.

---

## 2026-04-19 — Ruling out the EvtChildListCreateDevice async race

### Context
After removing `WdfDeviceInitAssignName` and setting
`FILE_DEVICE_BUS_EXTENDER`, the PDO still doesn't appear in
`CM_Get_Child(ROOT\SYSTEM\0001)` (CR_NO_SUCH_DEVNODE). Diagnostics show
the FDO stack is valid (`FdoWdm != FdoPhys`), child list is configured
(`FdoAdd_ChildListNonNull=1`), and the callback produces a valid PDO
(`Callback_PdoCreate_Status=0`, `Callback_PdoDeviceLow` non-zero,
`Callback_PdoWdmLow` non-zero).

### Tried: `WdfChildListRetrievePdo` immediately after `AddOrUpdate`
- **Why**: Verify whether WDF has committed the child to the list by
  the time we call `IoInvalidateDeviceRelations`. If RetrievePdo
  succeeds immediately, the child IS known to WDF.
- **Result**: `AddChild_RetrievePdoStatus=2` (NotYetCreated) — the
  `EvtChildListCreateDevice` callback runs **asynchronously** from
  `AddOrUpdate`. So the invalidate was racing the PDO creation.
- **Decision**: Must wait for the PDO to actually exist before
  invalidating.

### Tried: poll loop (`KeDelayExecutionThread`, 10×100ms) before invalidate
- **Why**: Guarantee `EvtChildListCreateDevice` has run and the PDO is
  committed before PnP queries BusRelations.
- **Result (v0.43)**: `AddChild_WaitAttempts=1` (one 100 ms wait),
  `AddChild_WaitFinalStatus=1` (Success), `AddChild_WaitPdoLow` matches
  `Callback_PdoDeviceLow` (same PDO). `AddChild_InvalidatedRelations=1`.
  **But `CM_Get_Child` still returns CR_NO_SUCH_DEVNODE.**
- **Decision**: The async race was real but not the only problem.
  Either PnP is not honoring our `IoInvalidateDeviceRelations`, or WDF
  is returning an empty BusRelations list despite having a valid PDO
  in the child list. Need to see what's happening at the IRP level.

### To try next: WDM preprocess for IRP_MN_QUERY_DEVICE_RELATIONS
- **Plan**: Install `WdfDeviceInitAssignWdmIrpPreprocessCallback` for
  `IRP_MJ_PNP` + `IRP_MN_QUERY_DEVICE_RELATIONS` on the FDO. Log the
  RelationType on entry; install an `IoSetCompletionRoutine` to log
  `IoStatus.Information->Count` on exit. Then:
  - If `Pnp_BusRel_SeenCount` never increments after
    `AddChild_InvalidatedRelations=1`, PnP is ignoring our invalidate.
  - If it increments but `Pnp_BusRel_CompCount=0`, WDF is dropping
    our children.
  - If it increments and `Pnp_BusRel_CompCount=1`, PnP is getting the
    PDO but not publishing it — the bug is further up the stack.

---

## 2026-04-19 — WDM preprocess callback proves BusRelations works; PnP drops the PDO anyway

### Context
Installed `WdfDeviceInitAssignWdmIrpPreprocessCallback` on the FDO for
`IRP_MJ_PNP` + `IRP_MN_QUERY_DEVICE_RELATIONS`. Both the preprocess
entry (logs the `DEVICE_RELATION_TYPE`) and a full completion routine
(logs `IoStatus.Status`, `Information->Count`, and the first PDO
pointer) run on every query.

### Result: the kernel side is working perfectly
After creating port 23:
- `Pnp_BusRel_SeenCount = 3` — PnP sent THREE `BusRelations` queries
  (FDO-start, WDF's internal invalidate after `AddOrUpdate`, and our
  explicit `IoInvalidateDeviceRelations`)
- `Pnp_BusRel_CompCount = 1` — WDF's handler returned 1 child PDO
- `Pnp_BusRel_CompStatus = 0` — STATUS_SUCCESS
- `Pnp_BusRel_FirstPdoLow == Callback_PdoWdmLow` — the `PDEVICE_OBJECT`
  PnP received is exactly the one our `EvtChildListCreateDevice` created.

A follow-up `pnputil /scan-devices` bumped `SeenCount` to 4 with the
same successful result — PnP is actively asking and receiving our PDO.

### But: PnP never creates a devnode for the PDO
- `HKLM\SYSTEM\CurrentControlSet\Enum\GCOM` does not exist.
- `CM_Locate_DevNodeW(ROOT\SYSTEM\0001)` → OK, `CM_Get_Child` →
  `CR_NO_SUCH_DEVNODE`.
- `Get-PnpDevice | Where InstanceId -like '*GCOM*'` → empty.
- `setupapi.dev.log` contains zero "Device Install (Hardware
  Initiated)" sections for GCOM\COMPort.
- `Kernel-PnP/Configuration` event log has nothing about our PDO.

So the IRP loop succeeds end-to-end but PnP silently drops the PDO
between BusRelations return and devnode creation. No error, no log,
no devnode.

### Completion-routine interference hypothesis
Removed the completion-routine / stack-copy path, leaving only entry
logging. Unchanged outcome — PDO still not published. So the
preprocess plumbing isn't the culprit.

### Current hypotheses to test
1. **INF match is failing silently.** `ghostcom-port.inf` (oem3.inf)
   declares `GCOM\COMPort` under `Class=Ports`. Maybe PnP can't pair
   it with the PDO. Need to preprocess `IRP_MN_QUERY_ID` on the child
   PDO and see exactly what Device ID / Hardware IDs we report back.
2. **`PortName` never gets set.** The PDO's Device Parameters key
   fails to open at PDO-creation time (`Callback_RegKey_Status =
   0xC0000184 STATUS_INVALID_DEVICE_STATE`). That's expected at
   creation time (MSDN: PLUGPLAY_REGKEY_DEVICE valid only post-
   install), but it means nothing sets `PortName` — which the Ports
   class installer needs to build the FriendlyName. If this blocks
   installation silently, that's our bug.
3. **PnP install-history cache.** After many driver-version iterations
   today, Windows may have cached "this device cannot be installed"
   verdicts in `HKLM\SYSTEM\Setup\Upgrade\PnP\Devices` or similar. A
   full registry scrub + reboot may be needed to prove this.

### Device Manager++ screenshot sidetrack
User sent a Device Manager++ screenshot showing "Driver Version
0.33.0.0" and "Windows cannot verify the digital signature for the
drivers." Investigation:
- Active INF is oem15.inf (v0.44.0.0), not 0.33; DM++ was showing
  cached state from an earlier install.
- Signature IS valid (`Get-AuthenticodeSignature` = Valid),
  `testsigning=Yes`, cert in both Trusted Root and Trusted Publisher.
- `Get-PnpDevice ROOT\SYSTEM\0001` reports `Status=Started`,
  `Problem=CM_PROB_NONE`.

Sidetrack cleanup: removed 12 stale `oem*.inf` entries (0.32–0.43)
from the DriverStore. Only oem3.inf (ghostcom-port.inf) and oem15.inf
(ghostcom.inf v0.44) remain.

---

## 2026-04-19 — **BREAKTHROUGH: PDO publishes. Smoking gun was BusQueryDeviceID failing with STATUS_NOT_SUPPORTED.**

### v0.45 intermediate regression — EvtChildListCreateDevice stopped firing
Between v0.44 and v0.45 the callback stopped firing entirely:
`Pnp_BusRel_SeenCount=3` (queries arriving) but zero `Callback_*`
entries. The v0.45 change that broke it: we removed the completion
routine from the FDO PnP preprocess (`IoCopyCurrentIrpStackLocationToNext`
+ `IoSetCompletionRoutine` were deleted from `GcomPnpPreprocessIrp`).
Restoring the completion routine in v0.46 immediately brought the
callback back. Hypothesis: without a completion routine, `WdfDeviceWdmDispatchPreprocessedIrp`
took a different code path that short-circuited WDF's BusRelations
child-list handler. **Do not remove that completion routine again.**

### Then the real bug surfaced
With the completion routine restored, the PDO creation callback
(`EvtChildListCreateDevice`) fired normally, and the PDO preprocess
callback we also installed for QUERY_ID, QUERY_CAPABILITIES,
QUERY_DEVICE_TEXT started logging the outcomes. This log IMMEDIATELY
identified the root cause:

```
Pdo_Query00130000_Status = 0xC00000BB  ← STATUS_NOT_SUPPORTED
                                         for QUERY_ID/BusQueryDeviceID
Pdo_Query00130001_Status = 0x0          ← HardwareIDs OK
Pdo_Query00130002_Status = 0x0          ← CompatibleIDs OK
Pdo_Query00130003_Status = 0x0          ← InstanceID OK
Pdo_Query00130005_Status = 0xC00000BB  ← ContainerID (optional) OK to fail
```

Without a DeviceID, PnP cannot create a devnode in Enum — it silently
drops the PDO. That was the entire "PDO never publishes" mystery.

### Fix (v0.47)
Added explicit call to `WdfPdoInitAssignDeviceID(ChildInit, L"GCOM\\COMPort")`
in `GcomEvtChildListCreateDevice`, immediately before
`WdfPdoInitAddHardwareID`. The KMDF docs claim the first hardware ID
is used as a DeviceID fallback, but in KMDF 1.33 that fallback does
NOT fire — the explicit assign is mandatory.

After the fix:
- `Pdo_Query00130000_Status=0` (success), `Pdo_Query00130000_InfoLow` is
  a non-NULL pointer to the DeviceID Unicode string.
- `HKLM\SYSTEM\CurrentControlSet\Enum\GCOM\COMPort\<instance>` exists
  with HardwareID, CompatibleIDs, FriendlyName, Driver, etc.
- `Get-PnpDevice -Class Ports` lists `"GhostCOM Virtual Serial Port (COM3)"`.
- Device Parameters key has `PortName = "COM3"` (allocated from ComDB by
  msports class installer).

### Open follow-up: COM-number mismatch
Two "COM numbers" are now in play:
1. Our bus driver's internal port number (e.g., 27) — used for the
   companion device `\Device\GCOMSerial27`, the `\DosDevices\COM27`
   symlink, and the SERIALCOMM entry `\Device\GCOMSerial27 → COM27`.
2. The Ports class installer's ComDB allocation (e.g., COM3) — written
   as `PortName` to the PDO's Device Parameters key.

Current enumeration tests expect `FriendlyName` to match
`(COM${portNumber})` where `portNumber` is what `native.createPort(0)`
returns (our internal number). The FriendlyName uses the class
installer's number. To reconcile:
- Easiest: after the PDO is published, the bus driver reads back the
  class installer's `PortName` and the addon returns THAT number as
  `portNumber`. Update the companion device's symlink + SERIALCOMM entry
  to match. Then tests see a single consistent number.
- Alternative: pre-populate `PortName` in the PDO's Device Parameters
  key before the class installer runs. `WdfDeviceOpenRegistryKey(PLUGPLAY_REGKEY_DEVICE)`
  fails with `STATUS_INVALID_DEVICE_STATE` during `EvtChildListCreateDevice`
  (PDO not yet enumerated), so the write needs to happen later — e.g.,
  after the wait loop in `GcomComPortCreate` sees
  `WdfChildListRetrieveDeviceSuccess`. The Device Parameters key IS
  created by then (it's what msports reads/writes), so
  `IoOpenDeviceRegistryKey` should work from that point on.

---

## Reference — facts to keep consistent

- Bun's JUnit reporter writes XML **only** on process exit. Timeouts
  → no XML. Hangs → no XML. Always need a force-exit guardrail.
- The native addon keeps N-API TSFNs alive. Any bun process that loads
  `addon/ghostcom.node` will not exit naturally.
- `\\.\GhostCOMControl` is the control-device symlink; at most one
  process should hold it at a time, and subsequent `CreateFile` on it
  blocks when a stuck bun still has the handle.
- Tests expect COM port numbers from `createPort(0)` (auto-assign),
  typically 10-16 in test runs.
- 23 expected tests: 8 e2e + 6 compat + 5 enumeration + 4 robustness.
- 2 enumeration tests are known failures until PDO publishes
  (`Get-PnpDevice -Class Ports` and `Get-CimInstance Win32_PnPEntity`
  with Ports ClassGuid).

---

## 2026-04-19 — v0.48: COM-number sync via PortName pre-write

**Status: 20/23 tests passing. All 5 enumeration tests green.**

The breakthrough from v0.47 got the PDO published in the Enum tree, but
the msports class installer was assigning its own ComDB COM number
(COM3, COM4, …) independent of our internal port number. Tests expect
the `FriendlyName` to contain `(COM<N>)` where `<N>` matches what
`createPort(0)` returned to the caller. Solution:

**Pre-write `PortName` to the PDO's Device Parameters key before msports
runs.** The Enum key is created by PnP right before the first
`IRP_MN_QUERY_ID` is dispatched, so the PDO's PnP preprocess callback
is the earliest hook that can write into it. msports' class installer
runs *later* (during INF match / START_DEVICE) and if `PortName` is
already set, it uses that value instead of allocating from ComDB.

### Implementation

Added `GCOM_PDO_CTX` with `PortNumber` and `PortNameWritten` fields,
declared via `WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(GCOM_PDO_CTX,
GcomGetPdoContext)`. In `GcomEvtChildListCreateDevice`, after
`WdfDeviceCreate` returns the PDO, attach the context and stash
`portNumber` for later use by the PnP preprocess hook.

---

## 2026-04-19 — v0.48.3: 23/23 core tests passing

**Final tally: 23/23 core tests green.** (e2e 8/8, compat 5/5,
enumeration 5/5, robustness 5/5. The serialport-pkg Bun regression
tests are a separate known Bun-platform issue, not our driver.)

The three remaining failures from v0.48 resolved as follows:

### Fix 1 — compat `SetBaudRate/GetBaudRate` (NOT a driver bug)

**Root cause: the test file had WRONG IOCTL function numbers.**
`tests/compat.test.ts` defined `IOCTL_GET_BAUD_RATE = ctlCode(2)` but
the real function number from `ntddser.h` is 20. Function 2 is
`IOCTL_SERIAL_SET_QUEUE_SIZE`, which our driver handles as a no-op
completing with `STATUS_SUCCESS` and `Information=0` — perfectly
matching the observed `nb2=0` failure. Several other test constants
were also wrong (`SET_WAIT_MASK=7`→17, `WAIT_ON_MASK=8`→18,
`GET_LINE_CTRL=4`→21, `GET_COMMSTATUS=20`→27).

The existing passing WaitCommEvent test using old wrong function 7
(SET_TIMEOUTS) was apparently completing through a fallback path
where DeviceIoControl still signaled the overlapped event despite
the IOCTL mismatch. With the fix, all 5 compat tests use correct
IOCTL codes and pass cleanly.

**Red herring that wasted debugging time**: diagnostic
`ComIoctl_LastCode` reg entry wasn't appearing after DeviceIoControl.
Theory about the PDO in Ports class hijacking IOCTLs was wrong — the
reason the diag didn't fire was stale driver state from the previous
reboot. Once the driver was properly loaded (v0.48.2+) and ports were
recreated, diagnostics fired correctly. Also: `ctlCode(2)` mapped to
our `IOCTL_SERIAL_SET_QUEUE_SIZE` handler which DOES fire — but the
diag was placed at the top of `GcomComEvtIoctl`, and I was looking
at the wrong registry time window (after-cleanup, which wipes the
live PDO context and zeroes the diag section).

### Fix 2 — e2e `setSignals: companion DTR` round-trip

**Code fix was already committed to `companion.c` pre-v0.48.3:**
`IOCTL_GCOM_GET_SIGNALS` overrides `output->DtrState` / `.RtsState`
with `pp->CompDtr` / `pp->CompRts` so the companion round-trip
(setSignals → getSignals) reads back what it asserted rather than
reading the COM side's own DTR/RTS. Fix was in source but hadn't
been rebuilt/reinstalled as of the last session.

### Fix 3 — e2e `signal: COM close/reopen → COM_CLOSE`

**Code fix was already committed to `comport.c` pre-v0.48.3:**
`GcomComEvtFileClose` now calls `GcomSignalChanged(pp,
GCOM_CHANGED_COM_CLOSE)` while still holding the FileCreate
reference, before releasing it. The signal lock can't be torn down
yet because we still hold one reference. Rebuilding v0.48.3 picked
up this fix too.

### v0.48.3 install cadence

Bump `DriverVer` (0.48.2.0 → 0.48.3.0), build via
`scripts\build-driver.ps1 -Sign`, then
`scripts\install-driver.ps1`, then
`Disable-PnpDevice ROOT\SYSTEM\0001 -Confirm:$false` then
`Enable-PnpDevice`. Do NOT reinstall `ghostcom-port.inf` — the
original oem3.inf from v0.48 is still correct and doesn't change.

### Reference — test file constants matter

Before blaming the driver for IOCTL return values, **verify the test
is sending the right IOCTL code**. Windows is permissive: unknown
IOCTLs get silently completed somewhere in the stack and return
STATUS_SUCCESS with zero Information. It LOOKS like the driver is
broken; really the test is sending gibberish.
`portNumber`. In `GcomPdoPnpPreprocessIrp` on the first `QUERY_ID`:

```c
PGCOM_PDO_CTX pdoCtx = GcomGetPdoContext(Device);
if (pdoCtx != NULL && !pdoCtx->PortNameWritten) {
    PDEVICE_OBJECT pdoWdm = WdfDeviceWdmGetDeviceObject(Device);
    HANDLE keyHandle = NULL;
    NTSTATUS st = IoOpenDeviceRegistryKey(
        pdoWdm, PLUGPLAY_REGKEY_DEVICE,
        KEY_SET_VALUE, &keyHandle);
    if (NT_SUCCESS(st) && keyHandle != NULL) {
        WCHAR portNameBuf[16];
        UNICODE_STRING valName;
        RtlInitUnicodeString(&valName, L"PortName");
        RtlStringCbPrintfW(portNameBuf, sizeof(portNameBuf),
                           L"COM%lu", pdoCtx->PortNumber);
        SIZE_T len = (wcslen(portNameBuf) + 1) * sizeof(WCHAR);
        ZwSetValueKey(keyHandle, &valName, 0, REG_SZ,
                      portNameBuf, (ULONG)len);
        pdoCtx->PortNameWritten = TRUE;
        ZwClose(keyHandle);
    }
}
```

Diagnostics confirm it works:
- `Callback_PdoCtxInit = 10` (port 10 context attached)
- `Pdo_IoOpenRegKey_Status = 0` (open succeeded)
- `Pdo_PortName_WriteStatus = 0` (ZwSetValueKey succeeded)
- `Pdo_PortName_Written = 10` (guard flag set)
- Device Manager shows: **GhostCOM Virtual Serial Port (COM10)**
- `Get-PnpDevice -Class Ports` returns FriendlyName matching port #.

### Gotcha — service marked-for-delete (CRITICAL — keep hitting this)

After `uninstall-driver.ps1` runs `sc delete GhostCOM` while the driver
is still bound to a devnode, the service enters "marked for delete"
state (error 1072). Subsequent installs can't cleanly bind the new
binary — the old image stays in memory, new diagnostics don't appear.
**A reboot is required** to flush marked-for-delete before the v0.48
binary actually runs. Event ID 20003 with status 1072 in the System
log is the tell.

**RULE**: NEVER call `sc.exe delete GhostCOM`. It ALWAYS creates a
zombie. Use `pnputil /remove-device` + `pnputil /delete-driver /uninstall`
instead. The `uninstall-driver.ps1` script already knows this (see its
comments). If you accidentally create a zombie, a reboot is the ONLY fix.

### Gotcha — second INF (ghostcom-port.inf)

`ghostcom-port.inf` (Class=Ports, HardwareID=GCOM\COMPort, null
service) must be installed separately. `install-driver.ps1` only
installs `ghostcom.inf`. Without the Ports-class INF the PDO ends up
with `CM_PROB_FAILED_INSTALL` and no Class/FriendlyName. Install via:

```
pnputil /add-driver C:\GhostCOM-driver\windows\build\x64\Release\ghostcom-port.inf /install
```

### Remaining failures (3/23)

1. **e2e Test 5** — `closeIdx = -1`. Closing the COM side (CloseFile)
   does not deliver a `GCOM_CHANGED_COM_CLOSE` signal to the companion
   watcher. The watcher does receive `GCOM_CHANGED_COM_OPEN` on the
   initial open but not on reopen. Likely cause: the cleanup/close
   path doesn't call `GcomSignalChanged(pp, GCOM_CHANGED_COM_CLOSE)`.

2. **e2e Test 6** — `setSignals(true, true)` then `getSignals()`
   returns `dtrState = false`. The companion set/get round-trip via
   `IOCTL_GCOM_SET_SIGNALS` / `IOCTL_GCOM_GET_SIGNALS` is broken. The
   handlers look correct (writing/reading `pp->CompDtr` /
   `pp->CompRts`) — need to verify the native addon wraps these
   correctly.

3. **compat Test D** — `IOCTL_SERIAL_GET_BAUD_RATE` returns
   `nBytesReturned = 0` instead of 4. The driver handler calls
   `WdfRequestCompleteWithInformation(…, sizeof(SERIAL_BAUD_RATE))`
   which *should* set Information. Could be an addon FFI binding
   issue with the `lpBytesReturned` param.

---

## 2026-04-20 — Refactor addon around a `PortBackend` trait

### Context
- GhostCOM is Windows-only today (`"os": ["win32"]` in package.json).
  The addon was structured around `windows` crate imports throughout,
  with `HANDLE` + overlapped I/O leaking into every module.
- User asked about feasibility of Linux/macOS drivers exposing the
  same virtual-COM API to external apps. Feasibility is moderate on
  Linux (userspace PTY), harder on macOS (kexts effectively dead;
  PTY approach viable with caveats).
- Goal of this change: introduce a platform abstraction **now** so
  Unix backends are a "implement the trait" task rather than a deep
  refactor. No behaviour change on Windows.

### Did: introduced `PortBackend` trait + platform/ subtree
- `addon/src/wire.rs` — protocol structs (`GcomSignalState`,
  `GcomCreatePortResponse`, etc.) moved here from `ioctl.rs`. These
  are platform-neutral and shared by all backends.
- `addon/src/platform/mod.rs` — defines the `PortBackend` trait with
  associated `Handle` and `IoContext` types. Selects one impl via
  `cfg(target_os = ...)` and re-exports as `platform::Backend`. Shared
  code calls `Backend::create_port(...)` — associated functions on a
  zero-sized marker type, no vtable overhead.
- `addon/src/platform/windows/{mod,handle,ioctls,overlapped,error}.rs`
  — Windows impl. The `SendHandle` wrapper, `CTL_CODE` encoding, and
  overlapped helpers all moved here from the top-level files.
- `addon/src/platform/{linux,macos}/mod.rs` — stubs with `compile_error!`
  pointing at `plans/linux-macos-implementation.md`.
- `addon/Cargo.toml` — the `windows` crate dependency is now behind
  `cfg(target_os = "windows")` so non-Windows targets can compile.
- `addon/src/{control,port,signals,stream}.rs` — napi-facing files
  rewritten to call `Backend::*` functions instead of Win32 directly.
  No `#[cfg]` gates in these files at all.

### Did: cleaned up `ERROR_OPERATION_ABORTED` detection
- Old code in `stream.rs` checked `e.code() == ERROR_OPERATION_ABORTED`
  on a raw `windows::core::Error` before conversion to `napi::Error`.
  My first pass at the refactor converted to napi::Error too early
  and I had to match on HRESULT strings embedded in the error message
  — gross.
- Added `OverlappedEvent::get_result_cancellable()` that returns
  `napi::Result<Option<u32>>` — `None` for `ERROR_OPERATION_ABORTED`,
  `Some(n)` for real completions, `Err` for other failures. The
  backend now uses this cleanly and shared code sees a typed
  `IoOutcome::Cancelled` variant.

### Result
- `bunx napi build --release` compiles in ~9s (unchanged).
- `cargo clippy --release` — clean, no warnings.
- `bunx tsc` — passes.
- `bun run build` (full production build) — passes.
- The `.node` binary at `addon/ghostcom.node` is produced as before.
- No integration tests run yet (they require driver install). User
  should run `bun run test` to confirm behavioural parity.

### Decision / Next
- Refactor is in place. Follow-up work = Phase 1 of Linux plan in
  `plans/linux-macos-implementation.md`.
- If Unix backends are not pursued, the trait adds very little
  complexity: it's one extra file (`platform/mod.rs`) and a
  directory split in `addon/src/platform/windows/`. No runtime cost.

### Risks flagged for review
- **Cancellation semantics**: the new `IoOutcome::Cancelled` variant
  collapses both "explicit `cancel_pending_io`" and "short read we
  couldn't interpret" into one outcome. Behaviour matches the old
  code (which also treated both as "break out of loop if shutdown
  flag set"), but the naming is now more visible and may need
  splitting if a future platform distinguishes them meaningfully.
- **No new integration tests added**: the refactor is validated by
  `cargo check`/`clippy` only. A full `bun run test` cycle (requires
  driver install + reboot if needed) should confirm byte-for-byte
  parity on Windows before shipping.

---

## 2026-04-20 22:27 — BSOD during `bun run test`, active file unknown

### Context
- Running the full suite with Driver Verifier on `ghostcom.sys` and
  complete memory dumps configured (see `scripts/enable-kernel-debug.ps1`).
- Test runner had just been extended with per-file port-leak tracking
  (`scripts/run-tests.ts` + new `.hygiene-leaks.json`) and a more
  conservative `tests/cleanup.js` that spares ports with any side open.
  These are the LAST changes before the crash, but they can only
  affect userspace behaviour — not kernel-mode state.
- New-ish test paths in the suite as of v0.48.4:
  - `tests/error-injection.test.ts` — exercises `IOCTL_GCOM_INJECT_RX_ERRORS`
    and `IOCTL_GCOM_SET_DROP_POLICY` (brand new IOCTLs, minimal prior
    test coverage).
  - `tests/robustness.test.ts` — "destroyPort with live COM handle"
    test explicitly destroys a port mid-pended-IRP.
  - `tests/port-selection.test.ts` — COM1-9 floor changes.

### Bugcheck
- Code: `0x0000007e` — SYSTEM_THREAD_EXCEPTION_NOT_HANDLED
- Args: `0xffffffffc0000005, 0xfffff801dc5e739f, 0xffff830420cd73d8, 0xffff830420cd6be0`
  - Arg1 `c0000005` = STATUS_ACCESS_VIOLATION (NULL or freed pointer deref)
  - Arg2 is the faulting IP in the system thread — needs symbols to
    resolve to a function in ghostcom.sys.
- Minidump: `C:\Windows\Minidump\042026-25781-01.dmp` (3.4 MB)
- Report Id: `cf135e11-778a-47b8-ad29-599d02ca26c1`

### Tried: nothing yet — crash happened before auto-detection was in place
- **Result**: When we came back from reboot we had no recorded trail
  of which test file was active when the system crashed. The Allure
  XMLs hadn't been written (Bun's JUnit reporter writes on process
  exit only), bun processes were all gone, and the exact failing test
  was lost.
- **Decision**: Add post-mortem crash detection to the test runner
  before investigating the dump further. (Done below.)

### Decision / Mitigation in place
- Added `scripts/detect-crash.ts` + breadcrumb writes in
  `scripts/run-tests.ts`. Before each test file, a `.current-run.json`
  is written with the active file name. On clean suite exit it's
  deleted. On next `bun run test`, if it's still present, the runner
  queries the Windows System log for BugCheck events (ID 1001 WER)
  newer than the previous `runStartedAt` and — if one matches — prints
  a red banner and auto-appends a pre-filled stub to ATTEMPTS.md.
- Next BSOD during tests will auto-log, so this entry is the LAST
  manually-logged crash.

### To do next
- Analyze `C:\Windows\Minidump\042026-25781-01.dmp` with WinDbg and
  `!analyze -v`. Record the faulting function + stack trace here.
- If the fault is in the new `INJECT_RX_ERRORS` / `SET_DROP_POLICY`
  paths, audit those handlers for uninitialised state or use-after-free
  when a port is destroyed with the injection state still active.
- If the fault is in the "destroyPort with live COM handle" path,
  revisit the IRP-cancel sequence — this is exactly the scenario that
  `tests/robustness.test.ts` was designed to catch without BSODing.

---

## 2026-04-20 23:54 — BSOD during tests/serialport-pkg.node.test.mjs (auto-detected)

**This entry was auto-generated by scripts/detect-crash.ts. Fill in root cause/fix below.**

### Context
- Run started at 2026-04-21T06:51:17.672Z.
- Active test file when crash occurred: `tests/serialport-pkg.node.test.mjs`.
- That file started at 2026-04-21T06:53:45.189Z.
- Files that had already completed cleanly:
  - `tests/e2e.test.ts` (exit=0)
  - `tests/compat.test.ts` (exit=0)
  - `tests/enumeration.test.ts` (exit=1)
  - `tests/robustness.test.ts` (exit=1)
  - `tests/port-selection.test.ts` (exit=0)
  - `tests/error-injection.test.ts` (exit=0)
  - `tests/serialport-pkg.bun.test.ts` (exit=1)

### Bugcheck
- Code: `0x0000003b` — SYSTEM_SERVICE_EXCEPTION
- Args: `0x00000000c0000005`, `0xfffff800e93e739f`, `0xffffc781b178e570`, `0x0000000000000000`
- Minidump: `C:\WINDOWS\Minidump\042026-23953-01.dmp`
- Report Id: `d4292cf5-face-4cb8-888a-f0233a0bf00e`

### Analysis
Ran `cdb -z C:\Windows\Minidump\042026-23953-01.dmp -c "!analyze -v; q"`
with Microsoft public symbols + our driver PDB.

**Faulting instruction:** `nt!IoDeleteDevice+0xf`
```
mov eax, dword ptr [rcx+30h]    ; rcx=NULL → AV on [0x30]
```

**Stack (bottom-up, user → fault):**
```
node.exe → NtDeviceIoControlFile
  → IopXxxControlFile → IopSynchronousServiceTail
  → Wdf01000!FxDevice::DispatchWithLock
  → ghostcom!GcomControlIoDeviceControl+0x153
  → ghostcom!GcomHandleDestroyPort+0xdc
  → ghostcom!GcomPortPairDestroy+0x131
  → ghostcom!GcomComPortDestroy+0xf8   ← our code
    → WdfObjectDelete(PortPair->ComDevice)
      → Wdf01000!FxDevice::DeleteObject+0x142
        → Mx::MxDeleteDevice
          → nt!IoDeleteDevice(NULL)    ← crash
```

**Source**: `driver/windows/src/comport.c:472`:
```c
if (PortPair->ComDevice) {
    WdfObjectDelete(PortPair->ComDevice);   // ← here
    PortPair->ComDevice = NULL;
}
```

`PortPair->ComDevice` (the WDFDEVICE) is non-NULL (guard passed), but
the WDM `DEVICE_OBJECT` it wraps has already been deleted — that's the
only way `IoDeleteDevice` receives NULL with the WDF shim still
dispatching through it.

### Root cause (hypothesis — pending verification)
Double-destroy race. Two paths can destroy a port:
1. User IOCTL `IOCTL_GCOM_DESTROY_PORT` on `\\.\GhostCOMControl`.
2. Companion-side `EvtFileCleanup` (commit 99528a1 "Auto-destroy port
   pairs when companion handle closes") — when the last companion
   handle closes without an explicit destroy, the driver tears the
   port down.

The serialport-pkg Node test likely does both concurrently: calls
`port.destroy()` (→ IOCTL) while the Node process is exiting and the
handle close triggers cleanup. Thread A completes
`GcomComPortDestroy` (frees the DEVICE_OBJECT via `WdfObjectDelete`)
but thread B had already loaded `PortPair->ComDevice` into a register
before A's `= NULL` store became visible, so B re-enters
`WdfObjectDelete` with the stale WDFDEVICE whose DEVICE_OBJECT is
already gone.

### Fix (v0.49.1.3, 2026-04-20)

Implemented the second shape the stub anticipated: a single-shot atomic
latch that makes `GcomPortPairDestroy` idempotent, plus reference
counting on the deferred-destroy path so the struct outlives whichever
caller lost the race.

**Changes** (`driver/windows/src/driver.h`, `driver/windows/src/portpair.c`):

1. New `volatile LONG Destroying` field on `GCOM_PORT_PAIR` (placed at
   the *end* of the struct so no existing field offsets change — other
   `.c` files don't need to recompile against a moved layout).

2. `GcomPortPairCreate` initialises `pp->Destroying = 0`.

3. `GcomPortPairDestroy` gates its body on a single-shot CAS latch:
   ```c
   if (InterlockedCompareExchange(&PortPair->Destroying, 1, 0) != 0) {
       TraceEvents(0, 0,
           "Port pair destroy skipped (already in progress): COM%lu",
           PortPair->PortNumber);
       return;
   }
   ```
   Only the caller that observes the prior 0 proceeds with teardown.
   Every subsequent caller — whether IOCTL, deferred work item, or
   `EvtSelfManagedIoCleanup` on driver unload — returns immediately
   without touching the WDFDEVICEs.

4. `GcomScheduleDeferredDestroy` now takes a reference before
   `WdfWorkItemCreate`. Without it, an IOCTL-initiated destroy could
   win the race, drop the last ref, free the struct, and leave
   `ctx->PortPair` dangling before the work item fires. On
   `WdfWorkItemCreate` failure (work item will never run) the
   reference is released before returning.

5. `GcomDeferredDestroyWorkItem` releases that reference after calling
   `GcomPortPairDestroy`. The port-number trace is read into a local
   *before* the release, because the release could be the one that
   frees the struct.

**Why this shape over a lock**: the destroy path calls
`WdfObjectDelete`, which takes internal WDF locks. Nesting our own
`PortPair->Lock` under those would invite deadlocks with other paths
that acquire our lock while holding a WDF object reference. An atomic
latch is the lightest-touch fix and needs no new acquisition order.

**Why ref-counting is also needed**: the CAS latch alone prevents the
second `WdfObjectDelete` call but does *not* prevent the struct itself
from being freed out from under the deferred work item. Both defenses
are required.

### Verification
Test suite run with v0.49.1.3 loaded (Driver Verifier active):
- `e2e.test.ts` — 8/8 pass
- `compat.test.ts` — 5/5 pass
- `port-selection.test.ts` — 3/3 pass
- `suite-hygiene.test.ts` — 1/1 pass (no leaked ports)
- No BSOD. Previous run under same conditions bugchecked on
  `serialport-pkg.node.test.mjs`; this run completed it without
  crash (the file's failure was a pre-existing path-with-spaces bug
  in `scripts/run-tests.ts`, not a driver fault).

Failing tests that are **not** caused by this fix and predate it:
- `robustness.test.ts` — 4 fail. Test pattern calls
  `native.destroyPort(idx)` after `port.close()`; the deferred-destroy
  auto-cleanup wins, so the explicit IOCTL returns
  `STATUS_NOT_FOUND` (0x80070490). A consequence of the same
  deferred-destroy mechanism this fix makes safe, but a test-design
  issue rather than a driver bug.
- `error-injection.test.ts` — 9 fail, all `Received: 0` on
  `ClearCommError` after `injectRxErrors`. Controlled experiment:
  stashed this fix, reinstalled the pre-fix driver (v0.49.1.2), and
  the same 9 failures reproduced. **Not caused by this fix.** Needs
  separate investigation (likely an IOCTL path issue between the TS
  wrapper's `injectRxErrors` and the COM side's `IOCTL_SERIAL_GET_COMMSTATUS`
  read of `PendingErrors`).
- `serialport-pkg.*` — upstream Bun regression (already known-failing).

### Follow-ups to file separately
- Investigate `error-injection.test.ts` 9/9 regression at HEAD.
- Fix path-with-spaces bug in `scripts/run-tests.ts` that breaks the
  node-phase serialport-pkg file (`EISDIR 'C:\\Users\\camer\\git\\Personal'`).

---

## 2026-04-21 — Secondary destroy-path races (v0.49.1.4)

Post-fix audit of the v0.49.1.3 CAS/refcount landing surfaced two
more destroy-path races. Both are the same class of bug as the
original (pointer-held-without-ref across an async window), and both
are fixed in the same commit.

### Race A — IOCTL_GCOM_DESTROY_PORT held a bare pointer

`control.c:GcomHandleDestroyPort` atomically removed the port from the
table under `PortTableLock`, released the lock, then called
`InterlockedExchange(&portPair->Active, FALSE)` + `GcomPortPairDestroy`
on the bare pointer. If a deferred-destroy work item (scheduled earlier
by a companion `EvtFileClose`) fired between the lock release and our
Destroy call, the work item would:
1. Win the CAS latch (`Destroying=0→1`) that the v0.49.1.3 fix added.
2. Run full teardown, dropping the creation reference (→ ref=1,
   still held by the work item).
3. Return from Destroy, run its own Release (→ ref=0, **struct freed**).

Then the IOCTL thread resumes and touches a freed struct. Driver
Verifier special-pool would flag this as a BSOD.

Reachable by the exact `robustness.test.ts` pattern
(`port.close()` → `native.destroyPort(companionIndex)`), which is why
those tests see `STATUS_NOT_FOUND` more often than a crash — the
opposite ordering (deferred wins the PortTableLock race, IOCTL sees
an empty slot) is the common outcome. But both orderings are valid.

### Race B — `GcomEvtSelfManagedIoCleanup` held bare pointers in `toDestroy[]`

Exact same shape on the unload path: snapshots all active ports into a
local array under the lock, releases the lock, iterates and calls
Destroy with no refs held. If any queued deferred-destroy work items
are still pending and one fires before we loop over `toDestroy[]`, it
can free the struct under us.

### Fix (v0.49.1.4)

Both sites now AddRef inside the PortTableLock section and Release
after `GcomPortPairDestroy` returns. Mechanical change, same pattern
as `GcomScheduleDeferredDestroy` in v0.49.1.3.

Also tightened `GcomPortPairDestroy` queue-handle NULLs: the
`SignalWaitQueue` / `WaitMaskQueue` stores were already under
`SignalLock`, but `ComReadQueue` / `ComWriteQueue` / `CompReadQueue`
/ `CompWriteQueue` were stored bare. Readers (`GcomComEvtRead` /
`GcomComEvtWrite`) hold `DataLock` when using these handles, so the
stores now go under `DataLock` too. x64 aligned pointer writes are
atomic so this wasn't an active hazard, but keeping the
reader/writer lock pairing consistent is cheap correctness.

### Verification
Test suite run with v0.49.1.4 loaded (Driver Verifier active):
- `e2e.test.ts` — 8/8 pass
- `compat.test.ts` — 5/5 pass
- `port-selection.test.ts` — 3/3 pass
- `suite-hygiene.test.ts` — 1/1 pass (no leaked ports)
- No BSOD, no new regressions vs v0.49.1.3. Same pre-existing
  failures as v0.49.1.3 (robustness 4, error-injection 9,
  serialport-pkg upstream regression, run-tests.ts path bug).

---

## 2026-07-30 — Monorepo restructure: everything moved under `src/`

### Context
The repo was a flat single npm package: `driver/`, `addon/`, `src/*.ts`,
`examples/`, `tests/` all at the root. Adding a second language binding
(pure Rust, later Python/C#) had nowhere to go, because the npm package
*was* the repository.

### Done
Each language binding is now a self-contained publishable package under
`src/`, all sharing one kernel driver.

**Paths in entries above this line are pre-restructure.** This file is
append-only and history is not rewritten — use this table to translate:

| Old path | New path |
|----------|----------|
| `driver/` | `driver/` |
| `addon/` | `node/addon/` |
| `src/*.ts` | `node/ts/*.ts` |
| `examples/` | `node/examples/` |
| `tests/` | `node/tests/` |
| `dist/` | `node/dist/` |
| *(new)* | `rust/` — pure-Rust crate, skeleton |

`REVIEW.md`, `ISSUES.md` and `TODO.md` *were* rewritten to the new paths,
since those are live working documents whose `file:line` references need
to stay clickable.

### Result
- All moves done with `git mv`, so `git log --follow` traverses them.
- `node/tests/` needed **zero** in-file edits: every path constant in
  the tests is relative (`../addon/ghostcom.node`, `../dist/index.js`),
  and moving the directory next to `addon/` and `dist/` kept them
  resolving. Only the `TESTS` array in `scripts/run-tests.ts` changed.
- Root `package.json` is now a private Bun workspace whose scripts all
  delegate to the new `scripts/build.ts` orchestrator. The publishable
  npm manifest is `node/package.json`.
- Root `tsconfig.json` is a shared base with `"files": []`; each package
  extends it. Verified that a child's `include` correctly overrides the
  base's empty `files`.

### Gotchas hit
- ~~**Don't drop the `.node` rename from `build:addon`.**~~ Obsolete
  2026-12-14: napi CLI v3 emits `ghostcom.node` directly (the suffixed
  `ghostcom.win32-x64-msvc.node` needs `--platform`), so the copy step
  went, and CI's "expected binary" check had to follow. Both
  `ts/control.ts` and `ts/port.ts` still `require("../addon/ghostcom.node")`.
- **`.gitignore` had to be merged, not replaced** — a wholesale swap
  would have dropped the `.claude/*` re-include rules, the Allure
  entries, `.cargo/config.toml`, and `bun.lock`.
- `node/addon/index.d.ts` is generated by napi but is deliberately
  **committed** (it is the published type surface), so it must stay out
  of `.gitignore`.
- `scripts/deploy-to-vm.ps1` had a pre-existing bug: `$projectRoot` took
  `Split-Path -Parent` twice, resolving *above* the repo. Fixed while
  updating its driver paths.
- `cargo fmt --check` is deliberately **not** in CI for `rust`.
  rustfmt wants to realign trailing comments in `wire.rs`, which is a
  hand-kept mirror of the addon's copy; reformatting would make the
  eventual convergence diff noisy. clippy runs with `-D warnings`.

### Decision/Next
The driver is not published as its own package — each binding bundles
signed binaries into a gitignored `driver/<arch>/`, staged by
`bun run stage:driver`. `rust` is a skeleton: protocol types only.
Converging the addon onto it (`ghostcom = { path = "../../rust" }`)
removes the `wire.rs` duplication and is the next step there.

---

## 2026-07-30 — Idempotent `IOCTL_GCOM_DESTROY_PORT` (v0.49.2.0)

### Context
Two Hyper-V test VMs (`GhostCOM-Test`, `ThisIsFine-Test`) were being
deleted to reclaim ~343 GiB. Before deleting, their disks were mounted
read-only and `C:\GhostCOM-src` was found to have 7 files of uncommitted
driver work (driver v0.48.6.0) that existed nowhere else. That state is
archived on branch `archive/vm-ghostcom-uncommitted`, tagged
`vm/ghostcom-test-head`.

That VM work was an **earlier, parallel implementation** of the
auto-destroy feature master later built differently. It was not merged.
Only the one genuinely-missing, genuinely-applicable idea was ported.

### Change
`control.c:GcomHandleDestroyPort` now completes with `STATUS_SUCCESS`
instead of `STATUS_NOT_FOUND` when the companion index is not in the
port table.

Rationale: this is the documented "Race A" outcome from the 2026-04-21
entry above. A deferred-destroy work item scheduled by the companion's
`EvtFileClose` races the explicit IOCTL; whichever wins `PortTableLock`
removes the table entry, and the loser finds an empty slot. That is the
*common* ordering for the `robustness.test.ts` pattern
(`port.close()` → `destroyPort(companionIndex)`), which is why those
tests saw `STATUS_NOT_FOUND` rather than a crash. The caller's
post-condition ("no such port exists") holds either way, so failing is
wrong.

Trade-off accepted: a never-allocated index also returns success.
`CompanionIndex` is just the port number now (`NextCompanionIndex` is
vestigial — see `portpair.c:203`), so there is no cheap way to
distinguish "already reaped" from "never existed". No caller depended
on the old code: every `destroyPort` call site in `node/tests`
and `rust` either ignores errors or expects success.

### Rejected: the VM's `CompanionWasOpened` sticky flag
The VM added a sticky "companion has been claimed" flag to gate
auto-destroy, so a transient COM-only open (e.g. a port scanner) could
not reap a pair whose companion side was never opened.

**Not applicable to master's design, so not ported.** On master,
auto-destroy is triggered *only* from the companion close path —
`GcomScheduleDeferredDestroy` has exactly one caller,
`companion.c:110` inside `GcomCompEvtFileClose`, and that only runs for
a handle that won the `CompanionSideOpen` CAS in `GcomCompEvtFileCreate`.
`GcomComEvtFileClose` does not schedule anything. So a COM-only
open/close cannot trigger auto-destroy at all, and the flag would be
provably always-1 at every check site — dead code.

The VM's design differed: it scheduled auto-destroy from *both* close
paths when the pair went idle, which is precisely what creates the
hazard the flag guards. If master ever moves to last-side-closed
auto-destroy, port the flag at the same time.

### Build
Compiles clean (only the usual WDK `C4324` padding warnings from
`wdfrequest.h`). **Test-signed** with `GhostCOMTestCert` and catalog
generated — that is dev/test-mode signing so the driver can be loaded
locally under `testsigning on`. It is not, and will not become, a
release-signing path: release artifacts are to be signed in CI with
net-delivered keys, and those keys have not been purchased yet.

**Hit the known Bun-spawn signing bug** (already recorded in
`plans/monorepo-restructure.md` "Gotchas hit" and its open question 1 —
not a new discovery): `bun run build:driver` fails at the signing step
with `Cannot find drive. A drive with the name 'Cert' does not exist.`

New detail from this session narrowing it down: the `Cert:` PSDrive
resolves fine in pwsh 7 *and* in Windows PowerShell 5.1 invoked
directly, including via `-ExecutionPolicy Bypass -File`; and both test
certs (`GhostCOMTestCert`, `NodeNullTest`) are present in
`Cert:\CurrentUser\My`. So it is neither a missing cert nor an
ExecutionPolicy issue — only the **bun-spawned** child loses the
certificate provider. Root cause still not investigated.

Workaround: `powershell -ExecutionPolicy Bypass -File scripts\build-driver.ps1`.

### Verification
**Not yet run against a loaded driver.** The change compiles and signs;
it has not been installed or exercised by the test suite. Expected
effect: the `robustness.test.ts` failures attributed to
`STATUS_NOT_FOUND` in the 2026-04-21 entry should clear.

---

## 2026-07-31 — Hoisted the packages out of `src/`

### Context
The 2026-07-30 restructure put every package under `src/`. That made the
Go module path `github.com/cinderblock/ghostcom/src/go`, which is baked
into every consumer's imports and immutable once tagged. Since nothing
is published yet, this was the last cheap moment to change it.

### Done
`src/{driver,node,rust,python,go}` → `{driver,node,rust,python,go}` at
the repo root. Go's module path is now
`github.com/cinderblock/ghostcom/go`.

**Paths in entries above this line pre-date the hoist.** Translate by
dropping the leading `src/`.

### Gotchas hit — read before doing a bulk path rewrite here
- **A `s@src[/\](driver|node|…)\b@\1@g` sweep corrupts real filenames.**
  `driver/windows/src/driver.c` became `driver/driver.c`, because with `/g` the
  regex matched the *second* `src/driver` too. It also ate the vcxproj's
  `<ClCompile Include="src\driver.c" />` → `driver.c`, which broke the
  build with `C1083: Cannot open source file: 'driver.c'`. Anything
  named `<pkg>.<ext>` under a `src/` is vulnerable. Audit for
  `driver/driver.` after any such sweep.
- **Depth-sensitive references do not show up in a path grep.** Three
  had to be fixed by hand:
  `node/tsconfig.json` extended `../../tsconfig.json` (resolved to
  *above* the repo, so every compilerOption silently reverted to
  defaults); `node/ts/driver-path.ts` computed `REPO_ROOT` with two
  `..`; `python/ghostcom/driver_path.py` used `.parent.parent.parent`.
- `git mv` on a directory leaves the empty parent behind; `src/` had to
  be `rmdir`-ed separately.

### Two pre-existing driver-packaging bugs found while verifying
Both were masked by stale files sitting in the build output, and only
appeared once a clean build was done:
- `build-driver.ps1` copied **only** `ghostcom.inf`, never
  `ghostcom-port.inf`. Inf2Cat catalogues every INF in the output
  directory, so the port INF *and* its catalog were simply absent from
  a clean build — meaning `stage:driver` was staging an incomplete
  driver package into all four bindings.
- Only `ghostcom.cat` was signed; `ghostcom-port.cat` was generated and
  left unsigned.

Both fixed: all INFs are copied, and every catalog Inf2Cat emits is
signed. Verified from a clean build — both catalogs now report
`Get-AuthenticodeSignature` status `Valid`.

### Verification
Driver builds + signs; all four bindings build; typecheck clean;
`stage:driver` populates all four packages with the full five-file
driver package; the Node and Python bundled-driver resolvers find the
staged copy; all three CLIs run; `node/tests/e2e.test.ts` 8/8 pass.

---

## 2026-07-31 — `driver/` now partitions by OS

`driver/{ghostcom*.inf,ghostcom.vcxproj,src/}` → `driver/windows/…`.
Build output is now `driver/windows/build/<Platform>/<Config>/`.

Rationale: a kernel-level component is inherently OS-specific, and this
leaves an obvious slot if the optional Phase-4 Linux char-device module
in `plans/linux-macos-implementation.md` ever happens. There is
deliberately **no** `driver/darwin/` — kexts are dead on modern macOS,
so macOS support is planned as a userspace PTY backend in the bindings.

**The language bindings deliberately do NOT mirror this scheme.** A
uniform `<lang>/{windows,linux,darwin}/` was considered and rejected: it
fights Cargo (crate sources must be under `src/`), Python (the package
directory must be importable) and Go (a directory is a *package*, not a
platform variant). Each binding already partitions platform code in its
own toolchain's idiom — see the table in the root README under "Where
OS-specific code lives". Note Go says `darwin` where Rust and the Node
addon say `macos`; that is each toolchain's own term, not drift.

### Gotcha (again)
The same class of bug as the `src/` hoist: a path-shaped regex sweep
cannot see **quoted path segments**. `path.join(REPO_ROOT, "driver",
"build", …)` in `node/ts/driver-path.ts` and the equivalent
`_REPO_ROOT / "driver" / "build"` in `python/ghostcom/driver_path.py`
both survived the sweep pointing at a directory that no longer exists.
They resolve the *source-tree fallback*, so nothing failed until the
staged bundle was absent — i.e. it would only have broken for someone
working from a fresh checkout. Verified by moving the staged bundles
aside and confirming both resolvers land on
`driver/windows/build/x64/Release`.

**When bulk-rewriting paths in this repo, grep for `"<segment>"` in
quotes separately from the slash-joined form.**

---

## 2026-07-31 — Experiment 0 unblocked: the COM54 PDO was *started-failed*, not missing

Context: `plans/com-number-decoupling-progress.md`, Experiment 0 (what
does msports do to our artifacts when a user renames a port in Device
Manager). The first run on 2026-04-22 was written off as "PnP never
created the PDO". **That diagnosis was wrong**, and re-reading the run's
own artifacts proves it.

### What `experiments/rename-20260422-002027/before.json` actually shows

```
instanceId   : GCOM\COMPORT\1&431A56F&0&54
status       : Error            <-- present, but failed to start
class        : null             <-- class installer never ran
friendlyName : null             <-- ditto
devParams    : { PortName: "COM54" }   <-- our driver's hook DID fire
```

SERIALCOMM in the same snapshot held `\Device\GCOMSerial54 = "COM54"`.

So the devnode existed, our QUERY_ID preprocess hook fired, and
`PortName` was written. What did *not* happen was the device **starting**
and the Ports class installer running — hence no FriendlyName, no
`Ports` class, no Port Settings tab, and therefore nothing the operator
could rename. By the AFTER snapshot the devnode had dropped to
`Unknown` (non-present) and the SERIALCOMM entry was gone.

**The lesson: `Status=Error` is not `not found`.** The readiness poll
that was added after that run only tested "does PortName exist", which
the failing case *passed*. It now also requires `Status -eq "OK"`.

### The instance ID is PnP-composed, not what the driver assigns

`driver/windows/src/driver.c:357` assigns the bare port number as the
instance ID (`RtlStringCbPrintfW(instBuf, ..., L"%lu", portNumber)`).
PnP does **not** use that verbatim — it composes a bus-relative devnode
name:

```
GCOM\COMPORT\1&431A56F&1&90
             ^^^^^^^^^ ^ ^^
             parent    | port number (what the driver assigned)
             hash      driver-install generation, increments per reinstall
```

`experiment-rename.ps1` was probing `InstanceId -eq "GCOM\COMPORT\54"`,
which can never match. It now suffix-matches `GCOM\COMPORT\*&<N>` and
filters to `-PresentOnly` — necessary because phantoms from *earlier
install generations* share the `&<N>` suffix and would otherwise match.
There are currently 24 such phantoms on this machine.

**Design consequence for the parent plan.** The mirroring architecture
wants a `CmRegisterCallbackEx` filter on this devnode's `Device
Parameters` key. The driver cannot compose that registry path from the
port number alone. Get the key from KMDF instead —
`WdfDeviceOpenRegistryKey(device, PLUGPLAY_REGKEY_DEVICE, ...)` hands
back exactly that key without path construction; `ZwQueryKey` with
`KeyNameInformation` then yields the canonical name to compare against
in the callback.

### Two tooling breakages, both silent

1. `scripts/experiment-rename-helper.ts` imported
   `../src/node/ts/control.js` — dead since the `src/` hoist (9292264).
   The file is **untracked**, so the repo-wide path sweep at hoist time
   never rewrote it. *A grep-and-rewrite refactor only covers what git
   knows about; untracked work-in-progress silently rots.* This is a
   sibling of the quoted-path-segment gotcha in the entry above.
2. The instance-ID mismatch described above.

Either one alone would have failed the re-run in a way that looked like
a fresh driver bug.

### Current verified state (no reboot needed)

`bun run scripts/experiment-rename-helper.ts create 90` →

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

Destroy is clean; `list` returns `[]`. Enumeration is healthy, so
Experiment 0's premise now holds.

**Attribution caveat:** a prior session reported running a clean
`uninstall:driver` / `install:driver` cycle before this. That is the
most likely cause of the recovery (stale-driver-state, hypothesis 1),
but it was not independently re-verified here — the observed difference
is only that the old devnodes carried `class: null` while today's carry
`Ports`.

## 2026-08-02 — Every clean port destroy leaks a devnode and a COM number

Found while building `scripts/clean-ghostcom.ps1`. This is not a
crash-recovery story: it reproduces on the happy path.

### Measurement

Starting from a machine cleaned to zero GhostCOM devnodes, ComDB holding
only real hardware (3, 4, 5, 7, 8):

```
create 30 -> destroy 30   =>  ComDB: 3,4,5,7,8,30      devnodes: 1
create 31 -> destroy 31   =>  ComDB: 3,4,5,7,8,30,31   devnodes: 2
```

Both `destroy` calls returned success. SERIALCOMM was empty afterwards
and the `\DosDevices` symlinks were gone, so the driver cleans up its
*own* artifacts correctly. What it does not do is remove the PnP child
devnode, and the non-present devnode keeps that port's ComDB claim.

Devnodes are reused when the same number is recreated, so this does not
grow without bound — but ComDB is 256 numbers wide, and each number ever
used stays claimed forever. Once exhausted, msports cannot assign a COM
number to anything, ours or anyone else's.

Filed in ISSUES.md as "Destroying a port leaves its PnP devnode and
ComDB claim behind". Distinct from the existing "Port pair leaks on
abnormal process exit" entry, which is about the *un*happy path.

### What was actually on this machine

27 phantom devnodes and 26 stale ComDB claims, plus one claim (COM6)
with no devnode at all — left when the April driver package was removed
while ports still existed. These had been assumed to be crash debris
from interrupted test runs. They were not: they were the ordinary
residue of two weeks of normal create/destroy.

`pnputil /remove-device <instanceId>` on a phantom releases its ComDB
claim as a side effect (the Ports class installer's removal path calls
`ComDBReleasePort`). Verified before relying on it. A claim with no
devnode has nothing to remove, so those need
`msports.dll!ComDBReleasePort` called directly — all six `ComDB*`
exports resolve fine via `GetProcAddress` on Windows 11.

### Two tooling bugs found on the way

**`powershell()` in `scripts/build.ts` forwarded args through cmd.exe.**
`run()`'s own docstring warns about this ("Pass false for a real
executable whose arguments contain spaces") but `powershell()` never
opted out. So `bun run clean:ghostcom -- -Reason "a b c"` arrived
re-split, PowerShell bound "a" to `-Reason` and "b" positionally to
`-ReportDir`, and the report was written to a directory literally named
`the`. Fixed with `shell: false`. This affected `build:driver`,
`install:driver` and `uninstall:driver` too, for any argument containing
a space.

**Silent positional binding made it invisible.** The script now declares
`[CmdletBinding(PositionalBinding = $false)]`, so the same class of
quoting bug anywhere upstream fails loudly instead of quietly filing
output somewhere wrong. Worth copying into the other scripts.

### Note on the report

`clean-ghostcom.ps1` writes to `diagnostics/` (gitignored) and never
uploads. Findings already explained by an ISSUES.md entry are tagged and
explicitly do *not* prompt for a bug report — a script that nags about
known behaviour teaches people to ignore it, and then the genuinely new
report never arrives.

## 2026-08-02 — There is no "Port Settings" tab on GhostCOM ports

**Do not go looking for the Advanced → COM Port Number dialog. It does
not exist for our devices.** Two sessions have now assumed it does,
because `plans/com-number-decoupling.md` was written around it.

### What Device Manager actually shows

Properties on "GhostCOM Virtual Serial Port (COM54)" has exactly four
tabs — General, Driver, Details, Events. No **Port Settings**, therefore
no **Advanced** button, therefore no COM-number selector. The General
tab reads *"No drivers are installed for this device."*

### Why

| Device | `Service` | Port Settings tab |
|---|---|---|
| FTDI COM3 | `FTSER2K` | yes |
| GhostCOM COM54 | *(empty)* | **no** |

Our PDO is the null-service raw PDO that `ghostcom-port.inf` installs on
purpose (`AddService = ,0x00000002`). The Port Settings page is supplied
by the **class installer**, `MsPorts.Dll,PortsClassInstaller`, registered
class-wide for all of Ports — so this is *not* a per-device registration
missing from our INF. Checked directly: FTDI's Device Parameters declare
no `EnumPropPages32` either, and the Ports class key's own
`EnumPropPages32` is empty. msports is simply declining to attach its
page to a device with no function driver.

"No drivers are installed for this device" is the same root cause and is
**expected**, not a defect. The device is `Status=OK` /
`CM_PROB_NONE` and works fine.

### Consequences

- The `plans/com-number-decoupling.md` premise — "the match breaks the
  moment a user changes the COM number via Device Manager" — is false. A
  user cannot. That plan is now **deferred**; see its "Why this is
  deferred" section.
- Experiment 0 cannot be run as written. The 2026-08-02 attempt got as
  far as `before.json` and was correctly aborted
  (`experiments/rename-20260802-143333/`).

### Untested, and the cheapest next step if this is ever revived

Whether a per-device
`EnumPropPages32 = "MsPorts.dll,SerialPortPropPageProvider"` under the
PDO's Device Parameters would force the page on anyway. `msports.dll`
does export `SerialPortPropPageProvider` (verified via `GetProcAddress`).
If it works it is one `AddReg` line; if it needs a real function driver
it is a large architectural change. One registry value on a live test
devnode answers it — no rebuild, instantly reversible.

Note that even if it works, the page also exposes Bits per second / Data
bits / Parity / Stop bits / Flow control, which for a null-service PDO
write registry defaults `serial.sys` would consume — and there is no
`serial.sys` here. Six inert controls beside one that works. A custom
property page showing only the COM number is probably the better shape.

---

## 2026-08-02 — error-injection 9/9 resolved: wrong SERIAL_ERROR_* constants

Closes the follow-up filed on 2026-04-21 ("Investigate
`error-injection.test.ts` 9/9 regression at HEAD"). **The driver was
never at fault.** The controlled experiment that reproduced the failure
against pre-fix driver v0.49.1.2 was correct and its conclusion — "not
caused by the destroy-path fix" — was right; the cause was simply not in
the driver at all.

### Cause

Two different bit namespaces were conflated. Injection crosses into the
kernel and takes `ntddser.h`'s `SERIAL_ERROR_*` values. `ClearCommError`
returns Win32's `COMSTAT.Errors`, which uses `winbase.h`'s `CE_*`
values. The serial class translates, and the orderings differ:

| ntddser.h | | winbase.h | |
|---|---|---|---|
| `SERIAL_ERROR_BREAK` | 0x01 | `CE_BREAK` | 0x10 |
| `SERIAL_ERROR_FRAMING` | 0x02 | `CE_FRAME` | 0x08 |
| `SERIAL_ERROR_OVERRUN` | 0x04 | `CE_OVERRUN` | 0x02 |
| `SERIAL_ERROR_QUEUEOVERRUN` | 0x08 | `CE_RXOVER` | 0x01 |
| `SERIAL_ERROR_PARITY` | 0x10 | `CE_RXPARITY` | 0x04 |

Only `OVERRUN`/`CE_OVERRUN` share a value. Verified against
`Windows Kits/10/Include/10.0.26100.0/shared/ntddser.h` lines 385-389
and `um/winbase.h` lines 879-883 — not from memory.

`driver/windows/src/ioctls.h` documented the `CE_*` numbers under the
`SERIAL_ERROR_*` names. **All four bindings mirrored the wrong values**,
so this was a shipping bug, not merely a test bug:
`injectErrors({framing: true})` actually injected a queue overrun.

### How it presented

Every test read a plausible `0` rather than an obviously wrong value,
because the wrong bit and the expected bit never overlapped. The
diagnostic that cracked it was printing the raw mask instead of the
masked comparison:

```
inject 0x08 (test's "FRAMING") -> read 0x01   = SERIAL_ERROR_QUEUEOVERRUN -> CE_RXOVER
inject 0x04 (test's "PARITY")  -> read 0x02   = SERIAL_ERROR_OVERRUN      -> CE_OVERRUN
inject 0x02 (test's "OVERRUN") -> read 0x08   = SERIAL_ERROR_FRAMING      -> CE_FRAME
inject 0x01 (test's "QUEUEOVERRUN") -> 0x10   = SERIAL_ERROR_BREAK        -> CE_BREAK
```

Every line is the correct kernel→Win32 translation of what was
*actually* sent. The driver was behaving perfectly.

### Two further test bugs found in the same file

- `rxQueuedBytes()` issued its own `ClearCommError` to read `cbInQue`.
  That call is read-and-clear (`ss->Errors = pp->PendingErrors;
  pp->PendingErrors = 0;`), so it consumed the latched bits before the
  next line could assert on them. This alone caused the drop-policy
  failure, and made two "no overrun" assertions vacuous — they could
  not fail. Replaced by `commState()`, returning both from one call.

- The `afterAll(() => setTimeout(() => process.exit(0), 2000))` hard
  exit was racing the JUnit reporter. This file wrote **no XML at all**,
  and exited 0, so nine failures were reported to the runner as a pass.
  Removed — teardown now completes on its own (v0.49.1.x deferred
  destroy), verified by the file exiting cleanly with correct status.

### Result

11/11 pass against the installed driver (byte-identical to
`driver/windows/build/x64/Release/ghostcom.sys`, md5
`d9c54041c350b704358f73eebb6c84c3`). No driver rebuild, no reboot.

### Do not

- Do not "fix" the `SERIAL_ERROR_*` constants to match the `CE_*` names
  quoted in the Win32-facing docs. They are deliberately different.
- Do not read `cbInQue` and the error mask in separate
  `ClearCommError` calls.

---

## 2026-08-02 — Removed the forced `process.exit(0)` from every test file

Eight files ended with a variant of

```js
afterAll(() => { setTimeout(() => process.exit(0), 2000); });
```

on the premise that the addon's thread-safe functions kept the event
loop alive after the last test. **That premise no longer holds**, and
the hack was destructive: `exit(0)` hard-codes SUCCESS and races bun's
shutdown, so a failing file could exit 0 having written no JUnit XML at
all. `error-injection.test.ts` lost that race and reported nine failures
as a pass for months.

### Measured, not assumed

A script exercising every addon capability (port open, stream with
`onData`/`onReadError`/`resumeReading`, signal watcher) was run with
full explicit teardown and again with **no teardown at all**, relying
only on the `Drop` impls:

```
create-only: exited rc=0 in 1s      signals:     exited rc=0 in 1s
open:        exited rc=0 in 1s      both:        exited rc=0 in 1s
stream:      exited rc=0 in 1s      no teardown: exited rc=0 in 1s
```

Nothing holds the loop open. `PortStreamNative::shutdown()` aborts its
TSFNs (`stream.rs`, "Abort the tsfn references so the process can
exit"), `NativePort::close()` calls `shutdown_signals()` which joins the
watcher thread and drops its TSFN, and both types have `Drop` impls that
do this even when a test forgets. `robustness.test.ts` had already
dropped the hack, with the note "caused stale symlinks".

### The subtlest one

`serialport-pkg.node.test.mjs` used
`setTimeout(() => process.exit(0), 2000).unref?.()`. An unref'd timer
never keeps the loop alive, so it could only ever **fire** when
something else had the process stuck — and then exit 0, hiding exactly
the hang it was written to guard against.

### Verification

Per file (exits on its own, writes XML, correct status):

| file | rc | time | tests |
|---|---|---|---|
| compat | 0 | 7s | 5 |
| enumeration | 0 | 10s | 5 |
| port-selection | 0 | 2s | 3 |
| e2e | 0 | 11s | 8 |
| serialport-pkg.bun | 1 | 40s | 4 (2 known fail) |
| port-scaling | 0 | 29s | 6 |
| throughput | 1 | 97s | 5 (5 real fail) |

Full suite: all 11 files produce XML, **57 Allure cases converted where
it had been 0**, `error-injection.test.xml` present for the first time,
and `suite-hygiene` runs its real assertion instead of silently
skipping.

### Unexplained, worth watching

`port-scaling` once exited **127 with no XML** at 23s during per-file
verification. Did not reproduce — two isolated re-runs and the full
suite all gave rc=0, 6/6, XML written. Cause unknown. The runner's
missing-XML check will now catch a recurrence instead of passing it.

### Do not

- Do not reintroduce a forced exit in a test file. If a file hangs,
  find what is holding the loop open. A forced exit cannot know whether
  the run passed — `process.exitCode` is still `undefined` inside
  `afterAll` (verified on bun 1.3.0), so it will always claim success.

---

## 2026-08-02 — throughput.test.ts: two driver bugs, one addon bug, two test bugs

Driver v0.49.3.2 (oem190.inf). Took the file from 0/5 to 5/5.

### Driver bug 1 — silent data loss, companion → COM

`GcomCompEvtWrite` completed with `requested` whenever *any* bytes made
it into the ring:

```c
WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS, requested);
```

Correct only for the drop policy, which is deliberately lossy and
latches `CE_RXOVER`. Without one, a partially-accepted write also
reported full success and the surplus was discarded. The `else` branch
only caught the zero-bytes case.

Instrumented proof — the writer's every byte was accepted, the reader
came up short, and the gap moved run to run because it only bites when
the ring is nearly full:

```
[writer] companion wrote ALL 2097152 bytes
[drain]  off=2097136 want=16 rem=16 gor=false gorErr=995 n=0
drain timeout: got 2097136/2097152 bytes in 15000ms
```

### Driver bug 2 — short writes to Win32, COM → companion

`GcomComEvtWrite` completed with the honest-but-short count and pended
only when zero bytes fit. A Win32 app calling `WriteFile` on a COM port
is entitled to assume the whole buffer went — `serial.sys` guarantees
it. Not data loss, but a compatibility landmine.

### The fix

Both paths copy what fits, record progress in a new per-request
`GCOM_WRITE_CTX`, pend the remainder on the side's write queue, and
complete only with the full count. `GcomDrainWritesToRing` resumes from
the recorded offset. Bytes that landed are drained to the peer **before**
pending — that ordering is what stops a partial write deadlocking
against its own reader.

`EvtIoWrite` *assigns* `BytesWritten` and never reads it: it only ever
sees new arrivals (resumes come via the drain path), and WDF recycles
request objects without guaranteeing a zeroed context.

Checked before changing anything: all four bindings already loop on
short writes (`rust/src/sys/windows.rs`, `python/ghostcom/_win.py`,
`go/device_windows.go`, addon `do_write`), so reporting the truth was
safe.

### Addon — one thread per write

`PortStreamNative::write` spawned an OS thread per call; 320 for a 20 MB
transfer. Now one persistent writer thread fed by a channel — one, not a
pool, because writes must stay ordered. companion → COM 2 MB:
5.92 → 14.00 MB/s.

### Test bugs

- The bidirectional test compared each side's received bytes against the
  *other* side's payload. Both payloads are the same length, so only the
  content check failed — and it failed no matter how healthy the driver
  was.
- Both drain loops polled with `setTimeout(poll, 1)` / `sleep(2)` from
  **inside the timed region**. Windows timer granularity is ~1-15 ms, so
  the tests were largely measuring timers: 9.54, 102.77 and 11.59 MB/s
  on three consecutive runs of identical code. `setImmediate` removed
  the floor — companion → COM 20 MB now 47-407 MB/s.

### Still flaky

`COM → companion sustained ≥ 10 MB/s (20 MB)` measures 14.69 / 3.24 /
9.22 across runs. Bounded by threadsafe-function delivery into JS
competing with the writer's own `setImmediate` loop for event-loop
turns — a harness property, not the driver. **The floor was NOT lowered
to make it green.** Proper fix: stop measuring driver throughput through
the JS event loop.

### Build/install gotcha that cost two cycles

`scripts/build-driver.ps1` copies the INFs into the build directory and
*then* generates and signs the catalog. Editing `ghostcom.inf` and
copying it in afterwards invalidates the catalog — the `.cat` hashes the
INF. The result installs but has no `Signer Name`, so the device quietly
stays on the previous package. **Bump `DriverVer` before running the
build script, never after.** Also note pnputil dedupes by version: a
failed install of version X must be bumped to X+1, not retried.

### Driver store cleanup

Removed superseded packages oem188 (0.49.2.0), oem39 (0.49.3.0) and
oem189 (0.49.3.1, the unsigned casualty above). Store now holds exactly
oem190.inf (ghostcom.inf 0.49.3.2, active) and oem56.inf
(ghostcom-port.inf, bound to the COM PDOs).

### Suite state

1 failing file, and it is the known-expected one:
`serialport-pkg.bun.test.ts` (2/4, upstream Bun `uv_async_send`
regression). Everything else green — e2e 8/8, compat 5/5, enumeration
5/5, robustness 5/5, port-selection 3/3, port-scaling 6/6,
error-injection 11/11, throughput 5/5, serialport-pkg.node 4/4,
suite-hygiene 1/1.

---

## 2026-08-03 — Pend/resume deadlock on writes larger than the ring (v0.49.4.0)

A bug I introduced the same day in the pend/resume rework (see the
2026-08-02 throughput entry), found and fixed before it shipped
anywhere. Worth recording because the *reason it hid* is structural.

### Symptom

Any single write larger than `GCOM_RING_BUFFER_SIZE` hangs forever.
Exactly one ring-full is delivered, then nothing.

```
WriteFile(262144) returned=false err=997 (IO_PENDING)
  t+50:   inQ=0 outQ=0 companionGot=65535
  t+1000: inQ=0 outQ=0 companionGot=65535
RESULT n=-1/262144 gor=false ... after 15020ms
```

### Cause

The write path drains the ring straight into a pending peer read, so
immediately after pending, **the ring is empty**. The only caller of
`GcomDrainWritesToRing` was `GcomComEvtRead` / `GcomCompEvtRead`, and
only on the `bytesRead > 0` branch — i.e. a peer read that finds data.
That can never happen while the ring sits empty waiting on the pended
write. Nothing resumed it.

### Fix

Both write paths call `GcomDrainWritesToRing` immediately after
`WdfRequestForwardToIoQueue` succeeds, so a request whose space was
freed by its own drain-to-reads continues at once.

### Why nothing caught it

**Every test in the suite wrote in chunks of 32 KB or smaller.** A
32 KB write into a 64 KB ring always fits, so it never pends — the
driver's entire pend/resume path was uncovered. The bug only surfaced
because a throughput chunk size was raised to 256 KB during an unrelated
experiment.

Added `node/tests/large-write.test.ts`: a write that fits (baseline)
plus a single write 4× the ring, asserting both the completion count
and the content. The payload is a byte *pattern*, not a constant fill —
a constant would not catch a duplicated or misordered resume chunk.

### The diagnostic that cracked it

`ClearCommError`'s `COMSTAT.cbOutQue` is `AmountInOutQueue`, which the
driver fills from `GcomRingReadAvailable(&pp->ComToCompanion)`. It is a
direct window into ring occupancy from user mode, no debugger needed.
`outQ=0` with the write still pending was what turned "somewhere in the
driver" into "the resume trigger is on the wrong side".

### Do not

- Do not assume a write path is covered because throughput tests pass.
  Sustained-throughput tests chunk their writes to fit the ring and will
  never exercise pending.
- Do not remove `large-write.test.ts` from `scripts/run-tests.ts`. It is
  the only coverage of pend/resume.

---

## 2026-08-03 — Cleaning phantoms silently strips real hardware's ComDB claim

69 phantom `GCOM\COMPORT` devnodes were cleared off this machine with
`scripts/clean-ghostcom.ps1`. The cleanup worked (69/69 removed), but it
exposed a hazard in the tool that nobody had hit before, because this was
the first cleanup where a phantom's COM number **collided with a real
device's**.

### The setup

All 69 phantoms shared one parent hash (`1&431A56F&1`) and their
`leakedAt` timestamps clustered on the evening of 2026-08-02 — the
`t3code/windows-driver-cpp-port` worktree's test runs. This is the
ordinary residue documented in the 2026-08-02 entry, not crash debris.

Notably the bus devnode that fathered them was **already gone**, so the
69 children were true orphans: nothing could ever re-enumerate them back
to `Present`, and no PnP teardown would ever reclaim them. They can only
be removed explicitly.

**The controller enumerates as `ROOT\SYSTEM\000N`, not `ROOT\GhostCOM`.**
Searching for the latter finds nothing and makes it look like the driver
is unloaded when it is fine — the live one here was `ROOT\SYSTEM\0004`,
`Status=OK`. Match on `FriendlyName -match 'GhostCOM'` instead, which is
what `uninstall-driver.ps1:35-48` already does. The `1&431A56F&1` parent
hash on all 69 phantoms belongs to an *earlier* controller instance that
was removed and replaced by 0004; that replacement is what orphaned them.

### The hazard

ComDB before cleanup claimed 69 numbers. Three of them — **COM4, COM5,
COM8** — were claimed by a GhostCOM phantom *and* by a real adapter at
the same time:

```
COM4  <- GCOM phantom  +  USB-SERIAL CH340        +  ESP32 (VID_303A)
COM5  <- GCOM phantom  +  ESP32 x2
COM8  <- GCOM phantom  +  USB-SERIAL CH340K
```

`pnputil /remove-device` on a phantom releases its ComDB claim as a side
effect (msports' removal path calls `ComDBReleasePort`). **ComDB is a
flat 256-bit bitmap with no refcount.** So removing the phantom holding
COM4 cleared bit 4 outright, even though two real devices still had
`PortName = COM4` in their `Device Parameters`.

Measured immediately after the run:

```
ComDB claimed: 3            <- 4, 5 and 8 gone
PortName owners still present: 3, 4, 4, 5, 5, 8
```

The adapters keep working — `PortName` is what names them, not ComDB —
but the arbiter now believes 4, 5 and 8 are free and will hand them to
the next device that asks. That is a genuine duplicate-COM-port waiting
to happen, and it is *worse* than the squatting problem the cleanup was
meant to solve.

### Why `clean-ghostcom.ps1` does not catch this

The script is careful about ComDB in one direction only. `Scan-OrphanComDb`
refuses to release a claim that any devnode owns, including non-present
ones, and `Get-AllPortNameOwners` exists precisely to protect unplugged
adapters. But that guard governs the **`-ReleaseOrphanComDb` path**. The
`PhantomDevnode` path releases claims *implicitly*, via pnputil, and is
never checked against the owner list.

So the protection is bypassed by the code path that actually runs on
every cleanup.

### Repair

`msports.dll!ComDBClaimPort` re-asserts a bit without touching the
registry format directly (same reasoning as the script's existing
comment — msports owns that format):

```powershell
[DllImport("msports.dll")] int ComDBOpen(out IntPtr h);
[DllImport("msports.dll")] int ComDBClaimPort(IntPtr h, uint port, bool force, out bool forced);
[DllImport("msports.dll")] int ComDBClose(IntPtr h);
```

Claiming 4, 5, 8 returned `rc=0, forced=False` for each (`rc=32`,
`ERROR_SHARING_VIOLATION`, would mean already claimed). Final state is
`ComDB = 3,4,5,8` — exactly the real hardware, and COM1/2/6/7/9-20 free
again for the first time in weeks.

### Fix to make

`clean-ghostcom.ps1` should, after the phantom-removal pass, re-claim any
number that a surviving devnode still owns. The owner inventory it needs
is already computed (`Get-AllPortNameOwners`); it just has to be consulted
after removal as well as before, and the P/Invoke block needs
`ComDBClaimPort` adding alongside `ComDBReleasePort`.

Until that lands, **always re-check ComDB against `Get-AllPortNameOwners`
after running a cleanup on a machine that has real serial hardware on low
COM numbers.**

### Do not

- Do not hand-edit the ComDB bitmap in the registry to fix this. Going
  through `ComDBClaimPort` cannot mis-pack a bit; hand-packing can.
- Do not assume a cleanup that reports "69/69 removed" left the machine
  in a good state. Check what it freed against what still owns a
  `PortName`.

---

## 2026-08-03 — VM suite runs end to end; the bun installer kills itself with its own progress bar

First successful full run of `scripts/run-tests-in-vm.ps1`. Every stage
worked: rollback, provision, `provisioned` checkpoint, host build +
test-sign, deploy with verification, suite in guest, results copied
back, report regenerated on the host.

### The one real blocker, and it was not networking

Provisioning died with:

```
bun: FAILED: #=#=#
Could not install bun in the guest. FAILED: #=#=#
```

`#=#=#` is curl's progress bar arriving as the *exception message*. The
obvious read is "the guest has no internet". **It does.** Measured from
inside the guest at the time: DNS resolved, and
`Invoke-WebRequest https://bun.sh/install.ps1` returned **200**.

The real cause is the remote runspace. `provision-test-vm.ps1` already
knew half of this — its comment explains that piping the installer into
`Invoke-Expression` dies with an empty exception, so it downloads the
script and runs it as a file instead. That is necessary but **not
sufficient**: the call was

```powershell
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $inst 2>&1 | Out-Null
```

and `2>&1 |` still routes the child's output through the runspace, where
the installer's progress writes break it. `Out-Null` does not help — the
damage happens on the way into the pipeline, not at the end of it.

**Fix: redirect every stream to a file inside the guest**, so nothing
crosses the runspace boundary at all:

```powershell
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $inst *> $log
```

Verified against the same guest: installer exit 0, bun 1.3.14 installed.

Nearby, the VC++ redist install is **not** affected — `Start-Process
-Wait -PassThru` runs in its own console, so its output never enters the
runspace. The distinction is the transport, not the download.

### Generalisation worth remembering

Any native tool that draws a progress bar (curl, wget, msiexec UI,
7-zip) is a hazard inside `Invoke-Command`. Redirect all streams to a
file in the guest and read the file afterwards. Judge success by the
artifact — "is bun.exe present" — not by parsing output that may never
arrive intact.

### $LASTEXITCODE after an in-process PowerShell script is meaningless

Fixed in `deploy-to-vm.ps1` (call to `build-driver.ps1`), then
immediately reintroduced twice in the new `run-tests-in-vm.ps1`. `&
script.ps1` followed by `$LASTEXITCODE` reads whatever the last *native*
command inside that script set — cargo, msbuild, signtool — not the
script's outcome. It invents failures for successful runs.

Two correct options: spawn a child `powershell.exe` and read the process
exit code (what `compare-drivers.ps1` does), or let the exception
propagate under `$ErrorActionPreference = 'Stop'` and drop the check.

### Result of the run

10 bun test files + hygiene. Three files failed:

- `serialport-pkg.bun.test.ts` (2/4) — **expected**, tracked in ISSUES.md
  as the Bun × serialport regression.
- `throughput.test.ts` (1/5) — asserts absolute MB/s; the VM sits on the
  threshold. `compare-drivers.ps1` already documents this as why it
  takes best-of-N.
- `enumeration.test.ts` (2/5) — **not yet triaged.** Genuinely unknown
  whether this is VM-specific or real.

The node suite skipped entirely: **no Node.js in the guest image**, so
`serialport-pkg.node.test.mjs` never runs there. The host covers it; the
VM currently does not.

### The leak sweep works, and its "freed" line does not

`sweepLeakedDevnodes()` fired in the guest and removed **66/66** phantom
devnodes. Verified afterwards from inside the guest: 0 `GCOM\COMPORT`
devnodes, 0 ComDB claims, 0 `PortName` owners — exactly the desired end
state.

The summary printed `COM numbers freed: (none)` alongside those 66
removals.

**Correction to an earlier reading of this.** That was first written up
here as "cannot both be true". It can. `freed` is computed as
`claims_before - claims_after`, so it is `(none)` whenever ComDB was
*already empty at scan time* — and a guest can hold 66 GhostCOM devnodes
with an empty ComDB, because the driver writes `PortName` itself via the
QUERY_ID hook and msports then uses that value instead of allocating one
(see the 2026-04 entry, "the Ports class installer... if already set, it
uses that value instead of allocating from ComDB").

So the likely reading is that `(none)` was **correct for that guest**,
and the host/guest difference is that the host's ComDB was seeded by
real serial hardware while a fresh guest has none.

Still unconfirmed: nobody has looked at whether the guest's ComDB
registry value even exists. Check that before treating either the number
or the theory as settled. The end state — 0 devnodes, 0 claims — is
measured and is not in question.

---

## 2026-08-03 — `$ErrorActionPreference='Stop'` turns a native command's stderr into a fatal error

The single highest-value gotcha found while automating the VM path. It
produced three different, entirely misleading failures before the shape
was clear.

### The rule

Under `$ErrorActionPreference = 'Stop'`, **anything a native command
writes to stderr becomes a terminating error whose message is that
stderr text** — even when the command exits 0.

Proved in the guest with a command that cannot fail:

```powershell
$ErrorActionPreference = 'Stop'
& cmd.exe /c "echo progress-to-stderr 1>&2 & exit 0" *> $log
#  -> THREW: progress-to-stderr

$ErrorActionPreference = 'Continue'
& cmd.exe /c "echo progress-to-stderr 1>&2 & exit 0" *> $log
#  -> no throw (rc=0)
```

Note the exit code is **0** in both cases. Nothing failed. The write
itself is the error.

### Why it is so hard to recognise

The exception message is the tool's own stderr, so it never looks like a
PowerShell problem. Observed messages, all from healthy commands:

| Command | Exception message | Looks like |
|---|---|---|
| bun's `install.ps1` (curl inside) | `#=#=#` | a broken download / no network |
| `bun install` | `Saved lockfile` | nonsense |
| `bun test` | a failing assertion | an infrastructure fault, not a test result |

The bun one cost two full runs, because "FAILED: #=#=#" reads exactly
like a dead network. It was not: DNS resolved and `https://bun.sh` returned
**200** throughout.

### What does NOT fix it

- `2>$null` — redirects a *process's* stderr; cannot suppress a
  PowerShell `CommandNotFoundException` or a `NativeCommandError`.
- `2>&1 | Out-Null` — the records still surface as errors on the way in.
- `*> $log` — **the error is raised on the write, before redirection
  matters.** This was tried and shipped as a "fix" that fixed nothing;
  the next run failed identically.

### What does

Relax the preference across the native call and judge the command by its
**exit code or its artifact**:

```powershell
$prev = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try   { & native.exe args *> $log; $rc = $LASTEXITCODE }
finally { $ErrorActionPreference = $prev }
```

`compare-drivers.ps1`'s `Invoke-Native` already carried the right
principle — *judge native commands by exit code, not stderr* — it just
had not been applied anywhere else.

### Remote scriptblocks inherit the client's preference

This is what spread it. `Invoke-Command -Session` scriptblocks inherit
the **caller's** `$ErrorActionPreference`, so every one of these scripts
propagated `Stop` into the guest. Five sites needed hardening:
`provision-test-vm.ps1` (bun install, addon probe),
`run-tests-in-vm.ps1` (the suite itself — a test suite writes to stderr
constantly, so it would have died on its first diagnostic),
`compare-drivers.ps1` (`bun test`), `smoke-test-vm.ps1` (the Go CLI
checks), `deploy-to-vm.ps1` (guest installer + `sc.exe query`, which
writes to stderr precisely when the service is absent — the case the
check exists to report).

### A related trap in the same family

`& node --version 2>$null` to test whether node exists raises
`CommandNotFoundException` under `Stop` — so the probe throws on exactly
the machines where the answer is "no". Use `Get-Command node
-ErrorAction SilentlyContinue` instead.

### Do not

- Do not use a bare native invocation to test for a command's presence.
- Do not add a stream redirect and assume a stderr-related failure is
  fixed. Verify by running the thing, not by reading the diff.

---

## 2026-08-03 — enumeration fails 2/5 in a fresh VM: ghostcom-port.inf was never staged

**The real cause, after one wrong diagnosis.**

`enumeration.test.ts` passed 5/5 on this workstation and failed 2/5 in a
fresh VM, same commit. The two failures were exactly the assertions that
need the Ports class installer to have run:

| Assertion | Fresh VM |
|---|---|
| SERIALCOMM contains our port | pass |
| `GetPortNames()` includes it | pass |
| `SerialPort.Open()` succeeds | pass |
| `Get-PnpDevice -Class Ports` lists it | **fail** |
| `Win32_PnPEntity` lists it | **fail** |

### The wrong diagnosis, and what disproved it

First read was "the class installer is slower in a guest than the test's
fixed 500 ms settle". Plausible, and wrong. Replacing the sleep with a
20-second poll changed nothing — the two tests then took **23.3 s and
25.2 s**, i.e. they polled the entire budget and gave up. The port does
not enumerate late in a VM. It never enumerates at all.

Measuring also killed a supporting guess: those WMI queries are cheap in
the guest (271 ms for a full `Win32_PnPEntity` scan, 36 ms filtered), so
polling was never a cost problem either.

### The actual cause

`ghostcom.inf` installs the bus (`Root\GhostCOM`). The COM-port children
it enumerates are matched by a **separate** package, `ghostcom-port.inf`
— and `scripts/install-driver.ps1` only ever installed the first one.

In the guest:

```
GhostcomInfInStore     : True
GhostcomPortInfInStore : False
child devnode          : GCOM\COMPORT\1&79F5D87&0&1  class=  status=Error  name=
```

No INF matches the child's hardware ID, so it has no class, no
FriendlyName, and `Status=Error`. Everything the *driver* writes itself
still works — SERIALCOMM, the symlink, opening `COM<N>` — which is
precisely why three assertions passed and the class-installer-dependent
two did not.

This machine passed 5/5 only because `ghostcom-port.inf` had been staged
here at some point (`oem56.inf`) and never removed. A long-lived
workstation was hiding a bug that any clean machine reproduces
immediately — including, eventually, any user's.

### Proof of the fix

Staging it by hand in the guest:

```
pnputil /add-driver C:\GhostCOM\ghostcom-port.inf /install
  -> Driver package added successfully.  Published Name: oem1.inf
  -> Driver package installed on device: GCOM\COMPort\1&79f5d87&0&1
```

immediately turned the same devnode into:

```
Class: Ports   Status: OK   FriendlyName: GhostCOM Virtual Serial Port (COM1)
```

and both failing queries started returning it.

`install-driver.ps1` now stages `ghostcom-port.inf` alongside
`ghostcom.inf`, and warns loudly if it is missing.

### On the polling change

The poll in `enumeration.test.ts` was justified by the wrong hypothesis,
but it is kept: it returns immediately when the condition holds (no cost
on the happy path) and, when it does not, it proves absence over 20
seconds instead of asserting it at one arbitrary instant. That is what
turned "maybe we looked too early" into "it never enumerates", which is
what found the real bug.

### Do not

- Do not trust "passes on my machine" for anything PnP. A workstation
  accumulates staged INFs, and the driver store is not part of the repo.
- Do not conclude "timing" from a test that fails early. Make it wait
  and watch what it does with the time.

---

## 2026-08-04 — Incident: a test-report script destroyed data outside the repo

The worst bug this project has produced, and it was in tooling, not the
driver.

### What happened

`scripts/generate-allure-report.ts` invoked

```ts
spawnSync("allure", ["generate", RESULTS_DIR, "-o", REPORT_DIR, "--clean"],
          { shell: true })
```

`shell: true` does not pass arguments as a vector. It joins them into
one string for `cmd.exe`, which re-parses it, so an argument containing
a space becomes two arguments. This repository's own path contains a
space, so `-o <repo>\allure-report` arrived truncated at the space.

`allure generate --clean` **deletes its output directory before
writing**. So every test-suite run targeted, and wiped, a directory
outside the repository — one that held real work. This ran from
2026-04-16 (`324dc24`) to 2026-08-02 (`9d1afa1`).

### Why it survived nearly four months

- **Every symptom was silent.** No error, no non-zero exit. The suite
  reported success while writing its JUnit XML nowhere.
- **CI cannot reproduce it.** GitHub runners check out to `D:\a\...`,
  which has no spaces. The bug only exists on a machine whose path has
  one. Review and CI would pass a regression exactly as they passed the
  original.
- **The evidence self-erases.** By the time anyone inspects the
  wrongly-targeted directory, `--clean` has already replaced its
  contents with a fresh report. Inspecting it proves only what is there
  *now*, never what was there before. An inspection on 2026-08-02
  concluded "purely generated output" and that conclusion, while true
  of the moment, said nothing about what had been destroyed.

### Fixes (196b6e1)

- `scripts/lib/spawn.ts` — `run()` resolves the executable and spawns
  with `shell: false`, so arguments reach the child as a vector and
  spaces are not special. Quoting is a convention; this is structural.
- `assertInside()` before any destructive path use. Note it would NOT
  have caught this bug — the path was computed correctly and corrupted
  downstream in `cmd.exe`. It covers a different failure.
- `scripts/check-spawn-safety.ts` — bans `shell: true` outside the
  helper, wired into `bun run check` and CI. A static check works even
  where the runtime bug cannot reproduce.

### Do not

- Do not use `shell: true`. Use `run()` from `scripts/lib/spawn.ts`.
- Do not "fix" this class by hand-quoting an interpolated path. That is
  what `9d1afa1` did; it is correct only until the next edit.
- Do not treat "I inspected the directory and it only held generated
  files" as evidence that nothing was lost, when the tool involved
  cleans its target first. It is evidence about the aftermath only.
- Do not delete anything outside the repository to tidy up. Report it
  and let the owner decide.

---

## 2026-08-04 — Layered VM images: base -> deps -> repo -> ephemeral

Hyper-V differencing disks used as container layers. Working end to end.

```
base   ghostcom-base-10.0.26100.1742.1742.vhdx  10.22 GB  RO
deps   layer-deps-507a2b970994.vhdx              4.35 GB  RO   bun + Node + VC++, no project code
repo   layer-repo-f51a3519c812.vhdx              1.25 GB  RO   repo + node_modules
run    run-<pid>.vhdx                            ephemeral, deleted after the run
```

`.\scripts\build-vm-layer.ps1 -Layer all` builds and seals the cached
layers; `.\scripts\run-tests-in-vm.ps1 -Ephemeral` stacks a throwaway
disk on `repo`, overlays the current checkout, runs, extracts
`allure-results/`, then destroys the disk.

### Things that bit, worth not re-discovering

**`New-VHD` refuses `.avhdx`.** Hyper-V names its own checkpoint disks
`.avhdx`, so it looks like the natural extension for a scratch layer. It
is not creatable: *"The file extension ... is invalid. Virtual hard disk
for this operation must have a .vhd or .vhdx extension."* Use `.vhdx`.

**A layer builder must wait for the readiness marker, not for
PowerShell Direct.** Booting the base image fresh, PowerShell Direct
starts answering *minutes* before the guest is usable — it responds
while OOBE is still running FirstLogonCommands under a temporary
account. Work started in that window dies when the real logon takes
over; observed as the Node MSI failing with **"The Hyper-V socket target
process has ended."** Wait for `C:\ghostcom-image-ready.txt`.
`new-test-vm.ps1` already knew this; the builder had to learn it again.

**Seal every parent read-only.** A write to a parent silently
invalidates every descendant, and nothing reports it until a child fails
to boot. `New-DiffDisk` refuses to stack on a writable parent, and
`Set-LayerUnsealed` refuses while descendants exist.

**"Exists" is not "usable".** The first deps build died half-way and
left a 4 GB VHDX behind. A layer counts as usable only if its sidecar
manifest says `sealed`, so the corpse was correctly ignored rather than
reused as a toolchain image.

**Shut the builder guest down cleanly before sealing.** A `TurnOff` can
leave the filesystem mid-write, and every child inherits that.

**Overlay, do not wipe.** The ephemeral layer lands the current checkout
on a repo layer that already contains `node_modules`. The old copy step
began with `Remove-Item -Recurse`, which would delete the single most
expensive cached artifact. `-Overlay` keeps the tree and lets
`Expand-Archive` overwrite file by file, then skips `bun install`
(the lockfile cannot have changed — a lockfile change produces a
different layer key).

**Delete the ephemeral layer only after the results are off the guest.**
Teardown before extraction throws away the only thing the run produced.

### Cache keys

`deps` keys on the toolchain spec; `repo` keys on `bun.lock` +
`package.json`. Source changes deliberately do **not** invalidate the
repo layer — they belong to the ephemeral layer — or every commit would
trigger a multi-minute rebuild.

### Result of the first ephemeral run

| file | tests | failures |
|---|---|---|
| compat | 5 | 0 |
| e2e | 8 | 0 |
| enumeration | 5 | **0** |
| error-injection | 11 | 0 |
| large-write | 2 | 0 |
| port-scaling | 6 | 0 |
| port-selection | 3 | 0 |
| robustness | 5 | 0 |
| serialport-pkg.bun | 4 | 2 (expected, ISSUES.md) |
| **serialport-pkg.node** | **4** | **0** |
| suite-hygiene | 1 | 0 |
| throughput | 5 | 1 (VM on the MB/s threshold) |

`serialport-pkg.node` passing 4/4 while `serialport-pkg.bun` fails 2/4
on the same machine, same driver, is the point of having Node in the
guest: it isolates the failure to Bun's event loop rather than the
driver, exactly as ISSUES.md claims.

Afterwards: ephemeral disk gone, all three parents still read-only, host
ComDB unchanged at 3,4,5,8 with zero GhostCOM devnodes.

---

## 2026-08-04 — The intermittent test hang: a one-shot CancelIoEx that can cancel nothing

Root cause of "a test file wedges at 0% CPU and never exits", filed in
`b6c9807` and open since. **Fixed.**

### What it actually was

Every worker thread in the addon has this shape:

```rust
loop {
    if shutdown.load(Acquire) { break; }   // (A)
    Backend::read_blocking(...)            // (B)
}
```

and teardown was:

```rust
shutdown.store(true, Release);
Backend::cancel_pending_io(handle);        // one shot
thread.join();                             // forever
```

`CancelIoEx` cancels only I/O that is **already pending**. If the worker
evaluates (A) as false and is then preempted, the cancel lands with
nothing pending, does nothing, and the worker resumes and issues (B) —
which pends with nobody left to cancel it. At teardown the peer never
writes again, so the wait is infinite and `join()` blocks **the JS
thread**. The event loop is gone at that point: no test timeout, no
reporter flush, no process exit. 0% CPU, unkillable by `Stop-Process`
because the thread is in a kernel wait.

The same one-shot pattern existed in all three workers: the stream
reader, the stream writer, and the signal watcher. `ISSUES.md`'s
"Signal watcher thread hangs on shutdown" fixed the *always* case for
that one by adding the cancel; it did not close the race.

### How it was found

Everything cheap was wrong first, so the order matters:

1. **Reproduced** rather than reasoned: looping `compat.test.ts` in a
   VM hung on iteration 7 of 12.
2. The captured output was **only the bun banner**, which read as "hangs
   before any test". That was wrong — bun buffers stdout when
   redirected, so a killed process loses everything unflushed. The
   `GcomPorts` field showing a live COM1 was the clue that setup *had*
   run.
3. `\.\GCOMControl`, `\.\COM1` and `\.\GCOM1` all opened fine from a
   fresh process in 1-200ms, which **ruled out a wedged driver**.
4. 200 iterations of the addon lifecycle (create/open/stream/signals/
   teardown) with no COM handle: **no hang**. Not the addon alone.
5. Each test run individually, 6× each: **no hang**. Needs the sequence.
6. Instrumenting the hook boundaries with `appendFileSync` (guaranteed
   flush, unlike console output) caught it:

   ```
   TEST ENTER: PurgeComm RXABORT: cancels a pending overlapped read
   afterEach ENTER          <-- never exits
   ```

7. Adding *more* tracing inside `afterEach` made it disappear over 15
   runs. A bug that vanishes when you add microdelays to the teardown
   path is a narrow race in that path, which pointed straight at the
   cancel/join window.

### The fix

> **Superseded 2026-12-14.** The same race was found independently on
> the blackhole CI VMs and fixed in ghostcom#4 (`3fd7f7d`) with a
> level-triggered stop event that each worker waits on alongside its
> I/O, so there is no window to retry around. Merging origin into the
> monorepo replaced `cancel_and_join` with that design, as
> `PortBackend::StopSignal` (`request_stop` / `is_stop_requested`; the
> blocking calls take the signal). `cancel_pending_io` is gone.

`platform::cancel_and_join()` — re-issue the cancel until the thread is
observed finished, rather than once. Sufficient because the worker
re-checks the flag before every operation, so once the flag is set it
can issue **at most one more** I/O; retrying is guaranteed to catch it
whenever it lands. Bounded at 10s purely as a diagnostic: exceeding it
means the I/O was never cancellable, which is a different bug, and we
fall through to `join()` so that stays visible.

Applied to all three workers.

### Verified

25 consecutive runs of `compat.test.ts` clean, against a prior rate of
roughly 1 hang in 7. At that rate 25 clean runs is ~2% likely by chance.

### Do not

- Do not conclude "hangs before any test" from redirected bun output. It
  buffers; a killed process loses the tail. Log to a file with
  `appendFileSync` if the process may not survive.
- Do not treat a single `CancelIoEx` as sufficient to stop a worker that
  loops. It closes the "already pending" case only.
- Do not add a forced `process.exit(0)` to make a hang go away. It hides
  exactly this, and it hard-codes success — see the 2026-08-02 entry.


## 2026-12-14 — Monorepo on blackhole CI: first full-suite run in a throwaway VM

Merged origin/master (#1 CI, #4 blackhole driver tests, #3 napi 3) into
the monorepo and pointed CI's `driver-tests` job at the full suite. No
driver change was involved; no reboot of anything.

### Result (run 49401966097, commit `21c0577`)

Driver installed and loaded in a fresh blackhole VM (test-signing on,
reset per job). Through `scripts/run-tests.ts`:

- Pass: e2e 8/8, compat 5/5, enumeration 5/5, robustness 5/5,
  port-selection 3/3, error-injection 11/11, large-write 2/2,
  throughput 5/5, port-scaling 6/6, serialport-pkg.node 4/4, hygiene 1/1.
- Fail: serialport-pkg.bun 2/4, the tracker for Bun's
  uv_async_send-from-CreateThread bug (ISSUES.md). Expected.

error-injection (9 failing) and throughput (5 failing) in the
`plans/driver-test-vm.md` baseline now pass. That baseline predates the
error-injection fixes and ran in a slower nested VM, so this is not a
like-for-like comparison.

The post-run sweep found 56 phantom devnodes in the VM (port-scaling's
creates): the known devnode leak (ISSUES.md, Driver Lifecycle). Harmless
here, since the VM is discarded.

### CI fixes needed on the way (local build.yml had never run on GitHub)

- napi CLI v3 emits `addon/ghostcom.node`, not `ghostcom.win32-x64-msvc.node`.
- `windows-latest` is `windows-2025-vs2026` (VS 18). The ARM64 checks
  globbed `Visual Studio\2022`; VS 18 has the v143 toolset the vcxproj pins
  only for x64. Added `Microsoft.VisualStudio.Component.VC.14.44.17.14.ARM64`.
- `BufferOverflowK.lib` has no ARM64 build in WDK 10.0.26100 (LNK1181).
  Switched to `BufferOverflowFastFailK.lib`, the WDK's own Win8+ default.
- ARM64 still doesn't link (Interlocked intrinsics, ARM64 /GS cookies);
  ISSUES.md. `driver-tests` runs on `!cancelled()` so it isn't hidden.

### Do not

- Do not read a `continue-on-error` step's green check as a pass: the
  step's *outcome* is what failed. The job summary table has the per-file
  counts.


## 2026-12-14 — ARM64 driver links: arm64rt.lib was missing

No driver code change and nothing loaded or rebooted; this is a
build-settings fix, verified by CI only (this machine has no v143 ARM64
tools).

### Symptom

CI's `Driver (ARM64)` compiled but failed at link (run 49404594185):
`LNK2001: unresolved external symbol _InterlockedCompareExchange`,
`_InterlockedDecrement`, `_InterlockedExchange`, `_InterlockedIncrement`,
`__security_push_cookie`, `__security_pop_cookie`, then `LNK1120: 6
unresolved externals`.

### Root cause

`ghostcom.vcxproj` is a hand-written v143 project, not the WDK's
`WindowsKernelModeDriver10.0` toolset, so it gets none of the WDK's
per-architecture defaults. The WDK's
`build\10.0.26100.0\WindowsDriver.arm64.props` adds `arm64rt.lib` to the
link of every kernel-mode ARM64 driver (`IsKernelModeToolset`). That lib
is MSVC's ARM64 kernel runtime (`VC\Tools\MSVC\<ver>\lib\arm64`, on the
toolset's default LibraryPath) and is where ARM64 codegen's out-of-line
`_Interlocked*` helpers and the ARM64 /GS cookie helpers live. x64 has no
equivalent lib, which is why x64 always linked.

### Fix

The ARM64 `ItemDefinitionGroup` in `ghostcom.vcxproj` now adds
`arm64rt.lib`, as the WDK would. x64 settings are unchanged.

### Verified (run 49412486910, commit `dfc3c36`, PR #7)

`Driver (ARM64)` links (`ghostcom.sys` produced); all 12 checks green.
x64 driver tests on blackhole still pass every file (e2e, compat,
enumeration, robustness, port-selection, error-injection, large-write,
throughput, port-scaling, serialport-pkg, hygiene). The ARM64 binary
has not been loaded on ARM64 hardware.

### Do not

- Do not chase these symbols with `#pragma intrinsic`, `/Oi` or header
  defines: they are link-time helpers, not missing declarations.
- When something links on x64 but not ARM64, diff against the WDK's
  `WindowsDriver.<arch>.props` first; this project gets none of it for free.


## 2026-12-14 — Five driver bugs: devnode leak, crash leak, lost signals, read timeouts, control ACL

Branch `fix/driver-bugs`, plan `plans/driver-bugs.md`. Nothing was
installed, loaded or rebooted on the dev host: the driver was only
compiled there (`scripts/build-driver.ps1 -NoSign`), and every test ran
in the blackhole CI VM. One commit per bug, each with a regression test
in `node/tests/`.

### What changed

- **Read timeouts** (`comport.c`): COM reads now follow serial.sys. The
  head of `ComReadQueue` becomes a driver-owned "current read" that
  accumulates bytes; one WDF timer per port enforces the total and
  interval deadlines. MAXDWORD/0/0 returns at once, MAXDWORD/MAXDWORD/c
  returns on the first byte or after c ms, anything else uses
  mult×N+const and the interval. A timeout completes `STATUS_TIMEOUT`
  (a success code) with the bytes so far. MAXDWORD×3 is rejected with
  `STATUS_INVALID_PARAMETER`, as serial.sys does. All-zero keeps the old
  "complete on any data" (ISSUES.md, Known Limitations).
- **Lost signal changes** (`portpair.c`, `companion.c`): the changed mask
  is latched under `SignalLock` and cleared only when a wait delivers it;
  a wait that finds it nonzero completes at once.
- **Control ACL** (`control.c`): `D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;WD)`.
  The IOCTL access bits already split create/destroy (write) from
  list/version (read); the addon now opens read-only for queries.
- **Crash leak** (`control.c`, protocol 1.1): companion close already
  destroyed the pair; the hole was a port never attached.
  `GCOM_CREATE_FLAG_OWNED_BY_HANDLE` makes the creating control handle the
  owner until a companion opens; the control device's `EvtFileCleanup`
  destroys ports it still owns. 1.0 requests (4 bytes) are still accepted.
- **Devnode leak** (Node addon): there is no supported kernel API to
  uninstall a devnode, and only the Ports class installer's `DIF_REMOVE`
  releases the ComDB claim. `destroyPort` now waits for the child to go
  non-present and calls `DiUninstallDevice`. `CM_Uninstall_DevNode` was
  rejected: it skips the class installer, so the claim survives.

### Result

PR #8, head `f7a4091`, CI run 49425639045: all 12 checks green. In the
blackhole VM every suite file passed, the five new ones included
(read-timeouts 9/9, signal-latch 1/1, control-acl 3/3, process-exit 3/3,
devnode-cleanup 1/1), port-scaling 6/6 within budget (64-port test
8.8 s), and the Rust, Python and Go binding tests passed. The post-run
sweep found **nothing leaked**; the run before this fix left 56
phantom devnodes.

Before-fix proof, run 49428906096: master's driver and addon with only
the new tests added (temporary branch, since deleted). Every new file
failed: read-timeouts 5/9 (MAXDWORD/MAXDWORD/c, total constant, total
multiplier, interval, MAXDWORD×3), signal-latch 1/1, control-acl 1/3
(non-admin write open), process-exit 1/3 (never-attached port),
devnode-cleanup 1/1. Its sweep removed 66 phantom devnodes. The cases
that passed before were already correct; MAXDWORD/0/0 among them, which
confirms the old "requires driver rebuild" entry was already in effect.

### Do not

- Do not "fix" the devnode leak in the driver by deleting `Enum` keys or
  editing ComDB: both belong to PnP and msports.
- Do not make owned-by-handle the default create: every binding opens the
  control device per call, so the port would die before its companion
  opens, and `ghostcom create` relies on ports outliving the command.


## 2026-12-15 — Rust, Python and Go: devnode cleanup and owned creates

Branch `fix/bindings-parity`, plan `plans/bindings-parity.md`, PR #10
(squash `d6ed7c4`). No driver change, nothing installed or loaded on the
dev host; every driver test ran in the blackhole CI VM.

### What changed

The three pure bindings now match the Node addon (PR #8):

- `destroy_port` / `DestroyPort` uninstalls the port's devnode after the
  destroy IOCTL, as `node/addon/src/platform/windows/devnode.rs` does:
  wait for the child to go non-present, `CMP_WaitNoPendingInstallEvents`,
  `DiUninstallDevice`. Rust via the `windows` crate, Python via ctypes,
  Go via `syscall.NewLazyDLL` with absolute System32 paths (newdev.dll is
  not a KnownDLL). A failure there is its own error type
  (`Error::DeviceRecord`, `DeviceRecordError`, `*DeviceRecordError`).
- `create_port` / `CreatePort` creates with
  `GCOM_CREATE_FLAG_OWNED_BY_HANDLE` on a process-lifetime control handle
  (a static / module global / package var, opened on first use, never
  closed). New `create_persistent_port` / `CreatePersistentPort` (flags 0)
  is what `ghostcom create` uses, so its port still outlives the command.
  This is not the per-call owned create the entry above warns against.

### Result

Tests in each binding: devnode cleanup, plus three process-exit cases
(child killed before / after opening the companion, port stays while its
process lives). The child is the test binary itself (Rust, Go) or
`python -c`, killed with TerminateProcess.

- Before-fix proof, run 49681920879 (tests only, temporary branch, since
  deleted): in all three bindings exactly the devnode-cleanup ("devnode
  survived destroy") and the unattached-killed-creator ("outlived its
  killed creator") cases failed; the other two passed, as in Node's
  before-fix run.
- PR runs 49681933272 (`37a6a89`) and 49690367825 (`8b6217e`, after
  merging master's `windows` 0.101 and Actions bumps): all 12 checks
  green, every new case passing in all three bindings, post-run sweep
  "nothing leaked".
- Master after the merge, run 49694299853 (`d6ed7c4`): success, binding
  tests all passing, sweep "nothing leaked".
- `windows` 0.62 -> 0.101 needed no code change in the ported devnode code.

### Do not

- Do not match a test child's report with a line *prefix* in Rust: libtest
  prints `test <name> ... ` without a newline before the test body runs,
  so the marker lands mid-line (run 49679171633: "child never reported
  its port: Timeout").
- Do not park a Go test child with `select {}`: with every goroutine
  blocked the runtime aborts ("fatal error: all goroutines are asleep -
  deadlock!") and the child exits instead of waiting to be killed.


## 2026-12-15 — Companion ACL, and Python open() EACCES on COM ports

Branch `fix/companion-acl`, PR #9, plan `plans/hardening-followups.md`
(step 2). Nothing was installed, loaded or rebooted on the dev host: the
driver was only compiled there (`scripts/build-driver.ps1 -NoSign`), and
every test ran in the blackhole CI VM.

### What changed

- **Companion ACL** (`companion.c`): `\\.\GCOM<N>` was
  `SDDL_DEVOBJ_SYS_ALL_ADM_RWX_WORLD_RW_RES_R`; it is now
  `D:P(A;;GA;;;SY)(A;;GA;;;BA)`, no access for anyone else. The COM side
  keeps its world-RW ACL. `node/tests/companion-acl.test.ts` opens the
  companion as a simulated non-admin (restricted token, shared with
  control-acl via `node/tests/non-admin.ts`) with RW, read, zero access
  and a sub-path, and checks the port is still there and unattached.
- **Python `open()` EACCES** (`comport.c`): root cause was the device
  type, not access or share mode. WDF defaults a device to
  `FILE_DEVICE_UNKNOWN`; `GetFileType()` maps that to `FILE_TYPE_UNKNOWN`
  (it queries FileFsDeviceInformation, which the I/O manager answers from
  the device object without an IRP). The UCRT's `_wopen()` calls
  `GetFileType()` right after `CreateFileW` and turns `FILE_TYPE_UNKNOWN`
  with no error into `EACCES` (`ucrt/lowio/open.cpp`, "This function is
  not designed to handle unknown types of files"). Rust's `OpenOptions`
  never calls `GetFileType()`, so it worked. COM devices are now
  `FILE_DEVICE_SERIAL_PORT`, as serial.sys's are → `FILE_TYPE_CHAR`.
  `python/tests/test_driver.py` opens COM with plain
  `open(r"\\.\COM<N>", "r+b", buffering=0)` and asserts `S_ISCHR`.

### Result

PR #9, head `2b91e97`, CI run 49678208366: all 12 checks green. In the
blackhole VM every suite file passed, companion-acl 3/3 and control-acl
3/3 included; Python 7/7 with plain `open()`; Rust and Go passed; the
sweep found nothing leaked.

Before-fix proof, run 49678167847: master's driver with only the new
tests (temporary branch `verify/companion-acl-before`, since deleted).
companion-acl failed 1/3 (the non-admin RW open of `\\.\GCOM<N>`
succeeded: expected 5, got 0); Python failed 4/7, every test that opens
the COM side, with `PermissionError: [Errno 13] Permission denied:
'\\\\.\\COM1'`. The COM-side and elevated-companion cases passed before,
as they should.

### Do not

- Do not look for an access-mask or share-mode cause when only CRT-based
  opens (`_wopen`, `open()`, `_open_osfhandle`) fail on a device: check
  `GetFileType()` first.

## 2026-12-20 — COM write order, purge, flush, lost comm events; build and install scripts

Every open ISSUES.md entry this repo can fix, plus GitHub #11, plus three
driver bugs found while reading the code for it. The driver was compiled
and signed on the dev host but only loaded in the blackhole CI VM. No
reboot involved.

### What changed

- **Write order** (`portpair.c`, `comport.c`, `companion.c`): a write that
  did not fit in the ring was put back with `WdfRequestForwardToIoQueue`,
  which appends to the TAIL, and new writes went straight to the ring. Both
  let one overlapped write land inside another. Now every write goes
  through its side's queue, and the unfinished one returns to the HEAD with
  `WdfRequestRequeue`.
- **Purge** (`IOCTL_SERIAL_PURGE`): `PURGE_*CLEAR` emptied the ring without
  resuming the writes pended on it. A read of an empty ring only waits, so
  nothing else would. The purge resumes them. `PURGE_*ABORT` now cancels
  queued requests one by one instead of `WdfIoQueuePurge`, which stops the
  queue and could refuse a request issued right after.
- **`FlushFileBuffers`** (#11): KMDF has no queue callback for
  `IRP_MJ_FLUSH_BUFFERS`, and `WdfDeviceWdmDispatchIrpToIoQueue` refuses it
  ("Only Read/Write/Control/Internal-Control IRPs can be forwarded"). A
  preprocess callback hands KMDF the IRP as an internal device control,
  which waits in `ComWriteQueue` behind the earlier writes.
- **Comm events**: events with no `WaitCommEvent` pending were dropped. They
  are kept in `EventHistory` until a wait reports them.
- **`DO_EXCLUSIVE` workaround** removed. KMDF defaults `Exclusive` to FALSE
  and passes it to `IoCreateDevice`, so it never did anything.
- **`Cert:` drive**: pwsh 7's `PSModulePath`, inherited through Bun, made
  Windows PowerShell 5.1 find 7's `Microsoft.PowerShell.Security`.
  `scripts/build.ts` removes the variable.
- **`DriverVer`** is stamped at build time with the UTC date and time of day.
- **Duplicate `Root\GhostCOM` nodes**: the scripts looked the device up by
  friendly name, which a node has only once a driver is installed on it.
  They now use the hardware ID (`scripts/root-device.ps1`).

### Result

PR #12, head `c31a9e3`, squashed as `73c7192`. Runs 50712386958 and
50712418480: all 12 checks green, com-semantics 10/10, every other suite
file, Rust, Go and Python passed, and the sweep found nothing leaked.
Master after the merge: run 50714851840.

Before-fix proof, run 50711807925: master's driver with only the new test
file (temporary branch, since deleted). com-semantics failed 9/10, each for
its own bug: scrambled bytes both ways, writes still pending 5 s after a
purge, `FlushFileBuffers` returning FALSE, waits that never completed.
`fs.openSync` passed, so `FILE_DEVICE_SERIAL_PORT` (PR #9) had fixed it.

`bun run build:driver` from pwsh 7 on the dev host: signed, stamped and
catalogued, `Get-AuthenticodeSignature` Valid.

Not covered by a test: a rebuild replacing an installed driver through the
new `DriverVer`, and the clean-up after a failed device install.

### Do not

- Do not write to a ring from a write handler. Queue the write and let
  `GcomDrainWritesToRing` move it, or it can overtake a pended one.
- Do not use `WdfRequestForwardToIoQueue` to put a request back: that is
  the tail. `WdfRequestRequeue` is the head.
