/**
 * The control device lets only Administrators and SYSTEM create or destroy
 * ports; everyone may list ports and read the version.
 *
 * Regression test for ISSUES.md "Control device allows all users to
 * create/destroy ports": the control device's ACL granted everyone
 * read-write. It is now SYSTEM + Administrators all access, everyone read.
 *
 * A non-admin caller is simulated in-process: a restricted copy of this
 * process's token with Administrators and SYSTEM set deny-only (Everyone
 * stays), impersonated on this thread around each CreateFile. The suite
 * itself runs elevated (CI installs the driver in the same job); the first
 * test checks that, since every other file depends on it.
 */

import { describe, it, expect, beforeAll } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import { createRequire } from "node:module";
import path from "node:path";

const addonPath = path.resolve(import.meta.dir, "../addon/ghostcom.node");
let addonAvailable = false;
try {
  createRequire(import.meta.url)(addonPath);
  addonAvailable = true;
} catch { /* addon not built */ }

const SKIP_MSG = "SKIP: addon not built — run `bun run build:addon` first";

const k32 = dlopen("kernel32.dll", {
  CreateFileW:       { args: ["ptr","u32","u32","ptr","u32","u32","ptr"], returns: FFIType.pointer },
  CloseHandle:       { args: ["ptr"], returns: FFIType.bool },
  DeviceIoControl:   { args: ["ptr","u32","ptr","u32","ptr","u32","ptr","ptr"], returns: FFIType.bool },
  GetLastError:      { args: [], returns: FFIType.u32 },
  GetCurrentProcess: { args: [], returns: FFIType.i64 },
  LocalFree:         { args: ["ptr"], returns: FFIType.ptr },
});
const adv = dlopen("advapi32.dll", {
  OpenProcessToken:        { args: ["i64","u32","ptr"], returns: FFIType.bool },
  CreateRestrictedToken:   { args: ["ptr","u32","u32","ptr","u32","ptr","u32","ptr","ptr"], returns: FFIType.bool },
  ConvertStringSidToSidW:  { args: ["ptr","ptr"], returns: FFIType.bool },
  ImpersonateLoggedOnUser: { args: ["ptr"], returns: FFIType.bool },
  RevertToSelf:            { args: [], returns: FFIType.bool },
});
const { CreateFileW, CloseHandle, DeviceIoControl, GetLastError, GetCurrentProcess, LocalFree } = k32.symbols;
const {
  OpenProcessToken, CreateRestrictedToken, ConvertStringSidToSidW,
  ImpersonateLoggedOnUser, RevertToSelf,
} = adv.symbols;

function enc16(s: string): Buffer {
  const b = Buffer.alloc((s.length + 1) * 2);
  for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), i * 2);
  return b;
}
const INVALID_HANDLE = 0xFFFFFFFFFFFFFFFFn;
function isValidHandle(h: unknown): boolean {
  const v = BigInt((h as any).valueOf?.() ?? h);
  return v !== 0n && v !== INVALID_HANDLE;
}

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const ERROR_ACCESS_DENIED = 5;
// ioctls.h
const IOCTL_GCOM_CREATE_PORT = 0x8001A000; // FILE_WRITE_ACCESS
const IOCTL_GCOM_LIST_PORTS = 0x80016008;  // FILE_READ_ACCESS

/** Open \\.\GCOMControl synchronously; returns the handle or the error. */
function openControl(access: number): { h: unknown; err: number } {
  const h = CreateFileW(enc16("\\\\.\\GCOMControl"), access, 3, null, 3, 0, null);
  return { h, err: isValidHandle(h) ? 0 : GetLastError() };
}

/** A copy of this process's token with Administrators and SYSTEM deny-only. */
function makeNonAdminToken(): unknown {
  const tokOut = Buffer.alloc(8);
  // TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_IMPERSONATE | TOKEN_QUERY
  if (!OpenProcessToken(GetCurrentProcess(), 0x000F, tokOut)) {
    throw new Error(`OpenProcessToken failed: ${GetLastError()}`);
  }
  const sids: number[] = [];
  for (const s of ["S-1-5-32-544", "S-1-5-18"]) {
    const out = Buffer.alloc(8);
    if (!ConvertStringSidToSidW(enc16(s), out)) throw new Error(`ConvertStringSidToSid(${s}) failed`);
    sids.push(Number(out.readBigUInt64LE(0)));
  }
  const disable = Buffer.alloc(16 * sids.length); // SID_AND_ATTRIBUTES[]
  sids.forEach((p, i) => disable.writeBigUInt64LE(BigInt(p), i * 16));
  const newOut = Buffer.alloc(8);
  const ok = CreateRestrictedToken(
    Number(tokOut.readBigUInt64LE(0)), 0x1 /* DISABLE_MAX_PRIVILEGE */,
    sids.length, disable, 0, null, 0, null, newOut,
  );
  const err = GetLastError();
  sids.forEach(p => LocalFree(p));
  CloseHandle(Number(tokOut.readBigUInt64LE(0)));
  if (!ok) throw new Error(`CreateRestrictedToken failed: ${err}`);
  return Number(newOut.readBigUInt64LE(0));
}

function asNonAdmin<T>(token: unknown, f: () => T): T {
  if (!ImpersonateLoggedOnUser(token)) throw new Error(`ImpersonateLoggedOnUser failed: ${GetLastError()}`);
  try { return f(); } finally { RevertToSelf(); }
}

describe("GhostCOM — control device ACL", () => {
  let token: unknown = null;

  beforeAll(() => {
    if (!addonAvailable) return;
    token = makeNonAdminToken();
  });

  it("the suite runs elevated: the control device opens read-write", () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    const { h, err } = openControl(GENERIC_READ | GENERIC_WRITE);
    expect(err).toBe(0);
    CloseHandle(h);
  });

  it("a non-admin cannot open the control device for writing", () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    const { h, err } = asNonAdmin(token, () => openControl(GENERIC_READ | GENERIC_WRITE));
    if (isValidHandle(h)) CloseHandle(h);
    expect(err).toBe(ERROR_ACCESS_DENIED);
  });

  it("a non-admin can list ports but not create one", () => {
    if (!addonAvailable) { console.log(SKIP_MSG); return; }
    const { h, err } = asNonAdmin(token, () => openControl(GENERIC_READ));
    expect(err).toBe(0);
    try {
      const n = Buffer.alloc(4);
      const list = Buffer.alloc(4 + 64 * 16);
      expect(DeviceIoControl(h, IOCTL_GCOM_LIST_PORTS, null, 0, list, list.length, n, null)).toBe(true);

      const req = Buffer.alloc(8);   // GCOM_CREATE_PORT_REQUEST, auto-assign
      const resp = Buffer.alloc(8);
      const created = DeviceIoControl(h, IOCTL_GCOM_CREATE_PORT, req, 8, resp, 8, n, null);
      const createErr = GetLastError();
      if (created) {
        // Should be impossible; don't leak the port if it happens.
        createRequire(import.meta.url)(addonPath).destroyPort(resp.readUInt32LE(4));
      }
      expect(created).toBe(false);
      expect(createErr).toBe(ERROR_ACCESS_DENIED);
    } finally {
      CloseHandle(h);
    }
  });
});
