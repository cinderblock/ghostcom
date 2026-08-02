#!/usr/bin/env bun
/**
 * Refuse to publish from anywhere except CI.
 *
 * Wired in as `prepublishOnly` for the npm package. npm runs that hook
 * before packing, so a `npm publish` / `bun publish` typed on a laptop
 * dies here instead of shipping.
 *
 * Why this is a hard failure rather than a warning:
 *
 *   - Provenance. `npm publish --provenance` in CI produces a signed
 *     attestation tying the tarball to a specific commit and workflow
 *     run. A local publish has none of that, and there is no way to
 *     add it afterwards.
 *   - Reproducibility. CI publishes from a clean checkout. A local
 *     publish can silently ship a dirty working tree or a stale
 *     dist/ from three branches ago.
 *   - Credentials. Registry tokens belong in repo/org secrets, not in
 *     a shell history or a ~/.npmrc that outlives the machine.
 *
 * If a package is ready to release and CI cannot publish it yet, the
 * fix is to build the release workflow — not to bypass this.
 *
 * ONE exception, handled below: publishing a `0.0.0` placeholder to
 * claim a brand-new name on a registry that cannot reserve one.
 *
 * Verify locally with:  bun run scripts/guard-publish.ts
 * (it should fail, which is the point)
 */

import { readFileSync } from "node:fs";
import path from "node:path";

const CI = process.env.CI;

/**
 * The one sanctioned local publish: claiming a brand-new name.
 *
 * npm and crates.io have no way to reserve a name — the package must
 * exist before trusted publishing can be configured on it. So the very
 * first publish is a chicken-and-egg problem that CI cannot solve.
 * (PyPI can: its pending publishers create the project on first CI
 * publish, so PyPI never needs this.)
 *
 * The escape hatch is deliberately version-shaped rather than a flag,
 * because it is then **self-limiting**: `0.0.0` can be published
 * exactly once, ever — a registry refuses a duplicate version. There is
 * no way to reuse this to sneak out a real release, and no environment
 * variable to habitually set.
 */
function placeholderVersion(): string | null {
  try {
    const pkgPath = path.join(process.cwd(), "package.json");
    const { version } = JSON.parse(readFileSync(pkgPath, "utf8"));
    return version === "0.0.0" ? version : null;
  } catch {
    return null;
  }
}

if (!CI || CI === "false") {
  const placeholder = placeholderVersion();
  if (placeholder) {
    console.error(
      `guard-publish: allowing a local publish of the ${placeholder} ` +
        `name-claiming placeholder.\n` +
        `  This is the one sanctioned exception. It works exactly once — ` +
        `the registry will\n  refuse a second ${placeholder}.\n` +
        `  Next: configure trusted publishing on the now-existing ` +
        `package, so the first\n  real release comes from CI with ` +
        `provenance.`,
    );
    process.exit(0);
  }
}

// GitHub Actions sets both; other CI systems set at least CI. Accept
// any truthy CI rather than pinning to one provider, but report which
// one so an unexpected environment is visible in the log.
const provider =
  process.env.GITHUB_ACTIONS === "true"
    ? "GitHub Actions"
    : CI
      ? "an unrecognised CI system"
      : null;

if (!CI || CI === "false") {
  console.error(
    `
┌──────────────────────────────────────────────────────────────┐
│  Refusing to publish: this is not CI.                        │
└──────────────────────────────────────────────────────────────┘

GhostCOM packages are published exclusively from GitHub Actions.

  Why:  CI publishing gives provenance attestation, a reproducible
        build from a clean checkout, and an auditable record tied to
        a specific commit. A local publish has none of those, and can
        silently ship a dirty tree or a stale build directory.

  To release:  push a version tag.

      git tag v0.1.0 && git push origin v0.1.0

  That runs .github/workflows/release.yml, which builds, signs, and
  publishes every package.

If CI cannot publish this package yet, the fix is to finish the
release workflow — not to set CI=1 and run this by hand.

The only sanctioned local publish is a 0.0.0 placeholder that claims a
brand-new package name, which this guard allows automatically. This
package is not at 0.0.0, so that is not what is happening here.
`.trim(),
  );
  process.exit(1);
}

console.log(`guard-publish: running under ${provider} — publish allowed.`);
