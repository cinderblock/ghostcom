/**
 * A port must not outlive a process that is killed while it owns it.
 *
 * Regression test for ISSUES.md "Port pair leaks on abnormal process exit".
 * Companion-handle close already destroyed a port, but a process killed
 * after creating a port and before opening its companion left the port in
 * the driver forever: nothing owned it. The addon now creates ports with
 * GCOM_CREATE_FLAG_OWNED_BY_HANDLE on a process-lifetime control handle, so
 * the driver destroys the port when that handle closes with the process.
 *
 * Each case runs the addon in a child process and kills it (TerminateProcess:
 * no exit handlers, no destroy()).
 */

import { describe, it, expect, beforeAll } from "bun:test";
import { createRequire } from "node:module";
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
  listPorts(): Array<{ portNumber: number; companionIndex: number; companionSideOpen: boolean }>;
}

function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)); }

/** Child: create a port, optionally open its companion, report, then idle
 *  until killed. */
const CHILD = `
  const native = require(process.env.GCOM_ADDON);
  const { portNumber, companionIndex } = native.createPort(0);
  globalThis.keep = process.env.GCOM_OPEN === "1" ? native.openPort(companionIndex) : null;
  console.log(JSON.stringify({ portNumber, companionIndex }));
  setInterval(() => {}, 1000);
`;

async function runAndKill(openCompanion: boolean): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", CHILD], {
    env: { ...process.env, GCOM_ADDON: addonPath, GCOM_OPEN: openCompanion ? "1" : "0" },
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    const reader = child.stdout.getReader();
    let text = "";
    const deadline = Date.now() + 15_000;
    while (!text.includes("\n")) {
      if (Date.now() > deadline) throw new Error("child never reported its port");
      const { value, done } = await reader.read();
      if (done) throw new Error(`child exited early: ${text}`);
      text += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    return JSON.parse(text.split("\n")[0]).companionIndex as number;
  } finally {
    child.kill(9);
    await child.exited;
  }
}

async function waitGone(native: NativeAddon, companionIndex: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (!native.listPorts().some(p => p.companionIndex === companionIndex)) return true;
    if (Date.now() > deadline) return false;
    await sleep(100);
  }
}

describe("GhostCOM — ports die with a killed owner process", () => {
  let native: NativeAddon;

  beforeAll(() => {
    if (!addonAvailable) return;
    native = createRequire(import.meta.url)(addonPath) as NativeAddon;
  });

  it("a port whose companion was never opened is destroyed when its creator is killed", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    const ci = await runAndKill(false);
    try {
      expect(await waitGone(native, ci, 5000)).toBe(true);
    } finally {
      native.destroyPort(ci);
    }
  });

  it("a port with an open companion is destroyed when its owner is killed", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    const ci = await runAndKill(true);
    try {
      expect(await waitGone(native, ci, 5000)).toBe(true);
    } finally {
      native.destroyPort(ci);
    }
  });

  it("a port this process created stays until it is destroyed", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    const { companionIndex } = native.createPort(0);
    try {
      await sleep(300);
      expect(native.listPorts().some(p => p.companionIndex === companionIndex)).toBe(true);
    } finally {
      native.destroyPort(companionIndex);
    }
  });
});
