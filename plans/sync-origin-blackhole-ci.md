# Sync local master with origin, and run the monorepo suite on blackhole

## Goal

1. Merge `origin/master` (3 commits: CI #1, blackhole driver-tests #4,
   napi 3 #3) into local `master` (99 unpushed commits: monorepo
   restructure, VM testing, bindings) and push, without force.
2. Get the monorepo's driver test suite running on the blackhole CI VMs
   (cinderblock/ops `plans/blackhole-windows-ci-vm.md`).

## Environment

- Merge done in worktree `C:\Users\camer\.t3\worktrees\node-null\sync-origin`,
  branch `sync-origin`, then fast-forward `master` to it.
- Merge base `41f425e` (2026-04-19).
- blackhole runner labels: `[self-hosted, windows, x64, testsigning]`.
  Each job is a fresh VM from the golden image; the job runs as an admin
  user `runner`, test-signing on.

## Decisions already made (don't re-ask)

- Cameron, 2026-12-14: "yes, merge origin master into local. get us
  synced." Merge, not rebase; no force-push. Pushing master is approved by
  "get us synced".
- Keep local's layout (`node/addon/...`) and local's CI structure
  (`ci.yml` calling reusable `build.yml`); port origin's changes onto it.

## Plan

1. ~~Resolve the merge~~ Done 2026-12-14:
   - `.cargo/config.toml`: local deleted it (it pointed at one xwin machine).
     Keep only the static CRT flag, for both MSVC targets.
   - `addon/*` modify/delete: port napi 3 / windows 0.62 changes into
     `node/addon/src/...`.
   - Stop race: origin fixed it with a stop event (`3fd7f7d`), local with
     `platform::cancel_and_join` retries (`7393f88`). **Kept origin's**: it
     is race-free by construction, where the retry loop polls around the
     race. Ported into the trait as `PortBackend::StopSignal`; the blocking
     calls take it, `cancel_pending_io` and `cancel_and_join` are deleted.
     The writer thread now honours it too (a pending write on a full ring
     ends on shutdown, its callback gets an error).
   - napi 3 (`Function`, `build_threadsafe_function`); tsfns released by
     drop instead of the deprecated `abort()`.
   - windows 0.62 in both `node/addon` and `rust/` (they pin together).
     crates.io has `windows` 0.101 now: a later, separate bump.
   - `ci.yml`: local structure + origin's `driver-tests` job.
   - `dependabot.yml`: paths for the new layout.
2. ~~Build and typecheck locally~~ Done: addon (clippy clean), rust crate, TS (`bun run build`, `bun run typecheck`).
3. ~~Commit merge, fast-forward master, push~~ Done 2026-12-14 1:18 PM PST
   (21:18Z): merge `79452e0`, pushed `6ecf47c..79452e0`.
4. ~~Get driver-tests green on blackhole~~ Done 2026-12-14 ~2:20 PM PST,
   run [49401966097](https://github.com/cinderblock/ghostcom/actions/runs/49401966097)
   (`21c0577`): driver loads, e2e gate passes.
5. ~~Full suite on blackhole~~ Runs in the same job. 10 of 11 files pass;
   only serialport-pkg.bun fails (2/4, the Bun-bug tracker). Not gating
   yet: open question 1. Details: ATTEMPTS.md 2026-12-14.

## Findings / gotchas

- Origin's `.cargo/config.toml` pointed the linker at one xwin machine
  (`C:/Users/test/...rust-lld.exe`); building with it here fails
  "linker ... not found". Replaced with a crt-static-only config.
- `bun.lock` is gitignored in this repo, so Dependabot can't track the JS
  deps (it needs the `bun` ecosystem and a committed lockfile). Not fixed
  here.
- First CI run (49395226379) failed in build, so driver-tests was skipped.
  Local's build.yml had never run on GitHub:
  - napi CLI v3 emits `addon/ghostcom.node`, not
    `ghostcom.win32-x64-msvc.node`: "Expected
    node/addon/ghostcom.win32-x64-msvc.node was not produced".
  - `windows-latest` is now `windows-2025-vs2026` (VS 18 at
    `...\Microsoft Visual Studio\18\Enterprise`). The ARM64 checks globbed
    `...\2022\*`, and VS 18 has v143 only as x64
    (`VC.14.44.17.14.x86.x64`): "MSVC ARM64 cross toolset not found".
    Fixed with vswhere and `VC.14.44.17.14.ARM64` (ID inferred from the
    x64 one; unverified until CI runs).
- Second run (49397752686): everything green except Driver (ARM64),
  now past the toolset (the `VC.14.44.17.14.ARM64` ID is right) but:
  "LNK1181: cannot open input file 'BufferOverflowK.lib'". The vcxproj
  listed that lib for every platform; WDK 10.0.26100 ships it for x64
  only. The WDK's own KMDF props use `BufferOverflowFastFailK.lib` for
  Win8+ targets (`KernelBufferOverflowLib`), which exists for both.
  Switched; x64 links locally. ARM64 has never linked before this.
- Third run (49400589699): ARM64 now compiles but doesn't link (six
  unresolved externals; ISSUES.md, Build & Deploy). A real ARM64 port,
  not merge fallout. driver-tests now runs on `!cancelled()` so it isn't
  hidden behind that; the run stays red until ARM64 links (open
  question 2).
- `cargo clippy --all-targets` on the addon warns that every `#[napi]`
  item is dead code (the test target compiles napi's macros away). The lib
  target is clean.

## Progress

- [x] Merge resolved
- [x] Local build + typecheck pass
- [x] Pushed
- [x] driver-tests green on blackhole (e2e)
- [x] Full suite on blackhole (10/11 files; Bun tracker fails as expected)
- [x] Full suite gating, green on blackhole: run 49411991972 (`ce9189a`),
      0 failing files; the two Bun-bug tests pass as expected failures

## Open questions

1. ~~Make the full suite gate CI?~~ Answered 2026-12-14 ("i trust your
   recommendations"): yes. The two Bun-bug tests are `failingInBun`
   (`it.failing`, `it.skip` when prerequisites are missing); the
   COM → companion one now bounds its `sp.write()` wait at 3 s, since Bun
   does not accept a timeout as an expected failure (probed). The suite
   step lost `continue-on-error`.
2. ~~ARM64 driver link~~ Answered 2026-12-14: fix it in its own thread
   (launched from this one: "GhostCOM: make the ARM64 driver link",
   branch `fix/arm64-driver-link`). CI stays red until it lands; that is
   the only red job.

## Things not to do

- No force-push.
- Don't touch blackhole or ops infra; only the ghostcom workflow.
