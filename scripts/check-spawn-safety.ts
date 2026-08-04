#!/usr/bin/env bun
/**
 * Fail the build if a script can re-split a path at a space.
 *
 * ## The bug this exists to prevent
 *
 * spawnSync(cmd, args, { shell: true }) does not pass `args` to the
 * child as a vector. It joins them into one string for cmd.exe, which
 * re-parses it, so any argument containing a space becomes two
 * arguments. This repository lives at
 * C:\Users\camer\git\Personal Projects\node-null, so every interpolated
 * path is a live grenade.
 *
 * It bit four times. The expensive one: `allure generate -o <path>
 * --clean` received the truncated path, created
 * C:\Users\camer\git\Personal beside the repo, and --clean deletes its
 * output directory before writing. That ran on every test-suite
 * invocation from 2026-04-16 to 2026-08-02 and nobody noticed, because
 * every symptom was silent.
 *
 * ## Why a checker rather than care
 *
 * CI cannot catch this. GitHub runners check out to /home/runner/... or
 * D:\a\... - no spaces - so the bug is invisible everywhere except a
 * developer machine with a path like this one. A regression would sail
 * through review and CI exactly as the original did.
 *
 * ## The rule
 *
 * Outside scripts/lib/spawn.ts, no spawn may pass shell: true. Use
 * run() from scripts/lib/spawn.ts, which resolves the executable and
 * uses shell: false where it can, quoting only for .cmd/.bat shims.
 *
 * A deliberate exception must carry an inline
 *   // spawn-safety: ok - <reason>
 * on the offending line, so each one is a decision someone wrote down.
 *
 * Usage: bun run scripts/check-spawn-safety.ts
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

/** The helper is the one place allowed to touch the shell. */
const HELPER = path.join("scripts", "lib", "spawn.ts");
/** This file necessarily describes the pattern it bans. */
const SELF = path.join("scripts", "check-spawn-safety.ts");

const EXEMPT = new Set([HELPER, SELF]);

interface Finding {
  file: string;
  line: number;
  text: string;
  why: string;
}

/**
 * Is this line real code, rather than a comment or a printed message?
 *
 * Without this the checker trips over its own prose and over any
 * console.log that happens to quote a path - false positives that would
 * train people to ignore it.
 */
function isCode(line: string): boolean {
  const t = line.trim();
  if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return false;
  if (t.includes("console.log") || t.includes("console.error")) return false;
  if (t.includes("console.warn") || t.includes("console.info")) return false;
  return true;
}

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === "target") continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) sourceFiles(full, acc);
    else if (/\.(ts|mts|mjs)$/.test(entry)) acc.push(full);
  }
  return acc;
}

const findings: Finding[] = [];

for (const file of sourceFiles(path.join(ROOT, "scripts"))) {
  const rel = path.relative(ROOT, file);
  if (EXEMPT.has(rel)) continue;

  const lines = readFileSync(file, "utf8").split(/\r?\n/);

  lines.forEach((line, i) => {
    if (!isCode(line)) return;
    if (line.includes("spawn-safety: ok")) return;

    // 1. The real hazard: handing arguments to cmd.exe to re-parse.
    if (/shell\s*:\s*true/.test(line)) {
      findings.push({
        file: rel,
        line: i + 1,
        text: line.trim(),
        why: "shell: true - use run() from scripts/lib/spawn.ts",
      });
      return;
    }

    // 2. Hand-quoting an interpolated value for a shell. With rule 1
    //    enforced this is never needed, and it embeds literal quote
    //    characters into the value when the call is not actually
    //    shelled - which is its own silent corruption.
    if (/`[^`]*"\$\{[^}]+\}"[^`]*`/.test(line)) {
      findings.push({
        file: rel,
        line: i + 1,
        text: line.trim(),
        why: "hand-quoted interpolation - pass the value to run() unquoted",
      });
    }
  });
}

if (findings.length === 0) {
  console.log("spawn safety: ok - no shell:true, no hand-quoted shell arguments");
  process.exit(0);
}

console.error("spawn safety: FAILED\n");
for (const f of findings) {
  console.error(`  ${f.file}:${f.line}`);
  console.error(`    ${f.text}`);
  console.error(`    -> ${f.why}\n`);
}
console.error(
  "This repo's own path contains a space, so cmd.exe splits unquoted\n" +
    "arguments. Use run() from scripts/lib/spawn.ts. If a call genuinely\n" +
    "needs a shell, append  // spawn-safety: ok - <reason>  to that line.",
);
process.exit(1);
