import type { OpContext } from "./types.ts";

const MAGIC: [number[], "image/jpeg" | "image/png" | "image/gif"][] = [
  [[0xff, 0xd8, 0xff], "image/jpeg"],
  [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "image/png"],
  [[0x47, 0x49, 0x46, 0x38, 0x37, 0x61], "image/gif"], // GIF87a
  [[0x47, 0x49, 0x46, 0x38, 0x39, 0x61], "image/gif"], // GIF89a
];

/** `s` cut to at most `n` chars, ending in an ellipsis when cut. */
export const clipText = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** MIME from the bytes' magic number; never trust the Content-Type header. */
export function sniffImage(
  bytes: Uint8Array,
): "image/jpeg" | "image/png" | "image/gif" | undefined {
  return MAGIC.find(([m]) => m.every((b, i) => bytes[i] === b))?.[1];
}

/** Fetches one image through the bridge; `url` is the final one. Throws a short reason: `HTTP 404`, `not an image`, `over N bytes`. */
export async function fetchImage(
  ctx: OpContext,
  url: URL,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; mimeType: string; lastModified?: Date; url?: string }> {
  const res = await ctx.fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new Error(`over ${maxBytes} bytes`);
  const mimeType = sniffImage(bytes);
  if (!mimeType) throw new Error("not an image");
  const lm = res.headers.get("last-modified");
  const lastModified = lm ? new Date(lm) : undefined;
  return {
    bytes,
    mimeType,
    ...(lastModified && !Number.isNaN(lastModified.getTime()) ? { lastModified } : {}),
    ...(res.url ? { url: res.url } : {}), // final URL after redirects, when the fetch reports it
  };
}
