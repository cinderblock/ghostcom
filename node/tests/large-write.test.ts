/**
 * Writes larger than the driver's ring buffer.
 *
 * Every other test in this suite writes in chunks of 32 KB or less,
 * which always fits in the 64 KB ring and therefore never pends. That
 * left the driver's pend/resume path almost entirely uncovered, and it
 * was broken in two different ways that only a single oversized write
 * could reveal:
 *
 *  1. The driver used to complete such a write SHORT (65535 of 65536),
 *     which violates Win32 serial semantics — serial.sys never
 *     completes a COM write short, and applications from PuTTY to the
 *     `serialport` package assume it does not.
 *
 *  2. Once the write was made to pend instead, it deadlocked. The
 *     write path drains the ring straight into a pending peer read, so
 *     the ring goes empty; but the only resume trigger was a peer read
 *     finding data in the ring, which can never happen while the ring
 *     is empty waiting on that very request.
 *
 * See ATTEMPTS.md 2026-08-03.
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
} catch { /* not built */ }

const SKIP_MSG = "SKIP: addon not built — run `bun run build:addon` first";

const win32 = dlopen("kernel32.dll", {
  CreateFileW:         { args: ["ptr","u32","u32","ptr","u32","u32","ptr"], returns: FFIType.pointer },
  CloseHandle:         { args: ["ptr"], returns: FFIType.bool },
  CreateEventW:        { args: ["ptr","bool","bool","ptr"], returns: FFIType.pointer },
  WriteFile:           { args: ["ptr","ptr","u32","ptr","ptr"], returns: FFIType.bool },
  WaitForSingleObject: { args: ["ptr","u32"], returns: FFIType.u32 },
  GetOverlappedResult: { args: ["ptr","ptr","ptr","bool"], returns: FFIType.bool },
  GetLastError:        { args: [], returns: FFIType.u32 },
});

const {
  CreateFileW, CloseHandle, CreateEventW,
  WriteFile, WaitForSingleObject, GetOverlappedResult, GetLastError,
} = win32.symbols;

function enc16(s: string): Buffer {
  const b = Buffer.alloc((s.length + 1) * 2);
  for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), i * 2);
  return b;
}

/** Build a zeroed OVERLAPPED (32 bytes on x64) with a given event handle. */
function mkOv(hEvent: unknown): Buffer {
  const ov = Buffer.alloc(32);
  ov.writeBigUInt64LE(BigInt((hEvent as any).valueOf?.() ?? hEvent), 24);
  return ov;
}

function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)); }

interface NativeStream {
  onData(cb: (c: Buffer) => void): void;
  onReadError(cb: (m: string) => void): void;
  resumeReading(): void;
  shutdown(): void;
}
interface NativePort {
  createStream(): NativeStream;
  onSignalChange(cb: (r: unknown) => void): void;
  shutdownSignals(): void;
  close(): void;
}
interface NativeAddon {
  createPort(n: number): { portNumber: number; companionIndex: number };
  openPort(ci: number): NativePort;
  destroyPort(ci: number): void;
  listPorts(): Array<{ portNumber: number; companionIndex: number }>;
}

// The driver's ring is 64 KB per direction (GCOM_RING_BUFFER_SIZE), and
// one byte is reserved to tell full from empty, so 65535 is the most
// that can ever be in flight at once.
const RING_CAPACITY = 64 * 1024 - 1;

