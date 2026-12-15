import { z } from "zod";
import { fetchImage } from "./image.ts";
import type { Source } from "./types.ts";

const THUMB_ORIGIN = "https://sentinel-cogs.s3.us-west-2.amazonaws.com";

const args = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((s) => new Date(`${s}T00:00:00Z`).toISOString().startsWith(s), "not a real date")
    .optional(),
  withinDays: z.number().int().positive().max(365).default(30),
  maxCloudPct: z.number().min(0).max(100).default(20),
});

type Item = {
  id?: string;
  properties?: { datetime?: string; "eo:cloud_cover"?: number };
  assets?: { thumbnail?: { href?: string } };
};

export const sentinel2: Source = {
  id: "sentinel2",
  description: "Sentinel-2 L2A low-cloud tile previews via Element 84 Earth Search (STAC).",
  attribution: "Contains modified Copernicus Sentinel data (Element 84 Earth Search)",
  rateLimit: { requests: 2, perMs: 1000 },
  ops: {
    preview: {
      description:
        "Newest low-cloud Sentinel-2 tile preview covering a point (whole ~110 km tile, ~320 m/px).",
      signature:
        "sentinel2.preview(args: { lat: number; lon: number; date?: 'YYYY-MM-DD'; withinDays?: number; maxCloudPct?: number }): Promise<BridgeResult> // One Point feature; properties: { ref, caption, date, sceneId, cloudPct, attribution }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        const end = new Date(`${a.date ?? new Date().toISOString().slice(0, 10)}T23:59:59Z`);
        const begin = new Date(end.getTime() - a.withinDays * 86_400_000);
        const body = {
          collections: ["sentinel-2-l2a"],
          intersects: { type: "Point", coordinates: [a.lon, a.lat] },
          datetime: `${begin.toISOString().slice(0, 10)}T00:00:00Z/${end.toISOString().slice(0, 19)}Z`,
          query: { "eo:cloud_cover": { lte: a.maxCloudPct } },
          sortby: [{ field: "properties.datetime", direction: "desc" }],
          limit: 5,
        };
        const res = await ctx.fetch(new URL("https://earth-search.aws.element84.com/v1/search"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(`sentinel2: HTTP ${res.status}`);
        const item = ((await res.json()) as { features?: Item[] }).features?.[0];
        if (!item) {
          throw new Error(
            `sentinel2: no scene at or under ${a.maxCloudPct}% cloud within ${a.withinDays} days; widen withinDays or maxCloudPct`,
          );
        }
        let href: URL;
        try {
          href = new URL(item.assets?.thumbnail?.href ?? "");
        } catch {
          throw new Error("sentinel2: scene has no thumbnail");
        }
        if (href.origin !== THUMB_ORIGIN || !href.pathname.startsWith("/")) {
          throw new Error("sentinel2: thumbnail host not allowed");
        }
        let img;
        try {
          img = await fetchImage(ctx, href, ctx.config.imagery.maxBytes);
        } catch (err) {
          throw new Error(`sentinel2: ${(err as Error).message}`);
        }
        const ref = ctx.putImage(img.bytes, img.mimeType);
        const date = (item.properties?.datetime ?? "").slice(0, 10);
        const cloudPct = item.properties?.["eo:cloud_cover"];
        const attribution = `Contains modified Copernicus Sentinel data ${date.slice(0, 4)} (Element 84 Earth Search)`;
        return [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [a.lon, a.lat] },
            properties: {
              ref,
              caption: `Sentinel-2 preview, ${date}, scene ${item.id}, cloud ${cloudPct}%: the whole ~110 km tile at ~320 m/px, not a crop of the point. Copernicus Sentinel data (Element 84 Earth Search)`,
              date,
              sceneId: item.id,
              cloudPct,
              attribution,
            },
          },
        ];
      },
    },
  },
};
