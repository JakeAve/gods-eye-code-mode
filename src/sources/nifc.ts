import { z } from "zod";
import type { Feature, Source } from "./types.ts";

const lon = z.number().min(-180).max(180);
const lat = z.number().min(-90).max(90);
const args = z.strictObject({
  bbox: z.tuple([lon, lat, lon, lat]),
  limit: z.number().int().min(1).max(200).default(50),
});

const iso = (v: unknown): string | null =>
  typeof v === "number" && Number.isFinite(v) ? new Date(v).toISOString() : null;

export const nifc: Source = {
  id: "nifc",
  description: "NIFC current interagency wildfire perimeters in a bounding box (US only).",
  attribution: "Wildfire perimeters from NIFC WFIGS (public domain).",
  // NIFC publishes no limit; 1 per second is a polite self-imposed ceiling.
  rateLimit: { requests: 1, perMs: 1000 },
  ops: {
    perimeters: {
      description: "Current wildfire perimeters intersecting bbox [west, south, east, north].",
      signature:
        "nifc.perimeters(args: { bbox: [number, number, number, number]; limit?: number }): Promise<BridgeResult> // Polygon features; properties: { title, time (ISO UTC), acres, containedPct, discovered (ISO UTC) }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        const url = new URL(
          "https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/services/WFIGS_Interagency_Perimeters_Current/FeatureServer/0/query",
        );
        const p = url.searchParams;
        p.set("where", "1=1");
        p.set(
          "outFields",
          "poly_IncidentName,poly_DateCurrent,attr_IncidentSize,attr_PercentContained,attr_FireDiscoveryDateTime",
        );
        p.set("geometry", a.bbox.join(","));
        p.set("geometryType", "esriGeometryEnvelope");
        p.set("inSR", "4326");
        p.set("spatialRel", "esriSpatialRelIntersects");
        p.set("outSR", "4326");
        p.set("maxAllowableOffset", "0.01");
        p.set("resultRecordCount", String(a.limit));
        p.set("f", "geojson");
        const res = await ctx.fetch(url);
        if (!res.ok) throw new Error(`nifc: HTTP ${res.status}`);
        const body = (await res.json()) as { features?: Feature[]; error?: { message?: string } };
        if (body.error) throw new Error(`nifc: ${body.error.message ?? "query error"}`);
        return (body.features ?? []).map((f) => {
          const p = f.properties;
          return {
            type: "Feature",
            geometry: f.geometry ?? null,
            properties: {
              title:
                typeof p.poly_IncidentName === "string" && p.poly_IncidentName
                  ? p.poly_IncidentName
                  : "Wildfire perimeter",
              time: iso(p.poly_DateCurrent),
              acres: p.attr_IncidentSize,
              containedPct: p.attr_PercentContained,
              discovered: iso(p.attr_FireDiscoveryDateTime),
            },
          };
        });
      },
    },
  },
};
