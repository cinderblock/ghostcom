/**
 * Throughput tests — sustained byte rate across a virtual COM port in
 * both directions, independently and concurrently.
 *
 * Targets exercised:
 *   • companion → COM sustained ≥ 1 MB/s
 *   • COM → companion sustained ≥ 1 MB/s
 *   • companion → COM sustained ≥ 10 MB/s
 *   • COM → companion sustained ≥ 10 MB/s
 *   • bidirectional concurrent ≥ 1 MB/s each direction
 *
 * Rates are floor-asserted so the tests fail if the driver regresses.
 * Actual observed rates are logged — open `bun run report` after the
 * suite for the Allure view.
 *
 * Notes
 * ─────
 * • The driver's ring buffer is 64 KB per direction; sustained rate
 *   is bounded by the reader-drain speed, not by ring size.
 * • Driver Verifier adds significant overhead — expect 2-5× slower
 *   numbers with DV enabled. The floors are set so the suite still
 *   passes with DV on; without DV actual throughput should be far
 *   higher than the asserted floor.
 * • Uses the same kernel32 FFI pattern as e2e.test.ts for the COM
 *   side (Bun's event loop does not get woken by the APC-driven
 *   ReadFileEx path that node-serialport uses — see ISSUES.md).
 */

import {
  describe, it, expect, beforeAll, beforeEach, afterEach,
} from "bun:test";
import { createRequire } from "node:module";
import { dlopen, FFIType } from "bun:ffi";
import path from "node:path";

// ── Detect addon ─────────────────────────────────────────────────────────────

const addonPath = path.resolve(import.meta.dir, "../addon/ghostcom.node");
let addonAvailable = false;
try {
  createRequire(import.meta.url)(addonPath);
  addonAvailable = true;
} catch { /* not built yet */ }

const SKIP_MSG = "SKIP: addon not built — run `bun run build:addon` first";

// ── Win32 helpers (shared with e2e.test.ts; duplicated for isolation) ────────

const win32 = dlopen("kernel32.dll", {
  CreateFileW:         { args: ["ptr","u32","u32","ptr","u32","u32","ptr"], returns: FFIType.pointer },
  CloseHandle:         { args: ["ptr"], returns: FFIType.bool },
  CreateEventW:        { args: ["ptr","bool","bool","ptr"], returns: FFIType.pointer },
  ReadFile:            { args: ["ptr","ptr","u32","ptr","ptr"], returns: FFIType.bool },
  WriteFile:           { args: ["ptr","ptr","u32","ptr","ptr"], returns: FFIType.bool },
  WaitForSingleObject: { args: ["ptr","u32"], returns: FFIType.u32 },
  GetOverlappedResult: { args: ["ptr","ptr","ptr","bool"], returns: FFIType.bool },
  GetLastError:        { args: [], returns: FFIType.u32 },
});

const {
  CreateFileW, CloseHandle, CreateEventW,
  ReadFile, WriteFile, WaitForSingleObject, GetOverlappedResult, GetLastError,
} = win32.symbols;

function enc16(s: string): Buffer {
  const b = Buffer.alloc((s.length + 1) * 2);
  for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), i * 2);
  return b;
}

/** Build a zeroed OVERLAPPED (32 bytes on x64) with a given event handle. */
function mkOv(hEvent: unknown): Buffer {
  const ov = Buffer.alloc(32);
  const p = BigInt((hEvent as any).valueOf?.() ?? hEvent);
  ov.writeBigUInt64LE(p, 24); // hEvent at offset 24
  return ov;
}

function openCom(port: number): unknown {
  return CreateFileW(
    enc16(`\\\\.\\COM${port}`),
    0xC0000000, // GENERIC_READ | GENERIC_WRITE
    0x00000003, // FILE_SHARE_READ | FILE_SHARE_WRITE
    null,
    3,          // OPEN_EXISTING
    0x40000000, // FILE_FLAG_OVERLAPPED
    null,
  );
}

const INVALID_HANDLE = 0xFFFFFFFFFFFFFFFFn;
function isValidHandle(h: unknown): boolean {
  const v = BigInt((h as any).valueOf?.() ?? h);
  return v !== 0n && v !== INVALID_HANDLE;
}

// ── Minimal native types ─────────────────────────────────────────────────────

interface NativeStream {
  onData(cb: (c: Buffer) => void): void;
  onReadError(cb: (m: string) => void): void;
  resumeReading(): void;
  write(b: Buffer, cb: (e?: Error | null) => void): void;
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

function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)); }

