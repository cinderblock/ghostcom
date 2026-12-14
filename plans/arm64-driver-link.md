# ARM64 driver link

## Goal

The KMDF driver builds and links for ARM64 in CI (`Driver (ARM64)` job),
with the whole PR green and the x64 driver tests on blackhole still passing.

## Environment

- Branch `fix/arm64-driver-link`, T3 worktree; PR to `master`.
- CI is the verifier: this machine (noook) has no v143 ARM64 tools, and
  installing them changes Cameron's Visual Studio install (ask first).
- CI runner `windows-2025-vs2026` (VS 18, v143 toolset pinned, WDK 10.0.26100).

## Decisions already made

- Fix in its own thread (approved by Cameron 2026-12-14).
- Prefer the WDK's standard settings over ad-hoc workarounds.
- Don't touch blackhole or the ops repo.

## Findings

- Failing run 49404594185: `LNK2001` for `_InterlockedCompareExchange`,
  `_InterlockedDecrement`, `_InterlockedExchange`, `_InterlockedIncrement`,
  `__security_push_cookie`, `__security_pop_cookie`; `LNK1120: 6 unresolved externals`.
- Root cause: the WDK's `build\10.0.26100.0\WindowsDriver.arm64.props` adds
  `arm64rt.lib` for kernel-mode ARM64 (`IsKernelModeToolset`). Our vcxproj is a
  plain v143 project, so it never got it. `arm64rt.lib` ships with MSVC
  (`VC\Tools\MSVC\<ver>\lib\arm64`), not the WDK `km\arm64` dir.
- The WDK's ARM64 props also define `_USE_DECLSPECS_FOR_SAL=1;STD_CALL` and
  disable a few warnings; not needed to link, left out to keep the change to
  the root cause.

## Progress

- [x] Root cause found
- [x] `arm64rt.lib` added to the ARM64 link in `driver/windows/ghostcom.vcxproj`
- [x] ATTEMPTS.md entry; ISSUES.md entry removed
- [x] PR #7 opened, CI green on `dfc3c36` (run 49412486910): ARM64 links, x64 driver tests pass
- [x] Record the verifying run in ATTEMPTS.md

## Things not to do

- Don't patch around the symbols with pragmas or defines.
- Don't change x64 settings in this PR.
