# GhostCOM Monorepo Restructure

## Goal

Convert the flat single-package layout (`driver/`, `addon/`, `src/`,
`examples/`, `tests/` at the repo root) into a monorepo where each
language binding is a self-contained publishable package under `src/`,
all sharing one kernel driver at `src/driver/`.

Why: we want to add pure-Rust, Python, and C# bindings, and publish
signed packages to multiple registries. Today the npm package *is* the
repo, so there is nowhere for a second binding to live.

## Environment / context

- Repo: `C:\Users\camer\git\Personal Projects\node-null`, branch `master`
- Package name `ghostcom` v0.1.0, npm-facing; driver is KMDF/C, addon is
  napi-rs/Rust, library is TypeScript.
- Toolchain: Bun (package manager + test runner), `tsc`, `@napi-rs/cli`,
  MSBuild + WDK 10.0.26100 / KMDF 1.33 for the driver.
- Shared working tree: other Claude threads may hold uncommitted work.
  At restructure time the only untracked paths were `experiments/`,
  `plans/com-number-decoupling-progress.md`,
  `scripts/experiment-rename-helper.ts`, `scripts/experiment-rename.ps1`.

## Decisions already made (don't re-ask)

1. **`tests/` moves to `src/node/tests/`.** Every path constant inside
   the test files is relative (`../addon/ghostcom.node`,
   `../dist/index.js`), so moving the directory one level deeper next to
   `addon/` and `dist/` keeps them all resolving with *zero* edits
   inside the test files. Only the `TESTS` array in
   `scripts/run-tests.ts` needs new paths.
2. **`src/rust/` skeleton gets built now**, not deferred — a minimal
   crate that actually compiles, so `build:rust` / `pack:rust` in the
   orchestrator are real rather than dead code.
3. **Stale doc paths:** rewrite `REVIEW.md`, `ISSUES.md`, `TODO.md`
   (live working docs whose `file:line` references must stay clickable).
   Leave `ATTEMPTS.md` alone apart from one dated entry recording the
   move — it is a historical log and rewriting past entries to cite
   paths that did not exist at the time would falsify the record.
4. The driver is **not** published as its own package. Each binding
   bundles signed driver binaries into its own gitignored `driver/`
   directory, staged at publish time.
5. `src/driver/src/ioctls.h` stays the canonical IOCTL definition.

## Deviations from the plan as written (and why)

These are places the supplied plan was under-specified or would have
broken something. Recorded so a future session doesn't "fix" them back.

- **The `.node` copy step must survive.** The plan's new
  `src/node/package.json` drops the
  `Copy-Item ghostcom.win32-x64-msvc.node -> ghostcom.node` half of
  `build:addon`. Both `ts/control.ts` and `ts/port.ts` do
  `require("../addon/ghostcom.node")`, so dropping it breaks every
  consumer. Kept.
- **Root devDependencies keep `allure-commandline`.** The plan trims
  root devDeps to three packages, but `scripts/run-tests.ts` and
  `scripts/generate-allure-report.ts` live at the root and need it.
  `serialport` moves to `src/node` devDeps, since it is only used by the
  Node binding's tests.
- **`.gitignore` is merged, not replaced.** The plan's version omits the
  `.claude/*` re-include rules, the Allure entries, `.cargo/config.toml`,
  `*.log`, and `bun.lock`. Replacing wholesale would un-ignore all of
  those.
- **`examples/` has four files, not three** (`loopback.ts` as well).
- **`addon/src/ioctl.rs` does not exist**; the IOCTL definitions the
  Rust crate needs are in `addon/src/platform/windows/ioctls.rs`.
- **`.github/workflows/ci.yml` is not mentioned by the plan** but pins
  `addon/target`, `addon/Cargo.lock`, `addon/ghostcom.node`, `dist/`,
  and `driver/build/x64/Release/*`. All updated.
- **`src/port.ts`'s require is at line 416**, not 261 as the plan states.

## Plan / steps

**All steps complete.** Landed as commit `1f2486d`
("refactor: restructure into a monorepo under src/", 111 files).

