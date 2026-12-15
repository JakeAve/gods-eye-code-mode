import { z } from "zod";
import type { Feature, Source } from "./types.ts";

const args = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  radiusKm: z.number().positive().max(20_001),
  sinceHours: z
    .number()
    .positive()
    .max(24 * 365)
    .default(24),
  minMagnitude: z.number().min(-2).max(10).optional(),
  limit: z.number().int().positive().max(1000).default(100),
});

export const usgs: Source = {
  id: "usgs",
  description: "USGS earthquake catalog (FDSN event service), queried by point and radius.",
  attribution: "Earthquake data courtesy of the U.S. Geological Survey (public domain).",
  // USGS publishes no limit; 1 per second is a polite self-imposed ceiling.
  rateLimit: { requests: 1, perMs: 1000 },
  ops: {
    query: {
      description: "Earthquakes within radiusKm of a point in the last sinceHours, newest first.",
      signature:
        "usgs.query(args: { lat: number; lon: number; radiusKm: number; sinceHours?: number; minMagnitude?: number; limit?: number }): Promise<BridgeResult> // Point features; properties: { mag, place, time (ISO UTC), url, tsunami, depthKm, title }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        const url = new URL("https://earthquake.usgs.gov/fdsnws/event/1/query");
        const p = url.searchParams;
        p.set("format", "geojson");
        p.set("latitude", String(a.lat));
        p.set("longitude", String(a.lon));
        p.set("maxradiuskm", String(a.radiusKm));
        p.set("starttime", new Date(Date.now() - a.sinceHours * 3_600_000).toISOString());
        p.set("orderby", "time");
        p.set("limit", String(a.limit));
        if (a.minMagnitude !== undefined) p.set("minmagnitude", String(a.minMagnitude));
        const res = await ctx.fetch(url);
        if (!res.ok) throw new Error(`usgs: HTTP ${res.status}`);
        const body = (await res.json()) as { features?: Feature[] };
        return (body.features ?? []).map((f) => {
          const props = f.properties;
          const coords = f.geometry as { coordinates?: number[] } | null;
          return {
            type: "Feature",
            geometry: f.geometry,
            properties: {
              mag: props.mag,
              place: props.place,
              time: typeof props.time === "number" ? new Date(props.time).toISOString() : null,
              url: props.url,
              tsunami: props.tsunami,
              depthKm: coords?.coordinates?.[2],
              title: typeof props.title === "string" ? props.title : "Earthquake",
            },
          };
        });
      },
    },
  },
};
