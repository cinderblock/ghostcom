#!/usr/bin/env bun
/**
 * detect-crash.ts — post-mortem BSOD detection for the test suite.
 *
 * Kernel driver tests can and do bugcheck the host. When that happens
 * the test runner is gone, all bun processes are gone, and after the
 * auto-reboot the developer has no easy way to tell which test file
 * was running when the system crashed — Bun's JUnit XMLs don't get
 * written on an unclean exit (reporter writes on process exit only).
 *
 * The mitigation here is a breadcrumb file `allure-results/.current-run.json`
 * that `run-tests.ts` writes before each file starts and deletes on clean
 * suite exit. If it's still present on the next run, the previous run
 * was interrupted. We query the Windows System event log for BugCheck
 * events (ID 1001, Microsoft-Windows-WER-SystemErrorReporting) newer
 * than the previous run's start time. If one matches, we have a
 * post-mortem: which test file was active, the bugcheck code, the
 * minidump path, and the report ID.
 *
 * This module is used in two ways:
 *   1. As a library — `run-tests.ts` imports `writeBreadcrumb`,
 *      `deleteBreadcrumb`, and `reportPreviousCrash`.
 *   2. As a CLI — `bun run scripts/detect-crash.ts` prints whatever
 *      the library function would have printed, non-destructively, so
 *      the developer can ask "did my last test run crash?" at any time.
 *
 * It does NOT need admin rights: System-log event entries with
 * ProviderName=Microsoft-Windows-WER-SystemErrorReporting are readable
 * by standard users on Windows 10+.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ── Breadcrumb state ────────────────────────────────────────────────

export interface CompletedFile {
  file: string;
  exitCode: number;
  at: string;          // ISO 8601
  leakedPorts?: number;
}

export interface RunState {
  /** ISO 8601 timestamp of when `bun run test` began. */
  runStartedAt: string;
  /** Name of the file currently executing; null when between files. */
  currentFile: string | null;
  /** ISO 8601 timestamp of when `currentFile` began executing. */
  currentFileStartedAt: string | null;
  /** Files that ran to completion, in order. */
  completedFiles: CompletedFile[];
  /** PID of the test-runner that wrote this breadcrumb (for sanity). */
  pid: number;
}

// `fileURLToPath` handles the Windows `file:///C:/...` → `C:\...` and
// URL-decoding that `new URL(...).pathname` does not.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RESULTS_DIR = path.join(ROOT, "allure-results");
const BREADCRUMB_PATH = path.join(RESULTS_DIR, ".current-run.json");

/**
 * Write (or update) the breadcrumb file atomically. Incremental writes
 * as each file starts/finishes are safe — a partial write would just
 * leave the file older, which is fine for forensic purposes.
 */
export function writeBreadcrumb(state: RunState): void {
  if (!existsSync(RESULTS_DIR)) mkdirSync(RESULTS_DIR, { recursive: true });
  const tmp = BREADCRUMB_PATH + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  // Atomic replace on Windows — rmSync + rename is racy but the
  // worst-case outcome is a lost breadcrumb, not corrupted JSON.
  try { rmSync(BREADCRUMB_PATH, { force: true }); } catch {}
  try {
    // fs.renameSync would throw if target exists on some Windows
    // versions; we just did rmSync above.
    const fs = require("node:fs");
    fs.renameSync(tmp, BREADCRUMB_PATH);
  } catch {
    // Fallback: non-atomic write. Still better than nothing.
    writeFileSync(BREADCRUMB_PATH, JSON.stringify(state, null, 2));
    try { rmSync(tmp, { force: true }); } catch {}
  }
}

/** Called on clean suite exit. No-op if the file is already gone. */
export function deleteBreadcrumb(): void {
  try { rmSync(BREADCRUMB_PATH, { force: true }); } catch {}
}

