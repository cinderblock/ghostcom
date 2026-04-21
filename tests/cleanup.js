/*
 * Between-file test hygiene: destroy GhostCOM port pairs that are
 * zombies (nobody has either side open), BUT only ones we're
 * confident belong to the test suite.
 *
 * Three protection layers, in order:
 *
 *   1. "In use" guard — if either side of the port is open
 *      (comSideOpen || companionSideOpen), somebody is actively
 *      using it. An external serial app, another bun process, a
 *      test that's mid-run. Destroying it out from under a live
 *      consumer is destructive. Skip.
 *
 *   2. "Foreign baseline" guard — if the port's companionIndex was
 *      present when the test suite started (see GCOM_FOREIGN_PORTS),
 *      it belongs to the developer or a prior crashed run. Either
 *      way, it is NOT a zombie this run created, so cleanup has no
 *      business destroying it.
 *
 *   3. "Standalone" guard — when this script runs outside the
 *      supervising test runner (no GCOM_FOREIGN_PORTS set), we have
 *      no baseline and can't tell test zombies from foreign zombies.
 *      Default to safe: report what would be destroyed, destroy
 *      nothing. `--force` overrides for explicit opt-in.
 *
 * This is what makes it safe to `bun run test` while the developer
 * has their own unrelated virtual port open on, say, COM2, AND safe
 * to run after a crash without nuking ports that might be worth
 * inspecting.
 */
import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);
const n = req('../addon/ghostcom.node');

// ── Parse the foreign-port baseline from the environment ───────────
// Set by scripts/run-tests.ts immediately after crash-detection,
// before any cleanup runs. Values are companionIndex integers — the
// stable per-port identifier returned by listPorts() and consumed by
// destroyPort(). Empty array = "suite started with no ports." Unset
// = "we are not being invoked by the supervising runner."
const foreignRaw = process.env.GCOM_FOREIGN_PORTS;
let foreign = null; // null = baseline unknown (standalone); Set = known.
if (foreignRaw !== undefined) {
  try {
    const parsed = JSON.parse(foreignRaw);
    if (Array.isArray(parsed)) {
      foreign = new Set(parsed.filter(x => typeof x === 'number'));
    }
  } catch {
    /* Malformed JSON → treat as standalone rather than crash. The
     * runner sets this correctly; if a human pasted something broken
     * into their shell, fall through to safe-standalone mode. */
  }
}

const force = process.argv.includes('--force');
const isStandalone = foreign === null;

const ps = n.listPorts();
let destroyed = 0, sparedInUse = 0, sparedForeign = 0, sparedStandalone = 0;

for (const p of ps) {
  if (p.comSideOpen || p.companionSideOpen) {
    console.log(
      `spared COM${p.portNumber} (in use: com=${p.comSideOpen} companion=${p.companionSideOpen})`
    );
    sparedInUse++;
    continue;
  }
  if (foreign && foreign.has(p.companionIndex)) {
    console.log(`spared COM${p.portNumber} (pre-existing, not ours)`);
    sparedForeign++;
    continue;
  }
  if (isStandalone && !force) {
    console.log(`spared COM${p.portNumber} (standalone invocation, --force to destroy)`);
    sparedStandalone++;
    continue;
  }
  try {
    n.destroyPort(p.companionIndex);
    console.log(`destroyed COM${p.portNumber}`);
    destroyed++;
  } catch (e) {
    console.log(`err COM${p.portNumber}: ${e.message}`);
  }
}

if (isStandalone && sparedStandalone > 0) {
  console.log(
    `\nStandalone mode: ${sparedStandalone} zombie port(s) would have been ` +
    `destroyed. Re-run with \`--force\` to destroy them, or with ` +
    `\`bun run test\` which sets GCOM_FOREIGN_PORTS automatically.`,
  );
}

/*
 * The addon keeps worker threads / TSFNs alive after module load, so
 * bun's event loop won't exit naturally — which leaves a lingering
 * bun process holding \\.\GhostCOMControl and blocks the next test
 * file from opening the driver. Force exit so run-tests.ts can
 * proceed cleanly.
 */
process.exit(0);
