import { z } from "zod";
import type { Feature, Source } from "./types.ts";

const args = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  radiusKm: z.number().positive().max(20_001),
  country: z.string().min(1).max(100).optional(),
});

// The raw global list is the same for every place, so keep it between calls.
let memo: { at: number; features: Feature[] } | undefined;

const rad = (d: number) => (d * Math.PI) / 180;
function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const h =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

// GDACS dates carry no zone; they are UTC.
function utc(s: unknown): string | null {
  if (typeof s !== "string" || !s) return null;
  const d = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : `${s}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export const gdacs: Source = {
  id: "gdacs",
  description: "GDACS global disaster alerts (earthquake, cyclone, flood, volcano, drought, fire).",
  attribution: "Disaster alerts from GDACS (Global Disaster Alert and Coordination System).",
  // GDACS publishes no limit; 1 per second is a polite self-imposed ceiling.
  rateLimit: { requests: 1, perMs: 1000 },
  ops: {
    events: {
      description:
        "Current GDACS disaster events whose centroid is within radiusKm of a point, or whose country name contains `country`.",
      signature:
        "gdacs.events(args: { lat: number; lon: number; radiusKm: number; country?: string }): Promise<BridgeResult> // Point features; properties: { title, time (ISO UTC), url, kind (EQ|TC|FL|VO|DR|WF), level, to (ISO UTC), summary, country }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        if (!memo || Date.now() - memo.at >= ctx.config.gdacs.listTtlMs) {
          const url = new URL("https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH");
          url.searchParams.set("eventlist", "EQ;TC;FL;VO;DR;WF");
          const res = await ctx.fetch(url);
          if (!res.ok) throw new Error(`gdacs: HTTP ${res.status}`);
          const body = (await res.json()) as { features?: Feature[] };
          memo = { at: Date.now(), features: body.features ?? [] };
        }
        const want = a.country?.toLowerCase();
        const out: Feature[] = [];
        for (const f of memo.features) {
          const p = f.properties ?? {};
          const c = (f.geometry as { coordinates?: number[] } | null)?.coordinates;
          const near =
            Array.isArray(c) &&
            typeof c[0] === "number" &&
            typeof c[1] === "number" &&
            haversineKm(a.lat, a.lon, c[1], c[0]) <= a.radiusKm;
          const inCountry =
            want !== undefined &&
            typeof p.country === "string" &&
            p.country.toLowerCase().includes(want);
          if (!near && !inCountry) continue;
          const link = p.url as { report?: string } | undefined;
          out.push({
            type: "Feature",
            geometry: f.geometry,
            properties: {
              title:
                [p.name, p.description, p.eventtype].find(
                  (x): x is string => typeof x === "string" && x !== "",
                ) ?? "GDACS event",
              time: utc(p.fromdate),
              url: link?.report,
              kind: p.eventtype,
              level: p.alertlevel,
              to: utc(p.todate),
              summary: p.description,
              country: p.country,
            },
          });
        }
        return out;
      },
    },
  },
};
