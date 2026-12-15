import { clipText, fetchImage } from "./image.ts";
import type { Feature, OpContext } from "./types.ts";

export type Photo = {
  bytes: Uint8Array;
  mimeType: string;
  credit: string;
  licence?: string;
  pageUrl: string;
  capturedAt?: string;
};

const API = "https://commons.wikimedia.org/w/api.php";
// Commons serves thumbnails from thumb.wikimedia.org (seen live 2026-12-14), originals from upload.
const IMAGE_ORIGINS = new Set(["https://upload.wikimedia.org", "https://thumb.wikimedia.org"]);

const strip = (html: string): string => {
  let s = html;
  for (let prev = ""; prev !== s;) {
    prev = s;
    s = s.replace(/<[^>]*>/g, "");
  }
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
};

type Info = {
  thumburl?: string;
  url?: string;
  descriptionurl?: string;
  extmetadata?: Record<string, { value?: string }>;
};
type Page = { index?: number; title?: string; imageinfo?: Info[] };

async function toPhoto(ctx: OpContext, page: Page): Promise<Photo | undefined> {
  const info = page.imageinfo?.[0];
  const thumb = info?.thumburl ?? info?.url;
  if (!info || !thumb) return undefined;
  const u = URL.parse(thumb);
  if (!u || !IMAGE_ORIGINS.has(u.origin)) return undefined; // refused or invalid
  const img = await fetchImage(ctx, u, ctx.config.imagery.maxBytes);
  const m = info.extmetadata ?? {};
  const licence = m.LicenseShortName?.value ? strip(m.LicenseShortName.value) : undefined;
  const date = m.DateTimeOriginal?.value ? strip(m.DateTimeOriginal.value) : undefined;
  return {
    bytes: img.bytes,
    mimeType: img.mimeType,
    credit: (m.Artist?.value && strip(m.Artist.value)) || "unknown author",
    ...(licence ? { licence } : {}),
    pageUrl:
      info.descriptionurl ??
      `https://commons.wikimedia.org/wiki/${encodeURIComponent((page.title ?? "").replaceAll(" ", "_"))}`,
    ...(date ? { capturedAt: date } : {}),
  };
}

async function query(ctx: OpContext, extra: Record<string, string>): Promise<Page[]> {
  const url = new URL(API);
  const p = url.searchParams;
  p.set("action", "query");
  p.set("prop", "imageinfo");
  p.set("iiprop", "url|size|extmetadata");
  p.set("iiurlwidth", String(ctx.config.imagery.photoWidth));
  p.set("format", "json");
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  const res = await ctx.fetch(url);
  if (!res.ok) throw new Error(`commons: HTTP ${res.status}`);
  const body = (await res.json()) as { query?: { pages?: Record<string, Page> } };
  return Object.values(body.query?.pages ?? {}).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

/** One Commons file by name (e.g. a Wikidata P18 value). */
export async function commonsFile(ctx: OpContext, fileName: string): Promise<Photo> {
  const photo = await toPhoto(ctx, (await query(ctx, { titles: `File:${fileName}` }))[0] ?? {});
  if (!photo) throw new Error("commons: file not found or thumbnail host refused");
  return photo;
}

/** First usable file matching an exact phrase in the File namespace. */
export async function commonsSearch(ctx: OpContext, q: string): Promise<Photo | undefined> {
  const pages = await query(ctx, {
    generator: "search",
    gsrsearch: `"${q}"`,
    gsrnamespace: "6",
    gsrlimit: "5",
  });
  // Files naming the query (e.g. the registration) first; search order breaks ties.
  const named = (p: Page) => (p.title ?? "").toUpperCase().includes(q.toUpperCase());
  for (const page of [...pages.filter(named), ...pages.filter((p) => !named(p))]) {
    const photo = await toPhoto(ctx, page);
    if (photo) return photo;
  }
  return undefined;
}

/** Stores the image and builds the feature; the caption always states credit, licence and time. */
export function photoFeature(ctx: OpContext, photo: Photo, provider: string): Feature {
  const ref = ctx.putImage(photo.bytes, photo.mimeType);
  const n = ctx.config.cameras.captionFieldChars;
  // Attribution and time before the page URL: the bridge clips captions from the end.
  const caption = [
    `Photo: ${clipText(photo.credit, n)}`,
    photo.licence ? `licence ${clipText(photo.licence, n)}` : undefined,
    `via ${provider}`,
    photo.capturedAt ? `captured ${clipText(photo.capturedAt, n)}` : "capture time unknown",
    photo.pageUrl,
  ]
    .filter(Boolean)
    .join(". ");
  return {
    type: "Feature",
    geometry: null,
    properties: {
      ref,
      caption,
      provider,
      credit: photo.credit,
      ...(photo.licence ? { licence: photo.licence } : {}),
      pageUrl: photo.pageUrl,
      ...(photo.capturedAt ? { capturedAt: photo.capturedAt } : {}),
    },
  };
}
