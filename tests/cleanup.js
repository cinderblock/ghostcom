/*
 * Between-file test hygiene: destroy GhostCOM port pairs that are
 * zombies (nobody has either side open), and only those.
 *
 * A port with `comSideOpen || companionSideOpen` has a live process
 * using it — could be an external serial app connected to the COM
 * side, could be another bun process (test or user tool) holding the
 * companion. Either way, destroying it out from under a live consumer
 * is destructive. Skip it.
 *
 * This is what makes it safe to `bun run test` while the developer
 * has their own unrelated virtual port open on, say, COM2.
 */
import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);
const n = req('../addon/ghostcom.node');
const ps = n.listPorts();
for (const p of ps) {
  if (p.comSideOpen || p.companionSideOpen) {
    console.log(
      `spared COM${p.portNumber} (in use: com=${p.comSideOpen} companion=${p.companionSideOpen})`
    );
    continue;
  }
  try {
    n.destroyPort(p.companionIndex);
    console.log(`destroyed COM${p.portNumber}`);
  } catch (e) {
    console.log(`err COM${p.portNumber}: ${e.message}`);
  }
}
/*
 * The addon keeps worker threads / TSFNs alive after module load, so
 * bun's event loop won't exit naturally — which leaves a lingering
 * bun process holding \\.\GhostCOMControl and blocks the next test
 * file from opening the driver. Force exit so run-tests.ts can
 * proceed cleanly.
 */
process.exit(0);
