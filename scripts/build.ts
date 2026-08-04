#!/usr/bin/env bun
/**
 * Monorepo build orchestrator.
 *
 * Every package under src/ is independently buildable — `cd node &&
 * bun run build` works on its own, and that is what a release pipeline
 * for a single binding would call. This script is the convenience layer
 * on top: it knows the set of packages, the order they build in, and
 * how the driver release payload is assembled.
 *
 * Usage:
 *   bun run scripts/build.ts <command> [args...]
 *   bun run scripts/build.ts help
 */
import { run as safeRun } from "./lib/spawn.ts";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

const DRIVER_DIR = path.join(ROOT, "driver", "windows");
const NODE_DIR = path.join(ROOT, "node");
const RUST_DIR = path.join(ROOT, "rust");
const PYTHON_DIR = path.join(ROOT, "python");
const GO_DIR = path.join(ROOT, "go");

/* Where `stage:driver` assembles the driver release payload.
 *
 * The driver is NOT bundled into the language packages. It is a
 * kernel-mode, administrator-installed, system-wide singleton — one
 * copy per machine, shared by every binding. Bundling it four times
 * would mean four copies of one file the user still installs by hand,
 * version skew when they disagree, and four things to code-sign
 * instead of one. It ships as a single signed artifact on the GitHub
 * Release; bindings locate whatever is installed and negotiate through
 * the protocol major version.
 *
 * NOTE: nothing here is signed in any distributable sense yet.
 * build-driver.ps1 self-signs with a throwaway test cert, so these
 * binaries only load with test signing enabled. See "Signing" in the
 * root README. */
const DRIVER_STAGE_DIR = path.join(ROOT, "dist", "driver");

/* MSBuild platform name → the directory name we stage it under. The
 * casing differs on purpose: MSBuild emits ARM64, but npm/cargo
 * ecosystems conventionally spell the arch lowercase. */
const PLATFORMS: ReadonlyArray<{ msbuild: string; staged: string }> = [
  { msbuild: "x64", staged: "x64" },
  { msbuild: "ARM64", staged: "arm64" },
];

/* Artifacts a consumer needs to install the driver. The .pdb is
 * deliberately excluded — it is large and only useful for kernel
 * debugging, which is not something a package consumer does. */
const DRIVER_ARTIFACTS = [
  "ghostcom.sys",
  "ghostcom.inf",
  "ghostcom.cat",
  "ghostcom-port.inf",
  "ghostcom-port.cat",
];

// ── process helpers ───────────────────────────────────────────

/**
 * Run a command, inheriting stdio.
 *
 * `shell` defaults to true because bun/npm/napi are .cmd shims on
 * Windows and are not otherwise resolvable. Pass false for a real
 * executable whose arguments contain spaces or quotes — going through
 * cmd.exe re-parses the command line and mangles them.
 */
function run(
  cmd: string,
  args: string[],
  cwd: string = ROOT,
): void {
  const rel = path.relative(ROOT, cwd) || ".";
  console.log(`\n→ [${rel}] ${cmd} ${args.join(" ")}`);
  /* safeRun resolves the executable and spawns with shell:false where
   * it can, so arguments containing spaces need no quoting and cmd.exe
   * cannot re-split them. The old `shell` parameter is gone: callers no
   * longer have to know which tools are .cmd shims. */
  const r = safeRun(cmd, args, { cwd, stdio: "inherit" });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`${cmd} exited ${r.status} (in ${rel})`);
  }
}

/**
 * Invoke a script in scripts/ with powershell.exe.
 *
 * `shell: false` is required, not stylistic. powershell.exe is a real
 * executable, and forwarded arguments routinely contain spaces — e.g.
 * `clean:ghostcom -Reason "ctrl-C during tests"`. Going through cmd.exe
 * re-splits those on whitespace, and PowerShell then binds the fragments
 * positionally: the reason becomes "ctrl-C" and "during" silently lands
 * in the next positional parameter. See the note on `run`.
 */
function powershell(script: string, args: string[] = []): void {
  run(
    "powershell",
    ["-ExecutionPolicy", "Bypass", "-File", path.join("scripts", script), ...args],
    ROOT,
    false,
  );
}

/** Remove a path if present. Never throws on a missing path. */
function nuke(target: string): void {
  if (!existsSync(target)) return;
  console.log(`  rm ${path.relative(ROOT, target)}`);
  rmSync(target, { recursive: true, force: true });
}

// ── commands ──────────────────────────────────────────────────

function buildDriver(args: string[]): void {
  powershell("build-driver.ps1", args);
}

function buildNode(): void {
  run("bun", ["run", "build"], NODE_DIR);
}

