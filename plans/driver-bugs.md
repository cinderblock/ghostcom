# Driver bugs: devnode leak, crash leak, lost signals, read timeouts, control ACL

## Goal

Fix the five open GhostCOM KMDF driver bugs from ISSUES.md, each with a
regression test in `node/tests/` that fails before and passes after, verified
only through the blackhole CI `driver-tests` job (PR to master on
cinderblock/ghostcom). Never install or test the driver on the dev host.

## Environment

- Branch `fix/driver-bugs`, worktree `.t3/worktrees/node-null/fix-driver-bugs-*`.
- CI: `.github/workflows/ci.yml` `driver-tests` (self-hosted blackhole VM,
  elevated: it runs `install-driver.ps1`). A sibling thread edits the same job
  for Rust/Python/Go binding tests: keep ci.yml edits minimal.
- Heavy local builds through `~/.srm/bin/srmctl run --slots 4 --label ... --`.

## Decisions already made

- Testing only in CI. No `sc.exe delete/stop`. No force-push.
- No production signing, release workflow, or Linux/macOS backend changes.
- `ioctls.h` changes are mirrored in `node/addon/src/wire.rs`,
  `rust/src/wire.rs`, `python/ghostcom/_wire.py`, `go/wire.go`.

## Design (per bug)

1. **Devnode/ComDB leak on destroy.** The kernel has no supported API to
   uninstall a devnode: reporting the child missing makes it non-present, which
   is standard PnP behaviour and keeps the Enum key and msports' ComDB claim.
   Only a user-mode uninstall (`DiUninstallDevice`, which runs the Ports class
   installer's DIF_REMOVE and so `ComDBReleasePort`) removes both. So the Node
   addon's `destroyPort` now, after the IOCTL succeeds, finds the GCOM-
   enumerated devnode whose instance-ID suffix is the port number, waits (3 s)
   for it to go non-present, waits for pending installs
   (`CMP_WaitNoPendingInstallEvents`, 10 s), then `DiUninstallDevice`
   (`node/addon/src/platform/windows/devnode.rs`). Needs admin, which bug 5
   makes a precondition of destroy anyway.
2. **Crash leak.** Companion close already auto-destroys (deferred work item);
   the ISSUES entry predates that. The remaining hole is a pair whose companion
   was never opened (killed between create and open). New create flag
   `GCOM_CREATE_FLAG_OWNED_BY_HANDLE` (protocol 1.1, request grows a `Flags`
   field; old 4-byte requests still accepted, default stays persistent so
   `ghostcom create` keeps working): the pair is owned by the creating control
   file object until a companion opens; control `EvtFileCleanup` destroys owned,
   never-attached pairs. The Node addon creates with the flag on a
   process-lifetime control handle.
3. **Lost signal changes.** `GcomSignalChanged` and the WAIT IOCTL both run
   under `SignalLock`; bits are cleared only when delivered; a WAIT that finds
   latched bits completes at once. Companion open clears the latch.
4. **Read timeouts.** serial.sys-style "current read": reads queue FIFO in
   `ComReadQueue`; the head becomes `ComCurrentRead` (cancelable, accumulates
   bytes), one per-port WDF timer enforces total and interval deadlines
   (absolute, so a stale timer fire is a harmless re-arm). Modes:
   MAXDWORD/0/0 immediate; MAXDWORD/MAXDWORD/c (0<c<MAXDWORD) first byte or c
   ms; otherwise total = mult*N+const and interval between bytes; all-zero
   keeps today's "complete on any data" (see open question 1). Timeouts
   complete with `STATUS_TIMEOUT` (success, partial count), like serial.sys.
   MAXDWORD/MAXDWORD/MAXDWORD is rejected, like serial.sys.
5. **Control device ACL.** `D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;WD)`: create
   and destroy (FILE_WRITE_ACCESS IOCTLs) need Admins or SYSTEM; list and
   version (FILE_READ_ACCESS) stay open to everyone. Node addon opens the
   control device read-only for list/version.

## Steps

- [x] Read CLAUDE.md, ATTEMPTS.md, ISSUES.md, driver sources
- [x] Bug 3 signal latch + test (`signal-latch.test.ts`)
- [x] Bug 4 read timeouts + test (`read-timeouts.test.ts`)
- [x] Bug 5 control SDDL + test (`control-acl.test.ts`)
- [x] Bug 2 owned-by-handle create + wire mirrors + addon + test (`process-exit.test.ts`)
- [x] Bug 1 addon devnode uninstall + test (`devnode-cleanup.test.ts`)
- [x] Driver compiles locally (no install): `build-driver.ps1 -NoSign`, no new warnings
- [x] Addon clippy + cargo test, rust clippy, go vet, python import, typecheck
- [x] ISSUES.md, node/README.md, run-tests.ts updated
- [x] Commit per bug, push, PR #8, driver-tests green (run 49425639045)
- [x] Before-fix proof: every new file fails on master (run 49428906096)
- [x] Record CI results in ATTEMPTS.md
- [x] port-scaling still fits its budget (64-port test 8.8 s)

## Findings / gotchas

- The control handle in every binding is opened per call and closed at once,
  so "tie lifetime to the control handle" cannot be the default without
  destroying ports before the companion opens.
- Several existing tests read COM with all-zero timeouts and a buffer larger
  than the data, and expect a partial completion. Strict serial.sys all-zero
  semantics (wait for the full buffer) would hang them.
- `destroyPort` is slower now (non-present wait + uninstall). port-scaling
  destroys up to 64 ports in one test (30 s per test, 180 s per file); watch
  its timing in CI.
- The driver builds here (`scripts/build-driver.ps1 -NoSign` with VS 2022 +
  WDK 10.0.26100); MSBuild is just not on PATH. Building is safe; installing
  is not.

## Open questions

1. All-zero COMMTIMEOUTS: serial.sys waits for the full buffer; we complete on
   any data. Recommendation: keep ours for now (existing tests and callers
   depend on it). Logged under ISSUES.md Known Limitations.
2. Companion devices (`\\.\GCOM<N>`) are still `WORLD_RW`. Recommendation:
   tighten in a follow-up (logged in ISSUES.md, Security).
3. Rust, Python and Go bindings do not yet uninstall the devnode on destroy
   nor use the owned-by-handle create. Recommendation: follow-up per binding
   (logged in ISSUES.md, Driver Lifecycle).

## Things not to do

- Don't hand-edit ComDB or `Enum` registry keys from the driver.
- Don't use `CM_Uninstall_DevNode`: it skips the class installer, so the
  ComDB claim survives.
