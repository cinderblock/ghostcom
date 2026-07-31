import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Locating the kernel driver at runtime.
 *
 * The driver is not published as its own package — each language
 * binding bundles binaries for the architectures it supports.
 *
 * NOTE: no code signing solution exists yet, so nothing is actually
 * published. Everything found today comes from a local build and is
 * test-signed (`fromSourceTree` will be true). This module is the
 * lookup half of a distribution story whose signing half is missing.
 * For the npm package that means a `driver/<arch>/` directory sitting
 * next to `dist/`, populated at publish time by
 * `scripts/build.ts stage:driver` and gitignored in between.
 *
 * Working from a checkout there is no bundle, so we also look at the
 * driver's MSBuild output tree. That keeps `bun run install:driver`
 * and the tests working before anything has ever been packed.
 */

/** Architectures the driver targets. */
export type DriverArch = "x64" | "arm64";

export interface BundledDriver {
  /** Directory holding ghostcom.sys / .inf / .cat. */
  directory: string;
  /** Absolute path to the primary INF — what pnputil wants. */
  infPath: string;
  /** Architecture these binaries were built for. */
  arch: DriverArch;
  /**
   * True when the driver was found in the repo's MSBuild output rather
   * than a packaged bundle. Callers may want to warn: source-tree
   * builds are test-signed and only load with testsigning enabled.
   */
  fromSourceTree: boolean;
}

/* MSBuild spells the ARM platform "ARM64"; npm and cargo spell the
 * architecture "arm64". The bundle uses the lowercase form, the build
 * tree uses MSBuild's. */
const MSBUILD_PLATFORM: Record<DriverArch, string> = {
  x64: "x64",
  arm64: "ARM64",
};

/* Both `ts/` (running from source under Bun) and `dist/` (running from
 * a published package) sit exactly one level below the package root,
 * so this resolves correctly either way. */
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(MODULE_DIR, "..");
const REPO_ROOT = path.resolve(PACKAGE_ROOT, "..");

/**
 * The architecture of the currently running process, mapped onto the
 * set we ship. Returns null on anything else — GhostCOM is Windows
 * x64/ARM64 only.
 */
export function currentDriverArch(): DriverArch | null {
  switch (process.arch) {
    case "x64":
      return "x64";
    case "arm64":
      return "arm64";
    default:
      return null;
  }
}

/**
 * Find the driver package directory, or null if no candidate exists.
 *
 * @param arch - Architecture to look for. Defaults to this process's.
 */
export function findBundledDriver(
  arch: DriverArch | null = currentDriverArch(),
): BundledDriver | null {
  if (arch === null) return null;

  const candidates: ReadonlyArray<{ dir: string; fromSourceTree: boolean }> = [
    // Published layout: <package>/driver/<arch>/
    { dir: path.join(PACKAGE_ROOT, "driver", arch), fromSourceTree: false },
    // Checkout layout: <repo>/driver/windows/build/<Platform>/Release/
    {
      dir: path.join(
        REPO_ROOT,
        "driver",
        "windows",
        "build",
        MSBUILD_PLATFORM[arch],
        "Release",
      ),
      fromSourceTree: true,
    },
  ];

  for (const { dir, fromSourceTree } of candidates) {
    const infPath = path.join(dir, "ghostcom.inf");
    // Gate on the .sys too: a stale build directory can hold an INF
    // with no driver binary next to it, which would fail confusingly
    // later inside pnputil rather than here.
    if (existsSync(infPath) && existsSync(path.join(dir, "ghostcom.sys"))) {
      return { directory: dir, infPath, arch, fromSourceTree };
    }
  }

  return null;
}

/**
 * Like {@link findBundledDriver}, but throws a message that says what
 * to do about it instead of returning null.
 */
export function requireBundledDriver(
  arch: DriverArch | null = currentDriverArch(),
): BundledDriver {
  const found = findBundledDriver(arch);
  if (found) return found;

  if (arch === null) {
    throw new Error(
      `GhostCOM has no driver for this architecture (process.arch = ` +
        `${process.arch}). Supported: x64, arm64.`,
    );
  }

  throw new Error(
    `No GhostCOM driver found for ${arch}. Looked for a bundled copy ` +
      `in ${path.join(PACKAGE_ROOT, "driver", arch)} and for build ` +
      `output in ${path.join(REPO_ROOT, "driver", "windows", "build", MSBUILD_PLATFORM[arch], "Release")}. ` +
      `From a checkout, run \`bun run build:driver\` at the repo root.`,
  );
}
