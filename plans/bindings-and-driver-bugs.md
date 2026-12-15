# Binding tests on blackhole, and the open driver bugs

## Goal

The user's approved next steps (2026-12-14): (1) merge #7, (2) test the
Rust, Python and Go bindings against the real driver on blackhole, (3) fix
the open driver bugs. Production signing (4) is "not ready yet"; release
(5) waits on it; Linux/macOS (6) is skipped for now.

## Decisions already made

- Driver testing happens only in the blackhole CI VM (`driver-tests` job),
  never on a workstation (phantom devnodes, zombie-service risk).
- The golden image has no compilers (ops plan
  `plans/blackhole-windows-ci-vm.md`): Rust and Go test binaries are
  compiled in build.yml on hosted runners and uploaded; Python runs from
  the checkout with `actions/setup-python`.
- Each binding's driver test is opt-in, using its toolchain's own idiom:
  Rust `#[ignore]` + `--ignored`, Go build tag `driver`, Python
  `GHOSTCOM_DRIVER_TESTS=1` (skips with a stated reason otherwise).
- Step 3 runs in its own thread:
  [GhostCOM: fix the open driver bugs](t3-thread://v2/ab3781d7-a1dd-4bbb-b3e9-6331e19b7569/mcp:2d50d680-9d4f-45ae-ba8b-9053578be6e6),
  worktree branch `fix/driver-bugs`, PR to master.

## Steps

1. [x] Merge #7 (squash, 0af3789). Its master run was superseded by
       ca50eac's; ARM64 driver builds green from there on.
2. [x] Binding tests
   - [x] `rust/tests/driver.rs`, `python/tests/test_driver.py`,
         `go/driver_test.go`: one scenario (protocol, create/list/destroy,
         companion→COM, COM→companion, COM_OPEN signal, set_signals).
   - [x] build.yml uploads `ghostcom-rust-driver-tests-x64` and
         `ghostcom-go-driver-tests-x64`; ci.yml runs all three after the
         Node suite.
   - [x] Green on blackhole: Rust, Go and Python 6/6 each, run
         49423634966 (d48ff0b). bd80274 (read loop): green, run 49426085376.
3. [x] Driver bugs (other thread): merged as d30de87, PR #8
       (https://github.com/cinderblock/ghostcom/pull/8). Green on blackhole;
       each new test fails without its fix (run 49428906096).
4. [x] Signal tests open COM before waiting (covers the latch). Master
       CI green on 3cca0aa, run 49434304064: Node suite + all three bindings.

## Findings / gotchas

- Rust test binaries are named `driver-<hash>.exe`; build.yml takes the
  path from `cargo test --no-run --message-format=json`.
- With all-zero COMMTIMEOUTS GhostCOM returns a COM read on the first
  data, not the full count (serial.sys waits); the tests loop. Every
  blocking call is wrapped in a 5 s deadline so
  a driver that never completes fails the test instead of hanging CI.
- The signal tests open the COM side before any wait is pending, so they
  also cover the driver latching changes (fixed in #8).
- PowerShell splits a bare `-test.v` into `-test` and `.v`: quote Go
  test-binary flags in pwsh steps.
- Python's `open(r"\\.\COM1", "r+b")` gets EACCES on the VM where Rust's
  open works (ISSUES.md); the test opens the COM side with CreateFileW.

## Things not to do

- No production signing work, no release, no Linux/macOS backend.
- Never `sc.exe delete GhostCOM` / `sc.exe stop GhostCOM`.