- [x] 1. Move driver: `driver/` → `src/driver/`
- [x] 2. Move addon: `addon/` → `src/node/addon/`
- [x] 3. Move TS sources: `src/*.ts` → `src/node/ts/`
- [x] 4. Move examples → `src/node/examples/`, fix their imports
- [x] 5. Move tests → `src/node/tests/` (no in-file edits)
- [x] 6. Split `package.json` (root workspace + `src/node` publishable)
- [x] 7. Split `tsconfig.json` (root base + `src/node` extends it)
- [x] 8. Update PowerShell scripts' driver paths
- [x] 9. Update `scripts/run-tests.ts`, `check-zombies.ts`
- [x] 10. Write `scripts/build.ts` orchestrator
- [x] 11. Add `src/node/ts/driver-path.ts`
- [x] 12. Merge `.gitignore`
- [x] 13. Create `src/rust/` skeleton crate
- [x] 14. Update `.github/workflows/ci.yml`
- [x] 15. READMEs (root overview + per-package)
- [x] 16. Rewrite stale paths in REVIEW/ISSUES; note in ATTEMPTS
       (TODO.md turned out to contain no path references at all)
- [x] 17. Verification pass

## Findings / gotchas

- **`"files": []` in a base tsconfig is safe.** A child config's
  `include` overrides it. Verified with `tsc --listFilesOnly`: all six
  `ts/*.ts` inputs are picked up. This keeps a stray `tsc` at the repo
  root a no-op instead of sweeping up `scripts/` and everything else.
- **`git mv` on a directory carries untracked contents along**, so the
  driver's build output tree moved with it rather than being orphaned.
- **`bun install` does not hoist `serialport` to the root** — it lands
  in `src/node/node_modules/`. That is fine: the tests live in
  `src/node/tests/`, so resolution walks up and finds it. Verified.
- **Bun does not create a root `node_modules/ghostcom` workspace
  symlink.** Nothing needs it — the only `from "ghostcom"` occurrences
  are inside JSDoc examples.
- **`src/node/addon/index.d.ts` is 0 bytes** — and was already 0 bytes
  in the previous commit. Pre-existing, not caused by the move, but it
  means the published package ships an empty type surface for the
  native binding. Worth fixing separately.
- **`bun run build:driver` cannot self-sign.** The driver *compiles*
  fine, but the signing step dies with "A drive with the name 'Cert'
  does not exist". Cause: PowerShell spawned from Bun gets an
  environment where the Certificate provider cannot auto-load.
  Reproduced with `spawnSync("powershell", …)` under **both**
  `shell: true` and `shell: false`, so it is Bun's spawn environment,
  not the shell layer. **Pre-existing** — the old root
  `package.json` used the identical invocation. Direct invocation works
  end to end:
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts\build-driver.ps1 -Sign
  ```
  Not fixed here; out of scope for the restructure. See "Open questions".
- **rustfmt would break the mirrored `wire.rs`.** `cargo fmt --check`
  wants to realign trailing comments, which would diverge the crate's
  copy from the addon's. CI runs clippy (`-D warnings`) only.
- **`missing_docs` is scoped off for `ioctl`/`wire`** via
  `#[allow]` on the `mod` declarations in `lib.rs`, rather than editing
  the copies — 57 warnings otherwise, and edits would make the eventual
  convergence diff noisy.

## Verification results

All eight checks from the plan, run against a real driver install:

| # | Check | Result |
|---|-------|--------|
| 1 | Driver builds | Pass — compiles, `Inf2Cat` generates catalogs, signing succeeds (direct invocation; see gotcha above) |
| 2 | Addon builds | Pass — `bun run build:node` → `addon/ghostcom.node` |
| 3 | TypeScript compiles | Pass — 28 files in `src/node/dist/`, typecheck clean |
| 4 | Require path resolves | Pass — loaded `dist/index.js`, `isDriverInstalled()` → `true`, `driverVersion()` → `0.1.0` |
| 5 | Examples run | Pass — `echo.ts 47` created COM47; no zombie left behind |
| 6 | Root orchestration | Pass — `build:node`, `build:rust`, `stage:driver`, `typecheck`, `clean` all exercised |
| 7 | `npm pack` contents | Pass — exactly `dist/`, `addon/ghostcom.node`, `addon/index.d.ts`, `driver/x64/*`, README, manifest (37 files, 226 kB) |
| 8 | `git log --follow` | Pass — traverses the rename for driver, ts, tests, and addon files |

Also verified: `findBundledDriver()` correctly locates the source-tree
build and reports `fromSourceTree: true`; `check-zombies.ts` runs with
its rewritten import.

