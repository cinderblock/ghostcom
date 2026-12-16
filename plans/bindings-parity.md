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
1. [ ] Rust fix + tests
2. [ ] Python fix + tests
3. [ ] Go fix + tests
4. [ ] READMEs, parity script, ISSUES.md, ATTEMPTS.md
5. [ ] verify/ branch: tests only, confirm they fail; delete it
6. [ ] PR, green, squash-merge; master CI

## Findings

## Things not to do
- Run anything driver-side on this host. `sc.exe delete/stop GhostCOM`.
