/**
 * Signal-change latch — a COM-side change made while the companion has no
 * IOCTL_GCOM_WAIT_SIGNAL_CHANGE pending must not be lost.
 *
 * Regression test for ISSUES.md "Signal changes with no pending waiter are
 * lost": GcomSignalChanged used to clear ChangedMask whether or not a waiter
 * received it, so a change landing between two waits (the addon's watcher
 * thread is between IOCTLs whenever it calls back into JS) never arrived.
 *
 * The companion is driven directly over FFI rather than through the addon's
 * signal watcher, so the test controls exactly when a wait is pending.
 */

import { describe, it, expect, beforeAll } from "bun:test";
import { createRequire } from "node:module";
import { dlopen, FFIType } from "bun:ffi";
import path from "node:path";

const addonPath = path.resolve(import.meta.dir, "../addon/ghostcom.node");
let addonAvailable = false;
try {
  createRequire(import.meta.url)(addonPath);
  addonAvailable = true;
} catch { /* addon not built */ }

const SKIP_MSG = "SKIP: addon not built — run `bun run build:addon` first";

const win32 = dlopen("kernel32.dll", {
  CreateFileW:         { args: ["ptr","u32","u32","ptr","u32","u32","ptr"], returns: FFIType.pointer },
  CloseHandle:         { args: ["ptr"], returns: FFIType.bool },
  CreateEventW:        { args: ["ptr","bool","bool","ptr"], returns: FFIType.pointer },
  DeviceIoControl:     { args: ["ptr","u32","ptr","u32","ptr","u32","ptr","ptr"], returns: FFIType.bool },
  WaitForSingleObject: { args: ["ptr","u32"], returns: FFIType.u32 },
  GetOverlappedResult: { args: ["ptr","ptr","ptr","bool"], returns: FFIType.bool },
  CancelIoEx:          { args: ["ptr","ptr"], returns: FFIType.bool },
  EscapeCommFunction:  { args: ["ptr","u32"], returns: FFIType.bool },
});
const {
  CreateFileW, CloseHandle, CreateEventW, DeviceIoControl,
  WaitForSingleObject, GetOverlappedResult, CancelIoEx, EscapeCommFunction,
} = win32.symbols;

function enc16(s: string): Buffer {
  const b = Buffer.alloc((s.length + 1) * 2);
  for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), i * 2);
  return b;
}
function mkOv(hEvent: unknown): Buffer {
  const ov = Buffer.alloc(32);
  ov.writeBigUInt64LE(BigInt((hEvent as any).valueOf?.() ?? hEvent), 24);
  return ov;
}
const INVALID_HANDLE = 0xFFFFFFFFFFFFFFFFn;
function isValidHandle(h: unknown): boolean {
  const v = BigInt((h as any).valueOf?.() ?? h);
  return v !== 0n && v !== INVALID_HANDLE;
}

// CTL_CODE(0x8001, 0x810, METHOD_BUFFERED, FILE_READ_ACCESS) — ioctls.h
const IOCTL_GCOM_WAIT_SIGNAL_CHANGE = 0x80016040;
const SIGNAL_STATE_SIZE = 56; // sizeof(GCOM_SIGNAL_STATE)
const GCOM_CHANGED_DTR = 0x0004;
const GCOM_CHANGED_COM_OPEN = 0x0100;
const SETDTR = 5;
const CLRDTR = 6;

interface SignalState { sequence: number; changedMask: number; dtr: number }

/** An overlapped IOCTL_GCOM_WAIT_SIGNAL_CHANGE in flight. Holds its buffers
 *  so they outlive the I/O. */
interface PendingWait { h: unknown; evt: unknown; ov: Buffer; out: Buffer }

function issueWait(h: unknown): PendingWait {
  const evt = CreateEventW(null, true, false, null);
  const ov = mkOv(evt);
  const out = Buffer.alloc(SIGNAL_STATE_SIZE);
  DeviceIoControl(h, IOCTL_GCOM_WAIT_SIGNAL_CHANGE, null, 0, out, SIGNAL_STATE_SIZE, null, ov);
  return { h, evt, ov, out };
}

/** Wait up to `ms` for the IOCTL. On timeout, cancel it and wait for the
 *  cancellation to land, so the buffers can be released safely. */
function finishWait(w: PendingWait, ms: number): SignalState | null {
  let completed = WaitForSingleObject(w.evt, ms) === 0;
  if (!completed) {
    CancelIoEx(w.h, w.ov);
    WaitForSingleObject(w.evt, 5000);
  }
  const n = Buffer.alloc(4);
  const ok = GetOverlappedResult(w.h, w.ov, n, false);
  CloseHandle(w.evt);
  if (!completed || !ok || n.readUInt32LE(0) !== SIGNAL_STATE_SIZE) return null;
  return {
    sequence: w.out.readUInt32LE(0),
    changedMask: w.out.readUInt32LE(4),
    dtr: w.out.readUInt32LE(16),
  };
}

interface NativeAddon {
  createPort(n: number): { portNumber: number; companionIndex: number };
  destroyPort(ci: number): void;
}

describe("GhostCOM — signal change latch", () => {
  let native: NativeAddon;

  beforeAll(() => {
    if (!addonAvailable) return;
    native = createRequire(import.meta.url)(addonPath) as NativeAddon;
  });

  it("changes made while no wait is pending complete the next wait at once", () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const { portNumber, companionIndex } = native.createPort(0);
    const hComp = CreateFileW(enc16(`\\\\.\\GCOM${companionIndex}`), 0xC0000000, 3, null, 3, 0x40000000, null);
    const hCom = CreateFileW(enc16(`\\\\.\\COM${portNumber}`), 0xC0000000, 3, null, 3, 0, null);
    try {
      expect(isValidHandle(hComp)).toBe(true);
      expect(isValidHandle(hCom)).toBe(true);

      // No wait is pending on the companion: COM_OPEN above, then two DTR
      // changes, all land in the latch.
      expect(EscapeCommFunction(hCom, SETDTR)).toBe(true);
      expect(EscapeCommFunction(hCom, CLRDTR)).toBe(true);

      const st = finishWait(issueWait(hComp), 1000);
      expect(st).not.toBeNull();
      expect(st!.changedMask & GCOM_CHANGED_COM_OPEN).toBe(GCOM_CHANGED_COM_OPEN);
      expect(st!.changedMask & GCOM_CHANGED_DTR).toBe(GCOM_CHANGED_DTR);
      expect(st!.dtr).toBe(0); // the latest state, after CLRDTR

      // Delivery cleared the latch: the next wait pends until a new change.
      const w = issueWait(hComp);
      expect(WaitForSingleObject(w.evt, 300)).not.toBe(0);
      expect(EscapeCommFunction(hCom, SETDTR)).toBe(true);
      const st2 = finishWait(w, 1000);
      expect(st2).not.toBeNull();
      expect(st2!.changedMask).toBe(GCOM_CHANGED_DTR);
      expect(st2!.dtr).toBe(1);
      expect(st2!.sequence).toBeGreaterThan(st!.sequence);
    } finally {
      if (isValidHandle(hCom)) CloseHandle(hCom);
      if (isValidHandle(hComp)) { CancelIoEx(hComp, null); CloseHandle(hComp); }
      native.destroyPort(companionIndex);
    }
  });
});
