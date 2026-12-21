/**
 * COM-side semantics serial.sys guarantees and GhostCOM used to break:
 * write ordering, purge, flush, comm events, and plain fs opens.
 *
 * - Overlapped writes reach the companion in the order they were issued.
 *   A write that did not fit in the ring used to go to the back of the
 *   queue, so the next write's bytes landed in the middle of it.
 * - PurgeComm(PURGE_RXCLEAR / TXCLEAR) resumes writes pended on the ring it
 *   empties. They used to hang: only a read that found data resumed them.
 * - FlushFileBuffers succeeds, and waits for the writes issued before it
 *   (https://github.com/cinderblock/ghostcom/issues/11). It used to fail
 *   with ERROR_INVALID_FUNCTION.
 * - Comm events that happen while no WaitCommEvent is pending are reported
 *   by the next one, and SetCommMask ends a pending wait successfully.
 *
 * The companion is opened with CreateFileW rather than the addon, whose
 * reader thread would drain the ring these tests need to keep full.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from "bun:test";
import { closeSync, openSync, writeSync } from "node:fs";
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
  WriteFile:           { args: ["ptr","ptr","u32","ptr","ptr"], returns: FFIType.bool },
  FlushFileBuffers:    { args: ["ptr"], returns: FFIType.bool },
  WaitForSingleObject: { args: ["ptr","u32"], returns: FFIType.u32 },
  GetOverlappedResult: { args: ["ptr","ptr","ptr","bool"], returns: FFIType.bool },
  CancelIoEx:          { args: ["ptr","ptr"], returns: FFIType.bool },
  PurgeComm:           { args: ["ptr","u32"], returns: FFIType.bool },
  SetCommMask:         { args: ["ptr","u32"], returns: FFIType.bool },
  WaitCommEvent:       { args: ["ptr","ptr","ptr"], returns: FFIType.bool },
});
const {
  CreateFileW, CloseHandle, CreateEventW, ReadFile, WriteFile, FlushFileBuffers,
  WaitForSingleObject, GetOverlappedResult, CancelIoEx, PurgeComm, SetCommMask,
  WaitCommEvent,
} = win32.symbols;

// The most one direction holds: a 64 KB ring keeps one byte free.
const RING_CAPACITY = 64 * 1024 - 1;

const PURGE_TXCLEAR = 0x0004;
const PURGE_RXCLEAR = 0x0008;
const EV_RXCHAR = 0x0001;
const EV_TXEMPTY = 0x0004;

const INVALID_HANDLE = 0xFFFFFFFFFFFFFFFFn;

function enc16(s: string): Buffer {
  const b = Buffer.alloc((s.length + 1) * 2);
  for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), i * 2);
  return b;
}
function handleValue(h: unknown): bigint {
  return BigInt((h as any)?.valueOf?.() ?? 0);
}
function openOverlapped(devicePath: string): unknown {
  const h = CreateFileW(enc16(devicePath), 0xC0000000, 3, null, 3, 0x40000000, null);
  const v = handleValue(h);
  if (v === 0n || v === INVALID_HANDLE) throw new Error(`cannot open ${devicePath}`);
  return h;
}
function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)); }

/** An overlapped operation in flight. Holds its buffers so they outlive it. */
class Pending {
  private evt = CreateEventW(null, true, false, null);
  private ov = Buffer.alloc(32);

  constructor(
    private h: unknown,
    readonly buf: Buffer,
    start: (h: unknown, buf: Buffer, ov: Buffer) => unknown,
  ) {
    this.ov.writeBigUInt64LE(handleValue(this.evt), 24);
    start(h, buf, this.ov);
  }

  isDone(): boolean {
    return WaitForSingleObject(this.evt, 0) === 0;
  }

  /** Bytes transferred, or null if it failed or was cancelled. */
  async result(what: string, timeoutMs = 5000): Promise<number | null> {
    const deadline = performance.now() + timeoutMs;
    while (!this.isDone()) {
      if (performance.now() > deadline) {
        this.cancel();
        throw new Error(`${what} did not complete within ${timeoutMs} ms`);
      }
      await sleep(5);
    }
    const n = Buffer.alloc(4);
    const ok = GetOverlappedResult(this.h, this.ov, n, false);
    this.close();
    return ok ? n.readUInt32LE(0) : null;
  }

  /** Cancel if still running, and wait: the kernel may not write to freed buffers. */
  cancel(): void {
    if (!this.evt) return;
    if (!this.isDone()) {
      CancelIoEx(this.h, this.ov);
      WaitForSingleObject(this.evt, 5000);
    }
    this.close();
  }

