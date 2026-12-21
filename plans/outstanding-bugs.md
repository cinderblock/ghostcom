# GhostCOM: outstanding bugs

## Goal
Close every open entry in `ISSUES.md` and GitHub issue
[#11](https://github.com/cinderblock/ghostcom/issues/11) that this repo can
fix, each with a test that fails without the fix.

## Environment
- Branch `fix/outstanding-bugs`, worktree
  `~/.t3/worktrees/node-null/outstanding-bugs`.
- The driver is never installed on the dev host. It is only tested in the
  blackhole CI VM (`driver-tests` job).
- noook was saturated by other threads on 2026-12-20: a driver compile took
  over 5 minutes. Pushing and letting CI compile was faster.

## Decisions already made
- A flush queues behind the writes issued before it and does not wait for
  the companion to read, as `serial.sys` completes a flush in write-queue
  order. Waiting for the ring to drain would hang `flush()` on a port
  nobody is reading, where a write succeeds.
- All-zero COMMTIMEOUTS returning on first data stays a Known Limitation.

## Steps
1. [x] Overlapped write order, and writes stuck after `PURGE_*CLEAR`.
2. [x] `FlushFileBuffers` (#11).
3. [x] Comm events lost between `WaitCommEvent` calls.
4. [x] Remove the `DO_EXCLUSIVE` workaround.
5. [x] `node/tests/com-semantics.test.ts` covers 1–3 and `fs.openSync`.
6. [x] `bun run build:driver` and the `Cert:` drive.
7. [x] `DriverVer` stamped per build.
8. [x] No duplicate `Root\GhostCOM` devices.
9. [x] Tests fail on master: 9/10, run 50711807925 (temporary branch, deleted).
10. [x] Full suite green on blackhole; ISSUES.md and ATTEMPTS.md updated.
11. [x] PR #12 merged as `73c7192`; master green, run 50714851840.

## Findings
- KMDF has no queue callback for `IRP_MJ_FLUSH_BUFFERS`, and
  `WdfDeviceWdmDispatchIrpToIoQueue` refuses it: "Only
  Read/Write/Control/Internal-Control IRPs can be forwarded"
  (`fxdeviceapi.cpp`, `VerifyWdfDeviceWdmDispatchIrpToIoQueue`). A preprocess
  callback that re-labels the IRP as an internal device control works with
  every queue feature.
- KMDF's device init defaults `Exclusive` to FALSE and passes it to
  `IoCreateDevice` (`fxdeviceinit.cpp`, `fxdevice.cpp`), so clearing
  `DO_EXCLUSIVE` by hand did nothing.
- `bun test <dir>` runs files one after another in one process (measured,
  Bun 1.4.4). Only `--parallel` overlaps them.
- `Cert:` drive: pwsh 7's `PSModulePath`, inherited through Bun, makes
  Windows PowerShell 5.1 pick up 7's `Microsoft.PowerShell.Security`.
  Reproduced, and gone with the variable removed.

## Not fixable here
- `serialport` under Bun: Bun's `uv_async_send` from a non-Bun thread.
  Tracked by `node/tests/serialport-pkg.bun.test.ts`, which fails the day
  Bun fixes it.

## Things not to do
- Don't write to a ring from a write handler: go through the write queue, or
  a new write can overtake a pended one.
- `t3code/windows-driver-cpp-port` rewrites these same functions. When it is
  rebased, take this branch's behaviour, not its older copies.
