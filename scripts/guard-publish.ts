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
 * Verify locally with:  bun run scripts/guard-publish.ts
 * (it should fail, which is the point)
 */

const CI = process.env.CI;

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
`.trim(),
  );
  process.exit(1);
}

console.log(`guard-publish: running under ${provider} — publish allowed.`);