function buildRust(): void {
  if (!existsSync(path.join(RUST_DIR, "Cargo.toml"))) {
    console.log("rust has no Cargo.toml — skipping.");
    return;
  }
  run("cargo", ["build", "--release"], RUST_DIR);
}

/**
 * Assemble the driver release payload at dist/driver/<arch>/.
 *
 * Copies whatever the build produced — this does not sign anything and
 * does not check that anything signed it. Today that means test-signed
 * binaries. See DRIVER_STAGE_DIR above.
 *
 * Missing architectures are reported and skipped rather than fatal —
 * building ARM64 requires a cross toolchain that most dev boxes don't
 * have, and an x64-only local pack is a legitimate thing to want. CI
 * is where both architectures are required.
 */
function stageDriver(): void {
  let staged = 0;

  for (const { msbuild, staged: arch } of PLATFORMS) {
    const src = path.join(DRIVER_DIR, "build", msbuild, "Release");
    if (!existsSync(src)) {
      console.log(`  ${arch}: no build output at ${path.relative(ROOT, src)} — skipped`);
      continue;
    }

    const present = DRIVER_ARTIFACTS.filter((f) => existsSync(path.join(src, f)));
    if (present.length === 0) {
      console.log(`  ${arch}: build dir exists but holds no driver artifacts — skipped`);
      continue;
    }

    const dest = path.join(DRIVER_STAGE_DIR, arch);
    mkdirSync(dest, { recursive: true });
    for (const file of present) {
      cpSync(path.join(src, file), path.join(dest, file));
    }
    console.log(
      `  ${arch} → ${path.relative(ROOT, dest)} (${present.join(", ")})`,
    );
    staged++;

    const missing = DRIVER_ARTIFACTS.filter((f) => !present.includes(f));
    if (missing.length > 0) {
      console.log(`  ${arch}: NOTE — not built: ${missing.join(", ")}`);
    }
  }

  if (staged === 0) {
    throw new Error(
      "stage:driver found nothing to stage. Run `bun run build:driver` first.",
    );
  }
}

/** Copy LICENSE into a package dir so the published tarball carries it. */
function stageLicense(pkg: string): void {
  const src = path.join(ROOT, "LICENSE");
  if (existsSync(src)) cpSync(src, path.join(pkg, "LICENSE"));
}

function packNode(): void {
  stageLicense(NODE_DIR);
  buildNode();
  run("npm", ["pack"], NODE_DIR);
}

function packRust(): void {
  stageLicense(RUST_DIR);
  // --allow-dirty: the staged LICENSE copy is gitignored by design, so
  // cargo always sees the tree as dirty at pack time.
  run("cargo", ["package", "--allow-dirty"], RUST_DIR);
}

function buildPython(): void {
  if (!existsSync(path.join(PYTHON_DIR, "pyproject.toml"))) {
    console.log("python has no pyproject.toml — skipping.");
    return;
  }
  // Pure Python: there is nothing to compile, so "building" is an
  // import check — which also runs the wire-struct size assertions.
  // shell:false because the -c payload contains spaces and quotes.
  run(
    "python",
    ["-c", "import ghostcom; print('ghostcom', ghostcom.__version__, 'import OK')"],
    PYTHON_DIR,
    false,
  );
}

function buildGo(): void {
  if (!existsSync(path.join(GO_DIR, "go.mod"))) {
    console.log("go has no go.mod — skipping.");
    return;
  }
  run("go", ["build", "./..."], GO_DIR);
  run("go", ["vet", "./..."], GO_DIR);
}

function packPython(): void {
  stageLicense(PYTHON_DIR);
  // `uv build` if available, else the stdlib build module.
  run("python", ["-m", "build", "--wheel", "--sdist"], PYTHON_DIR);
}

function packGo(): void {
  // Go has no package archive step — consumers `go get` the module by
  // tag. The useful pre-publish check is that it builds for every
  // target we claim, with no cgo.
  for (const [goos, goarch] of [
    ["windows", "amd64"],
    ["windows", "arm64"],
    ["linux", "amd64"],
    ["darwin", "arm64"],
  ]) {
    console.log(`\n→ [go] cross-build ${goos}/${goarch}`);
    const r = safeRun("go", ["build", "./..."], {
      cwd: GO_DIR,
      stdio: "inherit",
      env: { ...process.env, GOOS: goos, GOARCH: goarch, CGO_ENABLED: "0" },
    });
    if (r.status !== 0) throw new Error(`go build failed for ${goos}/${goarch}`);
  }
  console.log("\nGo module builds for every claimed target.");
}

