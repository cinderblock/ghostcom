/**
 * Safe process spawning for this repo.
 *
 * ## Why this exists
 *
 * This repository lives at a path containing a space —
 * `C:\Users\camer\git\Personal Projects\node-null` — and that has
 * silently broken tooling four separate times.
 *
 * `spawnSync(cmd, args, { shell: true })` does NOT pass `args` to the
 * child as a vector. It joins them into one string and hands it to
 * `cmd.exe`, which re-parses it. Any argument containing a space is
 * split. So `--out=C:\Users\camer\git\Personal Projects\x` arrives as
 * two arguments and the tool sees `C:\Users\camer\git\Personal`.
 *
 * Every failure was silent. The worst: `allure generate -o <path>
 * --clean` received the truncated path, created
 * `C:\Users\camer\git\Personal` next to the repo, and `--clean` wipes
 * its output directory before writing. That ran on every test suite
 * invocation from 2026-04-16 to 2026-08-02 without anyone noticing,
 * because CI checks out to a space-free path and can never reproduce
 * it.
 *
 * ## The rule
 *
 * Do not call `spawnSync` with `shell: true` directly. Use `run()` or
 * `runShell()` here. `scripts/check-spawn-safety.ts` enforces this and
 * runs as part of `bun run check`.
 */

import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Quote a single argument for `cmd.exe`.
 *
 * Only wraps when needed, so command lines stay readable in logs. A
 * literal `"` cannot appear in a Windows filename, so we do not try to
 * escape one — if a caller passes a quote it is a bug we want to see
 * rather than silently mangle.
 */
export function quoteArg(arg: string): string {
  if (arg === "") return '""';
  if (!/[\s&|<>^()]/.test(arg)) return arg;
  if (arg.includes('"')) {
    throw new Error(
      `Refusing to shell-quote an argument containing a double quote: ${arg}`,
    );
  }
  return `"${arg}"`;
}

/**
 * Resolve a bare command name to a concrete executable path.
 *
 * This is what lets us avoid `shell: true` altogether. Without a shell,
 * Windows will not apply PATHEXT, so `spawnSync("bun", ...)` fails to
 * find `bun.exe` and `spawnSync("allure", ...)` fails to find the
 * `allure.cmd` shim that npm/bun drop in `node_modules/.bin`.
 *
 * Returns null when nothing matches, so callers can fall back.
 */
export function resolveExe(cmd: string, cwd?: string): string | null {
  // Already a path — trust it.
  if (cmd.includes("/") || cmd.includes("\\")) {
    return existsSync(cmd) ? cmd : null;
  }

  const isWin = process.platform === "win32";
  const exts = isWin
    ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];

  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  // Local bin first — a repo-local tool should win over a global one.
  const localBin = path.join(cwd ?? process.cwd(), "node_modules", ".bin");
  dirs.unshift(localBin);

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  // Bare name with no extension (POSIX, or an extensionless shim).
  for (const dir of dirs) {
    const candidate = path.join(dir, cmd);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Run a command, preferring `shell: false`.
 *
 * When the executable resolves, arguments are passed as a real vector —
 * no shell, no re-parsing, no quoting concerns, spaces are simply not
 * special. That is the only way to be structurally safe rather than
 * carefully-quoted.
 *
 * `.cmd`/`.bat` shims are the one exception: Windows cannot execute
 * them without a shell, so those go through `runShell()`, which quotes.
 */
export function run(
  cmd: string,
  args: string[],
  opts: SpawnSyncOptions = {},
): SpawnSyncReturns<Buffer> {
  const cwd = typeof opts.cwd === "string" ? opts.cwd : undefined;
  const exe = resolveExe(cmd, cwd);

  if (exe && !/\.(cmd|bat)$/i.test(exe)) {
    return spawnSync(exe, args, { ...opts, shell: false });
  }
  // Batch shim, or not found (let the shell produce the error message).
  return runShell(exe ?? cmd, args, opts);
}

/**
 * Run a command through `cmd.exe`, quoting every argument.
 *
 * Only for `.cmd`/`.bat` shims, which cannot be executed directly.
 * Prefer `run()`.
 */
export function runShell(
  cmd: string,
  args: string[],
  opts: SpawnSyncOptions = {},
): SpawnSyncReturns<Buffer> {
  return spawnSync(quoteArg(cmd), args.map(quoteArg), { ...opts, shell: true });
}

/**
 * Assert a path we are about to destroy sits inside an expected root.
 *
 * Quoting protects the *input* to a command. This protects the
 * *consequence*: `allure generate --clean` deletes its output directory
 * before writing, so a path that is wrong for ANY reason — a quoting
 * regression, a bad env var, a typo — destroys whatever is there.
 *
 * Throws rather than returning a boolean, because every caller's
 * correct response is to stop.
 */
export function assertInside(root: string, target: string, what: string): void {
  const r = path.resolve(root);
  const t = path.resolve(target);

  if (t === r) {
    throw new Error(
      `Refusing to use the repository root itself as ${what}: ${t}`,
    );
  }
  // Compare with a trailing separator so /foo/bar does not match /foo/barbaz.
  if (!t.startsWith(r.endsWith(path.sep) ? r : r + path.sep)) {
    throw new Error(
      `Refusing to touch ${what} outside the repository.\n` +
        `  repository: ${r}\n` +
        `  ${what}: ${t}\n` +
        `This is the guard for the 2026-04-16 bug where an unquoted path ` +
        `was split at a space and 'allure generate --clean' wiped a ` +
        `directory beside the repo. If you are seeing this, something ` +
        `derived a path wrongly — fix that, do not remove this check.`,
    );
  }
}
