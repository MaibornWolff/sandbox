import type { NativeClipboardFormat } from "./types.js";

const TEXT: Readonly<Record<string, readonly string[]>> = {
  darwin: [
    "public.utf8-plain-text",
    "public.utf16-plain-text",
    "public.text",
    "NSStringPboardType",
  ],
  win32: ["CF_UNICODETEXT", "CF_TEXT", "UnicodeText", "Text", "13", "1"],
  linux: [
    "UTF8_STRING",
    "STRING",
    "TEXT",
    "text/plain",
    "text/plain;charset=utf-8",
    "text/plain;charset=UTF-8",
  ],
};

// Lists only names that the backend getHtml call reads. Other HTML names
// would be offered to the container but fail on paste.
const HTML: Readonly<Record<string, readonly string[]>> = {
  darwin: ["public.html"],
  win32: ["HTML Format"],
  linux: ["text/html"],
};

// RTF is read as raw bytes because it can contain 8-bit code page text.
const RTF: Readonly<Record<string, string>> = {
  darwin: "public.rtf",
  win32: "Rich Text Format",
  linux: "text/rtf",
};

const IMAGE: Readonly<Record<string, readonly string[]>> = {
  darwin: ["public.png", "public.tiff", "NSTIFFPboardType"],
  win32: ["PNG", "CF_DIB", "CF_DIBV5", "CF_BITMAP", "8", "17", "2"],
  linux: ["image/png", "image/bmp", "image/tiff", "image/jpeg"],
};

export function mapNativeFormats(
  platform: NodeJS.Platform,
  formats: readonly string[],
): NativeClipboardFormat[] {
  const result: NativeClipboardFormat[] = [];
  if (formats.some((format) => TEXT[platform]?.includes(format)))
    result.push("text/plain");
  if (formats.some((format) => HTML[platform]?.includes(format)))
    result.push("text/html");
  if (RTF[platform] && formats.includes(RTF[platform])) result.push("text/rtf");
  if (formats.some((format) => IMAGE[platform]?.includes(format)))
    result.push("image/png");
  return result;
}

export function nativeRtfFormat(platform: NodeJS.Platform): string | undefined {
  return RTF[platform];
}
