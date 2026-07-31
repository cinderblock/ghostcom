#!/usr/bin/env bun
/**
 * experiment-rename-helper.ts — minimal IOCTL shim for experiment-rename.ps1
 *
 * The rename experiment is driven by PowerShell (registry dumps, object-
 * namespace queries, user interaction). But port create/destroy/list go
 * through the same native addon the rest of the project uses, so this
 * tiny helper just dispatches a single command over JSON.
 *
 * Usage (invoked by experiment-rename.ps1):
 *   bun run scripts/experiment-rename-helper.ts available
 *   bun run scripts/experiment-rename-helper.ts create <comNumber>
 *   bun run scripts/experiment-rename-helper.ts destroy <companionIndex>
 *   bun run scripts/experiment-rename-helper.ts list
 *
 * All commands print exactly one line of JSON to stdout. Errors go to
 * stderr and exit 1.
 */
import {
  nativeCreatePort,
  nativeDestroyPort,
  nativeListPorts,
  nativeIsDriverAvailable,
  nativeGetDriverVersion,
} from "../node/ts/control.js";

const [cmd, argStr] = process.argv.slice(2);

function num(s: string | undefined): number {
  if (s === undefined) {
    console.error("missing numeric argument");
    process.exit(1);
  }
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0) {
    console.error(`invalid number: ${s}`);
    process.exit(1);
  }
  return n;
}

try {
  switch (cmd) {
    case "available":
      console.log(
        JSON.stringify({
          available: nativeIsDriverAvailable(),
          version: nativeIsDriverAvailable() ? nativeGetDriverVersion() : null,
        }),
      );
      break;

    case "create": {
      const result = nativeCreatePort(num(argStr));
      console.log(JSON.stringify(result));
      break;
    }

    case "destroy":
      nativeDestroyPort(num(argStr));
      console.log(JSON.stringify({ ok: true }));
      break;

    case "list":
      console.log(JSON.stringify(nativeListPorts()));
      break;

    default:
      console.error(`unknown command: ${cmd ?? "(none)"}`);
      console.error("expected one of: available | create <n> | destroy <n> | list");
      process.exit(1);
  }
} catch (err) {
  // Surface the error shape the PowerShell side can parse.
  const e = err as Error;
  console.error(JSON.stringify({ error: e.message, stack: e.stack }));
  process.exit(1);
}
