/**
 * Shared helpers for the ACL tests: raw CreateFileW, and a simulated
 * non-admin caller.
 *
 * The non-admin caller is a restricted copy of this process's token with
 * Administrators and SYSTEM set deny-only (Everyone and Users stay),
 * impersonated on this thread around each call. The suite itself runs
 * elevated (CI installs the driver in the same job).
 */

import { dlopen, FFIType } from "bun:ffi";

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

export const { CloseHandle, DeviceIoControl, GetLastError } = k32.symbols;
const { CreateFileW, GetCurrentProcess, LocalFree } = k32.symbols;
const {
  OpenProcessToken, CreateRestrictedToken, ConvertStringSidToSidW,
  ImpersonateLoggedOnUser, RevertToSelf,
} = adv.symbols;

export const GENERIC_READ = 0x80000000;
export const GENERIC_WRITE = 0x40000000;
export const ERROR_ACCESS_DENIED = 5;

function enc16(s: string): Buffer {
  const b = Buffer.alloc((s.length + 1) * 2);
  for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), i * 2);
  return b;
}

const INVALID_HANDLE = 0xFFFFFFFFFFFFFFFFn;
export function isValidHandle(h: unknown): boolean {
  const v = BigInt((h as any).valueOf?.() ?? h);
  return v !== 0n && v !== INVALID_HANDLE;
}

/**
 * Open a device path synchronously, sharing read and write; returns the
 * handle or the Win32 error.
 */
export function openDevice(path: string, access: number): { h: unknown; err: number } {
  const h = CreateFileW(enc16(path), access, 3, null, 3 /* OPEN_EXISTING */, 0, null);
  return { h, err: isValidHandle(h) ? 0 : GetLastError() };
}

/** A copy of this process's token with Administrators and SYSTEM deny-only. */
export function makeNonAdminToken(): unknown {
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

/** Run `f` on this thread impersonating `token`. */
export function asNonAdmin<T>(token: unknown, f: () => T): T {
  if (!ImpersonateLoggedOnUser(token)) throw new Error(`ImpersonateLoggedOnUser failed: ${GetLastError()}`);
  try { return f(); } finally { RevertToSelf(); }
}