/** Read the breadcrumb, or null if it doesn't exist / is malformed. */
export function readBreadcrumb(): RunState | null {
  if (!existsSync(BREADCRUMB_PATH)) return null;
  try {
    return JSON.parse(readFileSync(BREADCRUMB_PATH, "utf8")) as RunState;
  } catch {
    return null;
  }
}

// ── Event-log query ────────────────────────────────────────────────

export interface BugCheckEvent {
  /** ISO 8601. The time the event was logged — this is the NEXT boot
   * after the crash, because the WER provider writes it on restart. */
  timeCreated: string;
  /** Full event message, for archival. */
  message: string;
  /** e.g. "0x0000007e" (lowercase, 10 chars). */
  bugcheckCode: string | null;
  /** Four hex-string arguments from the bugcheck, if parseable. */
  bugcheckArgs: string[];
  /** Full path to the minidump, if the message includes it. */
  minidumpPath: string | null;
  /** WER report id, if the message includes it. */
  reportId: string | null;
}

/**
 * Query System-log BugCheck events (ID 1001, WER provider) newer
 * than `sinceIso`. Uses PowerShell's `Get-WinEvent` — shells out once.
 *
 * Returns an empty list on any query failure, including "no matching
 * events" (which Get-WinEvent paradoxically treats as an error).
 */
export function findBugChecksSince(sinceIso: string): BugCheckEvent[] {
  // The script wraps the result in `{ events: [...] }` and pipes through
  // ConvertTo-Json. The wrapper is deliberate: Windows PowerShell 5.1's
  // ConvertTo-Json has no `-AsArray` flag and serialises single-element
  // arrays as bare objects. Wrapping in a named property and then
  // coercing to an array on the PS side sidesteps both quirks and is
  // compatible with both 5.1 and 7+.
  const ps = [
    "$ErrorActionPreference='SilentlyContinue';",
    // `Get-WinEvent -FilterHashtable StartTime` takes a LOCAL-time
    // DateTime. Parse the UTC ISO we were given, then .ToLocalTime().
    // (Passing a UTC DateTime directly causes silent timezone shift.)
    `$since = [DateTime]::Parse('${sinceIso}', $null,`,
    " [System.Globalization.DateTimeStyles]::AssumeUniversal -bor",
    " [System.Globalization.DateTimeStyles]::AdjustToUniversal).ToLocalTime();",
    "$ev = Get-WinEvent -FilterHashtable @{",
    "  LogName = 'System';",
    "  ID = 1001;",
    "  ProviderName = 'Microsoft-Windows-WER-SystemErrorReporting';",
    "  StartTime = $since;",
    "} -ErrorAction SilentlyContinue;",
    "$list = @($ev | ForEach-Object {",
    "  [pscustomobject]@{",
    "    TimeCreated = $_.TimeCreated.ToString('o');",
    "    Message = $_.Message;",
    "  }",
    "});",
    "[pscustomobject]@{ events = $list } | ConvertTo-Json -Depth 4 -Compress",
  ].join(" ");
  const r = spawnSync("powershell", ["-NoProfile", "-Command", ps], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
    encoding: "utf8",
  });
  if (r.status !== 0 || !r.stdout) return [];
  try {
    const parsed = JSON.parse(r.stdout) as {
      events: Array<{ TimeCreated: string; Message: string }> | null;
    };
    const list = parsed.events;
    if (list === null || list === undefined) return [];
    // ConvertTo-Json -Compress on a single-element array STILL serialises
    // the wrapper's `events` as an object, not an array. Coerce.
    const arr = Array.isArray(list) ? list : [list];
    return arr.map(parseBugCheckEvent);
  } catch {
    return [];
  }
}

/**
 * Parse the text of a WER BugCheck event. The message is stable across
 * Windows versions — it always reads:
 *
 *   "The computer has rebooted from a bugcheck.  The bugcheck was:
 *    0xNNNNNNNN (0x…, 0x…, 0x…, 0x…). A dump was saved in: <path>.
 *    Report Id: <guid>."
 */
