# GhostCOM: hardening follow-ups

## Goal
Close the open follow-ups left by `plans/bindings-and-driver-bugs.md` (PR #8),
so every binding behaves like the Node one and the driver has no open
security entry. Verified on blackhole CI, never on the host.

## Decisions already made
- Signing (cloud HSM), release, and Linux/macOS backends are out of scope
  ("4 is not ready yet", "skip 6 for now", 2026-12-15).
- All-zero COMMTIMEOUTS returning on first data stays a Known Limitation.
- Each fix ships as its own PR from a T3 worktree thread; a test that fails
  without the fix, green on blackhole before merge.

## Steps
1. [x] Dependabot #5 (cargo) and #6 (github-actions): rebase onto master
   (they predate the ARM64 link fix), merge when green. Main thread.
2. [x] Driver PR (#9, `a04f456`): companion devices limited to Administrators
   and SYSTEM; COM devices are `FILE_DEVICE_SERIAL_PORT`, which fixes
   Python's `open()` EACCES (ISSUES.md entries closed). Tests fail without
   the fixes (run 49678167847). Master green on blackhole after the merge:
   run 49699300447.
3. [x] Bindings PR (#10, `d6ed7c4`): Rust, Python and Go `destroy` uninstall the devnode
   (`DiUninstallDevice`, as Node does) and create ports with the owned
   (process-lifetime) flag; binding tests cover both.
4. [x] Master green on blackhole after all merges (run 50714851840); ISSUES.md
   entries closed (`plans/outstanding-bugs.md`).

## Findings
- Python's `open()` EACCES: the UCRT's `_wopen()` rejects a handle whose
  `GetFileType()` is `FILE_TYPE_UNKNOWN`; WDF's default device type
  `FILE_DEVICE_UNKNOWN` produced that (ATTEMPTS.md, 2026-12-15).
- #5 merged as `b650a12` after rebase, all 12 checks green including
  driver tests on blackhole. It bumps the `windows` crate 0.62 -> 0.101;
  the bindings thread (PR #10) was told to merge master and port to it.
- #6 merged as `0a0124b`, all checks green (cache v6, setup-python v7,
  setup-go v7, setup-node v7, setup-msbuild v3).
- Bindings PR #10: before-fix proof done (run 49681920879: only the
  devnode-cleanup and killed-creator tests fail, in all three bindings).
  A Driver (ARM64) failure on its push run was the hosted runner's WDK
  installer (exit 15605), not our code.
- (Before rebase) #5 failed Build / Addon (x64, arm64) and Driver (ARM64); #6 fails Driver
  tests. Both branches are based before `0af3789`.

## Threads
- Step 2: T3 thread "GhostCOM: companion ACL + Python open() EACCES",
  branch fix/companion-acl.
- Step 3: T3 thread "GhostCOM: Rust/Python/Go devnode cleanup + owned
  creates", branch fix/bindings-parity.
- Step 1: `@dependabot rebase` requested on #5 and #6, 2026-12-15.
