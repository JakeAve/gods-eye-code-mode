import { z } from "zod";
import type { Feature, Source } from "./types.ts";

const lon = z.number().min(-180).max(180);
const lat = z.number().min(-90).max(90);
const args = z.strictObject({
  bbox: z.tuple([lon, lat, lon, lat]),
  days: z.number().int().min(1).max(365).default(30),
  limit: z.number().int().min(1).max(500).default(100),
});

export const eonet: Source = {
  id: "eonet",
  description: "NASA EONET open natural events (wildfires, storms, volcanoes, ...) in a bbox.",
  attribution: "Natural event data courtesy of NASA EONET (public domain).",
  // EONET publishes no limit; 1 per second is a polite self-imposed ceiling.
  rateLimit: { requests: 1, perMs: 1000 },
  ops: {
    events: {
      description: "Open EONET natural events inside bbox [w,s,e,n] from the last `days` days.",
      signature:
        "eonet.events(args: { bbox: [number, number, number, number]; days?: number; limit?: number }): Promise<BridgeResult> // features; properties: { title, time (ISO UTC), category, magnitudeValue?, magnitudeUnit? }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        const [w, s, e, n] = a.bbox;
        const url = new URL("https://eonet.gsfc.nasa.gov/api/v3/events/geojson");
        const p = url.searchParams;
        p.set("status", "open");
        p.set("bbox", [w, n, e, s].join(",")); // minLon,maxLat,maxLon,minLat
        p.set("days", String(a.days));
        p.set("limit", String(a.limit));
        const res = await ctx.fetch(url);
        if (!res.ok) throw new Error(`eonet: HTTP ${res.status}`);
        // Served as application/rss+xml but the body is JSON.
        const body = (await res.json()) as { features?: Feature[] };
        return (body.features ?? []).map((f) => {
          const p = f.properties ?? {};
          const cats = p.categories as { title?: string }[] | undefined;
          const t = typeof p.date === "string" ? new Date(p.date) : undefined;
          return {
            type: "Feature",
            geometry: f.geometry,
            properties: {
              title: typeof p.title === "string" ? p.title : "Natural event",
              time: t && !Number.isNaN(t.getTime()) ? t.toISOString() : null,
              category: cats?.[0]?.title,
              magnitudeValue: p.magnitudeValue ?? undefined,
              magnitudeUnit: p.magnitudeUnit ?? undefined,
            },
          };
        });
      },
    },
  },
};
