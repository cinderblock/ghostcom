/**
 * Worker for com-semantics.test.ts: calls FlushFileBuffers, which blocks its
 * thread, on the handle value it is sent. Posts "calling", then the result.
 */
import { dlopen, FFIType, type Pointer } from "bun:ffi";

declare const self: Worker;

const { symbols } = dlopen("kernel32.dll", {
  FlushFileBuffers: { args: ["ptr"], returns: FFIType.bool },
});

self.onmessage = (e: MessageEvent<string>) => {
  postMessage("calling");
  postMessage(symbols.FlushFileBuffers(Number(e.data) as Pointer));
};
