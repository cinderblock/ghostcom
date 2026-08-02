#!/usr/bin/env bun
/**
 * Claim the `ghostcom` name on registries that cannot reserve one.
 *
 * npm and crates.io both require a package to exist before a trusted
 * publisher can be configured on it, so the first publish is a
 * chicken-and-egg problem CI cannot solve. Version `0.0.0` is used for
 * that first publish: it is self-limiting, because a registry refuses a
 * duplicate version, and it leaves `0.1.0` free to be the first release
 * that comes from CI with provenance.
 *
 * ── The two registries want OPPOSITE things here ──────────────
 *
 * **npm forbids placeholders.** Its Terms of Use treat publishing to
 * reserve a name as squatting: a name is squatted "if the package has
 * no genuine function… content that exists only to reserve a name", and
 * offending accounts "may be removed or renamed without notice". So the
 * npm claim publishes the REAL package — the built binding, which does
 * something — at version 0.0.0. Not a stub.
 *
 * **crates.io accommodates placeholders.** It is first-come
 * first-served with no formal squatting policy, and its guidance asks
 * that a placeholder crate say so in its documentation: that it is
 * functionally empty, exists to reserve the name, and should not be
 * used. So the crates.io claim publishes exactly that, with that
 * wording.
 *
 * Getting these backwards risks the npm account, not just the package.
 *
 * PyPI is deliberately NOT handled here. It supports *pending
 * publishers*: configure a trusted publisher for a project that does not
 * exist yet and the first CI publish creates it. PyPI never needs a
 * manual claim, so doing one would be strictly worse.
 *
 * Usage:
 *   bun run scripts/claim-package-names.ts            # dry run (default)
 *   bun run scripts/claim-package-names.ts --publish  # actually claim
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const STAGE = path.join(ROOT, "dist", "name-claim");
const REPO = "https://github.com/cinderblock/ghostcom";
const PUBLISH = process.argv.includes("--publish");

const BLURB =
  "Virtual COM port creation for Windows, backed by the GhostCOM KMDF " +
  "kernel driver.";

/** README shipped inside each placeholder. */
function placeholderReadme(): string {
  // Wording follows crates.io's guidance for placeholder crates: say
  // plainly that it is functionally empty, exists to reserve the name,
  // and should not be used.
  return `# ghostcom

**This crate is functionally empty. It exists to reserve the crate name
and should not be used.**

It is published at \`0.0.0\` so that trusted publishing can be configured
on the crate; the first real release is \`0.1.0\`, published from CI with
provenance.

${BLURB}

Source, documentation and releases: ${REPO}
`;
}

// ── availability ──────────────────────────────────────────────

type Availability = "available" | "taken" | "unknown";

/**
 * Is `ghostcom` still free on a registry?
 *
 * Checked before staging so a dry run actually tells you the one thing
 * worth knowing. Names can be claimed by anyone at any time, so this is
 * a point-in-time answer — the registry itself remains the real gate,
 * and will reject a duplicate.
 *
 * npm is queried through the npm client rather than a plain HTTP call.
 * The client honours whatever proxy, registry override and CA config
 * the machine already has, so it answers correctly in environments
 * where a bare HTTP request does not — agent sandboxes and corporate
 * proxies both do this. It is the more robust of the two regardless.
 */
function checkNpm(): Availability {
  const r = spawnSync("npm", ["view", "ghostcom", "version"], {
    encoding: "utf8",
    shell: true,
  });
  if (r.status === 0) return "taken";
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (out.includes("E404") || out.includes("404 Not Found")) return "available";
  return "unknown";
}

/** HTTP-based check for registries with a simple JSON API. */
async function checkHttp(url: string): Promise<Availability> {
  try {
    const res = await fetch(url, {
      // crates.io rejects requests without a descriptive User-Agent.
      headers: { "user-agent": "ghostcom-name-claim (github.com/cinderblock/ghostcom)" },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 404) return "available";
    if (res.ok) return "taken";
    return "unknown";
  } catch {
    return "unknown";
  }
}

const MARK: Record<Availability, string> = {
  available: "AVAILABLE",
  taken: "TAKEN",
  unknown: "UNKNOWN (network?)",
};

function run(cmd: string, args: string[], cwd: string): boolean {
  console.log(`\n  $ ${cmd} ${args.join(" ")}   (in ${path.relative(ROOT, cwd)})`);
  if (!PUBLISH) {
    console.log("    [dry run — not executed]");
    return true;
  }
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: true });
  return r.status === 0;
}

// ── npm: publish the REAL package at 0.0.0 ───────────────────

const NODE_DIR = path.join(ROOT, "node");

/**
 * Temporarily set node/package.json to 0.0.0 and hand back a restore
 * function.
 *
 * npm forbids reserving a name with a non-functional package, so the
 * claim has to be the genuine binding. The only thing altered is the
 * version, and it is always put back — including when the publish
 * fails.
 */
