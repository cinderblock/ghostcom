#!/usr/bin/env bun
/**
 * Verify the Rust, Python and Go bindings expose the same API.
 *
 * Those three were deliberately built to mirror one another — same
 * operations, same vocabulary, same CLI — so that documentation and
 * muscle memory transfer. Nothing enforced that, so a method added to
 * one and forgotten in the others would drift silently until a user
 * hit it.
 *
 * **Node is deliberately excluded.** Its API predates the others and is
 * event-driven (`createPort()` returning an EventEmitter-backed
 * `VirtualPort`), which is idiomatic for the runtime and not a shape
 * the other three should be forced into. Pretending it conforms would
 * make this check lie.
 *
 * What this does NOT cover: semantics. Two bindings can expose
 * `set_drop_policy` and disagree about what 0 means. The protocol
 * structs are guarded separately by size assertions in each binding,
 * and the CLI check below catches surface-level behaviour drift.
 *
 * Usage:
 *   bun run scripts/check-api-parity.ts
 */

import { run } from "./lib/spawn.ts";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

/**
 * The shared API surface.
 *
 * Names differ per language because each follows its own convention —
 * that is expected, and is exactly why a plain string comparison would
 * not work.
 */
const API: ReadonlyArray<{ op: string; rust: string; python: string; go: string }> = [
  // Control device
  { op: "open control",        rust: "open",                python: "open",                go: "OpenControl" },
  { op: "driver available?",   rust: "is_driver_available", python: "is_driver_available", go: "IsDriverAvailable" },
  { op: "driver version",      rust: "version",             python: "version",             go: "Version" },
  { op: "check protocol",      rust: "check_protocol",      python: "check_protocol",      go: "CheckProtocol" },
  { op: "list ports",          rust: "list_ports",          python: "list_ports",          go: "ListPorts" },
  { op: "create port",         rust: "create_port",         python: "create_port",         go: "CreatePort" },
  { op: "create persistent",   rust: "create_persistent_port", python: "create_persistent_port", go: "CreatePersistentPort" },
  { op: "destroy port",        rust: "destroy_port",        python: "destroy_port",        go: "DestroyPort" },
  // Companion device
  { op: "open port",           rust: "open",                python: "open",                go: "OpenPort" },
  { op: "reader half",         rust: "reader",              python: "reader",              go: "Reader" },
  { op: "writer half",         rust: "writer",              python: "writer",              go: "Writer" },
  { op: "signal watcher",      rust: "watcher",             python: "watcher",             go: "Watcher" },
  { op: "read signals",        rust: "signals",             python: "signals",             go: "Signals" },
  { op: "set signals",         rust: "set_signals",         python: "set_signals",         go: "SetSignals" },
  { op: "inject errors",       rust: "inject_errors",       python: "inject_errors",       go: "InjectErrors" },
  { op: "inject raw errors",   rust: "inject_raw_errors",   python: "inject_raw_errors",   go: "InjectRawErrors" },
  { op: "set drop policy",     rust: "set_drop_policy",     python: "set_drop_policy",     go: "SetDropPolicy" },
  { op: "cancel io",           rust: "cancel_io",           python: "cancel_io",           go: "CancelIO" },
];

/** Subcommands every CLI must offer. */
const CLI_COMMANDS = ["status", "version", "list", "create", "destroy", "install-driver"];

/*
 * run() resolves the executable and spawns with shell:false where it
 * can, so callers no longer need to know which tools are .cmd shims,
 * and an argument containing a space cannot be re-split by cmd.exe —
 * which this repository's own path would otherwise trigger.
 */
function sh(cmd: string, args: string[], cwd: string) {
  return run(cmd, args, { cwd, encoding: "utf8" });
}

// ── per-language surface extraction ───────────────────────────

/**
 * Rust has no stable runtime introspection, so the public surface is
 * read from source. Approximate by design: it proves a name is exposed
 * somewhere public, not that it hangs off the right type.
 */
function rustSurface(): Set<string> {
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith(".rs")) {
        for (const m of readFileSync(full, "utf8").matchAll(/pub\s+fn\s+([a-z0-9_]+)/g)) {
          found.add(m[1]);
        }
      }
    }
  };
  walk(path.join(ROOT, "rust", "src"));
  return found;
}

