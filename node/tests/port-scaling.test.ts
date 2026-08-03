/**
 * Port-scaling tests — verifies how many virtual COM ports can be
 * created before the driver runs out of resources.
 *
 * The driver currently caps at `GCOM_MAX_PORTS = 64` (driver/windows/src/driver.h)
 * and the addon mirrors that with `MAX_PORTS = 64` (addon/src/platform/
 * windows/mod.rs). This file exercises:
 *
 *   • 10 ports rapid-create  — sanity check, well under the cap
 *   • 25 ports rapid-create  — moderate load
 *   • 50 ports rapid-create  — approaching the cap
 *   • 64 ports (driver max)  — exercises the exact limit
 *   • 10 ports fully-opened  — driver + addon + stream + TSFN per port
 *   • 100 ports probe        — documents the current cap; when
 *                              `GCOM_MAX_PORTS` is bumped, this test's
 *                              assertion scales with it.
 *
 * Rationale for keeping the "100 probe" test:
 *   Today it asserts "exactly DRIVER_MAX_PORTS succeed, the rest error
 *   cleanly without crashing the driver." When the driver's compile-
 *   time cap is raised (e.g. to 128 or 256), bumping `DRIVER_MAX_PORTS`
 *   here keeps the test aligned, and running it surfaces any non-
 *   linearity (e.g. slot lookups that were O(1) at 64 but become
 *   O(n²) at 256).
 *
 * What is NOT tested here:
 *   Creating 1000+ ports. The current Windows COM namespace allows
 *   COM1-COM255 via `\DosDevices\COMn` symlinks; beyond that you'd
 *   need non-standard `\Device\...` paths. Any change to scale past
 *   64 should revisit both constants *and* the COM-number allocator
 *   in driver/windows/src/portpair.c. See ATTEMPTS.md once that work is done.
 *
 * Notes
 * ─────
 * • `native.createPort` is a synchronous napi call; `Promise.all` of
 *   many creates runs them sequentially, not concurrently. The test
 *   names use "rapid-create" rather than "concurrent" to avoid lying.
 * • After-hooks cleanup destroys all of *this file's* ports plus any
 *   left over from a crashed previous run. That protects the
 *   per-file leak report in scripts/run-tests.ts from false positives
 *   when a test in this file fails midway.
 */

import {
  describe, it, expect, beforeAll, beforeEach, afterEach,
} from "bun:test";
import { createRequire } from "node:module";
import path from "node:path";

// ── Detect addon ─────────────────────────────────────────────────────────────

const addonPath = path.resolve(import.meta.dir, "../addon/ghostcom.node");
let addonAvailable = false;
try {
  createRequire(import.meta.url)(addonPath);
  addonAvailable = true;
} catch { /* not built */ }

const SKIP_MSG = "SKIP: addon not built — run `bun run build:addon` first";

// Must match GCOM_MAX_PORTS in driver/windows/src/driver.h. If you bump the
// driver's cap, bump this too.
const DRIVER_MAX_PORTS = 64;

// ── Minimal native types ─────────────────────────────────────────────────────

interface PortSnap {
  portNumber: number;
  companionIndex: number;
  comSideOpen: boolean;
  companionSideOpen: boolean;
}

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
  listPorts(): PortSnap[];
}

function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)); }

/**
 * Dev-only pacing between individual createPort calls. **Zero by
 * default, and must stay that way** — see GCOM_TEST_SETTLE_MS in
 * scripts/run-tests.ts for why a delay is a debugging instrument
 * rather than a fix.
 *
 * This file is the loudest thing in the suite: it creates 10, 25, 50
 * and then 64 ports back-to-back, and every create and destroy is a
 * genuine WM_DEVICECHANGE broadcast to every process on the machine.
 * Run flat out that is several hundred arrival/removal events in a
 * couple of minutes, which makes Device Manager and third-party
 * COM-port notifiers unusable while the suite runs. Setting
 * GCOM_TEST_CREATE_DELAY_MS spaces them out enough to keep working on
 * the machine — at the cost of a much slower file.
 *
 * Synchronous on purpose: createN is a sync helper (createPort is a
 * sync napi call), and making it async to accommodate a debug knob
 * would ripple through every caller for no production benefit.
 */