// ── Drainer: continuously reads from a handle until `total` bytes arrive ─────
//
// Uses polling on an OVERLAPPED event (same pattern as robustness.test.ts)
// so the JS event loop can still run the write-side stream callbacks
// between reads. Returns the received bytes once `total` have been read,
// or throws on timeout.
function startDrainer(
  hHandle: unknown,
  total: number,
  timeoutMs: number,
  chunkSize = 64 * 1024,
): Promise<Buffer> {
  const received = Buffer.alloc(total);
  let offset = 0;
  const hEvt = CreateEventW(null, true, false, null);
  const deadline = Date.now() + timeoutMs;

  return new Promise<Buffer>((resolve, reject) => {
    const cleanup = () => { try { CloseHandle(hEvt); } catch { /* ignore */ } };

    function issueNext() {
      if (offset >= total) { cleanup(); resolve(received); return; }
      if (Date.now() > deadline) {
        cleanup();
        reject(new Error(
          `drain timeout: got ${offset}/${total} bytes in ${timeoutMs}ms`,
        ));
        return;
      }

      const remaining = total - offset;
      const tmp = Buffer.alloc(Math.min(chunkSize, remaining));
      const ov = mkOv(hEvt);
      ReadFile(hHandle, tmp, tmp.length, null, ov);

      (function poll() {
        const w = WaitForSingleObject(hEvt, 0);
        if (w === 0) {
          const nb = Buffer.alloc(4);
          GetOverlappedResult(hHandle, ov, nb, false);
          const n = nb.readUInt32LE(0);
          tmp.copy(received, offset, 0, n);
          offset += n;
          // Chain to the next read on the next tick so we never starve
          // the Node event loop, but we also don't idle between reads.
          setImmediate(issueNext);
        } else {
          /* setImmediate, not setTimeout(1) — see waitForCompanionBytes.
           * A 1ms timer really costs 1-15ms on Windows, and this poll sits
           * inside the timed region, so it was measuring the timer rather
           * than the driver. */
          setImmediate(poll);
        }
      })();
    }

    issueNext();
  });
}

// ── Writer: serial companion-side writes via the native stream ────────────
//
// Writes `total` bytes from `payload` in fixed-size chunks, awaiting each
// callback before firing the next. Returns the wall-clock time for the
// entire sequence (useful for reporting).
async function writeCompanionBulk(
  stream: NativeStream,
  payload: Buffer,
  chunkSize: number,
): Promise<void> {
  let offset = 0;
  while (offset < payload.length) {
    const end = Math.min(offset + chunkSize, payload.length);
    const slice = payload.subarray(offset, end);
    await new Promise<void>((resolve, reject) => {
      stream.write(slice, (e) => (e ? reject(e) : resolve()));
    });
    offset = end;
  }
}

/**
 * Serial overlapped writes on the COM side (Win32 WriteFile).
 *
 * WriteFile can internally split a large buffer if the driver-side ring
 * is smaller than the request, but it returns once the whole buffer is
 * accepted. We still chunk explicitly so we can report progress / stay
 * under the 64 KB ring in the COM→companion direction.
 */
function writeComBulk(
  hCom: unknown,
  payload: Buffer,
  chunkSize: number,
  perChunkTimeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let offset = 0;
    const hEvt = CreateEventW(null, true, false, null);
    const cleanup = () => { try { CloseHandle(hEvt); } catch { /* ignore */ } };

    function next() {
      if (offset >= payload.length) { cleanup(); resolve(); return; }
      const slice = payload.subarray(offset, Math.min(offset + chunkSize, payload.length));
      const ov = mkOv(hEvt);
      WriteFile(hCom, slice, slice.length, null, ov);

      (function poll() {
        const w = WaitForSingleObject(hEvt, 0);
        if (w === 0) {
          const nb = Buffer.alloc(4);
          GetOverlappedResult(hCom, ov, nb, false);
          const n = nb.readUInt32LE(0);
          if (n !== slice.length) {
            cleanup();
            reject(new Error(
              `COM WriteFile short: wrote ${n}/${slice.length} at offset ${offset}`,
            ));
            return;
          }
          offset += n;
          setImmediate(next);
        } else {
          if (Date.now() > deadline) {
            cleanup();
            reject(new Error(
              `COM WriteFile timeout at offset ${offset}/${payload.length}`,
            ));
            return;
          }
          setTimeout(poll, 1);
        }
      })();
    }

    const deadline = Date.now() + perChunkTimeoutMs * Math.max(
      1, Math.ceil(payload.length / chunkSize),
    );
    next();
  });
}