## Not done / missing

The restructure is complete, but it only created *room* for things —
it did not create the things. Current gaps, most blocking first:

1. **No code signing solution at all.** `build-driver.ps1` self-signs
   with a throwaway `GhostCOMTestCert`; CI does the same and discards
   it. Nothing loads without `bcdedit /set testsigning on`. This blocks
   publishing every package. Needs: EV cert, HLK run, attestation
   submission, and a CI signing step between build and `stage:driver`.
   (Or evaluate a UMDF v2 port, which avoids EV/HLK entirely.)
2. **Nothing is published** to npm or crates.io, and there is no
   release/publish workflow or version bump process.
3. **No ARM64 driver build.** `PLATFORMS` in `build.ts` and the staging
   layout handle it; no cross toolchain is configured, so `stage:driver`
   just reports it as skipped.
4. **`src/rust` is protocol types only** — no `Port`, no streams, no
   I/O. Not usable for anything but hand-rolled `DeviceIoControl`.
5. **No Go, Python, or C# bindings.** Go was never in scope. Python and
   C# are named in the README roadmap only; no code exists.
6. **The plan's IOCTL sync CI check was never implemented.** The plan
   asked for a check that compiles a small C program and a small Rust
   program, prints struct sizes + IOCTL codes from each, and asserts
   they match. `ioctls.h` now has *three* hand-kept mirrors
   (`src/node/addon/src/wire.rs` + `platform/windows/ioctls.rs`,
   `src/rust/src/wire.rs` + `ioctl.rs`) and nothing verifies they agree.
   This is the highest-value missing safeguard in the restructure.
7. **Full test suite not run** — only `e2e.test.ts` (8/8).
8. Two pre-existing bugs, unfixed: the Bun-spawn `Cert:` failure and the
   0-byte `src/node/addon/index.d.ts`.

Verified working since the initial write-up: `pack:rust`
(`cargo package` → 15 files, verify-compiles) and `pack:node`
(`npm pack` → 38 files), including LICENSE staging into both packages.

## Open questions for the user

1. **Fix the Bun-spawn signing bug?** `bun run build:driver` builds but
   cannot sign. It is pre-existing and orthogonal to this restructure,
   but it makes the documented one-liner only half work. Recommendation:
   fix it separately by having `scripts/build.ts` pass an explicit
   `PSModulePath` (or invoke `pwsh` rather than `powershell`) — small,
   but wants its own verify cycle rather than riding along here.
2. **`src/node/addon/index.d.ts` is empty.** Should napi be regenerating
   it? Recommendation: investigate separately; it affects published
   types today, independent of the move.
3. **Converge `wire.rs`.** The addon and the crate now hold duplicate
   copies. Recommendation: make the addon depend on the crate
   (`ghostcom = { path = "../../rust" }`) as its own change.

## Progress log

- [x] Surveyed repo; confirmed no prior monorepo plan existed in-tree.
- [x] Settled the three under-specified decisions with the user.
- [x] Executed all 17 steps; committed as `1f2486d` on `master`.
- [x] Ran the full verification matrix (table above) — all pass.
- [x] Ran `bun test src/node/tests/e2e.test.ts` from the new location:
      **8 pass, 0 fail, 32 expect() calls** — matches the documented
      "8 e2e" baseline. Confirms the moved tests resolve their addon and
      dist paths correctly. No zombie ports left afterwards.
- [ ] Not run: the *full* suite (`bun run test`, all 10 files + Allure).
      The single-file run covers the path question; a full run wants a
      quiet machine because it serializes driver state and has BSOD
      history documented in ATTEMPTS.md.

Note when reading test output: piping `bun test` through `tail` swallows
the results, because these files force-exit via `process.exit(0)` and
truncate the pipe. Redirect to a file instead.

## Things not to do

- Don't `sc.exe delete GhostCOM` or `sc.exe stop GhostCOM` (see
  `.claude/CLAUDE.md`) — unrelated to this restructure but easy to hit
  while verifying driver installs.
- Don't replace `.gitignore` wholesale with the plan's version.
- Don't drop the `.node` rename step from `build:addon`.
- Don't rewrite historical `ATTEMPTS.md` entries.
- Don't touch the untracked `experiments/` or `scripts/experiment-rename*`
  beyond repairing the one import path the move breaks.
