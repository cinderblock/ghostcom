#!/usr/bin/env bun
/**
 * Runs all test files sequentially and regenerates the Allure report.
 * The Allure web server runs independently under the "Allure Server"
 * scheduled task (launched at logon) and serves the regenerated
 * report automatically via lazy file reads — we deliberately do NOT
 * touch that server here, since killing and respawning it would
 * orphan an unsupervised process and race the task's restart policy.
 *
 * Bun's parallel test runner conflicts with driver state, so files
 * run one at a time. Each file produces a JUnit XML in allure-results/.
 * After all files finish, the Allure report is regenerated.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  appendAttemptsStub,
  deleteBreadcrumb,
  detectPreviousCrash,
  printCrashReport,
  writeBreadcrumb,
  type CompletedFile,
  type RunState,
} from "./detect-crash.ts";

const TESTS = [
  "node/tests/e2e.test.ts",
  "node/tests/compat.test.ts",
  "node/tests/enumeration.test.ts",
  "node/tests/robustness.test.ts",
  "node/tests/port-selection.test.ts",
  "node/tests/error-injection.test.ts",
  // Throughput coverage: sustained 1 MB/s and 10 MB/s in each direction
  // plus bidirectional concurrency. Floor-asserted so regressions fail
  // the suite. Runs before the scaling tests because it owns exactly
  // one port at a time — a clean, predictable driver state to warm on.
  "node/tests/throughput.test.ts",
  // Port-scaling coverage: 10, 25, 50, and 64 (driver max) back-to-back
  // creates, plus a probe that documents the current GCOM_MAX_PORTS cap.
  // Run last of the custom tests so we know the driver's slot table is
  // healthy before hammering it.
  "node/tests/port-scaling.test.ts",
  // Bun × serialport regression tracker — expected to fail today
  // (uv_async_send from CreateThread doesn't wake Bun's loop; see
  // ISSUES.md). When Bun fixes it, these tests start passing and we
  // notice immediately. Kept in the Bun suite so the report surfaces it.
  "node/tests/serialport-pkg.bun.test.ts",
];

/* Hygiene check — run separately at the very end so it catches leaks
 * from both bun-test and node-test phases. Lives outside TESTS because
 * the TESTS loop runs before the node-test loop; the hygiene file
 * isn't fully populated until all other tests have completed. */
const HYGIENE_TEST = "node/tests/suite-hygiene.test.ts";

// Node × serialport — the "does it actually work?" suite, run under
// `node --test` rather than `bun test`. Skipped gracefully when Node
// is not on PATH so Bun-only machines keep working.
const NODE_TESTS = [
  "node/tests/serialport-pkg.node.test.mjs",
];

const ROOT = path.resolve(".");
const RESULTS_DIR = path.join(ROOT, "allure-results");
const REPORT_DIR  = path.join(ROOT, "allure-report");
const ALLURE_PORT = 4040;

/* Where we record per-file leak diffs; read by
 * node/tests/suite-hygiene.test.ts. */
const HYGIENE_FILE = path.join(RESULTS_DIR, ".hygiene-leaks.json");

// ── Port-leak tracking ─────────────────────────────────────────

interface PortSnap {
  portNumber: number;
  companionIndex: number;
  comSideOpen: boolean;
  companionSideOpen: boolean;
}

interface LeakEntry {
  file: string;
  leaks: PortSnap[];
}

function listPortsSafe(): PortSnap[] {
  /* Called from this runner process, which loads the native addon.
   * Guard against an uninstalled driver (isDriverAvailable → false) by
   * returning an empty list — a missing driver isn't a hygiene
   * problem, it's an environment problem that the test files
   * themselves will surface. */
  try {
    // node/addon, not addon: the monorepo restructure moved the Node
    // package under node/. This was missed because the path is built
    // from quoted segments rather than a slash-joined string, so the
    // sweep that rewrote every "src/node/..." reference did not see it.
    // The failure was silent — existsSync returned false, listPortsSafe
    // returned [], and per-file leak tracking recorded nothing at all.
    const addonPath = path.resolve(ROOT, "node", "addon", "ghostcom.node");
    if (!existsSync(addonPath)) return [];
    const require_ = createRequire(import.meta.url);
    const n = require_(addonPath) as {
      isDriverAvailable: () => boolean;
      listPorts: () => PortSnap[];
    };
    if (!n.isDriverAvailable()) return [];
    return n.listPorts();
  } catch {
    return [];
  }
}

