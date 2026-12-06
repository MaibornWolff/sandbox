import type { NativeClipboardBackend } from "../types.js";

export function createMemoryBackend() {
  let text = "initial text";
  let html = "";
  let rtf: Uint8Array = Buffer.alloc(0);
  let image = "";
  let formats = ["UTF8_STRING"];
  const writes: string[] = [];
  const calls: string[] = [];
  const backend: NativeClipboardBackend = {
    async availableFormats() {
      calls.push("formats");
      return [...formats];
    },
    async getText() {
      calls.push("text");
      return text;
    },
    async setText(value) {
      calls.push("setText");
      writes.push(value);
      text = value;
      formats = ["UTF8_STRING"];
    },
    async getHtml() {
      calls.push("html");
      return html;
    },
    async setHtml(value) {
      calls.push("setHtml");
      writes.push(value);
      html = value;
      formats = ["text/html"];
    },
    async getBuffer(format) {
      calls.push(`buffer:${format}`);
      return [...rtf];
    },
    async setBuffer(format, value) {
      calls.push(`setBuffer:${format}`);
      rtf = Buffer.from(value);
      formats = [format];
    },
    async getImageBase64() {
      calls.push("image");
      return image;
    },
    async setImageBase64(value) {
      calls.push("setImage");
      writes.push(value);
      image = value;
      formats = ["image/png"];
    },
  };
  return {
    backend,
    writes,
    calls,
    offer(next: {
      formats: string[];
      text?: string;
      html?: string;
      rtf?: Uint8Array;
      image?: string;
    }) {
      formats = next.formats;
      text = next.text ?? "";
      html = next.html ?? "";
      rtf = next.rtf ?? Buffer.alloc(0);
      image = next.image ?? "";
    },
  };
}
