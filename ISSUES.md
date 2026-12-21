# Known Bugs

## Data Path

- [x] **Bidirectional data transfer hangs — root cause identified and fixed**: The
  `onData` ThreadsafeFunction used `ErrorStrategy::CalleeHandled`, which caused the
  JS callback to receive `(null, Buffer)` instead of `(Buffer)`. The TypeScript
  `VirtualPortStream` constructor called `this.push(null)` with the null first
  argument, immediately closing the readable stream and permanently stopping all
  data flow. Fixed: changed to `ErrorStrategy::Fatal` so the callback receives the
  Buffer directly.

  Secondary fix: `onSignalChange` had the same null-argument bug. Fixed.

  Secondary fix: write errors were silently swallowed (passed as the second
  `Ok(Some(errStr))` argument instead of `Err(napiErr)`). Fixed.

  Secondary fix: read errors were only printed to stderr; now delivered to the
  registered JS error callback. Fixed.

- [x] **`companion → COM` data path requires driver rebuild (ReadIntervalTimeout
  fix)**: `serialport` (and .NET `SerialPort`) use a two-phase read strategy:
  first a 1-byte `ReadFileEx` (APC-based), then a `ReadFile` with
  `ReadIntervalTimeout = MAXDWORD` to drain any remaining bytes. Our driver pends
  the MAXDWORD read when the ring is empty instead of completing it with 0 bytes
  immediately. This leaves the library's worker thread stuck in
  `WaitForSingleObject(INFINITE)` until more data arrives.
  
  **Fix** (already applied to `driver/windows/src/comport.c`): in `GcomComEvtRead`, when
  `ReadIntervalTimeout == MAXDWORD` and both total-timeout fields are 0, complete
  the request immediately with 0 bytes.
  
  **Fixed** for every COMMTIMEOUTS combination, not just this one: COM-side
  reads now follow serial.sys (interval, total multiplier and constant,
  MAXDWORD/MAXDWORD/constant, MAXDWORD/0/0; a timeout completes with
  `STATUS_TIMEOUT` and the bytes so far). Covered by
  `node/tests/read-timeouts.test.ts`.

- [ ] **`serialport` + Bun: `uv_async_send` from native threads doesn't wake Bun's
  event loop**: The driver itself is correct (verified by testing with Python,
  PowerShell, and Bun FFI). The problem is specific to using `node-serialport` with
  Bun:

  1. `serialport` creates a native Windows thread with `CreateThread`.
  2. That thread issues `ReadFileEx` (APC-based) and enters `SleepEx(INFINITE, TRUE)`.
  3. The driver correctly completes the IRP and queues the APC for the ReadThread.
  4. `SleepEx` returns `WAIT_IO_COMPLETION` (192) — the APC IS delivered.
  5. The `ReadIOCompletion` C++ APC callback fires.
  6. It calls `uv_async_send` to notify the Bun event loop.
  7. **Bun never processes the notification** — the `data` event never fires.

  The root cause is that `uv_async_send` called from a raw `CreateThread` native
  thread does not wake Bun's event loop, even though it works fine in Node.js.
  Bun's libuv compatibility layer does not appear to handle `uv_async_send` from
  non-Bun-managed threads. This is a Bun bug; the driver is not at fault.

  **Minimal repro**: a native addon that calls `uv_async_send` from a `CreateThread`
  thread. In Node.js the callback fires; in Bun it does not.

  **Workaround for tests**: use Bun FFI (`bun:ffi`) with `ReadFile` + overlapped
  event (not `ReadFileEx` + APC). This works correctly because the completion event
  is signalled by the kernel (not via `uv_async_send`).

  **What does work in Bun**: `napi_call_threadsafe_function` / NAPI TsfN (used by
  our Rust addon) — these take a different code path in Bun and work from any thread.

## Driver Lifecycle

- [x] **GCOM number doesn't match COM number**: Creating COM10 used to result in
  GCOM0 (auto-incremented companion index). Fixed: `portpair.c` now uses
  `portNumber` as the companion index, so COM10 ↔ GCOM10.