function typecheck(): void {
  run("bunx", ["tsc", "-p", path.join("node", "tsconfig.json"), "--noEmit"]);
}

function test(args: string[]): void {
  run("bun", ["run", path.join("scripts", "run-tests.ts"), ...args]);
}

function clean(): void {
  console.log("Cleaning build output...");

  // Node package
  nuke(path.join(NODE_DIR, "dist"));
  nuke(path.join(NODE_DIR, "addon", "target"));
  const addonDir = path.join(NODE_DIR, "addon");
  if (existsSync(addonDir)) {
    for (const f of readdirSync(addonDir)) {
      if (f.endsWith(".node")) nuke(path.join(addonDir, f));
    }
  }

  // Rust crate
  nuke(path.join(RUST_DIR, "target"));

  // Driver
  nuke(path.join(DRIVER_DIR, "build"));
  nuke(path.join(DRIVER_DIR, "x64"));
  nuke(path.join(DRIVER_DIR, "ARM64"));

  // Python / Go build output
  nuke(path.join(PYTHON_DIR, "dist"));
  nuke(path.join(PYTHON_DIR, "build"));
  nuke(path.join(GO_DIR, "ghostcom.exe"));

  // Driver release payload and the staged LICENSE copies
  nuke(DRIVER_STAGE_DIR);
  for (const pkg of [NODE_DIR, RUST_DIR, PYTHON_DIR, GO_DIR]) {
    nuke(path.join(pkg, "LICENSE"));
    nuke(path.join(pkg, "driver"));
  }
  nuke(path.join(PYTHON_DIR, "ghostcom", "driver"));

  // Stale pre-restructure output at the repo root. Harmless to keep,
  // but confusing — it looks like a current build.
  nuke(path.join(ROOT, "dist"));

  console.log("Clean.");
}

// ── dispatch ──────────────────────────────────────────────────

const COMMANDS: Record<string, { describe: string; run: (a: string[]) => void }> = {
  build: {
    describe: "Build everything: driver, then every language binding",
    run: (a) => {
      buildDriver(a);
      buildNode();
      buildRust();
      buildPython();
      buildGo();
    },
  },
  "build:driver": { describe: "Build + test-sign the KMDF driver", run: buildDriver },
  "build:node": { describe: "Build the napi addon and compile TypeScript", run: buildNode },
  "build:rust": { describe: "Build the pure-Rust crate", run: buildRust },
  "build:python": { describe: "Import-check the Python binding", run: buildPython },
  "build:go": { describe: "Build and vet the Go binding", run: buildGo },
  "stage:driver": {
    describe: "Assemble the driver release payload at dist/driver/",
    run: stageDriver,
  },
  "pack:node": { describe: "Build and `npm pack` node (driver not bundled)", run: packNode },
  "pack:rust": { describe: "`cargo package` rust (driver not bundled)", run: packRust },
  "pack:python": { describe: "Build a wheel + sdist (driver not bundled)", run: packPython },
  "pack:go": { describe: "Cross-build go for every claimed target", run: packGo },
  "install:driver": {
    describe: "Install the built driver on this machine",
    run: (a) => powershell("install-driver.ps1", a),
  },
  "uninstall:driver": {
    describe: "Remove the driver from this machine",
    run: (a) => powershell("uninstall-driver.ps1", a),
  },
  "clean:ghostcom": {
    describe: "Diagnose and clean leaked GhostCOM state (devnodes, ComDB, symlinks)",
    run: (a) => powershell("clean-ghostcom.ps1", a),
  },
  test: { describe: "Run the full test suite via run-tests.ts", run: test },
  typecheck: { describe: "Typecheck all TypeScript packages", run: typecheck },
  clean: { describe: "Remove all build artifacts", run: clean },
};

function help(): void {
  console.log("GhostCOM monorepo build orchestrator\n");
  console.log("Usage: bun run scripts/build.ts <command> [args...]\n");
  const width = Math.max(...Object.keys(COMMANDS).map((k) => k.length));
  for (const [name, { describe }] of Object.entries(COMMANDS)) {
    console.log(`  ${name.padEnd(width)}  ${describe}`);
  }
}

const [command, ...rest] = process.argv.slice(2);

if (!command || command === "help" || command === "--help" || command === "-h") {
  help();
  process.exit(command ? 0 : 1);
}

const entry = COMMANDS[command];
if (!entry) {
  console.error(`Unknown command: ${command}\n`);
  help();
  process.exit(1);
}

try {
  entry.run(rest);
} catch (err) {
  console.error(`\n${command} failed: ${(err as Error).message}`);
  process.exit(1);
}
