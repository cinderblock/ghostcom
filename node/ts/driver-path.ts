import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Locating the kernel driver's *installable files*.
 *
 * The driver is **not** bundled in this package. It is a kernel-mode,
 * administrator-installed, system-wide singleton — exactly one copy per
 * machine, shared by every GhostCOM binding. Shipping a copy inside each
 * npm / PyPI / crates package would mean four copies of one file the
 * user still has to install by hand, plus version skew whenever the
 * bundled copy and the installed one disagree. It would also mean four
 * things to code-sign instead of one.
 *
 * So the driver is distributed as a single signed artifact on the GitHub
 * Release, installed once, and every binding then talks to whatever is
 * installed — negotiating compatibility through the protocol major
 * version rather than by shipping matched bytes.
 *
 * This module exists for the *installer* path only: finding driver files
 * on disk so they can be handed to `pnputil`. To ask whether the driver
 * is usable, call `isDriverInstalled()` instead.
 */

/**
 * Guidance shown when the driver is missing.
 *
 * Exported so the library error, any CLI and downstream tooling all say
 * the same thing. Mirrors `DRIVER_NOT_INSTALLED_HELP` in the Rust crate
 * and Python package, and `DriverNotInstalledHelp` in the Go module.
 */
export const DRIVER_NOT_INSTALLED_HELP = `GhostCOM driver is not installed.

The driver is a separate, system-wide component - this package does not
bundle it. Install it once, as Administrator:

  1. Download ghostcom-driver-<version>-<arch>.zip from
     https://github.com/cinderblock/ghostcom/releases
  2. Unpack it, then run:
     pnputil /add-driver ghostcom.inf /install

Builds are currently TEST-SIGNED, so the machine also needs:
     bcdedit /set testsigning on      (reboot required)`;

/** Architectures the driver targets. */
export type DriverArch = "x64" | "arm64";

/** Where a located driver package came from. */
export type DriverSource =
  /** The `GHOSTCOM_DRIVER_PATH` environment override. */
  | "env"
  /** This repository's MSBuild output — a development checkout. */
  | "source-tree";

export interface DriverPackage {
  /** Directory holding ghostcom.sys / .inf / .cat. */
  directory: string;
  /** Absolute path to the primary INF — what pnputil wants. */
  infPath: string;
  /** Architecture these binaries were built for. */
  arch: DriverArch;
  /** Where it was found. */
  source: DriverSource;
}

/* MSBuild spells the ARM platform "ARM64"; package ecosystems spell the
 * architecture "arm64". */
const MSBUILD_PLATFORM: Record<DriverArch, string> = {
  x64: "x64",
  arm64: "ARM64",
};

/* Both `ts/` (running from source under Bun) and `dist/` (running from
 * a published package) sit one level below the package root. */
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(MODULE_DIR, "..");
const REPO_ROOT = path.resolve(PACKAGE_ROOT, "..");

/**
 * The architecture of the current process, mapped onto what we ship.
 *
 * Returns null on anything else — GhostCOM is Windows x64/ARM64 only.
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
 * Find driver files to install, or null if none are on this machine.
 *
 * Search order:
 *
 * 1. `GHOSTCOM_DRIVER_PATH` — point this at an unpacked release
 *    archive. This is the supported path for an installed package.
 * 2. This repo's MSBuild output, for a development checkout.
 *
 * A published package on a normal machine finds nothing here, and that
 * is correct: download the driver archive from the GitHub Release and
 * install it, or point `GHOSTCOM_DRIVER_PATH` at it.
 *
 * @param arch - Architecture to look for. Defaults to this process's.
 */
export function findDriverPackage(
  arch: DriverArch | null = currentDriverArch(),
): DriverPackage | null {
  if (arch === null) return null;

  const candidates: Array<{ dir: string; source: DriverSource }> = [];

  const override = process.env.GHOSTCOM_DRIVER_PATH;
  if (override) candidates.push({ dir: override, source: "env" });

  candidates.push({
    dir: path.join(
      REPO_ROOT,
      "driver",
      "windows",
      "build",
      MSBUILD_PLATFORM[arch],
      "Release",
    ),
    source: "source-tree",
  });

  for (const { dir, source } of candidates) {
    const infPath = path.join(dir, "ghostcom.inf");
    // Gate on the .sys too: a stale build directory can hold an INF
    // with no driver next to it, which fails confusingly later inside
    // pnputil rather than here.
    if (existsSync(infPath) && existsSync(path.join(dir, "ghostcom.sys"))) {
      return { directory: dir, infPath, arch, source };
    }
  }
  return null;
}

/**
 * Like {@link findDriverPackage}, but throws a message that says what to
 * do about it instead of returning null.
 */
export function requireDriverPackage(
  arch: DriverArch | null = currentDriverArch(),
): DriverPackage {
  const found = findDriverPackage(arch);
  if (found) return found;

  if (arch === null) {
    throw new Error(
      `GhostCOM has no driver for this architecture (process.arch = ` +
        `${process.arch}). Supported: x64, arm64.`,
    );
  }

  throw new Error(
    `No GhostCOM driver files found for ${arch}.\n` +
      `The driver is not bundled with this package — it is installed ` +
      `separately, once per machine.\n` +
      `  - download ghostcom-driver-<version>-${arch}.zip from the ` +
      `GitHub Release and install it, or\n` +
      `  - set GHOSTCOM_DRIVER_PATH to an unpacked copy, or\n` +
      `  - from a checkout, run \`bun run build:driver\`.`,
  );
}