- [x] **Stale symlink after crash**: If the driver process is killed without a clean
  `destroyPort()`, the `\DosDevices\COM<N>` symlink persists in the kernel object
  namespace even though the underlying device is gone. Subsequent `createPort(N)`
  calls fail with `STATUS_OBJECT_NAME_COLLISION`.

  **Fixed** in `driver/windows/src/portpair.c`: `GcomPortPairCreate()` now checks whether
  `\DosDevices\COM<N>` exists (via `ZwOpenSymbolicLinkObject`) before proceeding
  with a specific port number request. Returns `STATUS_OBJECT_NAME_COLLISION` early
  if the stale symlink is found, with a clear error path for the caller.

  **Note**: fix is in source; requires driver rebuild to take effect.

- [x] **Port pair leaks on abnormal process exit (driver lifecycle is IOCTL-driven,
  not handle-close-driven)**: If the process that created a port dies without calling
  `VirtualPort.destroy()` — SIGKILL, `TaskManager → End task`, Claude Code's
  `TaskStop`, or a crash before the shutdown handlers run — the kernel driver keeps
  the port pair registered forever. The companion handle closes when the OS tears
  down the dead process, which flips `CompanionSideOpen → false` via
  `GcomCompEvtFileClose` (`driver/windows/src/companion.c:64-87`), but the close path
  **does not destroy the port pair** — it only updates the flag. Port destruction
  happens exclusively via `IOCTL_GCOM_DESTROY_PORT` in `control.c` →
  `GcomHandleDestroyPort`. Result: stale entry in the port table, stale
  `\DosDevices\COM<N>` symlink, stale `SERIALCOMM` registry entry, PnP device node
  stuck with status "OK".

  **Userspace mitigations** (applied):
  - `scripts/check-zombies.ts` — lists and optionally destroys zombies (ports with
    `companionSideOpen === false`).
  - `createPort({ healZombies: true })` (default) — on `STATUS_OBJECT_NAME_COLLISION`
    for a specific port number, auto-destroys a colliding zombie and retries once.
  - `node/examples/*.ts` — `uncaughtException` / `unhandledRejection` handlers now run
    `port.destroy()` before exit.

  **Real fix** (kernel): make port destruction refcount-driven. When both
  `ComSideOpen` and `CompanionSideOpen` drop to false AND `GcomPortPairRelease`
  brings the pair refcount to zero, `GcomPortPairDestroy` should run
  automatically — either directly from the close callback or via a work item
  queued by it. The explicit `IOCTL_GCOM_DESTROY_PORT` path becomes redundant for
  crash recovery (but remains useful as an active-tenant "kick this port right
  now" request). See `driver/windows/src/companion.c:64-87`, `driver/windows/src/comport.c:69-98`,
  `driver/windows/src/portpair.c:338-445` (existing `GcomPortPairDestroy`), and
  `driver/windows/src/portpair.c:652-673` (refcount).

  **Fixed.** Closing the companion handle already destroyed the pair; the
  remaining hole was a port created but never attached. Protocol 1.1 adds
  `GCOM_CREATE_FLAG_OWNED_BY_HANDLE`: the creating control handle owns the
  port until a companion opens it, and its `EvtFileCleanup` destroys ports it
  still owns. Every binding creates on one process-lifetime control handle
  with the flag; the Rust, Python and Go `create_persistent_port` (used by
  `ghostcom create`) doesn't. Covered by `node/tests/process-exit.test.ts`
  and the process-exit cases in the binding tests (entry below).

- [x] **Destroying a port leaves its PnP devnode and ComDB claim behind**: A *clean*
  create/destroy round-trip — no crash, no kill, explicit `IOCTL_GCOM_DESTROY_PORT` —
  leaves the child devnode behind as a non-present device, and that devnode keeps the
  port's COM-number reservation in the COM Name Arbiter (`ComDB`). Measured
  2026-07-31 on a machine cleaned to zero devnodes:

  ```
  create 30 -> destroy 30   =>  ComDB: 3,4,5,7,8,30    devnodes: 1
  create 31 -> destroy 31   =>  ComDB: 3,4,5,7,8,30,31 devnodes: 2
  ```

  The driver's own artifacts are cleaned correctly — the SERIALCOMM entry and the
  `\DosDevices\COM<N>` symlink both go away — so this is specifically the PnP child
  devnode not being removed.

  **Impact.** Devnodes are *reused* when the same port number is recreated, so this
  does not grow without bound. But each distinct COM number ever used stays claimed
  in ComDB forever, and ComDB is a 256-number namespace. A machine that has cycled
  through every number can no longer have COM numbers assigned to anything — ours or
  another vendor's. This is the mechanism behind the 27 phantoms and 26 stale claims
  found on the maintainer workstation; they were assumed to be crash debris, and were
  in fact just normal use.

  **Distinct from the entry above.** That one is about ports surviving an *abnormal*
  exit. This one happens on the happy path.

  **Mitigation** (applied): `scripts/clean-ghostcom.ps1` (`bun run clean:ghostcom`)
  finds and removes phantom devnodes, which releases their ComDB claims as a side
  effect, and can release dangling claims directly via `msports.dll!ComDBReleasePort`.

  **Real fix**: the destroy path should remove the devnode, not just mark the child
  missing. Needs a decision on where that belongs — kernel-side when the child list
  drops the entry, or userspace in each binding's `destroy()` via
  `CM_Uninstall_DevNode`. Kernel-side is preferable: it keeps all four bindings honest
  without each reimplementing it.

  **Fixed** in user mode, because kernel-side isn't possible: no supported
  kernel API uninstalls a devnode, and the ComDB claim is released by the
  Ports class installer's `DIF_REMOVE`, which only runs from user mode.
  `destroyPort` now waits for the child to go non-present, then calls
  `DiUninstallDevice` (not `CM_Uninstall_DevNode`, which skips the class
  installer and leaves the claim). Every binding does this (entry below).
  Covered by `node/tests/devnode-cleanup.test.ts` and the devnode-cleanup
  case in each binding's tests.

- [x] **Rust, Python and Go bindings don't remove devnodes or use owned
  creates**: the fixes for the two entries above are in the Node binding
  only. `destroy` in the other three still leaves the devnode and its ComDB
  claim, and a port they create is not reaped if the process dies before the
  companion opens. To reproduce: create and destroy a port with the `ghostcom`
  CLI, then `pnputil /enum-devices /class Ports /disconnected`. Why it
  matters: the same phantom-devnode and ComDB exhaustion as above, from any
  binding but Node.

  **Fixed.** All three now do what Node does: `destroy_port` /
  `DestroyPort` uninstalls the devnode after the destroy IOCTL
  (`DiUninstallDevice`), and `create_port` / `CreatePort` creates with
  `GCOM_CREATE_FLAG_OWNED_BY_HANDLE` on a process-lifetime control handle.
  The new `create_persistent_port` / `CreatePersistentPort` keeps the old
  outlive-the-process behaviour for `ghostcom create`. Covered by, in each
  of `rust/tests/driver.rs`, `python/tests/test_driver.py` and
  `go/driver_test.go`: the devnode-cleanup case
  (`destroy_removes_devnode_and_comdb_claim`) and the three process-exit
  cases (`unattached_port_dies_with_its_killed_creator`,
  `attached_port_dies_with_its_killed_owner`,
  `created_port_stays_while_its_process_lives`; `test_`-prefixed in
  Python, CamelCase in Go).

- [x] **`sc stop` returns error 1052**: by design for PnP kernel drivers. Use
  `bun run uninstall:driver`, or `pnputil /remove-device`; never `sc stop` or
  `sc delete`. Documented in [`driver/README.md`](driver/README.md), "Critical
  rules".

## Known Limitations (not bugs, not currently planned)

- **A port's COM number cannot be changed after it is created.** Pick it at
  creation (`createPort({ portNumber: N })`, or `--port-number` in the CLIs);
  to change it, destroy the port and create a new one.

  There is also **no Device Manager route**: GhostCOM ports have no
  **Port Settings** tab, so no Advanced dialog and no COM-number selector.
  That follows from the null-service raw PDO `ghostcom-port.inf` installs —
  the Port Settings page comes from `MsPorts.Dll,PortsClassInstaller`, and
  msports declines to attach it to a device with no function driver. It is
  not a missing registration in our INF; a working FTDI port declares no
  `EnumPropPages32` either. Device Manager showing *"No drivers are
  installed for this device"* on the General tab is the same root cause,
  and is expected rather than broken.

  Not planned, because renumbering an existing port has not been a
  demonstrated need while creation-time selection has. **Issues are welcome**
  if you want it — as an API/CLI operation, as Device Manager support, or
  both. Design notes, the measured evidence, and the traps to avoid are in
  [`plans/com-number-decoupling.md`](plans/com-number-decoupling.md) under
  "Why this is deferred"; working experiment tooling is parked at
  `scripts/experiment-rename.ps1`.

  Caveat worth knowing: because nothing watches `PortName`, anything that
  rewrites it directly (a third-party tool, `Set-PnpDevice`, a manual
  registry edit) *will* silently desync our symlink and SERIALCOMM entry
  from what Windows reports. Unreachable through normal use, accepted, not
  defended against.

- **All-zero COMMTIMEOUTS complete a COM read on the first data.** serial.sys
  treats 0/0/0 as "no timeout" and waits until the whole buffer is filled;
  GhostCOM completes with whatever has arrived once anything has. Every other
  combination follows serial.sys. Kept because existing callers, and the test
  suite, read with all-zero timeouts and a buffer larger than the message.

- [x] **Duplicate PnP device nodes**: installing sometimes created a second
  device node (e.g. `ROOT\SYSTEM\0001` and `ROOT\SYSTEM\0002`) when one already
  existed. The second fails with `STATUS_OBJECT_NAME_COLLISION` because
  `\Device\GCOMControl` already exists.

  **Fixed**: the scripts looked for the existing device by friendly name, which
  a node only has once a driver is installed on it, so the node a failed
  install left behind was missed. They now match the hardware ID
  (`scripts/root-device.ps1`), `create-root-device.ps1` refuses to add a second
  node, and it removes its own node when the driver install fails.

- [x] **`createPort` succeeds in JS but no COM child PDO appears in Device
  Manager**: two causes, both fixed. The child PDO failed `BusQueryDeviceID`
  with `STATUS_NOT_SUPPORTED`, so PnP dropped it (ATTEMPTS.md, 2026-04-19), and
  `install-driver.ps1` never staged `ghostcom-port.inf`, so on a clean machine
  the child had no class or friendly name (ATTEMPTS.md, 2026-08-03). Covered by
  `node/tests/enumeration.test.ts`, which passes in a fresh VM on every CI run.

## Build & Deploy

- [x] **Driver store caching**: Windows keeps the installed driver when the
  package's `DriverVer` has not changed, so every rebuild needed a manual
  version bump. **Fixed**: `scripts/build-driver.ps1` stamps the INFs it puts in
  the output directory with the current UTC date and time of day.

- [x] **`WdfDeviceInitSetExclusive(FALSE)` ineffective for control devices**:
  not true, and the workaround (clearing `DO_EXCLUSIVE` by hand) is gone. KMDF
  defaults `Exclusive` to FALSE and passes it to `IoCreateDevice` unchanged. The
  sharing violations came from our own one-open-per-side check.

- [x] **`fs.openSync` fails with `EUNKNOWN` on virtual COM ports in Bun**: same
  cause as Python's `open()` below. The COM device's type was
  `FILE_DEVICE_UNKNOWN`, so `GetFileType()` returned `FILE_TYPE_UNKNOWN`; it was
  not the sharing mode. **Fixed** by `FILE_DEVICE_SERIAL_PORT`. Covered by
  `node/tests/com-semantics.test.ts`.

- [x] **Python's `open()` on a GhostCOM port fails with `EACCES`**: in the
  blackhole CI VM, `open(r"\\.\COM1", "r+b", buffering=0)` on a freshly
  created port raised `PermissionError: [Errno 13] Permission denied`
  (Python 3.15.3, CI run 49421205376, `python/tests/test_driver.py`), while
  Rust's `OpenOptions::new().read(true).write(true).open(r"\\.\COM1")` on the
  same VM succeeded. Repro: create a port, then `open()` it from Python on
  the VM. Matters because plain `open()` is how many Python scripts talk to
  a serial device; the binding test now opens the COM side with
  `CreateFileW` instead.

  **Fixed**: the COM device was `FILE_DEVICE_UNKNOWN` (WDF's default), so
  `GetFileType()` returned `FILE_TYPE_UNKNOWN`, which the C runtime's
  `_wopen()` turns into `EACCES` (UCRT `lowio/open.cpp`). Rust's file API
  never asks. It is now `FILE_DEVICE_SERIAL_PORT`, as serial.sys declares
  its ports, so the handle is `FILE_TYPE_CHAR`. `python/tests/test_driver.py`
  opens the COM side with plain `open()` again, and
  `test_com_is_a_character_device` checks the type.

- [x] **`bun run build:driver` fails at the test-signing step** with "A drive
  with the name 'Cert' does not exist", under pwsh 7. Bun passed 7's
  `PSModulePath` on to Windows PowerShell 5.1, which then found 7's
  `Microsoft.PowerShell.Security`, could not load it, and had no `Cert:` drive.
  **Fixed**: `scripts/build.ts` removes the variable for the scripts it spawns.

## Bun Test Runner

- [x] **Parallel test execution conflicts**: `bun test node/tests/` runs the
  files one after another in one process, not in parallel, so there is no
  conflict to fix. Don't add `--parallel`: every file uses the same driver. Use
  `bun run test`, which also gives each file its own process and time limit.

## Signal Path

- [x] **Signal change notifications**: Verified end-to-end. `IOCTL_GCOM_WAIT_SIGNAL_CHANGE`,
  DTR/RTS changes, baud rate changes, and COM_OPEN/COM_CLOSE all propagate correctly
  to the companion's signal watcher thread.

- [x] **`onSignalChange` callback received null instead of signal state**: Same
  `ErrorStrategy::CalleeHandled` bug as `onData`. Fixed.

- [x] **Signal watcher thread hangs on shutdown**: `SignalWatcher::stop()` didn't
  call `cancel_io()` before joining the signal watcher thread, causing an indefinite
  hang if no signal change arrived. Fixed: `stop()` now calls `cancel_io(handle)`
  first.

- [x] **Stopping the signal watcher or reader could still hang (race)**: the
  `cancel_io()` fix above left a window. If the thread issued its next IOCTL or
  read just after the cancel, nothing completed it, so `join()` blocked the JS
  thread for good. CI hung on 2 of 3 runs, after a test passed; bun's own test
  timeout couldn't fire. Fixed: each thread (signal watcher, reader, writer)
  waits on its overlapped event and a manual-reset stop event together, and
  cancels its own operation on stop (`PortBackend::StopSignal`).

- [x] **Signal changes with no pending waiter are lost**: `GcomSignalChanged`
  (`driver/windows/src/portpair.c`) clears the delivered `ChangedMask` bits even when
  `SignalWaitQueue` had no request to complete. A change that lands between two
  `IOCTL_GCOM_WAIT_SIGNAL_CHANGE` requests (for example while the watcher thread
  is calling back into JS) is never reported. To reproduce: change DTR twice
  quickly from the COM side; the companion can see only one event. Why it
  matters: a missed COM_CLOSE or baud change leaves the companion's view wrong.

  **Fixed**: the changed mask stays latched until a wait delivers it, and a
  wait that finds it nonzero completes at once. Covered by
  `node/tests/signal-latch.test.ts`.

## Write Path

- [x] **Partial writes silently truncated data**: `GcomRingWrite` can write fewer
  bytes than requested (when the ring is nearly full). The driver returned
  `STATUS_SUCCESS` with `bytesWritten < inputLen`. The Rust `do_write` function
  does not check whether all bytes were written; it returns `Ok(())` on the first
  successful `WriteFile` regardless of byte count. For payloads larger than
  `GCOM_RING_BUFFER_SIZE - 1` bytes (65535 bytes with a 64 KB ring), the last
  bytes are silently dropped.

  **Impact**: writing exactly `GCOM_RING_BUFFER_SIZE` (64 KB) loses 1 byte.

  **Fixed**: `do_write` now loops, retrying with the remaining slice after each
  partial write, with a 1ms sleep when 0 bytes are accepted (ring full).

- [x] **Overlapped writes could interleave**: a write that did not fit in the
  ring went back to the end of the queue, and a new write went straight to the
  ring, so with two or more writes in flight one could land inside another.
  **Fixed**: every write goes through its side's queue, and an unfinished one
  returns to the head. Covered by `node/tests/com-semantics.test.ts`, as are the
  next two.

- [x] **`PurgeComm` left pended writes stuck**: `PURGE_RXCLEAR` / `PURGE_TXCLEAR`
  emptied the ring, but only a read that found data resumed the writes waiting
  for space, so they hung. **Fixed**: the purge resumes them.

- [x] **`FlushFileBuffers` fails with `ERROR_INVALID_FUNCTION`**
  ([#11](https://github.com/cinderblock/ghostcom/issues/11)). **Fixed**: a flush
  queues behind the writes issued before it and completes when they have, as in
  serial.sys. Like a write, it does not wait for the companion to read.

- [ ] **`TransmitCommChar` loses its character when the ring is full**:
  `IOCTL_SERIAL_IMMEDIATE_CHAR` ignores how much `GcomRingWrite` accepted and
  completes with success. Seen by reading `comport.c`, not reproduced. To
  reproduce: fill the COM → companion ring (64 KB, companion not reading), call
  `TransmitCommChar`, then read everything on the companion. It matters because
  the caller is told the character was sent.

## Comm Events

- [x] **Events between two `WaitCommEvent` calls were lost**: an app looping over
  `WaitCommEvent` (.NET `SerialPort`'s `DataReceived`) could sit on received data
  until more arrived. **Fixed**: events are kept until a wait reports them.
  `SetCommMask` also now ends a pending wait successfully with no events, and
  `EV_TXEMPTY` fires when the companion takes the last byte. All as serial.sys.

## Security

- [x] **Control device allows all users to create/destroy ports**: The SDDL
  `WORLD_RW` on the control device lets any non-admin user create and destroy
  virtual COM ports. Consider whether create/destroy should require elevation while
  read-only queries (list, version) remain open to all users.

  **Fixed**: the control device is now `D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;WD)`.
  Create and destroy need Administrators or SYSTEM; list and version stay
  open to everyone. Covered by `node/tests/control-acl.test.ts`.

- [x] **Companion devices are still world read-write**: `\\.\GCOM<N>` keeps
  `SDDL_DEVOBJ_SYS_ALL_ADM_RWX_WORLD_RW_RES_R`, so any user can open a free
  companion and attach to a port an administrator created. To reproduce:
  create a port elevated, then open `\\.\GCOM<N>` from a non-admin shell.
  Why it matters: a non-admin can take over the device side of a port.

  **Fixed**: companion devices are now `D:P(A;;GA;;;SY)(A;;GA;;;BA)`, with
  no access for anyone else (zero-access and sub-path opens included). The
  COM side keeps its ACL, so any user can still open `\\.\COM<N>`.
  Covered by `node/tests/companion-acl.test.ts`.
