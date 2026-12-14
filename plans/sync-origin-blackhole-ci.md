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
3. ← **current.** Commit merge, fast-forward master, push.
4. Watch CI; get the driver-tests job green on blackhole.
5. Widen driver-tests from `e2e` to the full suite (`bun run test`).

## Findings / gotchas

- Origin's `.cargo/config.toml` pointed the linker at one xwin machine
  (`C:/Users/test/...rust-lld.exe`); building with it here fails
  "linker ... not found". Replaced with a crt-static-only config.
- `bun.lock` is gitignored in this repo, so Dependabot can't track the JS
  deps (it needs the `bun` ecosystem and a committed lockfile). Not fixed
  here.
- `cargo clippy --all-targets` on the addon warns that every `#[napi]`
  item is dead code (the test target compiles napi's macros away). The lib
  target is clean.

## Progress

- [x] Merge resolved
- [x] Local build + typecheck pass
- [ ] Pushed
- [ ] driver-tests green on blackhole (e2e)
- [ ] Full suite on blackhole

## Things not to do

- No force-push.
- Don't touch blackhole or ops infra; only the ghostcom workflow.
