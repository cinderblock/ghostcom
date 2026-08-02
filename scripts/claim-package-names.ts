#!/usr/bin/env bun
/**
 * Claim the `ghostcom` name on registries that cannot reserve one.
 *
 * npm and crates.io have no reservation mechanism: a package must exist
 * before you can configure anything on it, including OIDC trusted
 * publishing. So the very first publish is a chicken-and-egg problem CI
 * cannot solve, and a local publish of a throwaway `0.0.0` placeholder
 * is the sanctioned way out. See "The one exception" in the global
 * publishing rule.
 *
 * PyPI is deliberately NOT handled here. It supports *pending
 * publishers*: configure a trusted publisher for a project that does not
 * exist yet and the first CI publish creates it. PyPI never needs a
 * manual claim, so doing one would be strictly worse.
 *
 * What gets published is a minimal stub — name, version, license, and a
 * README pointing at the repository. Not the real package. `0.1.0` and
 * everything after comes from CI with provenance.
 *
 * This is self-limiting: `0.0.0` can be published exactly once, because
 * a registry refuses a duplicate version.
 *
 * Usage:
 *   bun run scripts/claim-package-names.ts            # dry run (default)
 *   bun run scripts/claim-package-names.ts --publish  # actually claim
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const STAGE = path.join(ROOT, "dist", "name-claim");
const REPO = "https://github.com/cinderblock/ghostcom";
const PUBLISH = process.argv.includes("--publish");

const BLURB =
  "Virtual COM port creation for Windows, backed by the GhostCOM KMDF " +
  "kernel driver.";

/** README shipped inside each placeholder. */
function readme(registry: string, real: string): string {
  return `# ghostcom

**This ${registry} \`0.0.0\` is a placeholder.** It exists only to claim
the name so that trusted publishing can be configured on the package.
It contains no working code — do not install it.

The first real release is \`0.1.0\`, published from CI with provenance.

${BLURB}

Install instead:

\`\`\`
${real}
\`\`\`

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

// ── npm ───────────────────────────────────────────────────────

function stageNpm(): string {
  const dir = path.join(STAGE, "npm");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: "ghostcom",
        version: "0.0.0",
        description: `${BLURB} Placeholder — see ${REPO}`,
        license: "MIT",
        repository: { type: "git", url: `git+${REPO}.git` },
        homepage: REPO,
        // No "files", no "main": there is nothing to run. Keeping the
        // stub inert means nobody can accidentally depend on it.
        keywords: ["serial", "com-port", "virtual-serial", "windows"],
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(path.join(dir, "README.md"), readme("npm", "npm install ghostcom"));
  return dir;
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
  writeFileSync(
    path.join(dir, "README.md"),
    readme("crates.io", "cargo add ghostcom"),
  );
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

const npmDir = stageNpm();
const cargoDir = stageCargo();
console.log(`\nStaged placeholders under ${path.relative(ROOT, STAGE)}/`);

let ok = true;

// Skip anything already taken rather than firing a publish that will be
// rejected — a partial claim (one registry succeeded, one failed) is the
// confusing state worth avoiding. "unknown" still attempts: the registry
// is the real gate and will reject a duplicate.
if (npmState === "taken") {
  console.log("\n  skipping npm — name already taken");
} else {
  ok = run("npm", ["publish", "--access", "public"], npmDir) && ok;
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
