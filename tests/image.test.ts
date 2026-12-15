import { expect, test } from "vite-plus/test";
import { configSchema } from "../src/config.ts";
import { fetchImage, sniffImage } from "../src/sources/image.ts";
import type { OpContext } from "../src/sources/types.ts";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const GIF = new TextEncoder().encode("GIF89a..");

const ctx = (res: () => Response): OpContext => ({
  fetch: async () => res(),
  signal: new AbortController().signal,
  putImage: () => "",
  addSecret: () => {},
  config: configSchema.parse({}),
});
const url = new URL("https://img.test/a.jpg");

test("sniffImage reads JPEG, PNG and GIF magic, and rejects junk", () => {
  expect(sniffImage(JPEG)).toBe("image/jpeg");
  expect(sniffImage(PNG)).toBe("image/png");
  expect(sniffImage(new TextEncoder().encode("GIF87a"))).toBe("image/gif");
  expect(sniffImage(GIF)).toBe("image/gif");
  expect(sniffImage(new TextEncoder().encode("<html>"))).toBeUndefined();
  expect(sniffImage(new Uint8Array([0xff, 0xd8]))).toBeUndefined();
});

test("fetchImage returns bytes, sniffed MIME (not the header) and Last-Modified", async () => {
  const lm = "Mon, 14 Dec 2026 12:00:00 GMT";
  const r = await fetchImage(
    ctx(
      () => new Response(JPEG, { headers: { "content-type": "image/png", "last-modified": lm } }),
    ),
    url,
    100,
  );
  expect(r).toEqual({ bytes: JPEG, mimeType: "image/jpeg", lastModified: new Date(lm) });
  const bad = await fetchImage(
    ctx(() => new Response(PNG, { headers: { "last-modified": "x" } })),
    url,
    100,
  );
  expect(bad).not.toHaveProperty("lastModified");
});

test("fetchImage rejects non-2xx, non-image and oversize", async () => {
  await expect(
    fetchImage(
      ctx(() => new Response(JPEG, { status: 404 })),
      url,
      100,
    ),
  ).rejects.toThrow("HTTP 404");
  await expect(
    fetchImage(
      ctx(() => new Response("<html>")),
      url,
      100,
    ),
  ).rejects.toThrow("not an image");
  await expect(
    fetchImage(
      ctx(() => new Response(JPEG)),
      url,
      5,
    ),
  ).rejects.toThrow("over 5 bytes");
});
