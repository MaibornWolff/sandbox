export { createMemoryBackend } from "./memory-backend.js";

import {
  NativeClipboardError,
  type NativeClipboardFormat,
  type NativeClipboardItem,
  type NativeClipboardService,
} from "../types.js";

interface FakeClipboardItem {
  readonly format: NativeClipboardFormat;
  readonly data: Uint8Array;
}

/** Holds one snapshot that can offer several formats, like a host clipboard. */
export function createFakeNativeClipboardService(
  initial?: NativeClipboardItem,
): NativeClipboardService & {
  readonly publications: readonly NativeClipboardItem[];
  replace(...items: FakeClipboardItem[]): void;
} {
  let items = new Map<NativeClipboardFormat, Buffer>();
  let disposed = false;
  const publications: NativeClipboardItem[] = [];
  function replace(...next: FakeClipboardItem[]): void {
    items = new Map(next.map((item) => [item.format, Buffer.from(item.data)]));
  }
  function available(signal?: AbortSignal): void {
    if (disposed) throw new NativeClipboardError("disposed");
    if (signal?.aborted) throw new NativeClipboardError("cancelled");
  }
  if (initial) replace(initial);
  return {
    publications,
    replace,
    async discover(options) {
      available(options?.signal);
      return [...items.keys()];
    },
    async read(format: NativeClipboardFormat, options) {
      available(options?.signal);
      const data = items.get(format);
      if (!data) throw new NativeClipboardError("missing-format");
      return Buffer.from(data);
    },
    async publish(next, options) {
      available(options?.signal);
      const item = { format: next.format, data: Buffer.from(next.data) };
      replace(item);
      publications.push(item);
    },
    async [Symbol.asyncDispose]() {
      disposed = true;
      items.clear();
    },
  };
}
