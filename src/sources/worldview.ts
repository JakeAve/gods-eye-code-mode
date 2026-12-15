import { z } from "zod";
import { fetchImage } from "./image.ts";
import type { Source } from "./types.ts";

const CHAIN = [
  "VIIRS_NOAA20_CorrectedReflectance_TrueColor",
  "VIIRS_NOAA21_CorrectedReflectance_TrueColor",
  "MODIS_Aqua_CorrectedReflectance_TrueColor",
] as const;
const LAYERS = [
  ...CHAIN,
  "MODIS_Terra_CorrectedReflectance_TrueColor",
  "VIIRS_SNPP_CorrectedReflectance_TrueColor",
] as const;

const lon = z.number().min(-180).max(180);
const lat = z.number().min(-90).max(90);
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => new Date(`${s}T00:00:00Z`).toISOString().startsWith(s), "not a real date");

const args = z.strictObject({
  bbox: z
    .tuple([lon, lat, lon, lat])
    .refine(([w, s, e, n]) => w < e && s < n, "bbox must be [w, s, e, n] with w < e and s < n"),
  date: day.optional(),
  layer: z.enum(LAYERS).optional(),
});

const ymd = (d: Date) => d.toISOString().slice(0, 10);

export const worldview: Source = {
  id: "worldview",
  description: "NASA Worldview (GIBS) true-colour satellite snapshots of a bounding box.",
  attribution: "NASA Worldview / GIBS (EOSDIS)",
  rateLimit: { requests: 2, perMs: 1000 },
  ops: {
    snapshot: {
      description:
        "Newest non-blank true-colour image of a bbox on or before a date. Call twice for a before/after pair.",
      signature:
        "worldview.snapshot(args: { bbox: [w, s, e, n]; date?: 'YYYY-MM-DD'; layer?: string }): Promise<BridgeResult> // One Polygon feature; properties: { ref, caption, date, layer, attribution }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        const [w, s, e, n] = a.bbox;
        const { worldviewSize, worldviewBlankBytes, worldviewMaxProbes, maxBytes } =
          ctx.config.imagery;
        const dx = (e - w) * Math.cos((((s + n) / 2) * Math.PI) / 180);
        const dy = n - s;
        const width = Math.max(1, Math.round(dx >= dy ? worldviewSize : (worldviewSize * dx) / dy));
        const height = Math.max(
          1,
          Math.round(dx >= dy ? (worldviewSize * dy) / dx : worldviewSize),
        );
        const layers = a.layer ? [a.layer] : CHAIN;
        const start = new Date(`${a.date ?? ymd(new Date(Date.now() - 86_400_000))}T00:00:00Z`);

        let lastError: string | undefined; // a failed probe counts and the chain goes on
        for (let probes = 0, d = 0; probes < worldviewMaxProbes; d++) {
          const time = ymd(new Date(start.getTime() - d * 86_400_000));
          for (const layer of layers) {
            if (probes++ >= worldviewMaxProbes) break;
            const url = new URL("https://wvs.earthdata.nasa.gov/api/v1/snapshot");
            const p = url.searchParams;
            p.set("REQUEST", "GetSnapshot");
            p.set("LAYERS", layer);
            p.set("CRS", "EPSG:4326");
            p.set("TIME", time);
            p.set("BBOX", `${s},${w},${n},${e}`);
            p.set("WIDTH", String(width));
            p.set("HEIGHT", String(height));
            p.set("FORMAT", "image/jpeg");
            let img;
            try {
              img = await fetchImage(ctx, url, maxBytes);
            } catch (err) {
              lastError = (err as Error).message;
              continue;
            }
            if (img.bytes.byteLength < worldviewBlankBytes) continue;
            const ref = ctx.putImage(img.bytes, img.mimeType);
            return [
              {
                type: "Feature",
                geometry: {
                  type: "Polygon",
                  coordinates: [
                    [
                      [w, s],
                      [e, s],
                      [e, n],
                      [w, n],
                      [w, s],
                    ],
                  ],
                },
                properties: {
                  ref,
                  caption: `True-colour satellite image, ${time}, ${layer}, NASA Worldview / GIBS`,
                  date: time,
                  layer,
                  attribution: "NASA Worldview / GIBS (EOSDIS)",
                },
              },
            ];
          }
        }
        if (lastError) throw new Error(`worldview: ${lastError}`);
        throw new Error(
          `worldview: no non-blank image found within ${worldviewMaxProbes} requests; try another date, layer or bbox`,
        );
      },
    },
  },
};
