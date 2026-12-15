/**
 * COM-side read timeouts — the driver must honour COMMTIMEOUTS the way
 * serial.sys does.
 *
 * Regression tests for the "Read timeouts" work in plans/driver-bugs.md.
 * Before it, only MAXDWORD/0/0 (return immediately) was honoured: any other
 * read pended until data arrived, then returned whatever was there. So a
 * read with a timeout and no data (pyserial `timeout=1`, .NET ReadTimeout)
 * never returned, and a read with a total or interval timeout returned the
 * first chunk instead of waiting for the buffer to fill.
 *
 * Also closes ISSUES.md "companion → COM data path requires driver rebuild
 * (ReadIntervalTimeout fix)": the MAXDWORD/0/0 cases below are that fix,
 * run against a CI-built driver.
 *
 * The all-zero case (complete on first data) is covered by every other
 * file that reads the COM side.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from "bun:test";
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
  ReadFile:            { args: ["ptr","ptr","u32","ptr","ptr"], returns: FFIType.bool },
  WaitForSingleObject: { args: ["ptr","u32"], returns: FFIType.u32 },
  GetOverlappedResult: { args: ["ptr","ptr","ptr","bool"], returns: FFIType.bool },
  CancelIoEx:          { args: ["ptr","ptr"], returns: FFIType.bool },
  SetCommTimeouts:     { args: ["ptr","ptr"], returns: FFIType.bool },
});
const {
  CreateFileW, CloseHandle, CreateEventW, ReadFile,
  WaitForSingleObject, GetOverlappedResult, CancelIoEx, SetCommTimeouts,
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
function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)); }

const MAXDWORD = 0xFFFFFFFF;

function setTimeouts(h: unknown, interval: number, multiplier: number, constant: number): boolean {
  const t = Buffer.alloc(20); // COMMTIMEOUTS
  t.writeUInt32LE(interval, 0);
  t.writeUInt32LE(multiplier, 4);
  t.writeUInt32LE(constant, 8);
  return SetCommTimeouts(h, t);
}

interface ReadResult { data: Buffer; elapsedMs: number; completed: boolean }

/**
 * Start an overlapped ReadFile of `size` bytes, run `during` (e.g. companion
 * writes) while it is in flight, and wait up to `capMs` for it. A read still
 * pending at the cap is cancelled and reported as not completed.
 */
async function timedRead(
  h: unknown, size: number, capMs: number, during?: () => Promise<void>,
): Promise<ReadResult> {
  const evt = CreateEventW(null, true, false, null);
  const ov = mkOv(evt);
  const buf = Buffer.alloc(size);
  const start = performance.now();
  ReadFile(h, buf, size, null, ov);
  const work = during ? during() : Promise.resolve();

  let completed = false;
  while (performance.now() - start < capMs) {
    if (WaitForSingleObject(evt, 0) === 0) { completed = true; break; }
    await sleep(5);
  }
  const elapsedMs = performance.now() - start;
  await work;
  if (!completed) {
    CancelIoEx(h, ov);
    WaitForSingleObject(evt, 5000);
  }
  const n = Buffer.alloc(4);
  GetOverlappedResult(h, ov, n, false);
  CloseHandle(evt);
  return { data: buf.subarray(0, n.readUInt32LE(0)), elapsedMs, completed };
}

interface NativeStream {
  write(b: Buffer, cb: (e?: Error | null) => void): void;
  onData(cb: (c: Buffer) => void): void;
  onReadError(cb: (m: string) => void): void;
  shutdown(): void;
}
interface NativePort {
  createStream(): NativeStream;
  close(): void;
}
interface NativeAddon {
  createPort(n: number): { portNumber: number; companionIndex: number };
  openPort(ci: number): NativePort;
  destroyPort(ci: number): void;
}

