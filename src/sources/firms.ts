import { z } from "zod";
import type { Feature, Source } from "./types.ts";

const args = z.strictObject({
  bbox: z.tuple([
    z.number().min(-180).max(180),
    z.number().min(-90).max(90),
    z.number().min(-180).max(180),
    z.number().min(-90).max(90),
  ]),
  source: z.enum(["VIIRS_NOAA20_NRT", "VIIRS_NOAA21_NRT", "MODIS_NRT"]).default("VIIRS_NOAA20_NRT"),
  // FIRMS area API accepts a day range of 1 to 5.
  days: z.number().int().min(1).max(5).default(1),
});

// Columns that stay strings (acq_time is HHMM with leading zeros; confidence is a letter for VIIRS).
const TEXT = new Set([
  "acq_date",
  "acq_time",
  "satellite",
  "instrument",
  "confidence",
  "version",
  "daynight",
]);

export const firms: Source = {
  id: "firms",
  description: "NASA FIRMS active fire detections (satellite hotspots) in a bounding box.",
  attribution:
    "We acknowledge the use of data and/or imagery from NASA's Fire Information for Resource Management System (FIRMS), part of NASA's Earth Science Data and Information System (ESDIS).",
  // Published: 5,000 transactions per 10 minutes per key.
  rateLimit: { requests: 5000, perMs: 600_000 },
  keyEnv: "FIRMS_MAP_KEY",
  ops: {
    hotspots: {
      description:
        "Fire hotspots in bbox [west, south, east, north] over the last `days` (1 to 5).",
      signature:
        'firms.hotspots(args: { bbox: [west: number, south: number, east: number, north: number]; source?: "VIIRS_NOAA20_NRT" | "VIIRS_NOAA21_NRT" | "MODIS_NRT"; days?: number }): Promise<BridgeResult> // Point features; properties: { title, time (ISO UTC), acq_date, acq_time, satellite, confidence, frp, daynight, brightness or bright_ti4, ... }',
      args,
      async run(a: z.infer<typeof args>, ctx) {
        if (!ctx.key) throw new Error("not configured: FIRMS_MAP_KEY");
        const url = new URL(
          `https://firms.modaps.eosdis.nasa.gov/api/area/csv/${encodeURIComponent(ctx.key)}/${a.source}/${a.bbox.join(",")}/${a.days}`,
        );
        const res = await ctx.fetch(url);
        if (!res.ok) throw new Error(`firms: HTTP ${res.status}`);
        const [head, ...rows] = (await res.text()).trim().split(/\r?\n/);
        const cols = head?.split(",") ?? [];
        if (!cols.includes("latitude") || !cols.includes("longitude")) {
          throw new Error("firms: unexpected response (not CSV)");
        }
        return rows.map((row): Feature => {
          const props: Record<string, unknown> = {};
          row.split(",").forEach((v, i) => {
            const k = cols[i];
            if (k)
              props[k] = TEXT.has(k) || v === "" || !Number.isFinite(Number(v)) ? v : Number(v);
          });
          const { latitude, longitude, ...rest } = props;
          // Both are TEXT columns. acq_time is HHMM UTC, but the live API drops leading zeros ("956").
          const date = (props.acq_date as string | undefined) ?? "";
          const hhmm = ((props.acq_time as string | undefined) ?? "").padStart(4, "0");
          const ms = Date.parse(`${date}T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00Z`);
          return {
            type: "Feature",
            geometry: { type: "Point", coordinates: [longitude, latitude] },
            properties: {
              title: "Fire hotspot",
              time: Number.isNaN(ms) ? null : new Date(ms).toISOString(),
              ...rest,
            },
          };
        });
      },
    },
  },
};
