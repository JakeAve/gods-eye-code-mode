import type { Source } from "./sources/types.ts";

/**
 * Guest-side SDK, evaluated before every script. Captures and deletes the runtime's
 * `__bridge` and `__log`, then defines `console`, `geo` and one global per source.
 * Only strings cross the boundary: calls go out as JSON, results come back as JSON,
 * and a rejection is a message string turned into a guest `Error` here.
 */
export function buildPrelude(sources: Pick<Source, "id" | "ops">[]): string {
  const table = JSON.stringify(sources.map((s) => [s.id, Object.keys(s.ops)]));
  return `(() => {
"use strict";
const bridge = globalThis.__bridge, log = globalThis.__log;
delete globalThis.__bridge;
delete globalThis.__log;
const stringify = JSON.stringify, parse = JSON.parse;
const fmt = (v) => {
  if (typeof v === "string") return v;
  if (v instanceof Error) return v.name + ": " + v.message;
  try { const s = stringify(v); if (s !== undefined) return s; } catch {}
  try { return String(v); } catch { return "[unprintable]"; }
};
const line = (...a) => { log(a.map(fmt).join(" ")); };
globalThis.console = { log: line, info: line, warn: line, error: line, debug: line };
const call = (source, op) => (args) =>
  bridge(stringify({ source, op, args })).then(parse, (m) => { throw new Error(m); });
for (const [id, ops] of ${table}) {
  const o = {};
  for (const op of ops) o[op] = call(id, op);
  globalThis[id] = o;
}
const R = 6371, rad = Math.PI / 180;
// Points are { lat, lon } in degrees; a bbox is [west, south, east, north].
// ponytail: bboxAround clamps at the antimeridian and poles instead of wrapping.
globalThis.geo = {
  distanceKm(a, b) {
    const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  },
  bboxAround(p, radiusKm) {
    const dLat = radiusKm / R / rad;
    const dLon = Math.min(180, dLat / Math.abs(Math.cos(p.lat * rad)));
    return [Math.max(-180, p.lon - dLon), Math.max(-90, p.lat - dLat), Math.min(180, p.lon + dLon), Math.min(90, p.lat + dLat)];
  },
  inBbox(p, [w, s, e, n]) {
    return p.lon >= w && p.lon <= e && p.lat >= s && p.lat <= n;
  },
};
})();
`;
}