const CREATE_DELAY_MS = Number(process.env.GCOM_TEST_CREATE_DELAY_MS ?? 0) || 0;

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Destroy every port the driver currently knows about. */
async function purgeAllPorts(native: NativeAddon): Promise<void> {
  for (const p of native.listPorts()) {
    try { native.destroyPort(p.companionIndex); } catch { /* ignore */ }
  }
  // Driver symlink teardown is async — give it a moment or subsequent
  // creates can race against still-alive \DosDevices\COM<N> entries.
  await sleep(300);
}

/**
 * Create `n` ports back-to-back, destroying none along the way.
 * Returns the list of successfully created ports.
 *
 * Callers are responsible for destroying every returned entry; this
 * helper does not clean up on success. On thrown error, the caller's
 * `afterEach` still purges everything.
 */
function createN(
  native: NativeAddon,
  n: number,
): Array<{ portNumber: number; companionIndex: number }> {
  const made: Array<{ portNumber: number; companionIndex: number }> = [];
  for (let i = 0; i < n; i++) {
    made.push(native.createPort(0));
    if (CREATE_DELAY_MS > 0) sleepSync(CREATE_DELAY_MS);
  }
  return made;
}

/**
 * Destroy a list of ports, tolerating individual failures. Returns a
 * summary so callers can assert nothing was orphaned silently.
 */
function destroyAll(
  native: NativeAddon,
  ports: Array<{ companionIndex: number }>,
): { destroyed: number; errors: number } {
  let destroyed = 0;
  let errors = 0;
  for (const p of ports) {
    if (CREATE_DELAY_MS > 0) sleepSync(CREATE_DELAY_MS);
    try { native.destroyPort(p.companionIndex); destroyed++; }
    catch { errors++; }
  }
  return { destroyed, errors };
}

// ── Test suite ──────────────────────────────────────────────────────────────