export function parseBugCheckEvent(raw: {
  TimeCreated: string;
  Message: string;
}): BugCheckEvent {
  const msg = raw.Message ?? "";
  // 10-char hex code and 4 args.
  const codeMatch = msg.match(
    /bugcheck was:\s*(0x[0-9a-fA-F]+)\s*\(([^)]*)\)/i,
  );
  const bugcheckCode = codeMatch ? codeMatch[1].toLowerCase() : null;
  const bugcheckArgs = codeMatch
    ? codeMatch[2].split(",").map(s => s.trim().toLowerCase())
    : [];
  const dumpMatch = msg.match(/dump was saved in:\s*([^.\s]+(?:\.[a-z0-9]+)*)/i);
  const minidumpPath = dumpMatch ? dumpMatch[1].trim() : null;
  const reportMatch = msg.match(/Report Id:\s*([0-9a-fA-F-]+)/);
  const reportId = reportMatch ? reportMatch[1] : null;
  return {
    timeCreated: raw.TimeCreated,
    message: msg,
    bugcheckCode,
    bugcheckArgs,
    minidumpPath,
    reportId,
  };
}

// ── Well-known bugcheck code lookup ────────────────────────────────

/**
 * Human-readable names for the bugcheck codes we see most from the
 * GhostCOM driver. Not exhaustive — add entries as we encounter more.
 */
const BUGCHECK_NAMES: Record<string, string> = {
  "0x0000000a": "IRQL_NOT_LESS_OR_EQUAL",
  "0x0000001e": "KMODE_EXCEPTION_NOT_HANDLED",
  "0x0000003b": "SYSTEM_SERVICE_EXCEPTION",
  "0x00000050": "PAGE_FAULT_IN_NONPAGED_AREA",
  "0x0000007e": "SYSTEM_THREAD_EXCEPTION_NOT_HANDLED",
  "0x0000007f": "UNEXPECTED_KERNEL_MODE_TRAP",
  "0x000000c1": "SPECIAL_POOL_DETECTED_MEMORY_CORRUPTION",
  "0x000000c2": "BAD_POOL_CALLER",
  "0x000000c4": "DRIVER_VERIFIER_DETECTED_VIOLATION",
  "0x000000c5": "DRIVER_CORRUPTED_EXPOOL",
  "0x000000c9": "DRIVER_VERIFIER_IOMANAGER_VIOLATION",
  "0x000000d1": "DRIVER_IRQL_NOT_LESS_OR_EQUAL",
  "0x000000ef": "CRITICAL_PROCESS_DIED",
  "0x00000139": "KERNEL_SECURITY_CHECK_FAILURE",
  "0x0000013a": "KERNEL_MODE_HEAP_CORRUPTION",
};

export function bugcheckName(code: string | null): string {
  if (!code) return "<unknown>";
  return BUGCHECK_NAMES[code.toLowerCase()] ?? "<unrecognised>";
}

// ── Report-and-archive flow ────────────────────────────────────────

export interface CrashReport {
  state: RunState;
  bugcheck: BugCheckEvent;
}

/**
 * If a breadcrumb from a previous (interrupted) run is present AND a
 * bugcheck event happened after that run started, return a CrashReport.
 *
 * Otherwise returns null — either there was no previous run, the
 * previous run finished cleanly, or there was no BSOD during it (in
 * which case the runner probably just got killed some other way).
 */
export function detectPreviousCrash(): CrashReport | null {
  const state = readBreadcrumb();
  if (state === null) return null;
  const events = findBugChecksSince(state.runStartedAt);
  if (events.length === 0) return null;
  // Most recent first — pick the earliest one *after* runStartedAt
  // (there may be multiple bugchecks in a single outage).
  events.sort((a, b) => a.timeCreated.localeCompare(b.timeCreated));
  return { state, bugcheck: events[0] };
}

