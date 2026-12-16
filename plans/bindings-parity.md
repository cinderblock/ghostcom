# GhostCOM: Rust/Python/Go devnode cleanup + owned creates

Step 3 of `plans/hardening-followups.md`. ISSUES.md: "Rust, Python and Go
bindings don't remove devnodes or use owned creates". Branch
`fix/bindings-parity`, one PR to cinderblock/ghostcom.

## Goal
Bring the three pure bindings up to Node (PR #8, `d30de87`):
1. `destroy` uninstalls the port's devnode after `IOCTL_GCOM_DESTROY_PORT`:
   wait for the child to go non-present, `CMP_WaitNoPendingInstallEvents`,
   then `DiUninstallDevice` (not `CM_Uninstall_DevNode`).
2. `create` uses `GCOM_CREATE_FLAG_OWNED_BY_HANDLE` on a process-lifetime
   control handle.

## Decisions
- Same shape in all three, mirroring `node/addon/src/control.rs`:
  - `create_port` / `CreatePort`: owned, on a lazily opened control handle
    the process never closes (a static / module global / package var).
  - New `create_persistent_port` / `CreatePersistentPort`: flags 0, for
    `ghostcom create`, which must outlive the command (ATTEMPTS.md 2026-12-14
    "Do not make owned-by-handle the default create" was about per-call
    handles; a process-lifetime handle is what Node does). Added to
    `scripts/check-api-parity.ts`.
  - `destroy_port` / `DestroyPort`: IOCTL, then devnode removal.
- Rust: `windows` crate (add `Win32_Devices_DeviceAndDriverInstallation`),
  `sys/windows/devnode.rs` ported from the addon. Python: ctypes over
  setupapi/cfgmgr32/newdev. Go: `syscall.NewLazyDLL`, no x/sys.
- Tests (each binding): devnode-cleanup (PowerShell `Get-PnpDevice` + ComDB
  read, as the Node test) and process-exit (3 cases as Node; child is the
  test binary re-exec'd / `python -c`, killed with TerminateProcess).

## Steps
1. [x] Rust fix + tests
2. [x] Python fix + tests
3. [x] Go fix + tests
4. [x] READMEs, parity script, ISSUES.md, ATTEMPTS.md
5. [x] verify/ branch: tests only, confirm they fail; delete it
6. [x] PR #10 squash-merged as d6ed7c4; master CI run 49694299853 success

## Findings
- master's `windows` 0.62 -> 0.101 bump (b650a12, #5) merged in as 25ac63b
  with no code changes: `sys/windows/devnode.rs` compiles and passes clippy
  as is.
- Verify run 49679171633 found two test-harness bugs (fixed in 37a6a89):
  libtest prints `test process_exit_child ... ` with no newline, so the
  Rust parent never saw a line *starting* with the marker ("child never
  reported its port: Timeout"); Go's child `select {}` died with "fatal
  error: all goroutines are asleep - deadlock!" instead of idling.
- Verify run 49681920879 (tests + harness fix, no fixes): in all three
  bindings exactly devnode-cleanup ("devnode survived destroy") and
  unattached-killed-creator ("outlived its killed creator") fail; the
  other process-exit cases pass, as in Node's before-fix run. Branch deleted.
- Push run 49681925167: Driver (ARM64) failed in "WDK installer failed:
  exit 15605" (runner setup, not our code); same job passed in the PR run.

## Things not to do
- Run anything driver-side on this host. `sc.exe delete/stop GhostCOM`.