/** Python introspects for real — dir() on the public classes. */
function pythonSurface(): Set<string> {
  const code =
    "import json,ghostcom;" +
    "print(json.dumps(sorted(set(" +
    "[m for c in (ghostcom.Control, ghostcom.Port, ghostcom.PortReader," +
    " ghostcom.PortWriter, ghostcom.SignalWatcher) for m in dir(c)]))))";
  const r = sh("python", ["-c", code], path.join(ROOT, "python"));
  if (r.status !== 0) {
    console.error("  python introspection failed:", r.stderr?.trim());
    return new Set();
  }
  try {
    return new Set(JSON.parse(r.stdout.trim()) as string[]);
  } catch {
    console.error("  python introspection returned junk:", r.stdout.slice(0, 200));
    return new Set();
  }
}

/** Go exposes its surface through `go doc`, which is exact. */
function goSurface(): Set<string> {
  const r = sh("go", ["doc", "-all", "."], path.join(ROOT, "go"));
  if (r.status !== 0) {
    console.error("  go doc failed:", r.stderr?.trim());
    return new Set();
  }
  const found = new Set<string>();
  for (const m of r.stdout.matchAll(/func\s+(?:\([^)]*\)\s*)?([A-Z][A-Za-z0-9]*)/g)) {
    found.add(m[1]);
  }
  return found;
}

// ── checks ────────────────────────────────────────────────────

const surfaces = {
  rust: rustSurface(),
  python: pythonSurface(),
  go: goSurface(),
};

console.log("Checking API parity across rust / python / go\n");

let failures = 0;
const missing: string[] = [];

for (const entry of API) {
  const gaps = (["rust", "python", "go"] as const).filter(
    (lang) => !surfaces[lang].has(entry[lang]),
  );
  const mark = gaps.length === 0 ? "ok  " : "MISS";
  if (gaps.length) {
    failures++;
    missing.push(
      `  ${entry.op}: missing in ${gaps
        .map((l) => `${l} (${entry[l]})`)
        .join(", ")}`,
    );
  }
  console.log(`  ${mark}  ${entry.op.padEnd(20)} ${entry.rust} / ${entry.python} / ${entry.go}`);
}

// ── CLI parity ────────────────────────────────────────────────

console.log("\nChecking CLI subcommand parity\n");

const CLIS: Array<[string, () => string]> = [
  [
    "rust",
    () =>
      sh(
        path.join(ROOT, "rust", "target", "release", "ghostcom.exe"),
        ["--help"],
        ROOT,
      ).stdout ?? "",
  ],
  ["python", () => sh("python", ["-m", "ghostcom", "--help"], path.join(ROOT, "python")).stdout ?? ""],
  ["go", () => sh("go", ["run", "./cmd/ghostcom", "help"], path.join(ROOT, "go")).stdout ?? ""],
];

for (const [lang, get] of CLIS) {
  const help = get();
  if (!help.trim()) {
    failures++;
    missing.push(`  ${lang} CLI: could not read --help — is it built?`);
    console.log(`  MISS  ${lang.padEnd(8)} could not read --help`);
    continue;
  }
  const absent = CLI_COMMANDS.filter((c) => !help.includes(c));
  if (absent.length) {
    failures++;
    missing.push(`  ${lang} CLI: missing subcommand(s) ${absent.join(", ")}`);
    console.log(`  MISS  ${lang.padEnd(8)} missing: ${absent.join(", ")}`);
  } else {
    console.log(`  ok    ${lang.padEnd(8)} all ${CLI_COMMANDS.length} subcommands present`);
  }
}

// ── report ────────────────────────────────────────────────────

if (failures) {
  console.error(`\n${failures} parity problem(s):\n${missing.join("\n")}`);
  console.error(
    "\nEither add the missing symbol, or — if the divergence is deliberate —\n" +
      "update the API table in scripts/check-api-parity.ts and say why.",
  );
  process.exit(1);
}

console.log("\nAll three bindings agree.");