  private close(): void {
    if (this.evt) CloseHandle(this.evt);
    this.evt = null;
  }
}

interface NativeAddon {
  createPort(n: number): { portNumber: number; companionIndex: number };
  destroyPort(ci: number): void;
}

describe("GhostCOM — COM-side semantics", () => {
  let native: NativeAddon;
  let companionIndex = -1;
  let portNumber = -1;
  let hCom: unknown = null;
  let hComp: unknown = null;
  let pending: Pending[] = [];

  function start(h: unknown, buf: Buffer, op: ConstructorParameters<typeof Pending>[2]): Pending {
    const p = new Pending(h, buf, op);
    pending.push(p);
    return p;
  }
  const write = (h: unknown, data: Buffer) =>
    start(h, data, (h, b, ov) => WriteFile(h, b, b.length, null, ov));
  const read = (h: unknown, size: number) =>
    start(h, Buffer.alloc(size), (h, b, ov) => ReadFile(h, b, b.length, null, ov));
  const waitEvent = () =>
    start(hCom, Buffer.alloc(4), (h, b, ov) => WaitCommEvent(h, b, ov));

  async function readExactly(h: unknown, size: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let got = 0;
    while (got < size) {
      const r = read(h, size - got);
      const n = await r.result(`read after ${got}/${size} bytes`);
      if (!n) throw new Error(`read failed after ${got}/${size} bytes`);
      chunks.push(r.buf.subarray(0, n));
      got += n;
    }
    return Buffer.concat(chunks);
  }

  beforeAll(() => {
    if (!addonAvailable) return;
    native = createRequire(import.meta.url)(addonPath) as NativeAddon;
  });

  beforeEach(() => {
    if (!addonAvailable) return;
    ({ portNumber, companionIndex } = native.createPort(0));
    hComp = openOverlapped(`\\\\.\\GCOM${companionIndex}`);
    hCom = openOverlapped(`\\\\.\\COM${portNumber}`);
  });

  afterEach(() => {
    if (!addonAvailable) return;
    for (const p of pending) p.cancel();
    pending = [];
    if (hCom) CloseHandle(hCom);
    hCom = null;
    // Destroy before closing the companion, whose close would do it for us.
    if (companionIndex >= 0) native.destroyPort(companionIndex);
    companionIndex = -1;
    if (hComp) CloseHandle(hComp);
    hComp = null;
  });

  // ── Write ordering ─────────────────────────────────────────────

  const A = Buffer.alloc(RING_CAPACITY + 10_000, "A");
  const B = Buffer.alloc(10_000, "B");
  const C = Buffer.alloc(10_000, "C");

  for (const [name, writer, reader] of [
    ["COM → companion", () => hCom, () => hComp],
    ["companion → COM", () => hComp, () => hCom],
  ] as const) {
    it(`${name}: overlapped writes arrive in the order they were issued`, async () => {
      if (!addonAvailable) { console.log(SKIP_MSG); return; }
      // A overfills the ring and pends; B pends behind it.
      const a = write(writer(), A);
      const b = write(writer(), B);
      await sleep(50);
      expect(a.isDone()).toBe(false);

      // Reading resumes A. C is issued with A or B still waiting.
      const head = await readExactly(reader(), 2_000);
      const c = write(writer(), C);
      const rest = await readExactly(reader(), A.length + B.length + C.length - head.length);

      expect(await a.result("write A")).toBe(A.length);
      expect(await b.result("write B")).toBe(B.length);
      expect(await c.result("write C")).toBe(C.length);
      // Not toEqual on the buffers: a failure would print 85 KB twice.
      const got = Buffer.concat([head, rest]);
      expect(got.equals(Buffer.concat([A, B, C]))).toBe(true);
    }, 30_000);
  }

  // ── Purge ──────────────────────────────────────────────────────

  it("PURGE_RXCLEAR resumes a companion write pended on a full ring", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    const w = write(hComp, A);
    await sleep(50);
    expect(w.isDone()).toBe(false);
    expect(PurgeComm(hCom, PURGE_RXCLEAR)).toBe(true);
    expect(await w.result("companion write after the purge")).toBe(A.length);
    // What was in the ring is gone; what had not fitted is not.
    const tail = await readExactly(hCom, A.length - RING_CAPACITY);
    expect(tail.length).toBe(A.length - RING_CAPACITY);
  });

  it("PURGE_TXCLEAR resumes a COM write pended on a full ring", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    const w = write(hCom, A);
    await sleep(50);
    expect(w.isDone()).toBe(false);
    expect(PurgeComm(hCom, PURGE_TXCLEAR)).toBe(true);
    expect(await w.result("COM write after the purge")).toBe(A.length);
  });

  // ── Flush ──────────────────────────────────────────────────────

  it("FlushFileBuffers succeeds, with and without data in the ring", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    expect(FlushFileBuffers(hCom)).toBe(true);
    const w = write(hCom, Buffer.from([0xdb, 0x02]));
    expect(await w.result("write")).toBe(2);
    expect(FlushFileBuffers(hCom)).toBe(true);
    // Flushing discards nothing.
    expect(await readExactly(hComp, 2)).toEqual(Buffer.from([0xdb, 0x02]));
  });

  it("FlushFileBuffers waits for a pended write", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    const w = write(hCom, A);
    await sleep(50);
    expect(w.isDone()).toBe(false);

    // FlushFileBuffers blocks its thread, so call it from a worker.
    const worker = new Worker(new URL("./flush-worker.ts", import.meta.url).href);
    try {
      let flushed: boolean | null = null;
      const done = new Promise<void>((resolve, reject) => {
        worker.onmessage = e => {
          if (e.data === "calling") return;
          flushed = e.data as boolean;
          resolve();
        };
        worker.onerror = e => reject(new Error(e.message));
      });
      const calling = new Promise<void>(resolve =>
        worker.addEventListener("message", e => { if (e.data === "calling") resolve(); }));
      worker.postMessage(handleValue(hCom).toString());
      await calling;
      await sleep(300);
      expect(flushed).toBe(null);

      await readExactly(hComp, A.length);
      await Promise.race([
        done,
        sleep(5000).then(() => { throw new Error("flush never returned"); }),
      ]);
      expect(flushed as boolean | null).toBe(true);
      expect(await w.result("write")).toBe(A.length);
    } finally {
      // A flush still blocked in the kernel would block the worker's exit.
      CancelIoEx(hCom, null);
      worker.terminate();
    }
  }, 30_000);

  // ── Comm events ────────────────────────────────────────────────

  it("WaitCommEvent reports EV_RXCHAR that happened before it was called", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    expect(SetCommMask(hCom, EV_RXCHAR)).toBe(true);
    expect(await write(hComp, Buffer.from("x")).result("companion write")).toBe(1);

    const first = waitEvent();
    expect(await first.result("WaitCommEvent", 2000)).not.toBe(null);
    expect(first.buf.readUInt32LE(0)).toBe(EV_RXCHAR);

    // Reported once: with nothing new, the next wait pends.
    const second = waitEvent();
    await sleep(100);
    expect(second.isDone()).toBe(false);
  });

  it("EV_TXEMPTY fires when the companion takes the last byte", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    expect(await write(hCom, Buffer.from("abc")).result("COM write")).toBe(3);
    expect(SetCommMask(hCom, EV_TXEMPTY)).toBe(true);
    const wait = waitEvent();
    await sleep(50);
    expect(wait.isDone()).toBe(false);
    await readExactly(hComp, 3);
    expect(await wait.result("WaitCommEvent", 2000)).not.toBe(null);
    expect(wait.buf.readUInt32LE(0)).toBe(EV_TXEMPTY);
  });

  it("SetCommMask completes a pending WaitCommEvent with no events", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    expect(SetCommMask(hCom, EV_RXCHAR)).toBe(true);
    const wait = waitEvent();
    wait.buf.writeUInt32LE(0xffffffff, 0);
    await sleep(50);
    expect(wait.isDone()).toBe(false);
    expect(SetCommMask(hCom, 0)).toBe(true);
    // Success, not ERROR_OPERATION_ABORTED (which result() returns as null).
    expect(await wait.result("WaitCommEvent", 2000)).not.toBe(null);
    expect(wait.buf.readUInt32LE(0)).toBe(0);
  });

  // ── Plain file APIs ────────────────────────────────────────────

  it("fs.openSync opens the COM side", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    CloseHandle(hCom);
    hCom = null;
    const fd = openSync(`\\\\.\\COM${portNumber}`, "r+");
    try {
      expect(writeSync(fd, "via fs")).toBe(6);
      expect((await readExactly(hComp, 6)).toString()).toBe("via fs");
    } finally {
      closeSync(fd);
    }
  });
});