function keyOf(p: PortSnap): string {
  return `${p.portNumber}/${p.companionIndex}`;
}

// ── Helpers ─────────────────────────────────────────────────────

function sleepMs(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function killOrphanBun() {
  /* Kill any stray bun.exe processes left over from a previous test
   * file that timed out. These orphans keep native-addon handles open
   * on \\.\GhostCOMControl, which prevents the next file from making
   * a clean start and causes cascading timeouts.
   *
   * SAFETY: We kill ONLY bun.exe processes that are descendants of
   * this runner (transitively: children, grandchildren, etc.). We
   * never touch:
   *  - Unrelated bun.exe processes the developer has running (editor,
   *    other projects, parallel test runs in a different clone).
   *  - The Allure server bun (not a descendant of ours — launched
   *    from a scheduled task).
   *  - Our own process or any ancestor (we're the root of the
   *    descendant walk, so we can't appear in our own descendant set).
   *
   * Implementation: BFS from our PID down the ProcessId/ParentProcessId
   * graph via Win32_Process, collect every descendant PID, then
   * intersect with `bun` processes. PowerShell ≥5 has the needed
   * cmdlets; no WMI legacy fallback.
   *
   * Why BFS and not a single WMI query: Win32_Process supports
   * filtering by ParentProcessId but not transitive descendants, so
   * we have to walk the tree ourselves. */
  const myPid = process.pid;
  spawnSync("powershell", [
    "-NoProfile", "-Command",
    `$descendants = @{}; ` +
    `$queue = [System.Collections.Generic.Queue[int]]::new(); ` +
    `$queue.Enqueue(${myPid}); ` +
    `while ($queue.Count -gt 0) { ` +
    `  $parent = $queue.Dequeue(); ` +
    `  $children = Get-CimInstance Win32_Process -Filter "ParentProcessId=$parent" -ErrorAction SilentlyContinue; ` +
    `  foreach ($c in $children) { ` +
    `    $cid = [int]$c.ProcessId; ` +
    `    if (-not $descendants.ContainsKey($cid)) { ` +
    `      $descendants[$cid] = $true; ` +
    `      $queue.Enqueue($cid) ` +
    `    } ` +
    `  } ` +
    `}; ` +
    `Get-Process bun -ErrorAction SilentlyContinue | ` +
    `Where-Object { $descendants.ContainsKey($_.Id) } | ` +
    `Stop-Process -Force -ErrorAction SilentlyContinue`,
  ], { stdio: "ignore" });
  sleepMs(500);
}

function runCleanup() {
  console.log("── cleanup ports ──");
  for (let round = 0; round < 3; round++) {
    const r = spawnSync("bun", ["run", "node/tests/cleanup.js"], {
      stdio: "inherit",
      shell: true,
    });
    if (r.status !== 0) console.warn(`cleanup exit=${r.status}`);
    sleepMs(2000);
  }
}

function generateReport() {
  console.log("\n── generating allure report ──");
  const r = spawnSync("bun", ["run", "scripts/generate-allure-report.ts"], {
    stdio: "inherit",
    shell: true,
    timeout: 60_000,
  });
  if (r.status !== 0) {
    console.warn(`report generation exited with ${r.status}`);
  }
}

/**
 * Return the node executable name if Node.js is on PATH, else null.
 * We test with `node --version` rather than `where` so a PATH shim
 * that fails to run is treated as absent.
 */
function detectNode(): string | null {
  const r = spawnSync("node", ["--version"], {
    stdio: ["ignore", "pipe", "pipe"],
    shell: true,
    timeout: 5_000,
  });
  if (r.status !== 0) return null;
  const ver = (r.stdout?.toString() ?? "").trim();
  console.log(`node detected: ${ver}`);
  return "node";
}

/**
 * Run a single node:test file. Emits a JUnit XML into allure-results
 * (node 20.13+). Returns 0 on success, non-zero on any test failure.
 */
function runNodeTest(file: string, outFile: string): number {
  const r = spawnSync(
    "node",
    [
      "--test",
      "--test-reporter=junit",
      // Quoted: these spawns use shell:true (bun/allure are .cmd shims
      // on Windows), and cmd.exe re-parses the joined command line. An
      // unquoted path containing a space - like this repo's own
      // 'Personal Projects' - is split into two arguments. That wrote
      // JUnit XML to a truncated path and made 'allure generate'
      // create a stray directory next to the repo.
      `--test-reporter-destination="${outFile}"`,
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      file,
    ],
    {
      stdio: "inherit",
      shell: true,
      timeout: 180_000,
    },
  );
  return r.status ?? 1;
}

// ── Main ────────────────────────────────────────────────────────

// ── Crash detection (BEFORE we touch the results dir) ───────────
// If the previous run was interrupted by a BSOD, `.current-run.json`
// from that run will still be in place and a BugCheck event will be
// in the System log. Surface the correlation now, then append a stub
// to ATTEMPTS.md so the crash isn't lost to memory once we start the
// next run (which wipes the breadcrumb).
const previousCrash = detectPreviousCrash();
if (previousCrash) {
  printCrashReport(previousCrash);
  try { appendAttemptsStub(previousCrash); } catch (e) {
    console.warn(`(failed to append ATTEMPTS.md stub: ${(e as Error).message})`);
  }
}

// Fresh results dir (preserve history subdir).
if (existsSync(RESULTS_DIR)) {
  for (const f of readdirSync(RESULTS_DIR)) {
    if (f === "history") continue;
    rmSync(path.join(RESULTS_DIR, f), { recursive: true, force: true });
  }
} else {
  mkdirSync(RESULTS_DIR, { recursive: true });
}

// Open a fresh breadcrumb for THIS run. Every time we start a test
// file we'll update `currentFile`; on clean exit we delete the file.
// If we don't reach the clean-exit path (BSOD, Ctrl+C, task-kill) the
// breadcrumb remains and the next run will correlate it with the
// event log.
const runState: RunState = {
  runStartedAt: new Date().toISOString(),
  currentFile: null,
  currentFileStartedAt: null,
  completedFiles: [],
  pid: process.pid,
};
writeBreadcrumb(runState);

// Start the per-file leak report fresh. The suite-hygiene test file
// (last in TESTS) reads this later and asserts it's empty. Any user-
// or previous-run ports that exist when the suite starts are captured
// in the *per-file* pre-cleanup snapshot, so they never count as
// leaks from any single file.
writeFileSync(HYGIENE_FILE, "[]");

// ── Foreign-port baseline ───────────────────────────────────────
// Snapshot every port that exists right now, BEFORE any cleanup
// runs. These are off-limits to cleanup.js for the rest of the
// suite. They belong to one of:
//  - the developer (an active virtual port they opened themselves),
//  - a previous crashed run (zombie they may want to inspect), or
//  - another test runner in a parallel clone (unlikely but possible).
// In every case, destroying them out from under the owner is the
// wrong default. cleanup.js already spared "in use" ports, but this
// extends protection to the idle ones too.
//
// Propagation: written to an env var so every child
// `bun run node/tests/cleanup.js` inherits the same list. Keyed by
// companionIndex (stable per port while the port exists; never
// reused for a different port).
const baseline = listPortsSafe();
const baselineIndices = baseline.map(p => p.companionIndex);
process.env.GCOM_FOREIGN_PORTS = JSON.stringify(baselineIndices);
if (baseline.length > 0) {
  const names = baseline.map(p => `COM${p.portNumber}`).join(", ");
  console.log(
    `baseline: ${baseline.length} pre-existing port(s) spared from cleanup: ${names}`,
  );
}

// Run each test file.
let totalFailed = 0;
const leakReport: LeakEntry[] = [];

for (const file of TESTS) {
  console.log(`\n── ${file} ──`);
  runCleanup();

  /* Snapshot *after* cleanup — this is what the test file starts with.
   * Any new entries when it finishes are attributable to this file. */
  const preKeys = new Set(listPortsSafe().map(keyOf));

  /* Breadcrumb: record which file is about to run so that if the host
   * BSODs mid-file, the NEXT invocation of `bun run test` can read
   * this state, correlate with the System event log, and report the
   * crash to the developer. See scripts/detect-crash.ts. */
  runState.currentFile = file;
  runState.currentFileStartedAt = new Date().toISOString();
  writeBreadcrumb(runState);

  const outFile = path.join(
    RESULTS_DIR,
    path.basename(file).replace(/\.ts$/, ".xml"),
  );
  const r = spawnSync(
    "bun",
    [
      "test",
      file,
      "--timeout", "30000",
      "--reporter=junit",
      `--reporter-outfile="${outFile}"`,
    ],
    {
      stdio: "inherit",
      shell: true,
      timeout: 180_000,
    },
  );
  if (r.status !== 0) {
    totalFailed++;
    console.log(`(${file} exited with ${r.status})`);
    /* Timeout or crash — child bun may have been orphaned and is
     * still holding driver handles. Clean it up so the next file
     * can start fresh. */
    killOrphanBun();
  }

  /* Diff the port list. Anything new (not in preKeys) is a leak from
   * this file. The suite-hygiene test file (last in TESTS) creates no
   * ports itself and only reads the accumulated report, so its own
   * pre/post snapshot must match exactly — that's why we record the
   * leak *before* doing any further cleanup or file runs. */
  const postPorts = listPortsSafe();
  const leaks = postPorts.filter(p => !preKeys.has(keyOf(p)));
  if (leaks.length > 0) {
    leakReport.push({ file, leaks });
    /* Persist incrementally so the hygiene file runs against live
     * data even if this runner is killed. */
    writeFileSync(HYGIENE_FILE, JSON.stringify(leakReport, null, 2));
    console.log(
      `⚠ ${file} leaked ${leaks.length} port(s): ` +
      leaks.map(l => `COM${l.portNumber}`).join(", "),
    );
  }

  /* File finished without taking the host with it — record it in the
   * breadcrumb and clear `currentFile` so a BSOD *between* files
   * doesn't get mis-attributed. */
  const completed: CompletedFile = {
    file,
    exitCode: r.status ?? -1,
    at: new Date().toISOString(),
    leakedPorts: leaks.length > 0 ? leaks.length : undefined,
  };
  runState.completedFiles.push(completed);
  runState.currentFile = null;
  runState.currentFileStartedAt = null;
  writeBreadcrumb(runState);
}

runCleanup();

// ── Node.js test suite (serialport package coverage) ───────────────
// Runs after all Bun tests so the driver is in a clean state. These
// tests are optional — if Node.js isn't installed, we log a skip and
// carry on.

const nodeExe = detectNode();
let nodeFilesRun = 0;
let nodeSkipped = false;

if (!nodeExe) {
  console.log(
    "\n── node suite skipped: `node` not found on PATH ──\n" +
    "   Install Node.js (https://nodejs.org or `winget install OpenJS.NodeJS`)\n" +
    "   to enable serialport-pkg.node.test.mjs — the real-world coverage\n" +
    "   for the `serialport` npm package.",
  );
  nodeSkipped = true;
} else {
  for (const file of NODE_TESTS) {
    console.log(`\n── ${file} (node --test) ──`);
    runCleanup();
    const preKeys = new Set(listPortsSafe().map(keyOf));

    /* Same breadcrumb discipline as the Bun loop — track which node
     * test file is active so a BSOD here can be attributed. */
    runState.currentFile = file;
    runState.currentFileStartedAt = new Date().toISOString();
    writeBreadcrumb(runState);

    const outFile = path.join(
      RESULTS_DIR,
      path.basename(file).replace(/\.(mjs|cjs|js|ts)$/, ".xml"),
    );
    const status = runNodeTest(file, outFile);
    nodeFilesRun++;
    if (status !== 0) {
      totalFailed++;
      console.log(`(${file} exited with ${status})`);
    }
    const postPorts = listPortsSafe();
    const leaks = postPorts.filter(p => !preKeys.has(keyOf(p)));
    if (leaks.length > 0) {
      leakReport.push({ file, leaks });
      writeFileSync(HYGIENE_FILE, JSON.stringify(leakReport, null, 2));
      console.log(
        `⚠ ${file} leaked ${leaks.length} port(s): ` +
        leaks.map(l => `COM${l.portNumber}`).join(", "),
      );
    }

    runState.completedFiles.push({
      file,
      exitCode: status,
      at: new Date().toISOString(),
      leakedPorts: leaks.length > 0 ? leaks.length : undefined,
    });
    runState.currentFile = null;
    runState.currentFileStartedAt = null;
    writeBreadcrumb(runState);
  }
  runCleanup();
}

// ── Hygiene check (always last) ─────────────────────────────────
// Runs after the final runCleanup() above — so only true leaks (ports
// that survived even the zombie sweep) would appear in HYGIENE_FILE at
// this point. The test file reads that file and asserts it's empty.
console.log(`\n── ${HYGIENE_TEST} ──`);
{
  runState.currentFile = HYGIENE_TEST;
  runState.currentFileStartedAt = new Date().toISOString();
  writeBreadcrumb(runState);

  const outFile = path.join(
    RESULTS_DIR,
    path.basename(HYGIENE_TEST).replace(/\.ts$/, ".xml"),
  );
  const r = spawnSync(
    "bun",
    [
      "test",
      HYGIENE_TEST,
      "--timeout", "10000",
      "--reporter=junit",
      `--reporter-outfile="${outFile}"`,
    ],
    {
      stdio: "inherit",
      shell: true,
      timeout: 30_000,
    },
  );
  if (r.status !== 0) {
    totalFailed++;
    console.log(`(${HYGIENE_TEST} exited with ${r.status})`);
  }
  runState.completedFiles.push({
    file: HYGIENE_TEST,
    exitCode: r.status ?? -1,
    at: new Date().toISOString(),
  });
  runState.currentFile = null;
  runState.currentFileStartedAt = null;
  writeBreadcrumb(runState);
}

// Suite finished — clear the breadcrumb so the next run knows this
// one completed cleanly. Do this BEFORE generating the Allure report
// (report generation could take seconds; if it hangs and someone
// Ctrl+C's, we don't want that counted as a crash).
deleteBreadcrumb();

// ── Summary ─────────────────────────────────────────────────────

console.log(`\n── summary ──`);
console.log(`bun test files run:  ${TESTS.length} + hygiene`);
console.log(`node test files run: ${nodeFilesRun}${nodeSkipped ? " (skipped — no node)" : ""}`);
console.log(`test files with failures: ${totalFailed}`);
if (leakReport.length > 0) {
  console.log(`files that leaked ports:  ${leakReport.length}`);
  for (const { file, leaks } of leakReport) {
    console.log(`  ${file}: ${leaks.map(l => `COM${l.portNumber}`).join(", ")}`);
  }
}
console.log(`results written to: ${RESULTS_DIR}`);

// ── Always generate Allure report ───────────────────────────────
// The "Allure Server" scheduled task is already serving allure-report/
// and will pick up regenerated files on the next request.

generateReport();

process.exit(totalFailed === 0 ? 0 : 1);