function withVersion0(): () => void {
  const pkgPath = path.join(NODE_DIR, "package.json");
  const original = readFileSync(pkgPath, "utf8");
  const parsed = JSON.parse(original);
  console.log(
    `\n  temporarily setting node/package.json ${parsed.version} -> 0.0.0`,
  );
  parsed.version = "0.0.0";
  writeFileSync(pkgPath, JSON.stringify(parsed, null, 2) + "\n");
  return () => {
    writeFileSync(pkgPath, original);
    console.log("  restored node/package.json version");
  };
}

/** The real package must actually be built, or the claim ships nothing. */
function assertNodeBuilt(): boolean {
  const needed = [
    path.join(NODE_DIR, "dist", "index.js"),
    path.join(NODE_DIR, "addon", "ghostcom.node"),
  ];
  const missing = needed.filter((f) => !existsSync(f));
  if (missing.length) {
    console.error(
      "\n  npm claim needs the package built first — missing:\n" +
        missing.map((m) => `    ${path.relative(ROOT, m)}`).join("\n") +
        "\n  Run: bun run build:node",
    );
    return false;
  }
  return true;
}

// ── crates.io ─────────────────────────────────────────────────

function stageCargo(): string {
  const dir = path.join(STAGE, "cargo");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, "src"), { recursive: true });

  writeFileSync(
    path.join(dir, "Cargo.toml"),
    `[package]
name = "ghostcom"
version = "0.0.0"
edition = "2021"
description = "${BLURB} Placeholder — see ${REPO}"
license = "MIT"
repository = "${REPO}"
readme = "README.md"
`,
  );
  writeFileSync(
    path.join(dir, "src", "lib.rs"),
    `//! Placeholder. This 0.0.0 exists only to claim the crate name so
//! that trusted publishing can be configured on it. The first real
//! release is 0.1.0, published from CI.
//!
//! See ${REPO}
`,
  );
  writeFileSync(path.join(dir, "README.md"), placeholderReadme());
  return dir;
}

// ── main ──────────────────────────────────────────────────────

console.log(
  PUBLISH
    ? "Claiming package names (THIS PUBLISHES — irreversible on crates.io)"
    : "Dry run. Re-run with --publish to actually claim the names.",
);

console.log("\nChecking availability of `ghostcom`:");
const npmState = checkNpm();
const cratesState = await checkHttp("https://crates.io/api/v1/crates/ghostcom");
// PyPI is not claimed here, but knowing it is free confirms the pending
// publisher route is actually open.
const pypiState = await checkHttp("https://pypi.org/pypi/ghostcom/json");

for (const [name, state] of [
  ["npm", npmState],
  ["crates.io", cratesState],
  ["PyPI (informational)", pypiState],
] as Array<[string, Availability]>) {
  console.log(`  ${name.padEnd(22)} ${MARK[state]}`);
}

if (npmState === "taken" || cratesState === "taken") {
  console.log(
    "\nA name is already taken. If that is not you, the package will have to " +
      "be\nrenamed — in the manifests, the docs, and the trusted-publisher " +
      "config.\nIf it IS you, the name is already claimed and this script has " +
      "nothing to do.",
  );
}

const cargoDir = stageCargo();
console.log(
  `\nStaged the crates.io placeholder under ${path.relative(ROOT, STAGE)}/`,
);

let ok = true;

// Skip anything already taken rather than firing a publish that will be
// rejected — a partial claim (one registry succeeded, one failed) is the
// confusing state worth avoiding. "unknown" still attempts: the registry
// is the real gate and will reject a duplicate.
if (npmState === "taken") {
  console.log("\n  skipping npm — name already taken");
} else if (!assertNodeBuilt()) {
  ok = false;
} else {
  // The REAL package, at 0.0.0. npm treats a non-functional
  // name-reserving publish as a Terms of Use violation.
  console.log("\n  npm: publishing the real node/ package at 0.0.0");
  const restore = PUBLISH ? withVersion0() : () => {};
  try {
    ok = run("npm", ["publish", "--access", "public"], NODE_DIR) && ok;
  } finally {
    restore();
  }
}

if (cratesState === "taken") {
  console.log("\n  skipping crates.io — name already taken");
} else {
  ok = run("cargo", ["publish", "--allow-dirty"], cargoDir) && ok;
}

console.log(`
PyPI is intentionally skipped — it supports pending publishers, so the
project is created by the first CI publish. Configure it there instead.

After the names exist:
  1. Configure trusted publishing on the npm package and the crate,
     pointing at ${REPO}, .github/workflows/release.yml, and the
     'release' environment.
  2. Add a PyPI pending publisher with the same three values.
  3. Tag v0.1.0 — that release is the first real one, with provenance.
`);

if (!ok) {
  console.error("At least one publish failed — see the output above.");
  process.exit(1);
}
