import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  degreesLat,
  degreesLong,
  degreesToRadians,
  ecfToLookAngles,
  eciToEcf,
  eciToGeodetic,
  gstime,
  json2satrec,
  propagate,
  radiansToDegrees,
} from "satellite.js";
import { z } from "zod";
import type { OpContext, Source } from "./types.ts";

const GROUPS = ["visual", "stations", "starlink", "gps-ops", "weather", "active"] as const;

const args = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  group: z.enum(GROUPS).default("visual"),
  minElevationDeg: z.number().min(0).max(90).default(10),
  at: z.iso.datetime().optional(),
  limit: z.number().int().positive().max(200).default(20),
});

/** CSV, not TLE (no room for six-digit catalog numbers) or JSON (three times the bytes). */
function parseCsv(text: string): Record<string, string>[] {
  const [head, ...rows] = text.trim().split(/\r?\n/);
  const keys = head!.split(",");
  if (!keys.includes("MEAN_MOTION")) throw new Error("celestrak: not an element set");
  return rows
    .map((r) => r.split(","))
    .filter((c) => c.length === keys.length)
    .map((c) => Object.fromEntries(keys.map((k, i) => [k, c[i]!])));
}

/**
 * A group's element sets, kept on disk: CelesTrak refreshes every two hours and refuses
 * repeat downloads. When a refresh fails the last copy is used; `epoch` shows its age.
 */
async function elements(group: string, ctx: OpContext): Promise<Record<string, string>[]> {
  const dir = ctx.config.cameras.cacheDir.replace(/^~(?=\/|$)/, homedir());
  const file = join(dir, "celestrak", `${group}.csv`);
  const old = await readFile(file, "utf8").catch(() => undefined);
  if (
    old !== undefined &&
    Date.now() - (await stat(file)).mtimeMs < ctx.config.celestrak.cacheTtlMs
  )
    return parseCsv(old);
  // ponytail: no in-flight dedupe; add it if concurrent cold calls get us refused.
  try {
    const url = new URL("https://celestrak.org/NORAD/elements/gp.php");
    url.searchParams.set("GROUP", group);
    url.searchParams.set("FORMAT", "csv");
    const res = await ctx.fetch(url);
    if (!res.ok) throw new Error(`celestrak: HTTP ${res.status}`);
    const text = await res.text();
    const list = parseCsv(text);
    try {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
    } catch {} // an unwritable cache dir only costs a refetch next time
    return list;
  } catch (e) {
    // Our own timeout says nothing about CelesTrak: ask again next call.
    if (old === undefined || ctx.signal.aborted) throw e;
    // Wait a full TTL before asking again: CelesTrak blocks clients that repeat errors.
    await utimes(file, new Date(), new Date()).catch(() => {});
    return parseCsv(old);
  }
}

const round = (n: number, places = 1) => Number(n.toFixed(places));

export const celestrak: Source = {
  id: "celestrak",
  description: "Satellites in orbit: which are above a place, from CelesTrak orbital elements.",
  attribution: "Orbital data from CelesTrak (celestrak.org).",
  // The disk cache is what spares CelesTrak; this only lets one script ask for every group at once.
  rateLimit: { requests: 6, perMs: 1000 },
  ops: {
    overhead: {
      description:
        "Satellites above the horizon at a point, now or at `at`, highest first. Computed (SGP4), not observed; says nothing about whether one is visible to the eye.",
      signature:
        "celestrak.overhead(args: { lat: number; lon: number; group?: 'visual' /* brightest, default */ | 'stations' | 'starlink' | 'gps-ops' | 'weather' | 'active'; minElevationDeg?: number /* default 10 */; at?: string /* ISO UTC; only accurate within a few days of now */; limit?: number /* default 20, max 200 */ }): Promise<BridgeResult> // Point features at the ground point below each satellite; properties: { title, noradId, elevationDeg, azimuthDeg, rangeKm, altKm, time, epoch, totalAbove }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        const list = await elements(a.group, ctx);
        const date = a.at ? new Date(a.at) : new Date();
        const gmst = gstime(date);
        const observer = {
          latitude: degreesToRadians(a.lat),
          longitude: degreesToRadians(a.lon),
          height: 0,
        };
        const above = list.flatMap((omm) => {
          const pv = propagate(json2satrec(omm as never), date);
          if (!pv) return []; // decayed or unusable elements
          const look = ecfToLookAngles(observer, eciToEcf(pv.position, gmst));
          const elevation = radiansToDegrees(look.elevation);
          if (!(elevation >= a.minElevationDeg)) return [];
          const g = eciToGeodetic(pv.position, gmst);
          return [{ omm, look, elevation, g }];
        });
        above.sort((x, y) => y.elevation - x.elevation);
        return above.slice(0, a.limit).map(({ omm, look, elevation, g }) => ({
          type: "Feature",
          geometry: {
            type: "Point",
            coordinates: [round(degreesLong(g.longitude), 3), round(degreesLat(g.latitude), 3)],
          },
          properties: {
            title: omm.OBJECT_NAME,
            noradId: Number(omm.NORAD_CAT_ID),
            elevationDeg: round(elevation),
            azimuthDeg: round(radiansToDegrees(look.azimuth)),
            rangeKm: round(look.rangeSat),
            altKm: round(g.height),
            time: date.toISOString(),
            epoch: `${omm.EPOCH}Z`,
            totalAbove: above.length,
          },
        }));
      },
    },
  },
};
