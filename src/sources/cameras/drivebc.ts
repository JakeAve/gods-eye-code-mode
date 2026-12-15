import type { Source } from "../types.ts";
import { type Camera, cameraSource } from "./core.ts";

const BASE = "https://www.drivebc.ca";
// The still is built from the numeric id, so only that shape is allowed.
const allows = (u: URL) => u.origin === BASE && /^\/images\/\d+\.jpg$/.test(u.pathname);
const HEADINGS = new Set(["N", "NE", "E", "SE", "S", "SW", "W", "NW"]);

/** Parses the /api/webcams/ array; switched-off or hidden cameras are skipped. */
export function parseDriveBc(json: unknown): Camera[] {
  const out: Camera[] = [];
  if (!Array.isArray(json)) return out;
  for (const r of json) {
    const id = r?.id;
    if (!Number.isInteger(id) || id <= 0 || r.is_on !== true || r.should_appear !== true) continue;
    const [lon, lat] = r.location?.coordinates ?? [];
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const o = typeof r.orientation === "string" ? r.orientation.trim().toUpperCase() : "";
    out.push({
      id: `drivebc-${id}`,
      name: typeof r.name === "string" && r.name.trim() ? r.name.trim() : `DriveBC ${id}`,
      lat,
      lon,
      still: `${BASE}/images/${id}.jpg`,
      ...(HEADINGS.has(o) ? { heading: o } : {}),
    });
  }
  return out;
}

const validDate = (d: Date) => (Number.isNaN(d.getTime()) ? undefined : d);

export const drivebc: Source = cameraSource({
  id: "drivebc",
  description: "DriveBC (British Columbia) traffic cameras (still frames).",
  attribution: "DriveBC, Open Government Licence – British Columbia",
  rateLimit: { requests: 2, perMs: 1000 },
  coverage: [-139.1, 48.2, -114, 60.1],
  allows,
  async catalog(ctx) {
    const res = await ctx.fetch(new URL(`${BASE}/api/webcams/`));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseDriveBc(await res.json());
  },
  // The frame carries no Last-Modified; the per-camera record has the capture time.
  async frameStatus(camera, ctx) {
    const id = camera.id.replace(/^drivebc-/, "");
    const res = await ctx.fetch(new URL(`${BASE}/api/webcams/${id}/`));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = (await res.json()) as {
      marked_stale?: unknown;
      marked_delayed?: unknown;
      last_update_modified?: unknown;
      links?: { imageDisplay?: unknown };
    };
    let capturedAt: Date | undefined;
    if (typeof j.last_update_modified === "string")
      capturedAt = validDate(new Date(j.last_update_modified));
    if (!capturedAt && typeof j.links?.imageDisplay === "string") {
      const t = Number(new URL(j.links.imageDisplay, BASE).searchParams.get("t"));
      if (Number.isFinite(t) && t > 0) capturedAt = validDate(new Date(t * 1000));
    }
    return {
      stale: j.marked_stale === true || j.marked_delayed === true,
      ...(capturedAt ? { capturedAt } : {}),
    };
  },
});
