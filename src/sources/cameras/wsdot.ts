import type { Source } from "../types.ts";
import { type Camera, cameraSource } from "./core.ts";

const R = 6378137;
// Origin, not hostname: an explicit port is a different origin.
const allows = (u: URL) => u.origin === "https://images.wsdot.wa.gov";

/** Parses the Cameras.json body (EPSG:3857 geometry) into cameras; partner-hosted stills are skipped. */
export function parseWsdot(json: unknown): Camera[] {
  const out: Camera[] = [];
  const features = (json as { features?: unknown })?.features;
  if (!Array.isArray(features)) return out;
  for (const f of features) {
    const a = f?.attributes;
    const g = f?.geometry;
    const id = a?.CameraID;
    if (!Number.isInteger(id) || id <= 0) continue;
    const u = typeof a.ImageURL === "string" ? URL.parse(a.ImageURL.trim()) : null;
    if (u?.protocol === "http:") u.protocol = "https:"; // the feed lists http; the host serves https
    if (!u || !allows(u)) continue;
    if (!Number.isFinite(g?.x) || !Number.isFinite(g?.y)) continue;
    const lon = ((g.x / R) * 180) / Math.PI;
    const lat = ((2 * Math.atan(Math.exp(g.y / R)) - Math.PI / 2) * 180) / Math.PI;
    const heading = typeof a.CompassDirection === "string" ? a.CompassDirection.trim() : "";
    out.push({
      id: `wsdot-${id}`,
      name:
        typeof a.CameraTitle === "string" && a.CameraTitle.trim()
          ? a.CameraTitle.trim()
          : `WSDOT ${id}`,
      lat,
      lon,
      still: u.href,
      ...(heading ? { heading } : {}),
    });
  }
  return out;
}

export const wsdot: Source = cameraSource({
  id: "wsdot",
  description: "Washington State DOT traffic cameras (still frames).",
  attribution: "WSDOT Travel Center cameras",
  rateLimit: { requests: 2, perMs: 1000 },
  coverage: [-125, 45.3, -116.5, 49.3],
  allows,
  async catalog(ctx) {
    const res = await ctx.fetch(new URL("https://data.wsdot.wa.gov/travelcenter/Cameras.json"));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // The feed is Windows-1252, not UTF-8.
    return parseWsdot(JSON.parse(new TextDecoder("windows-1252").decode(await res.arrayBuffer())));
  },
});
