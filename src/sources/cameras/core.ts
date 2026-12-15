import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Config } from "../../config.ts";
import { fetchImage, sniffImage } from "../image.ts";
import type { Feature, OpContext, RateLimit, Source } from "../types.ts";
import { grabFrame, hasFfmpeg } from "./ffmpeg.ts";

/** At least one of `still`, `stream` (https URLs from the provider's catalog). */
export type Camera = {
  id: string;
  name: string;
  lat: number;
  lon: number;
  still?: string;
  stream?: string;
  heading?: string;
};

export interface CameraProvider {
  id: string;
  description: string;
  attribution: string;
  rateLimit: RateLimit;
  coverage: [west: number, south: number, east: number, north: number];
  catalog(ctx: OpContext): Promise<Camera[]>;
  frameStatus?(camera: Camera, ctx: OpContext): Promise<{ capturedAt?: Date; stale?: boolean }>;
}

// No colon: the bridge refuses `word:` args as URL-shaped.
const CAMERA_ID = /^[a-z0-9][a-z0-9_.-]{0,79}$/;

type Index = { fetchedAt: number; cameras: Camera[]; byId: Map<string, Camera> };
const indexes = new Map<string, Index>();

/** Tests only. */
export function resetCameraIndexes(): void {
  indexes.clear();
}

const isHttps = (u: unknown) => typeof u === "string" && URL.parse(u)?.protocol === "https:";
const validCamera = (c: Camera) =>
  !!c &&
  typeof c.id === "string" &&
  CAMERA_ID.test(c.id) &&
  typeof c.name === "string" &&
  Number.isFinite(c.lat) &&
  Number.isFinite(c.lon) &&
  (c.still === undefined || isHttps(c.still)) &&
  (c.stream === undefined || isHttps(c.stream)) &&
  (c.still !== undefined || c.stream !== undefined);

function makeIndex(fetchedAt: number, list: Camera[]): Index {
  const byId = new Map<string, Camera>();
  for (const c of list) if (validCamera(c) && !byId.has(c.id)) byId.set(c.id, c);
  return { fetchedAt, cameras: [...byId.values()], byId };
}

const indexFile = (config: Config, id: string) =>
  join(config.cameras.cacheDir.replace(/^~(?=\/|$)/, homedir()), "cameras", `${id}.json`);

async function readDisk(file: string): Promise<Index | undefined> {
  try {
    const j = JSON.parse(await readFile(file, "utf8")) as {
      fetchedAt?: unknown;
      cameras?: unknown;
    };
    if (typeof j?.fetchedAt === "number" && Array.isArray(j.cameras))
      return makeIndex(j.fetchedAt, j.cameras as Camera[]);
  } catch {}
  return undefined; // missing or corrupt: rebuilt from the catalog
}

async function getIndex(p: CameraProvider, ctx: OpContext): Promise<Index> {
  const file = indexFile(ctx.config, p.id);
  const old = indexes.get(p.id) ?? (await readDisk(file));
  if (old && Date.now() - old.fetchedAt < ctx.config.cameras.indexTtlMs) {
    indexes.set(p.id, old);
    return old;
  }
  // ponytail: no in-flight dedupe, so concurrent cold calls each fetch the catalog (once a day); share the promise if that bites.
  let fresh: Index;
  try {
    fresh = makeIndex(Date.now(), await p.catalog(ctx));
  } catch (e) {
    if (!old) throw e;
    indexes.set(p.id, old); // last good copy, any age
    return old;
  }
  indexes.set(p.id, fresh);
  try {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify({ fetchedAt: fresh.fetchedAt, cameras: fresh.cameras }));
    await rename(tmp, file);
  } catch {} // an unwritable cache dir only costs a refetch next start
  return fresh;
}

function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

function missesCoverage(p: CameraProvider, lat: number, lon: number, radiusKm: number): boolean {
  const [w, s, e, n] = p.coverage;
  const dLat = radiusKm / 111.32;
  const dLon = Math.min(180, radiusKm / (111.32 * Math.max(Math.cos(lat * (Math.PI / 180)), 1e-6)));
  return lat + dLat < s || lat - dLat > n || lon + dLon < w || lon - dLon > e;
}

const nearArgs = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  radiusKm: z.number().positive().max(200).default(25),
  limit: z.number().int().positive().max(50).default(10),
});

const framesArgs = z.strictObject({
  ids: z.array(z.string().regex(CAMERA_ID)).min(1).max(12),
  limit: z.number().int().positive().max(6).default(4),
  maxAgeMinutes: z.number().int().min(1).max(1440).optional(),
});

type Frame = { bytes: Uint8Array; mimeType: string; capturedAt?: Date };

