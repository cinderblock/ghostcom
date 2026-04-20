/**
 * Error-injection tests for GhostCOM virtual COM ports.
 *
 * Verifies that companion-side IOCTL_GCOM_INJECT_RX_ERRORS latches
 * SERIAL_ERROR_* bits that the COM-side app observes via
 * ClearCommError / IOCTL_SERIAL_GET_COMMSTATUS, and that the RX
 * drop policy causes companion writes past the cap to be dropped
 * with CE_RXOVER latched on the reader side.
 *
 * Uses Bun FFI (kernel32.dll ClearCommError + DeviceIoControl) for
 * the COM side — same pattern as e2e.test.ts.
 *
 * Requires: GhostCOM driver installed with protocol version >= 1.0
 * (supports IOCTL_GCOM_INJECT_RX_ERRORS / IOCTL_GCOM_SET_DROP_POLICY).
 */

import {
  describe, it, expect, beforeAll, afterAll, beforeEach, afterEach,
} from "bun:test";
import { createRequire } from "node:module";
import { dlopen, FFIType } from "bun:ffi";
import path from "node:path";

// ── Detect addon ─────────────────────────────────────────────────

const addonPath = path.resolve(import.meta.dir, "../addon/ghostcom.node");
let addonAvailable = false;
try {
  createRequire(import.meta.url)(addonPath);
  addonAvailable = true;
} catch { /* not built */ }

const SKIP = "SKIP: addon not built — run `bun run build:addon` first";

// ── Win32 helpers ────────────────────────────────────────────────

const win32 = dlopen("kernel32.dll", {
  CreateFileW:      { args: ["ptr","u32","u32","ptr","u32","u32","ptr"], returns: FFIType.pointer },
  CloseHandle:      { args: ["ptr"], returns: FFIType.bool },
  ClearCommError:   { args: ["ptr","ptr","ptr"], returns: FFIType.bool },
  GetLastError:     { args: [], returns: FFIType.u32 },
  SetCommMask:      { args: ["ptr","u32"], returns: FFIType.bool },
  WaitCommEvent:    { args: ["ptr","ptr","ptr"], returns: FFIType.bool },
  CreateEventW:     { args: ["ptr","bool","bool","ptr"], returns: FFIType.pointer },
  WriteFile:        { args: ["ptr","ptr","u32","ptr","ptr"], returns: FFIType.bool },
});

const {
  CreateFileW, CloseHandle, ClearCommError, GetLastError,
  SetCommMask, WaitCommEvent, CreateEventW, WriteFile,
} = win32.symbols;

function enc16(s: string): Buffer {
  const b = Buffer.alloc((s.length + 1) * 2);
  for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), i * 2);
  return b;
}

/** Read and clear latched comm errors. Returns the bitmask. */
function clearCommErrors(hCom: unknown): number {
  // COMSTAT is 12 bytes (flags + 3 × ULONG), but many versions include
  // 5 × ULONG = 20 bytes; 28 is always safe.
  const errors = Buffer.alloc(4);
  const stat = Buffer.alloc(28);
  const ok = ClearCommError(hCom, errors, stat);
  if (!ok) throw new Error(`ClearCommError failed: ${GetLastError()}`);
  return errors.readUInt32LE(0);
}

/** Read COMSTAT.cbInQue (bytes queued for the app to read). */
function rxQueuedBytes(hCom: unknown): number {
  const errors = Buffer.alloc(4);
  const stat = Buffer.alloc(28);
  const ok = ClearCommError(hCom, errors, stat);
  if (!ok) throw new Error(`ClearCommError failed: ${GetLastError()}`);
  // COMSTAT layout:
  //   DWORD flags;          // offset 0  (bitfield)
  //   DWORD cbInQue;        // offset 4
  //   DWORD cbOutQue;       // offset 8
  return stat.readUInt32LE(4);
}

// ── Native addon types (minimal subset we need) ─────────────────

interface NativePort {
  createStream(): {
    onData(cb: (chunk: Buffer) => void): void;
    onReadError(cb: (msg: string) => void): void;
    resumeReading(): void;
    write(buf: Buffer, cb: (err?: Error | null) => void): void;
    shutdown(): void;
  };
  onSignalChange(cb: (raw: unknown) => void): void;
  injectRxErrors(errorMask: number, fireEventMask: number): void;
  setDropPolicy(maxRxQueued: number): void;
  shutdownSignals(): void;
  close(): void;
}

interface NativeAddon {
  createPort(n: number): { portNumber: number; companionIndex: number };
  openPort(ci: number): NativePort;
  destroyPort(ci: number): void;
  listPorts(): Array<{ portNumber: number; companionIndex: number }>;
  isDriverAvailable(): boolean;
}