/**
 * Pretty-print a crash report to stdout. Returns the same report so
 * callers can chain an "also append to ATTEMPTS.md" step.
 */
export function printCrashReport(report: CrashReport): CrashReport {
  const { state, bugcheck } = report;
  const RED = "\x1b[31m";
  const YEL = "\x1b[33m";
  const DIM = "\x1b[2m";
  const RST = "\x1b[0m";
  console.log("");
  console.log(`${RED}═══════════════════════════════════════════════════════════════${RST}`);
  console.log(`${RED} ⚠  PREVIOUS TEST RUN CRASHED THE SYSTEM (BSOD)${RST}`);
  console.log(`${RED}═══════════════════════════════════════════════════════════════${RST}`);
  console.log(`${YEL} Run started        :${RST} ${state.runStartedAt}`);
  console.log(`${YEL} Active test file   :${RST} ${state.currentFile ?? "<between files>"}`);
  if (state.currentFileStartedAt) {
    console.log(`${YEL} File started at    :${RST} ${state.currentFileStartedAt}`);
  }
  console.log(`${YEL} Bugcheck time      :${RST} ${bugcheck.timeCreated}`);
  console.log(`${YEL} Bugcheck code      :${RST} ${bugcheck.bugcheckCode ?? "?"} (${bugcheckName(bugcheck.bugcheckCode)})`);
  if (bugcheck.bugcheckArgs.length > 0) {
    console.log(`${YEL} Bugcheck args      :${RST} ${bugcheck.bugcheckArgs.join(", ")}`);
  }
  if (bugcheck.minidumpPath) {
    console.log(`${YEL} Minidump           :${RST} ${bugcheck.minidumpPath}`);
  }
  if (bugcheck.reportId) {
    console.log(`${DIM} Report Id          : ${bugcheck.reportId}${RST}`);
  }
  if (state.completedFiles.length > 0) {
    console.log(`${DIM} Files completed before crash:${RST}`);
    for (const f of state.completedFiles) {
      console.log(`${DIM}   ✓ ${f.file} (exit=${f.exitCode})${RST}`);
    }
  }
  console.log(`${RED}═══════════════════════════════════════════════════════════════${RST}`);
  console.log(` Next steps:`);
  console.log(`   1. Open the minidump in WinDbg: windbg -z "${bugcheck.minidumpPath ?? "<path>"}"`);
  console.log(`   2. Run "!analyze -v" and note the faulting IP / stack.`);
  console.log(`   3. Record findings in ATTEMPTS.md (a stub for this crash is maintained there).`);
  console.log("");
  return report;
}

/**
 * Append a pre-filled stub to ATTEMPTS.md for the crash. The user
 * fills in the root cause / fix after dump analysis.
 */