/**
 * Build a deterministic pseudo-random payload so throughput tests also
 * double as data-integrity checks. The pattern is strong enough to
 * catch byte swaps, off-by-one copy bugs, and repeated blocks.
 */
function makePayload(size: number, seed: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  // Simple LCG; parameters from Numerical Recipes.
  let state = seed >>> 0;
  for (let i = 0; i < size; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = (state >>> 24) & 0xff;
  }
  return buf;
}

// ── Test suite ──────────────────────────────────────────────────────────────

describe("GhostCOM — throughput", () => {
  let native: NativeAddon;

  // Per-test state
  let companionIndex = -1;
  let portNumber = -1;
  let nativePort: NativePort;
  let nativeStream: NativeStream;
  let hCom: unknown;

  // Shared companion-receive buffer. The addon's `onData` must be
  // called ONCE per stream (re-registering spawns a second read
  // thread — see addon/src/stream.rs). Tests that need COM→companion
  // bytes poll `compReceivedTotal` / read `compReceivedChunks` rather
  // than registering their own handler.
  const compReceivedChunks: Buffer[] = [];
  let compReceivedTotal = 0;

  /*
   * Event-driven waiter for COM->companion bytes, resolved from onData.
   *
   * This used to be a poll loop. Two busy loops (this one and the COM
   * writer's overlapped poll) were then competing for event-loop turns
   * with the very threadsafe-function callbacks that deliver the data —
   * so the measurement fought its own subject and swung between 3.24 and
   * 14.69 MB/s across runs. Resolving from the callback removes one
   * spinner entirely and leaves delivery event-driven.
   */
  let compWaiter: { target: number; resolve: () => void } | null = null;

  beforeAll(() => {
    if (!addonAvailable) return;
    native = createRequire(import.meta.url)(addonPath) as NativeAddon;
  });

  /* No forced process.exit(0) here — deliberately.
   *
   * This file used to end with
   *   afterAll(() => { setTimeout(() => process.exit(0), 2000); });
   * because the addon's thread-safe functions once kept bun's loop
   * alive past the last test. They no longer do: PortStreamNative
   * aborts its TSFNs in shutdown(), NativePort::close() stops the
   * signal watcher, and both have Drop impls that run even if a test
   * forgets to tear down. Measured 2026-08-02 — streams + signal
   * watchers, with and without explicit teardown, exit in ~1s.
   *
   * The hack was harmful: exit(0) hard-codes SUCCESS and races bun's
   * reporter, so a failing file could exit 0 having written no JUnit
   * XML at all. See the judge() comment in scripts/run-tests.ts.
   * If this file ever hangs, find what holds the loop open — do not
   * reintroduce the timer.
   */

  beforeEach(async () => {
    if (!addonAvailable) return;

    // Purge any leftover ports from a previous test file / run.
    for (const p of native.listPorts()) {
      try { native.destroyPort(p.companionIndex); } catch { /* ignore */ }
    }
    await sleep(200);

    // Reset the shared companion receive buffer for this test.
    compReceivedChunks.length = 0;
    compReceivedTotal = 0;
    compWaiter = null;

    const r = native.createPort(0);
    portNumber = r.portNumber;
    companionIndex = r.companionIndex;

    nativePort = native.openPort(companionIndex);
    nativeStream = nativePort.createStream();
    // Register exactly once — copies the addon buffer (which gets
    // reused on the next read) into a test-owned Buffer.
    nativeStream.onData((chunk: Buffer) => {
      if (chunk && chunk.length > 0) {
        compReceivedChunks.push(Buffer.from(chunk));
        compReceivedTotal += chunk.length;
        if (compWaiter && compReceivedTotal >= compWaiter.target) {
          const w = compWaiter;
          compWaiter = null;
          w.resolve();
        }
      }
    });
    nativeStream.onReadError((msg) => {
      console.error("[companion] read error:", msg);
    });
    nativeStream.resumeReading();
    nativePort.onSignalChange(() => { /* discard */ });
    await sleep(150);

    hCom = openCom(portNumber);
    if (!isValidHandle(hCom) || GetLastError() !== 0) {
      throw new Error(`CreateFile(COM${portNumber}) failed: err=${GetLastError()}`);
    }
    await sleep(150); // let COM_OPEN signal propagate
  });

  /**
   * Resolve once `target` bytes have arrived in the shared
   * companion-receive buffer, or throw on timeout. Concatenates and trims to exactly
   * `target` bytes before returning so callers can do integrity checks
   * without worrying about trailing padding.
   */
  async function waitForCompanionBytes(
    target: number,
    timeoutMs: number,
  ): Promise<Buffer> {
    if (compReceivedTotal < target) {
      /*
       * Wait on the onData callback rather than polling for it.
       *
       * The previous version spun here. Combined with the COM writer's
       * own overlapped poll that put TWO busy loops on the event loop,
       * both starving the threadsafe-function callbacks that actually
       * deliver the bytes — so the measurement competed with its own
       * subject and reported 3.24-14.69 MB/s for identical work. The
       * single timeout timer below is outside the hot path.
       */
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          compWaiter = null;
          reject(new Error(
            `companion drain timeout: got ${compReceivedTotal}/${target} ` +
            `bytes in ${timeoutMs}ms`,
          ));
        }, timeoutMs);

        compWaiter = {
          target,
          resolve: () => { clearTimeout(timer); resolve(); },
        };
      });
    }
    return Buffer.concat(compReceivedChunks).subarray(0, target);
  }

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
    await sleep(300);
  });

  // ════════════════════════════════════════════════════════════════════
  // companion → COM at ≥ 1 MB/s
  // ════════════════════════════════════════════════════════════════════

  it("companion → COM: sustained ≥ 1 MB/s (2 MB payload)", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const TOTAL = 2 * 1024 * 1024; // 2 MB so variance averages out
    const CHUNK = 32 * 1024;       // half a ring
    const payload = makePayload(TOTAL, 0xC0FFEE01);

    const drainP = startDrainer(hCom, TOTAL, 15_000);

    const t0 = performance.now();
    await writeCompanionBulk(nativeStream, payload, CHUNK);
    const received = await drainP;
    const elapsed = (performance.now() - t0) / 1000;
    const mbps = TOTAL / elapsed / (1024 * 1024);

    console.log(
      `  companion → COM: ${TOTAL.toLocaleString()} bytes in ` +
      `${elapsed.toFixed(3)}s = ${mbps.toFixed(2)} MB/s`,
    );

    expect(received.length).toBe(TOTAL);
    expect(received.equals(payload)).toBe(true);
    expect(mbps).toBeGreaterThanOrEqual(1.0);
  }, 30_000);

  // ════════════════════════════════════════════════════════════════════
  // COM → companion at ≥ 1 MB/s
  // ════════════════════════════════════════════════════════════════════

  it("COM → companion: sustained ≥ 1 MB/s (2 MB payload)", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const TOTAL = 2 * 1024 * 1024;
    const CHUNK = 32 * 1024;
    const payload = makePayload(TOTAL, 0xC0FFEE02);

    const t0 = performance.now();
    await writeComBulk(hCom, payload, CHUNK, 5_000);
    const joined = await waitForCompanionBytes(TOTAL, 15_000);
    const elapsed = (performance.now() - t0) / 1000;
    const mbps = TOTAL / elapsed / (1024 * 1024);

    console.log(
      `  COM → companion: ${TOTAL.toLocaleString()} bytes in ` +
      `${elapsed.toFixed(3)}s = ${mbps.toFixed(2)} MB/s`,
    );

    expect(joined.length).toBe(TOTAL);
    expect(joined.equals(payload)).toBe(true);
    expect(mbps).toBeGreaterThanOrEqual(1.0);
  }, 30_000);

  // ════════════════════════════════════════════════════════════════════
  // companion → COM at ≥ 10 MB/s
  // ════════════════════════════════════════════════════════════════════

  it("companion → COM: sustained ≥ 10 MB/s (20 MB payload)", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const TOTAL = 20 * 1024 * 1024;
    const CHUNK = 32 * 1024;
    const payload = makePayload(TOTAL, 0xC0FFEE03);

    const drainP = startDrainer(hCom, TOTAL, 30_000);

    const t0 = performance.now();
    await writeCompanionBulk(nativeStream, payload, CHUNK);
    const received = await drainP;
    const elapsed = (performance.now() - t0) / 1000;
    const mbps = TOTAL / elapsed / (1024 * 1024);

    console.log(
      `  companion → COM (10×): ${TOTAL.toLocaleString()} bytes in ` +
      `${elapsed.toFixed(3)}s = ${mbps.toFixed(2)} MB/s`,
    );

    expect(received.length).toBe(TOTAL);
    // Integrity: spot-check head/mid/tail + full equals to catch corruption
    // without relying on a single all-or-nothing compare.
    expect(received.subarray(0, 4096).equals(payload.subarray(0, 4096))).toBe(true);
    const mid = Math.floor(TOTAL / 2);
    expect(received.subarray(mid, mid + 4096).equals(payload.subarray(mid, mid + 4096))).toBe(true);
    expect(received.subarray(TOTAL - 4096).equals(payload.subarray(TOTAL - 4096))).toBe(true);
    expect(received.equals(payload)).toBe(true);
    expect(mbps).toBeGreaterThanOrEqual(10.0);
  }, 60_000);

  // ════════════════════════════════════════════════════════════════════
  // COM → companion at ≥ 10 MB/s
  // ════════════════════════════════════════════════════════════════════

  it("COM → companion: sustained ≥ 10 MB/s (20 MB payload)", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const TOTAL = 20 * 1024 * 1024;
    const CHUNK = 32 * 1024;
    const payload = makePayload(TOTAL, 0xC0FFEE04);

    const t0 = performance.now();
    await writeComBulk(hCom, payload, CHUNK, 10_000);
    const joined = await waitForCompanionBytes(TOTAL, 30_000);
    const elapsed = (performance.now() - t0) / 1000;
    const mbps = TOTAL / elapsed / (1024 * 1024);

    console.log(
      `  COM → companion (10×): ${TOTAL.toLocaleString()} bytes in ` +
      `${elapsed.toFixed(3)}s = ${mbps.toFixed(2)} MB/s`,
    );

    expect(joined.length).toBe(TOTAL);
    expect(joined.equals(payload)).toBe(true);
    expect(mbps).toBeGreaterThanOrEqual(10.0);
  }, 60_000);

  // ════════════════════════════════════════════════════════════════════
  // Bidirectional concurrent
  // ════════════════════════════════════════════════════════════════════

  it("bidirectional: ≥ 1 MB/s each direction concurrently (2 MB each)", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const TOTAL = 2 * 1024 * 1024; // each direction
    const CHUNK = 32 * 1024;
    const compToCom = makePayload(TOTAL, 0xC0FFEE05);
    const comToComp = makePayload(TOTAL, 0xC0FFEE06);

    // COM-side drain runs concurrently with the companion-side
    // collection (handled by the beforeEach-registered onData).
    const comDrain = startDrainer(hCom, TOTAL, 30_000);

    const t0 = performance.now();
    // Fire both direction writers concurrently and wait for every
    // producer + consumer to finish.
    const writerCompToCom = writeCompanionBulk(nativeStream, compToCom, CHUNK);
    const writerComToComp = writeComBulk(hCom, comToComp, CHUNK, 5_000);
    const companionDrain = waitForCompanionBytes(TOTAL, 30_000);

    const [, , comReceived, compReceived] = await Promise.all([
      writerCompToCom,
      writerComToComp,
      comDrain,
      companionDrain,
    ]);

    const elapsed = (performance.now() - t0) / 1000;
    const totalBytes = TOTAL * 2;
    const mbps = totalBytes / elapsed / (1024 * 1024);
    const perDir = TOTAL / elapsed / (1024 * 1024);

    console.log(
      `  bidirectional: ${totalBytes.toLocaleString()} bytes total in ` +
      `${elapsed.toFixed(3)}s = ${mbps.toFixed(2)} MB/s aggregate ` +
      `(${perDir.toFixed(2)} MB/s per direction)`,
    );

    expect(comReceived.length).toBe(TOTAL);
    expect(compReceived.length).toBe(TOTAL);
    /*
     * Mind the crossover: each side receives what the OTHER side sent.
     * comReceived comes from draining hCom, so it holds compToCom;
     * compReceived comes from the companion's onData, so it holds
     * comToComp. These two assertions used to be swapped, which is
     * unfalsifiable-looking — both payloads are the same length, so only
     * the content comparison failed, and it failed no matter how healthy
     * the driver was.
     */
    expect(comReceived.equals(compToCom)).toBe(true);
    expect(compReceived.equals(comToComp)).toBe(true);
    // Per-direction floor: each direction should still clear 1 MB/s
    // even with the other direction contending for the driver.
    expect(perDir).toBeGreaterThanOrEqual(1.0);
  }, 60_000);
});
