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

const npmDir = stageNpm();
const cargoDir = stageCargo();
console.log(`\nStaged placeholders under ${path.relative(ROOT, STAGE)}/`);

let ok = true;
ok = run("npm", ["publish", "--access", "public"], npmDir) && ok;
ok = run("cargo", ["publish", "--allow-dirty"], cargoDir) && ok;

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
