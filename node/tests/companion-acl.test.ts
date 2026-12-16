/**
 * Only Administrators and SYSTEM may open a port's companion device
 * (\\.\GCOM<N>); the COM side (\\.\COM<N>) stays open to everyone.
 *
 * Regression test for ISSUES.md "Companion devices are still world
 * read-write": the companion's ACL granted everyone read-write, so a
 * non-admin could open a free companion and become the device end of a
 * port an administrator created (and, by closing it, destroy the port).
 *
 * A non-admin caller is simulated in-process (./non-admin.ts); the suite
 * runs elevated, as control-acl.test.ts checks.
 */

import { describe, it, expect, beforeAll, afterEach } from "bun:test";
import { createRequire } from "node:module";
import path from "node:path";
import {
  CloseHandle, isValidHandle, openDevice, makeNonAdminToken, asNonAdmin,
  GENERIC_READ, GENERIC_WRITE, ERROR_ACCESS_DENIED,
} from "./non-admin.ts";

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
  listPorts(): Array<{ portNumber: number; companionIndex: number; companionSideOpen: boolean }>;
  openPort(ci: number): { close(): void };
}

describe("GhostCOM — companion device ACL", () => {
  let native: NativeAddon;
  let token: unknown = null;
  let created: number[] = [];

  beforeAll(() => {
    if (!addonAvailable) return;
    native = createRequire(import.meta.url)(addonPath);
    token = makeNonAdminToken();
  });

  afterEach(() => {
    for (const ci of created) {
      // A test that failed may have let the port die already.
      try { native.destroyPort(ci); } catch { /* already gone */ }
    }
    created = [];
  });

  function createPort() {
    const info = native.createPort(0);
    created.push(info.companionIndex);
    return info;
  }

  /** Open `path` as the non-admin; close anything that opened. */
  function nonAdminOpen(p: string, access: number): number {
    const { h, err } = asNonAdmin(token, () => openDevice(p, access));
    if (isValidHandle(h)) CloseHandle(h);
    return err;
  }

  it("a non-admin cannot open a free companion, with any access", () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    const { companionIndex } = createPort();
    const companion = `\\\\.\\GCOM${companionIndex}`;

    expect(nonAdminOpen(companion, GENERIC_READ | GENERIC_WRITE)).toBe(ERROR_ACCESS_DENIED);
    expect(nonAdminOpen(companion, GENERIC_READ)).toBe(ERROR_ACCESS_DENIED);
    // Zero access (CreateFile still asks for SYNCHRONIZE and
    // FILE_READ_ATTRIBUTES) would otherwise claim the companion slot.
    expect(nonAdminOpen(companion, 0)).toBe(ERROR_ACCESS_DENIED);
    // A path below the device must not bypass its ACL (FILE_DEVICE_SECURE_OPEN).
    expect(nonAdminOpen(`${companion}\\x`, GENERIC_READ | GENERIC_WRITE)).toBe(ERROR_ACCESS_DENIED);

    // None of that attached to the port or tore it down.
    const listed = native.listPorts().find(p => p.companionIndex === companionIndex);
    expect(listed).toBeDefined();
    expect(listed!.companionSideOpen).toBe(false);
  });

  it("the elevated creator can still open its companion", () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    const { companionIndex } = createPort();
    const port = native.openPort(companionIndex);
    try {
      expect(native.listPorts().find(p => p.companionIndex === companionIndex)?.companionSideOpen).toBe(true);
    } finally {
      port.close();
    }
  });

  it("a non-admin can still open the COM side read-write", () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    const { portNumber, companionIndex } = createPort();
    const port = native.openPort(companionIndex);
    try {
      expect(nonAdminOpen(`\\\\.\\COM${portNumber}`, GENERIC_READ | GENERIC_WRITE)).toBe(0);
    } finally {
      port.close();
    }
  });
});
