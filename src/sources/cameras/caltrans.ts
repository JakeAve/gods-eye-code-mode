import type { Source } from "../types.ts";
import { type Camera, cameraSource } from "./core.ts";

const allows = (u: URL) => u.origin === "https://cwwp2.dot.ca.gov";
const num = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN);

/** Parse one district file; malformed, out-of-service, codeless and off-host rows are skipped. */
export function parseCaltrans(district: number, body: unknown): Camera[] {
  const rows = (body as { data?: unknown })?.data;
  const out: Camera[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const cctv = row?.cctv;
    if (cctv?.inService !== "true") continue;
    const loc = cctv.location ?? {};
    const lat = num(loc.latitude);
    const lon = num(loc.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const still = URL.parse(String(cctv.imageData?.static?.currentImageURL ?? ""));
    if (!still || !allows(still)) continue;
    const name = String(loc.locationName ?? "").trim();
    const code = /^([A-Za-z0-9_-]+)\s+--/.exec(name)?.[1];
    if (!code) continue;
    const direction = typeof loc.direction === "string" ? loc.direction.trim() : "";
    out.push({
      id: `caltrans-d${district}-${code.toLowerCase()}`,
      name: name.replace(/^[^\s]+\s+--\s*/, "") || name,
      lat,
      lon,
      still: still.href,
      ...(direction ? { heading: direction } : {}),
    });
  }
  return out;
}

export const caltrans: Source = cameraSource({
  id: "caltrans",
  description:
    "Caltrans highway cameras (California): find cameras near a point, fetch fresh frames.",
  attribution: "Caltrans CCTV (public data)",
  rateLimit: { requests: 2, perMs: 1000 }, // nothing published
  coverage: [-124.5, 32.5, -114, 42.1],
  allows,
  async catalog(ctx) {
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, async (_, i) => {
        const d = i + 1;
        const nn = String(d).padStart(2, "0");
        const res = await ctx.fetch(
          new URL(`https://cwwp2.dot.ca.gov/data/d${d}/cctv/cctvStatusD${nn}.json`),
        );
        if (!res.ok) throw new Error(`caltrans d${d}: HTTP ${res.status}`);
        return parseCaltrans(d, await res.json());
      }),
    );
    const ok = results.filter((r) => r.status === "fulfilled");
    if (!ok.length) throw (results[0] as PromiseRejectedResult).reason;
    return ok.flatMap((r) => r.value);
  },
});
