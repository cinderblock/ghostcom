/**
 * Destroying a port must remove its PnP devnode and release its COM number.
 *
 * Regression test for ISSUES.md "Destroying a port leaves its PnP devnode and
 * ComDB claim behind": a clean create/destroy left the port's devnode behind
 * as a non-present device, still holding its COM Name Arbiter (ComDB) claim.
 * A full CI suite run left 56 of them. `destroyPort` now uninstalls the
 * devnode (DiUninstallDevice, which runs the Ports class installer's removal
 * and so releases the ComDB claim).
 *
 * Needs the port's devnode to have been installed first, so it waits for the
 * port to show up in the Ports class, as enumeration.test.ts does.
 */

import { describe, it, expect, beforeAll } from "bun:test";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import path from "node:path";

const addonPath = path.resolve(import.meta.dir, "../addon/ghostcom.node");
let addonAvailable = false;
try {
  createRequire(import.meta.url)(addonPath);
  addonAvailable = true;
} catch { /* addon not built */ }

const SKIP_MSG = "SKIP: addon not built — run `bun run build:addon` first";

interface NativeAddon {
  createPort(n: number): { portNumber: number; companionIndex: number };
  destroyPort(ci: number): void;
}

function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)); }

function ps(script: string): string {
  const r = spawnSync(
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
    { encoding: "utf8" },
  );
  return (r.stdout ?? "").trim();
}

/** Port numbers of every GCOM\COMPORT devnode, present or not. The driver
 *  makes the port number the PDO's instance ID; PnP may prefix it. */
function devnodePorts(): number[] {
  const out = ps(`
    Get-PnpDevice -ErrorAction SilentlyContinue |
      Where-Object { $_.InstanceId -like 'GCOM\\COMPORT\\*' } |
      ForEach-Object { $_.InstanceId }
  `);
  return out.split(/\r?\n/).filter(Boolean).map(id => Number(id.split("\\").pop()!.split("&").pop()));
}

/** Is COM<n> claimed in the COM Name Arbiter database? */
function comDbClaims(n: number): boolean {
  const out = ps(`
    (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\COM Name Arbiter' -Name ComDB).ComDB -join ','
  `);
  const bytes = out.split(",").filter(Boolean).map(Number);
  const i = n - 1;
  return ((bytes[i >> 3] ?? 0) >> (i & 7) & 1) === 1;
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (check()) return true;
    if (Date.now() > deadline) return false;
    await sleep(500);
  }
}

describe("GhostCOM — destroy removes the port's devnode", () => {
  let native: NativeAddon;

  beforeAll(() => {
    if (!addonAvailable) return;
    native = createRequire(import.meta.url)(addonPath) as NativeAddon;
  });

  it("no devnode and no ComDB claim survive a clean create/destroy", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const { portNumber, companionIndex } = native.createPort(0);
    let destroyed = false;
    try {
      // Let PnP enumerate it and msports install it (that is what claims
      // the COM number), so there is something to leak.
      const installed = await waitFor(() => /OK/.test(ps(`
        Get-PnpDevice -Class Ports -Status OK -ErrorAction SilentlyContinue |
          Where-Object { $_.FriendlyName -match "\\(COM${portNumber}\\)" } |
          ForEach-Object { 'OK' }
      `)), 20_000);
      expect(installed).toBe(true);
      expect(devnodePorts()).toContain(portNumber);
      expect(comDbClaims(portNumber)).toBe(true);

      native.destroyPort(companionIndex);
      destroyed = true;

      expect(await waitFor(() => !devnodePorts().includes(portNumber), 5000)).toBe(true);
      expect(comDbClaims(portNumber)).toBe(false);
    } finally {
      if (!destroyed) native.destroyPort(companionIndex);
    }
  }, 60_000);
});
