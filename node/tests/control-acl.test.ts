/**
 * The control device lets only Administrators and SYSTEM create or destroy
 * ports; everyone may list ports and read the version.
 *
 * Regression test for ISSUES.md "Control device allows all users to
 * create/destroy ports": the control device's ACL granted everyone
 * read-write. It is now SYSTEM + Administrators all access, everyone read.
 *
 * A non-admin caller is simulated in-process (./non-admin.ts). The suite
 * itself runs elevated (CI installs the driver in the same job); the first
 * test checks that, since every other file depends on it.
 */

import { describe, it, expect, beforeAll } from "bun:test";
import { createRequire } from "node:module";
import path from "node:path";
import {
  CloseHandle, DeviceIoControl, GetLastError, isValidHandle, openDevice,
  makeNonAdminToken, asNonAdmin, GENERIC_READ, GENERIC_WRITE, ERROR_ACCESS_DENIED,
} from "./non-admin.ts";

const addonPath = path.resolve(import.meta.dir, "../addon/ghostcom.node");
let addonAvailable = false;
try {
  createRequire(import.meta.url)(addonPath);
  addonAvailable = true;
} catch { /* addon not built */ }

const SKIP_MSG = "SKIP: addon not built — run `bun run build:addon` first";

// ioctls.h
const IOCTL_GCOM_CREATE_PORT = 0x8001A000; // FILE_WRITE_ACCESS
const IOCTL_GCOM_LIST_PORTS = 0x80016008;  // FILE_READ_ACCESS

/** Open \\.\GCOMControl synchronously; returns the handle or the error. */
function openControl(access: number): { h: unknown; err: number } {
  return openDevice("\\\\.\\GCOMControl", access);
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