describe("GhostCOM — writes larger than the ring", () => {
  let native: NativeAddon;
  let companionIndex = -1;
  let portNumber = -1;
  let nativePort: NativePort;
  let nativeStream: NativeStream;
  let hCom: unknown;
  let received: Buffer[] = [];
  let receivedTotal = 0;

  beforeAll(() => {
    if (!addonAvailable) return;
    native = createRequire(import.meta.url)(addonPath) as NativeAddon;
  });

  beforeEach(async () => {
    if (!addonAvailable) return;
    for (const p of native.listPorts()) {
      try { native.destroyPort(p.companionIndex); } catch { /* ignore */ }
    }
    await sleep(200);

    received = [];
    receivedTotal = 0;

    const r = native.createPort(0);
    portNumber = r.portNumber;
    companionIndex = r.companionIndex;

    nativePort = native.openPort(companionIndex);
    nativeStream = nativePort.createStream();
    nativeStream.onData((chunk: Buffer) => {
      if (chunk && chunk.length > 0) {
        received.push(Buffer.from(chunk));
        receivedTotal += chunk.length;
      }
    });
    nativeStream.onReadError((msg) => console.error("[companion] read error:", msg));
    nativeStream.resumeReading();
    nativePort.onSignalChange(() => { /* discard */ });
    await sleep(150);

    hCom = CreateFileW(
      enc16(`\\\\.\\COM${portNumber}`),
      0xC0000000, 0x00000003, null, 3, 0x40000000, null,
    );
    if (GetLastError() !== 0) {
      throw new Error(`CreateFile(COM${portNumber}) failed: err=${GetLastError()}`);
    }
    await sleep(150);
  });

  afterEach(async () => {
    if (!addonAvailable) return;
    if (hCom) { try { CloseHandle(hCom); } catch { /* ignore */ } hCom = null; }
    await sleep(50);
    try { nativeStream.shutdown(); }      catch { /* ignore */ }
    try { nativePort.shutdownSignals(); } catch { /* ignore */ }
    try { nativePort.close(); }           catch { /* ignore */ }
    await sleep(50);
    if (companionIndex >= 0) {
      try { native.destroyPort(companionIndex); } catch { /* ignore */ }
      companionIndex = -1;
    }
    await sleep(200);
  });

  /**
   * Issue one WriteFile and wait for it to finish, returning the byte
   * count the driver reported.
   */
  async function writeOnce(payload: Buffer, timeoutMs: number): Promise<number> {
    const hEvt = CreateEventW(null, true, false, null);
    const ov = mkOv(hEvt);
    WriteFile(hCom, payload, payload.length, null, ov);

    const deadline = Date.now() + timeoutMs;
    try {
      while (Date.now() < deadline) {
        if (WaitForSingleObject(hEvt, 20) === 0) {
          const nb = Buffer.alloc(4);
          if (GetOverlappedResult(hCom, ov, nb, false)) return nb.readUInt32LE(0);
          // 996 == ERROR_IO_INCOMPLETE — still running, keep waiting.
          if (GetLastError() !== 996) {
            throw new Error(`GetOverlappedResult failed: ${GetLastError()}`);
          }
        }
        await sleep(0);
      }
    } finally {
      try { CloseHandle(hEvt); } catch { /* ignore */ }
    }
    throw new Error(
      `write of ${payload.length} never completed in ${timeoutMs}ms ` +
      `(companion received ${receivedTotal})`,
    );
  }

  async function waitForBytes(target: number, timeoutMs: number): Promise<Buffer> {
    const deadline = Date.now() + timeoutMs;
    while (receivedTotal < target) {
      if (Date.now() > deadline) {
        throw new Error(`companion got ${receivedTotal}/${target} in ${timeoutMs}ms`);
      }
      await sleep(1);
    }
    return Buffer.concat(received).subarray(0, target);
  }

  // A write that fits is the easy case, and the baseline that proves
  // the rest of the plumbing works when a bigger write fails.
  it("a write that fits in the ring completes whole", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const payload = Buffer.alloc(4096, 0x11);
    const n = await writeOnce(payload, 5_000);
    expect(n).toBe(payload.length);
    expect((await waitForBytes(payload.length, 5_000)).equals(payload)).toBe(true);
  }, 30_000);

  // The regression: 4x the ring in a single call. Before the fix this
  // hung forever with exactly RING_CAPACITY bytes delivered.
  it("a single write 4x the ring completes whole and arrives intact", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const SIZE = 4 * 64 * 1024;
    expect(SIZE).toBeGreaterThan(RING_CAPACITY);

    // Byte pattern, not a constant fill — a constant would not catch
    // duplicated or misordered resume chunks.
    const payload = Buffer.allocUnsafe(SIZE);
    for (let i = 0; i < SIZE; i++) payload[i] = (i * 31 + (i >> 8)) & 0xff;

    const n = await writeOnce(payload, 20_000);
    expect(n).toBe(SIZE);

    const got = await waitForBytes(SIZE, 20_000);
    expect(got.length).toBe(SIZE);
    expect(got.equals(payload)).toBe(true);
  }, 60_000);
});