describe("GhostCOM — COM read timeouts (COMMTIMEOUTS)", () => {
  let native: NativeAddon;
  let companionIndex = -1;
  let port: NativePort | null = null;
  let stream: NativeStream | null = null;
  let hCom: unknown = null;

  const companionWrite = (s: string) =>
    new Promise<void>((res, rej) => stream!.write(Buffer.from(s), e => (e ? rej(e) : res())));

  beforeAll(() => {
    if (!addonAvailable) return;
    native = createRequire(import.meta.url)(addonPath) as NativeAddon;
  });

  beforeEach(() => {
    if (!addonAvailable) return;
    const created = native.createPort(0);
    companionIndex = created.companionIndex;
    port = native.openPort(companionIndex);
    stream = port.createStream();
    stream.onData(() => {});
    stream.onReadError(() => {});
    hCom = CreateFileW(enc16(`\\\\.\\COM${created.portNumber}`), 0xC0000000, 3, null, 3, 0x40000000, null);
    expect(isValidHandle(hCom)).toBe(true);
  });

  afterEach(async () => {
    if (!addonAvailable) return;
    if (hCom && isValidHandle(hCom)) CloseHandle(hCom);
    hCom = null;
    try { stream?.shutdown(); } catch {}
    try { port?.close(); } catch {}
    stream = null;
    port = null;
    await sleep(50);
    if (companionIndex >= 0) native.destroyPort(companionIndex);
    companionIndex = -1;
  });

  it("MAXDWORD/0/0 on an empty ring returns at once with 0 bytes", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    expect(setTimeouts(hCom, MAXDWORD, 0, 0)).toBe(true);
    const r = await timedRead(hCom, 64, 2000);
    expect(r.completed).toBe(true);
    expect(r.data.length).toBe(0);
    expect(r.elapsedMs).toBeLessThan(200);
  });

  it("MAXDWORD/0/0 drains what the companion wrote (serialport's drain read)", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    await companionWrite("hello");
    await sleep(50);
    expect(setTimeouts(hCom, MAXDWORD, 0, 0)).toBe(true);
    const r = await timedRead(hCom, 64, 2000);
    expect(r.completed).toBe(true);
    expect(r.data.toString()).toBe("hello");
  });

  it("MAXDWORD/MAXDWORD/c with no data times out after c ms with 0 bytes", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    expect(setTimeouts(hCom, MAXDWORD, MAXDWORD, 300)).toBe(true);
    const r = await timedRead(hCom, 64, 3000);
    expect(r.completed).toBe(true);
    expect(r.data.length).toBe(0);
    expect(r.elapsedMs).toBeGreaterThanOrEqual(250);
    expect(r.elapsedMs).toBeLessThan(1500);
  });

  it("MAXDWORD/MAXDWORD/c returns as soon as the first data arrives", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    expect(setTimeouts(hCom, MAXDWORD, MAXDWORD, 5000)).toBe(true);
    const r = await timedRead(hCom, 64, 3000, async () => {
      await sleep(100);
      await companionWrite("abc");
    });
    expect(r.completed).toBe(true);
    expect(r.data.toString()).toBe("abc");
    expect(r.elapsedMs).toBeLessThan(1000);
  });

  it("a total constant timeout ends a read that gets no data", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    expect(setTimeouts(hCom, 0, 0, 300)).toBe(true);
    const r = await timedRead(hCom, 16, 3000);
    expect(r.completed).toBe(true);
    expect(r.data.length).toBe(0);
    expect(r.elapsedMs).toBeGreaterThanOrEqual(250);
    expect(r.elapsedMs).toBeLessThan(1500);
  });

  it("a total timeout (multiplier * N + constant) waits to fill the buffer, then returns the partial read", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    // 20 ms/byte * 10 bytes + 100 ms = 300 ms.
    expect(setTimeouts(hCom, 0, 20, 100)).toBe(true);
    const r = await timedRead(hCom, 10, 3000, () => companionWrite("abcd"));
    expect(r.completed).toBe(true);
    expect(r.data.toString()).toBe("abcd");
    expect(r.elapsedMs).toBeGreaterThanOrEqual(250);
    expect(r.elapsedMs).toBeLessThan(1500);
  });

  it("a full buffer completes the read before the total timeout", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    expect(setTimeouts(hCom, 0, 0, 5000)).toBe(true);
    const r = await timedRead(hCom, 4, 3000, () => companionWrite("wxyz"));
    expect(r.completed).toBe(true);
    expect(r.data.toString()).toBe("wxyz");
    expect(r.elapsedMs).toBeLessThan(1000);
  });

  it("the interval timeout keeps collecting while bytes arrive closer together than the interval", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    expect(setTimeouts(hCom, 250, 0, 0)).toBe(true);
    const r = await timedRead(hCom, 64, 3000, async () => {
      await companionWrite("abc");
      await sleep(80);
      await companionWrite("def");
    });
    expect(r.completed).toBe(true);
    expect(r.data.toString()).toBe("abcdef");
    // Ends one interval after the last byte: >= 80 + 250 ms.
    expect(r.elapsedMs).toBeGreaterThanOrEqual(280);
    expect(r.elapsedMs).toBeLessThan(1500);
  });

  it("rejects MAXDWORD/MAXDWORD/MAXDWORD, as serial.sys does", () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    expect(setTimeouts(hCom, MAXDWORD, MAXDWORD, MAXDWORD)).toBe(false);
  });
});