describe("GhostCOM — port scaling", () => {
  let native: NativeAddon;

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
    await purgeAllPorts(native);
  });

  afterEach(async () => {
    if (!addonAvailable) return;
    // Defensive cleanup — individual tests should destroy their own ports,
    // but a mid-test failure would leave some behind and skew the next
    // test. Purge everything. The run-tests.ts per-file leak report is
    // what catches the case where destroy itself fails.
    await purgeAllPorts(native);
  });

  // ════════════════════════════════════════════════════════════════════
  // 10 ports, driver-only (no companion open)
  // ════════════════════════════════════════════════════════════════════

  it("rapid-create 10 ports: all get distinct COM numbers, destroy succeeds", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const N = 10;
    const baseline = native.listPorts().length;

    const t0 = performance.now();
    const ports = createN(native, N);
    const tCreate = performance.now() - t0;

    expect(ports.length).toBe(N);
    const portNumbers = new Set(ports.map(p => p.portNumber));
    expect(portNumbers.size).toBe(N); // all distinct
    expect(new Set(ports.map(p => p.companionIndex)).size).toBe(N);

    // listPorts reflects all of them
    const listed = native.listPorts();
    expect(listed.length - baseline).toBe(N);

    const t1 = performance.now();
    const summary = destroyAll(native, ports);
    const tDestroy = performance.now() - t1;

    expect(summary).toEqual({ destroyed: N, errors: 0 });

    console.log(
      `  10 ports: create=${tCreate.toFixed(1)}ms ` +
      `(${(tCreate / N).toFixed(1)}ms each), ` +
      `destroy=${tDestroy.toFixed(1)}ms (${(tDestroy / N).toFixed(1)}ms each)`,
    );
  }, 30_000);

  // ════════════════════════════════════════════════════════════════════
  // 25 ports, driver-only
  // ════════════════════════════════════════════════════════════════════

  it("rapid-create 25 ports: all unique, all destroyed cleanly", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const N = 25;
    const t0 = performance.now();
    const ports = createN(native, N);
    const tCreate = performance.now() - t0;

    expect(ports.length).toBe(N);
    expect(new Set(ports.map(p => p.portNumber)).size).toBe(N);
    expect(new Set(ports.map(p => p.companionIndex)).size).toBe(N);

    const listed = native.listPorts();
    const ourPorts = listed.filter(p =>
      ports.some(m => m.companionIndex === p.companionIndex),
    );
    expect(ourPorts.length).toBe(N);

    const t1 = performance.now();
    const summary = destroyAll(native, ports);
    const tDestroy = performance.now() - t1;
    expect(summary).toEqual({ destroyed: N, errors: 0 });

    console.log(
      `  25 ports: create=${tCreate.toFixed(1)}ms ` +
      `(${(tCreate / N).toFixed(1)}ms each), ` +
      `destroy=${tDestroy.toFixed(1)}ms (${(tDestroy / N).toFixed(1)}ms each)`,
    );
  }, 30_000);

  // ════════════════════════════════════════════════════════════════════
  // 50 ports, driver-only
  // ════════════════════════════════════════════════════════════════════

  it("rapid-create 50 ports: all unique, all destroyed cleanly", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const N = 50;
    const t0 = performance.now();
    const ports = createN(native, N);
    const tCreate = performance.now() - t0;

    expect(ports.length).toBe(N);
    expect(new Set(ports.map(p => p.portNumber)).size).toBe(N);
    expect(new Set(ports.map(p => p.companionIndex)).size).toBe(N);

    const t1 = performance.now();
    const summary = destroyAll(native, ports);
    const tDestroy = performance.now() - t1;
    expect(summary).toEqual({ destroyed: N, errors: 0 });

    console.log(
      `  50 ports: create=${tCreate.toFixed(1)}ms ` +
      `(${(tCreate / N).toFixed(1)}ms each), ` +
      `destroy=${tDestroy.toFixed(1)}ms (${(tDestroy / N).toFixed(1)}ms each)`,
    );
  }, 60_000);

  // ════════════════════════════════════════════════════════════════════
  // Driver maximum (GCOM_MAX_PORTS)
  // ════════════════════════════════════════════════════════════════════

  it(`rapid-create up to driver cap (${DRIVER_MAX_PORTS} ports)`, async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const N = DRIVER_MAX_PORTS;
    const t0 = performance.now();
    const ports = createN(native, N);
    const tCreate = performance.now() - t0;

    expect(ports.length).toBe(N);
    expect(new Set(ports.map(p => p.portNumber)).size).toBe(N);
    expect(new Set(ports.map(p => p.companionIndex)).size).toBe(N);

    // At the cap, one more creation must fail. This is the signal bit
    // the "100 probe" test below relies on — if it spuriously succeeds
    // here, the cap has been raised and both tests need updating.
    let overCapError: Error | null = null;
    try {
      const overflow = native.createPort(0);
      // If it DID succeed (driver cap was bumped), destroy it so we
      // don't leak into the next test.
      native.destroyPort(overflow.companionIndex);
    } catch (e) {
      overCapError = e as Error;
    }
    expect(overCapError).not.toBeNull();

    const t1 = performance.now();
    const summary = destroyAll(native, ports);
    const tDestroy = performance.now() - t1;
    expect(summary).toEqual({ destroyed: N, errors: 0 });

    console.log(
      `  ${N} ports (driver max): ` +
      `create=${tCreate.toFixed(1)}ms (${(tCreate / N).toFixed(1)}ms each), ` +
      `destroy=${tDestroy.toFixed(1)}ms (${(tDestroy / N).toFixed(1)}ms each), ` +
      `over-cap error: ${overCapError!.message.split("\n")[0]}`,
    );
  }, 120_000);

  // ════════════════════════════════════════════════════════════════════
  // 10 ports fully opened (driver + addon + stream + TSFNs)
  //
  // This is heavier than the driver-only tests: each port carries a
  // read thread + signal thread + two TSFNs. It stresses the addon's
  // thread-per-port model, not just the driver's slot table.
  // ════════════════════════════════════════════════════════════════════

  it("rapid-create 10 fully-opened ports: all streams + signal threads come up", async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const N = 10;
    const opened: Array<{
      portNumber: number;
      companionIndex: number;
      port: NativePort;
      stream: NativeStream;
    }> = [];

    // LIFO teardown helper — safe to call multiple times (emptying the
    // array is the completion signal) and in both success and failure
    // paths. Reverse order is kinder to the driver's slot list.
    const teardownAll = () => {
      while (opened.length > 0) {
        const p = opened.pop()!;
        try { p.stream.shutdown(); }      catch { /* ignore */ }
        try { p.port.shutdownSignals(); } catch { /* ignore */ }
        try { p.port.close(); }           catch { /* ignore */ }
        try { native.destroyPort(p.companionIndex); } catch { /* ignore */ }
      }
    };

    const t0 = performance.now();
    let tOpen = 0;
    let tTear = 0;
    try {
      for (let i = 0; i < N; i++) {
        const r = native.createPort(0);
        const port = native.openPort(r.companionIndex);
        const stream = port.createStream();
        stream.onData(() => { /* sink */ });
        stream.onReadError(() => { /* ignore */ });
        stream.resumeReading();
        port.onSignalChange(() => { /* sink */ });
        opened.push({ ...r, port, stream });
      }
      tOpen = performance.now() - t0;

      expect(opened.length).toBe(N);
      expect(new Set(opened.map(p => p.portNumber)).size).toBe(N);

      // Give the signal watcher threads a beat to issue their first IOCTL.
      await sleep(200);

      const t1 = performance.now();
      teardownAll();
      tTear = performance.now() - t1;
    } catch (err) {
      // Partial open — clean up whatever succeeded so the next test
      // doesn't inherit leaked stream / signal threads.
      teardownAll();
      throw err;
    }
    await sleep(200);

    const remaining = native.listPorts();
    expect(remaining.length).toBe(0);

    console.log(
      `  10 fully-opened: open=${tOpen.toFixed(1)}ms ` +
      `(${(tOpen / N).toFixed(1)}ms each), ` +
      `teardown=${tTear.toFixed(1)}ms (${(tTear / N).toFixed(1)}ms each)`,
    );
  }, 60_000);

  // ════════════════════════════════════════════════════════════════════
  // Probe beyond the cap
  //
  // Documents what happens when an app blindly asks for many more ports
  // than the driver can provide. The driver must:
  //   • succeed for the first DRIVER_MAX_PORTS requests
  //   • fail cleanly (throwing, no crash, no silent success) for each
  //     request past the cap
  //   • remain usable afterwards (the post-error createPort still works
  //     once the cap is drained)
  // ════════════════════════════════════════════════════════════════════

  it(`probe: requesting 100 ports surfaces the ${DRIVER_MAX_PORTS}-port cap as a clean error`, async () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }

    const REQUESTED = 100;
    const created: Array<{ portNumber: number; companionIndex: number }> = [];
    const errors: Error[] = [];

    for (let i = 0; i < REQUESTED; i++) {
      try {
        created.push(native.createPort(0));
      } catch (e) {
        errors.push(e as Error);
      }
    }

    console.log(
      `  100 requested → ${created.length} created, ${errors.length} errored`,
    );
    if (errors.length > 0) {
      console.log(`    first error: ${errors[0].message.split("\n")[0]}`);
    }

    // Invariants:
    //   • every attempt was either a success or a caught error, no
    //     silent drops
    //   • successes ≤ driver cap
    //   • if the cap was the gate, successes === cap (matches today);
    //     if the cap has been raised, this test flags that by NOT
    //     being at DRIVER_MAX_PORTS — update DRIVER_MAX_PORTS above
    //     and this assertion together.
    expect(created.length + errors.length).toBe(REQUESTED);
    expect(created.length).toBeLessThanOrEqual(DRIVER_MAX_PORTS);
    expect(created.length).toBe(DRIVER_MAX_PORTS);
    expect(errors.length).toBe(REQUESTED - DRIVER_MAX_PORTS);

    // After the error wave, destroy one port and confirm we can make a
    // fresh one in its place — proves the failures didn't wedge the
    // driver's slot table.
    const firstToFree = created.pop()!;
    native.destroyPort(firstToFree.companionIndex);
    await sleep(100);

    let replacement: { portNumber: number; companionIndex: number } | null = null;
    try {
      replacement = native.createPort(0);
    } catch (e) {
      throw new Error(
        `post-cap recovery: createPort failed after freeing a slot: ${(e as Error).message}`,
      );
    }
    expect(replacement).not.toBeNull();
    // Do not leak the replacement — subsequent afterEach purges it but
    // be explicit.
    native.destroyPort(replacement!.companionIndex);

    // Tear down the rest.
    const summary = destroyAll(native, created);
    expect(summary.errors).toBe(0);
  }, 180_000);
});
