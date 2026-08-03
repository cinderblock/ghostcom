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

/**
 * Read the error mask AND cbInQue in a SINGLE ClearCommError call.
 *
 * ClearCommError is read-and-clear: the driver does
 * `ss->Errors = pp->PendingErrors; pp->PendingErrors = 0;`. So calling
 * rxQueuedBytes() and then clearCommErrors() consumes the latched
 * errors in the first call and always reports 0 from the second. That
 * is what made the drop-policy test look like a driver bug — the
 * driver had latched CE_RXOVER correctly, and the test threw it away
 * before looking.
 *
 * Any test that needs both values must use this.
 */
function commState(hCom: unknown): { errors: number; cbInQue: number } {
  const errors = Buffer.alloc(4);
  const stat = Buffer.alloc(28);
  const ok = ClearCommError(hCom, errors, stat);
  if (!ok) throw new Error(`ClearCommError failed: ${GetLastError()}`);
  return { errors: errors.readUInt32LE(0), cbInQue: stat.readUInt32LE(4) };
}

/* rxQueuedBytes() removed: it read cbInQue via its own ClearCommError
 * call, which silently consumed any latched error bits. Every caller
 * needed the errors too, so they all use commState() above now. */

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

/*
 * Two DIFFERENT bit namespaces are in play here, and they are not the
 * same numbers. Conflating them made all nine tests in this file fail
 * for over three months.
 *
 * What we inject crosses into the kernel, so it uses ntddser.h's
 * SERIAL_ERROR_* values. What ClearCommError hands back is Win32's
 * COMSTAT.Errors, which uses winbase.h's CE_* values. The serial class
 * translates between them, and the two orderings do not line up:
 *
 *   ntddser.h SERIAL_ERROR_*      winbase.h CE_*
 *   BREAK          0x01    <-->   CE_BREAK      0x10
 *   FRAMING        0x02    <-->   CE_FRAME      0x08
 *   OVERRUN        0x04    <-->   CE_OVERRUN    0x02
 *   QUEUEOVERRUN   0x08    <-->   CE_RXOVER     0x01
 *   PARITY         0x10    <-->   CE_RXPARITY   0x04
 *
 * Only OVERRUN/CE_OVERRUN happens to share a value. This file
 * previously declared ONE block, labelled "SERIAL_ERROR_* ...
 * ntddser.h" but populated with the CE_* numbers, and used it on both
 * sides — right for the assertion, wrong for the injection. So e.g.
 * "inject a framing error" actually injected 0x08 =
 * SERIAL_ERROR_QUEUEOVERRUN, which came back as CE_RXOVER (0x01), and
 * `0x01 & CE_FRAME` is 0. Every test read a plausible-looking 0.
 *
 * The driver was correct the whole time. Keep the two blocks separate;
 * never use a CE_* value in an injectRxErrors() call.
 */

// Kernel side — ntddser.h. These go INTO injectRxErrors().
const SERIAL_ERROR_BREAK        = 0x0001;
const SERIAL_ERROR_FRAMING      = 0x0002;
const SERIAL_ERROR_OVERRUN      = 0x0004;
const SERIAL_ERROR_QUEUEOVERRUN = 0x0008;
const SERIAL_ERROR_PARITY       = 0x0010;

// Win32 side — winbase.h. These come OUT of ClearCommError().
const CE_RXOVER   = 0x0001;
const CE_OVERRUN  = 0x0002;
const CE_RXPARITY = 0x0004;
const CE_FRAME    = 0x0008;
const CE_BREAK    = 0x0010;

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

  // afterAll hard-exit removed — see if teardown is now complete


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
    expect(errors & CE_FRAME).toBe(CE_FRAME);
  });

  it("injects parity error — COM side observes CE_RXPARITY", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(SERIAL_ERROR_PARITY, SERIAL_EV_ERR);
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & CE_RXPARITY).toBe(CE_RXPARITY);
  });

  it("injects UART overrun — COM side observes CE_OVERRUN", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(SERIAL_ERROR_OVERRUN, SERIAL_EV_ERR);
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & CE_OVERRUN).toBe(CE_OVERRUN);
  });

  it("injects queue overrun — COM side observes CE_RXOVER", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(SERIAL_ERROR_QUEUEOVERRUN, SERIAL_EV_ERR);
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & CE_RXOVER).toBe(CE_RXOVER);
  });

  it("injects break — COM side observes CE_BREAK", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(SERIAL_ERROR_BREAK, SERIAL_EV_ERR | SERIAL_EV_BREAK);
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & CE_BREAK).toBe(CE_BREAK);
  });

  it("OR-s multiple injected errors atomically", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(
      SERIAL_ERROR_FRAMING | SERIAL_ERROR_PARITY | SERIAL_ERROR_OVERRUN,
      SERIAL_EV_ERR,
    );
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & CE_FRAME).toBeTruthy();
    expect(errors & CE_RXPARITY).toBeTruthy();
    expect(errors & CE_OVERRUN).toBeTruthy();
  });

  it("latches errors across multiple injections until read", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    // Inject framing, then parity, then read — both should be latched.
    nativePort.injectRxErrors(SERIAL_ERROR_FRAMING, 0);
    await sleep(20);
    nativePort.injectRxErrors(SERIAL_ERROR_PARITY, 0);
    await sleep(50);

    const errors = clearCommErrors(hCom);
    expect(errors & CE_FRAME).toBeTruthy();
    expect(errors & CE_RXPARITY).toBeTruthy();
  });

  it("clears errors atomically on read — subsequent read sees 0", async () => {
    if (!addonAvailable) { console.log(SKIP); return; }

    nativePort.injectRxErrors(SERIAL_ERROR_FRAMING, 0);
    await sleep(50);

    const first = clearCommErrors(hCom);
    expect(first & CE_FRAME).toBeTruthy();

    // Second read should be clean — errors were consumed.
    const second = clearCommErrors(hCom);
    expect(second & CE_FRAME).toBe(0);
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

    // Both values MUST come from one ClearCommError call — it is
    // read-and-clear, so a separate read for each would consume the
    // latched CE_RXOVER before the assertion could see it.
    const { errors, cbInQue } = commState(hCom);

    // cbInQue should be capped at 16 (roughly — driver may report
    // slightly less if a partial drain happened, but not more).
    expect(cbInQue).toBeLessThanOrEqual(16);

    // CE_RXOVER should be latched.
    expect(errors & CE_RXOVER).toBe(CE_RXOVER);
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

    // One call for both — see commState(). Reading them separately
    // would make the "no overrun" assertion vacuous, since the first
    // read clears whatever the second would have caught.
    const { errors, cbInQue } = commState(hCom);

    // All 32 bytes should be queued for the COM side.
    expect(cbInQue).toBe(32);

    // No overrun.
    expect(errors & CE_RXOVER).toBe(0);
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

    // Queue should now be ~24 (8 + 16). No new overrun. One call for
    // both — see commState().
    const { errors, cbInQue } = commState(hCom);
    expect(cbInQue).toBeGreaterThanOrEqual(16);
    expect(cbInQue).toBeLessThanOrEqual(24);

    expect(errors & CE_RXOVER).toBe(0);
  });
});