// SERIAL_ERROR_* bits (COMSTAT.Errors values / ntddser.h)
const SERIAL_ERROR_QUEUEOVERRUN = 0x0001;
const SERIAL_ERROR_OVERRUN      = 0x0002;
const SERIAL_ERROR_PARITY       = 0x0004;
const SERIAL_ERROR_FRAMING      = 0x0008;
const SERIAL_ERROR_BREAK        = 0x0010;

const SERIAL_EV_ERR   = 0x0080;
const SERIAL_EV_BREAK = 0x0040;

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

describe("GhostCOM — error injection", () => {
  let native: NativeAddon;
  let companionIndex = -1;
  let portNumber = -1;
  let nativePort: NativePort;
  let hCom: unknown;

  beforeAll(() => {
    if (!addonAvailable) return;
    native = createRequire(import.meta.url)(addonPath) as NativeAddon;
  });

  afterAll(() => { setTimeout(() => process.exit(0), 2000); });

  beforeEach(async () => {
    if (!addonAvailable) return;

    // Clean any lingering port
    for (const p of native.listPorts()) {
      try { native.destroyPort(p.companionIndex); } catch { /* ignore */ }
    }
    await sleep(200);

    const r = native.createPort(0);
    companionIndex = r.companionIndex;
    portNumber = r.portNumber;

    nativePort = native.openPort(companionIndex);
    nativePort.createStream().resumeReading();

    // Open COM side
    hCom = CreateFileW(
      enc16(`\\\\.\\COM${portNumber}`),
      0xC0000000, 0x00000003, null, 3, 0, null,
    );
    if (GetLastError() !== 0) {
      throw new Error(`CreateFile(COM${portNumber}) failed err=${GetLastError()}`);
    }
    await sleep(100);

    // Drain any initial COMSTAT state
    clearCommErrors(hCom);
  });

  afterEach(async () => {
    if (!addonAvailable) return;
    if (hCom) { CloseHandle(hCom); hCom = null; }
    await sleep(50);
    try { nativePort.shutdownSignals(); } catch {}
    try { nativePort.close(); } catch {}
    await sleep(50);
    if (companionIndex >= 0) {
      try { native.destroyPort(companionIndex); } catch {}
      companionIndex = -1;
    }
    await sleep(300);
  });

  // ════════════════════════════════════════════════════════════════

  it("injects framing error — COM side observes CE_FRAME", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(SERIAL_ERROR_FRAMING, SERIAL_EV_ERR);
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & SERIAL_ERROR_FRAMING).toBe(SERIAL_ERROR_FRAMING);
  });

  it("injects parity error — COM side observes CE_RXPARITY", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(SERIAL_ERROR_PARITY, SERIAL_EV_ERR);
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & SERIAL_ERROR_PARITY).toBe(SERIAL_ERROR_PARITY);
  });

  it("injects UART overrun — COM side observes CE_OVERRUN", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(SERIAL_ERROR_OVERRUN, SERIAL_EV_ERR);
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & SERIAL_ERROR_OVERRUN).toBe(SERIAL_ERROR_OVERRUN);
  });

  it("injects queue overrun — COM side observes CE_RXOVER", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(SERIAL_ERROR_QUEUEOVERRUN, SERIAL_EV_ERR);
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & SERIAL_ERROR_QUEUEOVERRUN).toBe(SERIAL_ERROR_QUEUEOVERRUN);
  });

  it("injects break — COM side observes CE_BREAK", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(SERIAL_ERROR_BREAK, SERIAL_EV_ERR | SERIAL_EV_BREAK);
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & SERIAL_ERROR_BREAK).toBe(SERIAL_ERROR_BREAK);
  });

  it("OR-s multiple injected errors atomically", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(
      SERIAL_ERROR_FRAMING | SERIAL_ERROR_PARITY | SERIAL_ERROR_OVERRUN,
      SERIAL_EV_ERR,
    );
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & SERIAL_ERROR_FRAMING).toBeTruthy();
    expect(errors & SERIAL_ERROR_PARITY).toBeTruthy();
    expect(errors & SERIAL_ERROR_OVERRUN).toBeTruthy();
  });

  it("latches errors across multiple injections until read", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    // Inject framing, then parity, then read — both should be latched.
    nativePort.injectRxErrors(SERIAL_ERROR_FRAMING, 0);
    await sleep(20);
    nativePort.injectRxErrors(SERIAL_ERROR_PARITY, 0);
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & SERIAL_ERROR_FRAMING).toBeTruthy();
    expect(errors & SERIAL_ERROR_PARITY).toBeTruthy();
  });

  it("clears errors atomically on read — subsequent read sees 0", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(SERIAL_ERROR_FRAMING, 0);
    await sleep(50);

    const first = clearCommErrors(hCom);
    expect(first & SERIAL_ERROR_FRAMING).toBeTruthy();

    // Second read should be clean — errors were consumed.
    const second = clearCommErrors(hCom);
    expect(second & SERIAL_ERROR_FRAMING).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════
// Drop-policy tests — companion writes past cap set CE_RXOVER
// ════════════════════════════════════════════════════════════════════

describe("GhostCOM — RX drop policy", () => {
  let native: NativeAddon;
  let companionIndex = -1;
  let portNumber = -1;
  let nativePort: NativePort;
  let nativeStream: ReturnType<NativePort["createStream"]>;
  let hCom: unknown;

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

    const r = native.createPort(0);
    companionIndex = r.companionIndex;
    portNumber = r.portNumber;

    nativePort = native.openPort(companionIndex);
    nativeStream = nativePort.createStream();
    // Deliberately DON'T resumeReading — we want bytes to pile up on the
    // COM side, not drain into the companion process.

    hCom = CreateFileW(
      enc16(`\\\\.\\COM${portNumber}`),
      0xC0000000, 0x00000003, null, 3, 0, null,
    );
    if (GetLastError() !== 0) {
      throw new Error(`CreateFile failed err=${GetLastError()}`);
    }
    await sleep(100);
    clearCommErrors(hCom);
  });

  afterEach(async () => {
    if (!addonAvailable) return;
    if (hCom) { CloseHandle(hCom); hCom = null; }
    await sleep(50);
    try { nativeStream.shutdown(); } catch {}
    try { nativePort.shutdownSignals(); } catch {}
    try { nativePort.close(); } catch {}
    await sleep(50);
    if (companionIndex >= 0) {
      try { native.destroyPort(companionIndex); } catch {}
      companionIndex = -1;
    }
    await sleep(300);
  });

  it("drops bytes past maxRxQueued and latches CE_RXOVER", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    // Cap RX queue at 16 bytes.
    nativePort.setDropPolicy(16);
    await sleep(50);

    // Write 64 bytes from the companion — should fill the queue to 16
    // and drop the remaining 48, setting CE_RXOVER.
    const data = Buffer.alloc(64, 0xAB);
    await new Promise<void>((res, rej) => {
      nativeStream.write(data, e => (e ? rej(e) : res()));
    });
    await sleep(100);

    // cbInQue should be capped at 16 (roughly — driver may report
    // slightly less if a partial drain happened, but not more).
    const queued = rxQueuedBytes(hCom);
    expect(queued).toBeLessThanOrEqual(16);

    // CE_RXOVER should be latched.
    const errors = clearCommErrors(hCom);
    expect(errors & SERIAL_ERROR_QUEUEOVERRUN).toBe(SERIAL_ERROR_QUEUEOVERRUN);
  });

  it("disabled policy (maxRxQueued=0) does not drop — backpressure works as before", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    // Explicitly set then disable.
    nativePort.setDropPolicy(16);
    await sleep(20);
    nativePort.setDropPolicy(0);
    await sleep(20);

    // A small write that fits comfortably in the ring should NOT be dropped.
    const data = Buffer.alloc(32, 0xCD);
    await new Promise<void>((res, rej) => {
      nativeStream.write(data, e => (e ? rej(e) : res()));
    });
    await sleep(100);

    // All 32 bytes should be queued for the COM side.
    const queued = rxQueuedBytes(hCom);
    expect(queued).toBe(32);

    // No overrun.
    const errors = clearCommErrors(hCom);
    expect(errors & SERIAL_ERROR_QUEUEOVERRUN).toBe(0);
  });

  it("policy can be raised mid-test to allow new bytes through", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.setDropPolicy(8);
    await sleep(20);

    // First write: 16 bytes, cap 8 — 8 dropped.
    await new Promise<void>((res, rej) => {
      nativeStream.write(Buffer.alloc(16, 0x11), e => (e ? rej(e) : res()));
    });
    await sleep(50);

    // Clear the latched overrun.
    clearCommErrors(hCom);

    // Raise cap to 64.
    nativePort.setDropPolicy(64);
    await sleep(20);

    // Now write another 16 — queue was at 8, cap at 64, so all 16 fit.
    await new Promise<void>((res, rej) => {
      nativeStream.write(Buffer.alloc(16, 0x22), e => (e ? rej(e) : res()));
    });
    await sleep(50);

    // Queue should now be ~24 (8 + 16). No new overrun.
    const queued = rxQueuedBytes(hCom);
    expect(queued).toBeGreaterThanOrEqual(16);
    expect(queued).toBeLessThanOrEqual(24);

    const errors = clearCommErrors(hCom);
    expect(errors & SERIAL_ERROR_QUEUEOVERRUN).toBe(0);
  });
});
