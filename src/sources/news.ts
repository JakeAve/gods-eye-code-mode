import { z } from "zod";
import type { Feature, Source } from "./types.ts";

const args = z.strictObject({
  query: z.string().min(1).max(200),
  days: z.number().int().min(1).max(30).default(1),
  limit: z.number().int().min(1).max(100).default(20),
});

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"' };

// One pass, so "&amp;#39;" decodes once to "&#39;", not twice to "'".
const decode = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|#(\d+)|#x([0-9a-f]+));/gi, (m, e: string, d?: string, h?: string) =>
    d !== undefined
      ? safeCode(Number(d), m)
      : h !== undefined
        ? safeCode(parseInt(h, 16), m)
        : (ENTITIES[e.toLowerCase()] ?? m),
  );

const safeCode = (n: number, fallback: string) =>
  n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : fallback;

// Unwrap CDATA first (its content is literal), else decode entities.
function text(block: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(block);
  if (!m) return undefined;
  const raw = m[1]!.trim();
  const cd = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(raw);
  return (cd ? cd[1]! : decode(raw)).trim();
}

export const news: Source = {
  id: "news",
  description: "Recent news headlines for a search query, from the Google News RSS feed.",
  attribution: "Google News; each item links to its publisher (personal, non-commercial use)",
  rateLimit: { requests: 1, perMs: 1000 },
  ops: {
    search: {
      description: "Recent news items matching query within the last `days` days.",
      signature:
        "news.search(args: { query: string /* 1..200, must not start with `word:` */; days?: number /* 1..30, default 1 */; limit?: number /* 1..100, default 20 */ }): Promise<BridgeResult> // Features with geometry null; properties: { title, time (ISO UTC), url, publisher }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        const url = new URL("https://news.google.com/rss/search");
        const p = url.searchParams;
        p.set("q", `${a.query} when:${a.days}d`);
        p.set("hl", "en-US");
        p.set("gl", "US");
        p.set("ceid", "US:en");
        const res = await ctx.fetch(url);
        if (!res.ok) throw new Error(`news: HTTP ${res.status}`);
        const xml = await res.text();
        const out: Feature[] = [];
        // ponytail: regex RSS parse; a real XML parser is the upgrade path if the feed shape grows.
        for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
          if (out.length >= a.limit) break;
          const block = m[1]!;
          const title = text(block, "title");
          const pub = text(block, "pubDate");
          if (!title || !pub) continue;
          const ms = new Date(pub).getTime();
          if (Number.isNaN(ms)) continue;
          out.push({
            type: "Feature",
            geometry: null,
            properties: {
              title,
              time: new Date(ms).toISOString(),
              url: text(block, "link"),
              publisher: text(block, "source"),
            },
          });
        }
        return out;
      },
    },
  },
};
