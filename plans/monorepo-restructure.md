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

- [ ] 1. Move driver: `driver/` → `src/driver/`
- [ ] 2. Move addon: `addon/` → `src/node/addon/`
- [ ] 3. Move TS sources: `src/*.ts` → `src/node/ts/`
- [ ] 4. Move examples → `src/node/examples/`, fix their imports
- [ ] 5. Move tests → `src/node/tests/` (no in-file edits)
- [ ] 6. Split `package.json` (root workspace + `src/node` publishable)
- [ ] 7. Split `tsconfig.json` (root base + `src/node` extends it)
- [ ] 8. Update PowerShell scripts' driver paths
- [ ] 9. Update `scripts/run-tests.ts`, `check-zombies.ts`
- [ ] 10. Write `scripts/build.ts` orchestrator
- [ ] 11. Add `src/node/ts/driver-path.ts`
- [ ] 12. Merge `.gitignore`
- [ ] 13. Create `src/rust/` skeleton crate
- [ ] 14. Update `.github/workflows/ci.yml`
- [ ] 15. READMEs (root overview + per-package)
- [ ] 16. Rewrite stale paths in REVIEW/ISSUES/TODO; note in ATTEMPTS
- [ ] 17. Verification pass

## Findings / gotchas

(populated as work proceeds)

## Progress log

- [x] Surveyed repo; confirmed no prior monorepo plan existed in-tree.
- [x] Settled the three under-specified decisions with the user.

## Things not to do

- Don't `sc.exe delete GhostCOM` or `sc.exe stop GhostCOM` (see
  `.claude/CLAUDE.md`) — unrelated to this restructure but easy to hit
  while verifying driver installs.
- Don't replace `.gitignore` wholesale with the plan's version.
- Don't drop the `.node` rename step from `build:addon`.
- Don't rewrite historical `ATTEMPTS.md` entries.
- Don't touch the untracked `experiments/` or `scripts/experiment-rename*`
  beyond repairing the one import path the move breaks.