export function appendAttemptsStub(report: CrashReport): "appended" | "already-present" | "no-file" {
  const attemptsPath = path.join(ROOT, "ATTEMPTS.md");
  if (!existsSync(attemptsPath)) return "no-file";
  const { state, bugcheck } = report;
  // Idempotency: if ATTEMPTS.md already contains a stub for this
  // crash's Report Id (a GUID assigned by WER, unique per crash), skip
  // the append so re-running `detect-crash.ts` doesn't duplicate it.
  // Fall back to a timestamp match if Report Id is absent.
  const existingContent = readFileSync(attemptsPath, "utf8");
  const idMatch = bugcheck.reportId
    ? existingContent.includes(`Report Id: \`${bugcheck.reportId}\``)
    : existingContent.includes(`(auto-detected) — ${bugcheck.timeCreated}`);
  if (idMatch) return "already-present";
  const date = bugcheck.timeCreated.slice(0, 10); // YYYY-MM-DD
  const time = bugcheck.timeCreated.slice(11, 16); // HH:MM
  const stub = [
    "",
    `## ${date} ${time} — BSOD during ${state.currentFile ?? "<unknown file>"} (auto-detected)`,
    "",
    `**This entry was auto-generated by scripts/detect-crash.ts. Fill in root cause/fix below.**`,
    "",
    "### Context",
    `- Run started at ${state.runStartedAt}.`,
    `- Active test file when crash occurred: \`${state.currentFile ?? "<unknown>"}\`.`,
    ...(state.currentFileStartedAt
      ? [`- That file started at ${state.currentFileStartedAt}.`]
      : []),
    `- Files that had already completed cleanly:`,
    ...(state.completedFiles.length === 0
      ? ["  (none — crashed in the first file of the suite)"]
      : state.completedFiles.map(f => `  - \`${f.file}\` (exit=${f.exitCode})`)),
    "",
    "### Bugcheck",
    `- Code: \`${bugcheck.bugcheckCode ?? "?"}\` — ${bugcheckName(bugcheck.bugcheckCode)}`,
    ...(bugcheck.bugcheckArgs.length > 0
      ? [`- Args: \`${bugcheck.bugcheckArgs.join("`, `")}\``]
      : []),
    ...(bugcheck.minidumpPath
      ? [`- Minidump: \`${bugcheck.minidumpPath}\``]
      : []),
    ...(bugcheck.reportId ? [`- Report Id: \`${bugcheck.reportId}\``] : []),
    "",
    "### Analysis",
    "<!-- Run `windbg -z <dump>`, then `!analyze -v`. Paste key output here. -->",
    "",
    "### Root cause",
    "<!-- Fill in after analysis. -->",
    "",
    "### Fix",
    "<!-- Fill in after the fix is in. -->",
    "",
    "---",
    "",
  ].join("\n");
  // Append to the existing content we already have in memory. Keep
  // this simple — ATTEMPTS.md is append-only by convention and never
  // more than a few hundred KB.
  writeFileSync(attemptsPath, existingContent + stub);
  return "appended";
}

// ── CLI entry point ────────────────────────────────────────────────

// Detect "was I invoked directly?" in a way that works under Bun's
// ESM loader. `import.meta.main` is Bun-specific and true iff this
// module is the entry point.
declare const Bun: unknown;
const isMain =
  typeof (import.meta as { main?: boolean }).main === "boolean"
    ? (import.meta as { main?: boolean }).main === true
    : false;

if (isMain) {
  const report = detectPreviousCrash();
  if (report === null) {
    const state = readBreadcrumb();
    if (state === null) {
      console.log("No previous-run breadcrumb found — nothing to check.");
    } else {
      console.log(
        "Previous run was interrupted, but no BugCheck event was logged " +
        `since ${state.runStartedAt}.\n` +
        `Active file at interruption: ${state.currentFile ?? "<between files>"}.\n` +
        `The runner probably died some other way (Ctrl+C, task-kill, bun crash).`,
      );
    }
    process.exit(0);
  }
  printCrashReport(report);
  // Append an ATTEMPTS.md stub when invoked standalone, so running
  // `bun run scripts/detect-crash.ts` after a reboot is enough to get
  // the crash into the institutional log (matches the behaviour of
  // scripts/run-tests.ts auto-appending on its startup). Idempotent:
  // if a stub for this Report Id already exists, no duplicate is
  // written.
  try {
    const status = appendAttemptsStub(report);
    if (status === "appended") {
      console.log("ATTEMPTS.md stub appended.");
    } else if (status === "already-present") {
      console.log("ATTEMPTS.md stub for this crash is already present.");
    } else if (status === "no-file") {
      console.log("(no ATTEMPTS.md at repo root — stub skipped)");
    }
  } catch (e) {
    console.warn(`(failed to append ATTEMPTS.md stub: ${(e as Error).message})`);
  }
  const asJson = process.argv.includes("--json");
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  }
  // Non-zero exit so CI / wrappers can notice.
  process.exit(1);
}
