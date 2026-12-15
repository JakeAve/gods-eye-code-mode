import type { Source } from "../types.ts";
import { type Camera, cameraSource } from "./core.ts";

const allows = (u: URL) =>
  u.origin === "https://s3-eu-west-1.amazonaws.com" &&
  u.pathname.startsWith("/jamcams.tfl.gov.uk/");
const num = (v: unknown) => (typeof v === "number" ? v : Number.NaN);

export function parseTfl(body: unknown): Camera[] {
  const out: Camera[] = [];
  for (const place of Array.isArray(body) ? body : []) {
    const props: Record<string, string> = {};
    for (const p of Array.isArray(place?.additionalProperties) ? place.additionalProperties : [])
      if (p?.key) props[p.key] = p.value;
    if (props.available !== "true") continue;
    const lat = num(place.lat);
    const lon = num(place.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const still = URL.parse(props.imageUrl ?? "");
    if (!still || !allows(still)) continue;
    const raw = String(place.id ?? "").replace(/^JamCams_/, "");
    if (!raw) continue;
    out.push({
      id: `tfl-${raw.toLowerCase()}`,
      name: String(place.commonName ?? "").trim() || `JamCam ${raw}`,
      lat,
      lon,
      still: still.href,
    });
  }
  return out;
}

export const tfl: Source = cameraSource({
  id: "tfl",
  description: "TfL JamCams (London): find cameras near a point, fetch fresh frames.",
  attribution: "Powered by TfL Open Data",
  rateLimit: { requests: 50, perMs: 60_000 },
  coverage: [-0.6, 51.25, 0.35, 51.75],
  allows,
  async catalog(ctx) {
    const res = await ctx.fetch(new URL("https://api.tfl.gov.uk/Place/Type/JamCam"));
    if (!res.ok) throw new Error(`tfl: HTTP ${res.status}`);
    return parseTfl(await res.json());
  },
});
