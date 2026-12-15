import type { Source } from "../types.ts";
import { type Camera, cameraSource } from "./core.ts";

const COVERAGE: [number, number, number, number] = [-75.85, 38.4, -75.0, 39.9];
const num = (v: unknown) =>
  (typeof v === "string" || typeof v === "number") && String(v).trim() !== ""
    ? Number(v)
    : Number.NaN;

const allows = (u: URL) =>
  u.origin === "https://video.deldot.gov" &&
  /^\/live\/[A-Za-z0-9_.-]+\/playlist\.m3u8$/.test(u.pathname);

export function parseDeldot(body: unknown): Camera[] {
  const rows = (body as { videoCameras?: unknown })?.videoCameras;
  const [w, s, e, n] = COVERAGE;
  const out: Camera[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (String(row?.status).toLowerCase() !== "active") continue;
    const lat = num(row.lat);
    const lon = num(row.lon);
    if (!(lat >= s && lat <= n && lon >= w && lon <= e)) continue;
    const stream = URL.parse(String(row.urls?.m3u8s ?? ""));
    if (!stream || !allows(stream)) continue;
    const id = String(row.id ?? "").trim();
    if (!/^[A-Za-z0-9_-]{1,70}$/.test(id)) continue;
    out.push({
      id: `deldot-${id.toLowerCase()}`,
      name: String(row.title ?? "").trim() || `DelDOT ${id}`,
      lat,
      lon,
      stream: stream.href,
    });
  }
  return out;
}

export const deldot: Source = cameraSource({
  id: "deldot",
  description:
    "DelDOT traffic cameras (Delaware, HLS streams): find cameras near a point, fetch frames (needs ffmpeg).",
  attribution: "DelDOT (public traffic cameras)",
  rateLimit: { requests: 2, perMs: 1000 }, // nothing published
  coverage: COVERAGE,
  allows,
  async catalog(ctx) {
    const res = await ctx.fetch(new URL("https://tmc.deldot.gov/json/videocamera.json"));
    if (!res.ok) throw new Error(`deldot: HTTP ${res.status}`);
    return parseDeldot(await res.json());
  },
});