async function getFrame(p: CameraProvider, cam: Camera, ctx: OpContext): Promise<Frame> {
  const c = ctx.config.cameras;
  if (cam.still) {
    const [img, status] = await Promise.all([
      fetchImage(ctx, new URL(cam.still), c.frameBytes),
      p.frameStatus?.(cam, ctx),
    ]);
    if (status?.stale) throw new Error("flagged stale");
    return { ...img, capturedAt: status?.capturedAt ?? img.lastModified };
  }
  if (!(await hasFfmpeg(c.ffmpegPath))) throw new Error("stream needs ffmpeg");
  const bytes = await grabFrame(cam.stream as string, {
    path: c.ffmpegPath,
    userAgent: ctx.config.userAgent,
    timeoutMs: c.ffmpegTimeoutMs,
    maxBytes: c.frameBytes,
    maxWidth: c.ffmpegMaxWidth,
    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(c.frameTimeoutMs)]),
  });
  return { bytes, mimeType: sniffImage(bytes) ?? "image/jpeg", capturedAt: new Date() };
}

/** Never rejects: a failure is the id's drop reason. */
async function frameOrReason(
  p: CameraProvider,
  cam: Camera,
  ctx: OpContext,
): Promise<Frame | string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Own timer per id: ctx.fetch ignores caller signals, so the race is what bounds a still.
  const running = getFrame(p, cam, ctx);
  running.catch(() => {});
  try {
    return await Promise.race([
      running,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ctx.config.cameras.frameTimeoutMs);
      }),
    ]);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  } finally {
    clearTimeout(timer);
  }
}

/** A provider's catalog as a Source with ops `near` and `frames`, indexed for `indexTtlMs`. */
export function cameraSource(p: CameraProvider): Source {
  return {
    id: p.id,
    description: p.description,
    attribution: p.attribution,
    rateLimit: p.rateLimit,
    ops: {
      near: {
        description: `${p.id} cameras within radiusKm of a point, nearest first.`,
        signature: `${p.id}.near(args: { lat: number; lon: number; radiusKm?: number /* default 25, max 200 */; limit?: number /* default 10, max 50 */ }): Promise<BridgeResult> // Point features; properties: { id, name, distanceKm, heading?, kind: "still" | "stream" }`,
        args: nearArgs,
        async run(a: z.infer<typeof nearArgs>, ctx) {
          if (missesCoverage(p, a.lat, a.lon, a.radiusKm)) return [];
          const { cameras } = await getIndex(p, ctx);
          const hits = cameras
            .map((cam) => ({ cam, d: distanceKm(a.lat, a.lon, cam.lat, cam.lon) }))
            .filter((h) => h.d <= a.radiusKm)
            .sort((x, y) => x.d - y.d);
          const streamsOk =
            !hits.some((h) => !h.cam.still) || (await hasFfmpeg(ctx.config.cameras.ffmpegPath));
          return hits
            .filter((h) => h.cam.still || streamsOk)
            .slice(0, a.limit)
            .map(({ cam, d }) => ({
              type: "Feature",
              geometry: { type: "Point", coordinates: [cam.lon, cam.lat] },
              properties: {
                id: cam.id,
                name: cam.name,
                distanceKm: Math.round(d * 100) / 100,
                ...(cam.heading ? { heading: cam.heading } : {}),
                kind: cam.still ? "still" : "stream",
              },
            }));
        },
      },
      frames: {
        description: `Current ${p.id} frames by camera id (from near), in input order. Stale, broken and over-budget frames come back with dropped: <reason>.`,
        signature: `${p.id}.frames(args: { ids: string[] /* 1-12 */; limit?: number /* images, default 4, max 6 */; maxAgeMinutes?: number }): Promise<BridgeResult> // one Point feature per id; properties: { id, name, ref?, caption?, capturedAt?, ageSeconds?, attribution, dropped? }`,
        args: framesArgs,
        async run(a: z.infer<typeof framesArgs>, ctx) {
          const { byId } = await getIndex(p, ctx);
          const maxAgeMs = (a.maxAgeMinutes ?? ctx.config.cameras.maxAgeMinutes) * 60_000;
          const got = await Promise.all(
            a.ids.map(async (id) => {
              const cam = byId.get(id);
              return { id, cam, frame: cam ? await frameOrReason(p, cam, ctx) : "unknown id" };
            }),
          );
          let put = 0;
          return got.map(({ id, cam, frame }): Feature => {
            const props: Record<string, unknown> = { id };
            if (cam) props.name = cam.name;
            props.attribution = p.attribution;
            let dropped = typeof frame === "string" ? frame : undefined;
            if (typeof frame === "object") {
              if (frame.capturedAt && !Number.isNaN(frame.capturedAt.getTime())) {
                const ageMs = Math.max(0, Date.now() - frame.capturedAt.getTime());
                props.capturedAt = frame.capturedAt.toISOString();
                props.ageSeconds = Math.round(ageMs / 1000);
                if (ageMs > maxAgeMs) dropped = `stale (${Math.round(ageMs / 60_000)} min)`;
              } else dropped = "age unknown";
              if (!dropped && cam) {
                try {
                  if (put >= a.limit) throw new Error("limit");
                  props.ref = ctx.putImage(frame.bytes, frame.mimeType);
                  put++;
                  props.caption = `${cam.name} [${id}]. ${p.attribution}. Captured ${props.capturedAt as string}.`;
                } catch {
                  dropped = "image cap";
                }
              }
            }
            if (dropped) props.dropped = dropped;
            return {
              type: "Feature",
              geometry: cam ? { type: "Point", coordinates: [cam.lon, cam.lat] } : null,
              properties: props,
            };
          });
        },
      },
    },
  };
}
