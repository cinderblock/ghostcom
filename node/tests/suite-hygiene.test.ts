/**
 * suite-hygiene.test.ts — assert that no other test file leaked ports.
 *
 * The test runner (`scripts/run-tests.ts`) snapshots listPorts()
 * before and after each test file it runs, and writes any new port
 * pairs to `allure-results/.hygiene-leaks.json`. This file reads that
 * report and fails if it's non-empty.
 *
 * "Leak" here means: after a test file finished, a GhostCOM port pair
 * existed in the driver that wasn't there when the file started. That's
 * a bug in the test — tests must `destroy()` everything they
 * `createPort()`.
 *
 * Runs as the final step in `bun run test`, AFTER the defensive
 * runCleanup() wipes true zombies. So anything that appears in
 * .hygiene-leaks.json here is a genuine bug, not a false positive
 * from a process that exited with a handle still open.
 *
 * When run standalone (`bun test tests/suite-hygiene.test.ts`) with
 * no runner-generated report file present, this test is a no-op so it
 * doesn't error out on developers using `bun test` directly.
 */

import { describe, it, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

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

/*
 * Prefer the path the runner tells us; fall back to computing it.
 *
 * The fallback needs TWO levels of "..": this file lives at
 * node/tests/, so one level reaches node/, not the repo root. It used
 * to be one, correctly, back when the tests lived at tests/ — the
 * monorepo restructure moved them under node/ and this was missed.
 *
 * The failure was silent and total: the computed path pointed at a
 * file that never exists, so every suite run took the "standalone
 * invocation" branch below and reported green without checking
 * anything. This hygiene test has not actually run since the
 * restructure. Hence the env var — the runner knows the real path, so
 * it should not be re-derived here at all.
 */
const REPORT_FILE =
  process.env.GCOM_HYGIENE_FILE ??
  path.resolve(import.meta.dir, "..", "..", "allure-results", ".hygiene-leaks.json");

/* Set by scripts/run-tests.ts. When present, the runner has guaranteed
 * the file exists, so a missing file is a genuine failure rather than a
 * standalone-invocation skip. */
const UNDER_RUNNER = process.env.GCOM_HYGIENE_FILE !== undefined;

describe("suite hygiene", () => {
  it("no test file leaked a port pair", () => {
    if (!existsSync(REPORT_FILE)) {
      if (UNDER_RUNNER) {
        // The runner said where the file is and writes it before the
        // first test file runs. Missing means the harness is broken —
        // exactly the condition that let this check silently no-op for
        // the whole post-restructure period. Never skip it again.
        throw new Error(
          `hygiene report missing at ${REPORT_FILE} even though the runner ` +
            `set GCOM_HYGIENE_FILE — the leak-tracking harness is broken`,
        );
      }
      // Standalone invocation — runner hasn't populated the file.
      // Skip rather than fail, so `bun test path/to/this-file` stays
      // green during local iteration.
      console.log(
        `(no ${path.basename(REPORT_FILE)} found — run via ` +
          `\`bun run test\` to populate leak data)`,
      );
      return;
    }

    const raw = readFileSync(REPORT_FILE, "utf8");
    const report: LeakEntry[] = JSON.parse(raw);

    if (report.length === 0) {
      // Happy path — no file leaked anything.
      expect(report).toHaveLength(0);
      return;
    }

    // Build a readable failure message listing every culprit.
    const lines = report.map((entry) => {
      const portList = entry.leaks
        .map((p) => {
          const flags: string[] = [];
          if (p.comSideOpen) flags.push("com=open");
          if (p.companionSideOpen) flags.push("companion=open");
          const flagStr = flags.length > 0 ? ` [${flags.join(",")}]` : "";
          return `COM${p.portNumber}${flagStr}`;
        })
        .join(", ");
      return `  ${entry.file}: ${portList}`;
    });

    const message =
      `Test files leaked port pairs — they must destroy() what they createPort():\n` +
      lines.join("\n");

    // Fail with an informative message rather than a bare assertion.
    expect(report, message).toHaveLength(0);
  });
});
