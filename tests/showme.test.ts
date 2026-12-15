import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vite-plus/test";

// No ffmpeg anywhere: every spawn fails like a missing binary.
vi.mock("node:child_process", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    spawn: () => {
      const child = new EventEmitter();
      queueMicrotask(() =>
        child.emit("error", Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" })),
      );
      return child;
    },
  };
});

const { createHost } = await import("../src/bridge.ts");
const { configSchema } = await import("../src/config.ts");
const { execute } = await import("../src/execute.ts");
const { buildPrelude } = await import("../src/prelude.ts");
const { createQuickjsRuntime } = await import("../src/runtime/quickjs.ts");
const { executeContent } = await import("../src/server.ts");
const { resetCameraIndexes } = await import("../src/sources/cameras/core.ts");
const { resetFfmpeg } = await import("../src/sources/cameras/ffmpeg.ts");
const { sources } = await import("../src/sources/index.ts");

const runtime = createQuickjsRuntime();
const CAM_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
// Over imagery.worldviewBlankBytes, so it is not skipped as a blank tile.
const SAT_JPEG = new Uint8Array(4000);
SAT_JPEG.set([0xff, 0xd8, 0xff, 0xe0]);

const LAT = 49.0;
const LON = -122.75;
const R = 6378137;
const merc = (lat: number, lon: number) => ({
  x: (lon * Math.PI * R) / 180,
  y: R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)),
});
// Distance order: wsdot-1, drivebc-10, wsdot-4 (stale), wsdot-5 (HTML), wsdot-2, drivebc-11, wsdot-3.
const wsdotCams = [
  [1, 0.01],
  [4, 0.03],
  [5, 0.04],
  [2, 0.05],
  [3, 0.07],
] as const;
const drivebcCams = [
  [10, 0.02],
  [11, 0.06],
] as const;

function setup() {
  const config = configSchema.parse({
    cameras: { cacheDir: mkdtempSync(join(tmpdir(), "showme-")) },
  });
  const requests: { url: URL; ua: string | null }[] = [];
  const jpeg = (lastModified?: Date) =>
    new Response(CAM_JPEG, {
      headers: {
        "content-type": "image/jpeg",
        ...(lastModified ? { "last-modified": lastModified.toUTCString() } : {}),
      },
    });
  const fetch = (async (input: URL, init?: RequestInit) => {
    const u = new URL(input);
    requests.push({ url: u, ua: new Headers(init?.headers).get("user-agent") });
    const p = u.pathname;
    switch (u.host) {
      case "wvs.earthdata.nasa.gov":
        return new Response(SAT_JPEG, { headers: { "content-type": "image/jpeg" } });
      case "data.wsdot.wa.gov":
        return Response.json({
          features: wsdotCams.map(([id, d]) => ({
            attributes: {
              CameraID: id,
              CameraTitle: `I-5 cam ${id}`,
              ImageURL: `https://images.wsdot.wa.gov/nw/${id}.jpg`,
            },
            geometry: merc(LAT + d, LON),
          })),
        });
      case "images.wsdot.wa.gov":
        if (p === "/nw/4.jpg") return jpeg(new Date(Date.now() - 2 * 3_600_000));
        if (p === "/nw/5.jpg")
          return new Response("<html>camera offline</html>", {
            headers: { "content-type": "text/html" },
          });
        return jpeg(new Date());
      case "www.drivebc.ca":
        if (p === "/api/webcams/")
          return Response.json(
            drivebcCams.map(([id, d]) => ({
              id,
              name: `Hwy 99 cam ${id}`,
              is_on: true,
              should_appear: true,
              orientation: "N",
              location: { coordinates: [LON, LAT + d] },
            })),
          );
        if (/^\/api\/webcams\/\d+\/$/.test(p))
          return Response.json({ last_update_modified: new Date().toISOString() });
        if (/^\/images\/\d+\.jpg$/.test(p)) return jpeg();
        break;
      case "tmc.deldot.gov":
        return Response.json({
          videoCameras: [
            {
              id: "CAM1",
              status: "Active",
              lat: "39.74",
              lon: "-75.55",
              title: "I-95 at Wilmington",
              urls: { m3u8s: "https://video.deldot.gov/live/cam1/playlist.m3u8" },
            },
          ],
        });
    }
    throw new Error(`unexpected fetch ${u.href}`);
  }) as typeof globalThis.fetch;
  const host = createHost({ config, sources, env: {}, log: () => {}, fetch });
  const run = (code: string) =>
    execute(code, { runtime, host, config, prelude: buildPrelude(sources), log: () => {} });
  return { config, requests, run };
}

// The recipe from the execute description.
const showMe = (lat: number, lon: number) => `
const P = { lat: ${lat}, lon: ${lon} };
const bbox = [P.lon - 0.5, P.lat - 0.3, P.lon + 0.5, P.lat + 0.3];
const after = await worldview.snapshot({ bbox, date: "2026-12-13" });
const before = await worldview.snapshot({ bbox, date: "2026-12-03" });
const srcs: Record<string, any> = { caltrans, wsdot, drivebc, tfl, deldot };
const names = Object.keys(srcs);
const near = await Promise.all(names.map((s) => srcs[s].near(P)));
const hits = near
  .flatMap((r, i) => r.features.map((f: any) => ({ src: names[i], id: f.properties.id, d: f.properties.distanceKm })))
  .sort((a, b) => a.d - b.d);
let got = 0;
let next = 0;
const frames: any[] = [];
// Nearest first across providers: each round asks for the next (4 - got) nearest ids,
// grouped by provider, so a dropped camera is replaced by the next nearest one.
for (let round = 0; round < 3 && got < 4 && next < hits.length; round++) {
  const batch = hits.slice(next, next + 4 - got);
  next += batch.length;
  const bySrc = Object.groupBy(batch, (h) => h.src);
  const rs = await Promise.all(Object.entries(bySrc).map(([s, hs]) => srcs[s].frames({ ids: hs!.map((h) => h.id) })));
  for (const r of rs)
    for (const f of r.features) {
      frames.push({ id: f.properties.id, ok: !!f.properties.ref, dropped: f.properties.dropped });
      if (f.properties.ref) got++;
    }
}
return {
  sat: [after.features[0].properties.date, before.features[0].properties.date],
  near: Object.fromEntries(names.map((s, i) => [s, near[i].features.length])),
  frames,
};`;

beforeEach(() => {
  resetCameraIndexes();
  resetFfmpeg();
});

test("show me: satellite pair plus at most 4 fresh captioned frames across providers", async () => {
  const { config, requests, run } = setup();
  const r = await run(showMe(LAT, LON));
  expect(r.ok, r.text).toBe(true);
  const v = JSON.parse(r.text);

  expect(v.sat).toEqual(["2026-12-13", "2026-12-03"]);
  expect(v.near).toMatchObject({ wsdot: 5, drivebc: 2, caltrans: 0, tfl: 0, deldot: 0 });
  expect(v.frames.filter((f: { ok: boolean }) => f.ok).map((f: { id: string }) => f.id)).toEqual([
    "wsdot-1",
    "drivebc-10",
    "wsdot-2",
    "drivebc-11",
  ]);
  const reason = (id: string) => v.frames.find((f: { id: string }) => f.id === id)?.dropped;
  expect(reason("wsdot-4")).toMatch(/^stale \(\d+ min\)$/);
  expect(reason("wsdot-5")).toBe("not an image");
  // Nearest first across providers: the farther wsdot-3 is never asked for.
  expect(v.frames.some((f: { id: string }) => f.id === "wsdot-3")).toBe(false);

  // Both satellite images first, then the frames; at most 6 images in all.
  expect(r.images).toHaveLength(6);
  const content = executeContent(r);
  const captions = content.flatMap((c, i) => {
    if (c.type !== "image") return [];
    const prev = content[i - 1];
    expect(prev?.type).toBe("text");
    return [(prev as { text: string }).text];
  });
  expect(captions).toHaveLength(6);
  expect(captions[0]).toMatch(/NASA Worldview \/ GIBS/);
  expect(captions[0]).toContain("2026-12-13");
  expect(captions[1]).toContain("2026-12-03");
  const frameCaps = captions.slice(2);
  expect(frameCaps.filter((c) => c.includes("WSDOT Travel Center cameras"))).toHaveLength(2);
  expect(frameCaps.filter((c) => c.includes("DriveBC"))).toHaveLength(2);
  for (const c of captions.slice(2))
    expect(c).toMatch(/^[^.]+\. Captured \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\. /);

  expect(requests.length).toBeGreaterThan(0);
  for (const q of requests) expect(q.ua, q.url.href).toBe(config.userAgent);
});

test("show me in Delaware without ffmpeg: no DelDOT frames, satellite pair still comes back", async () => {
  const { config, requests, run } = setup();
  const r = await run(showMe(39.74, -75.55));
  expect(r.ok, r.text).toBe(true);
  const v = JSON.parse(r.text);
  expect(v.near.deldot).toBe(0);
  expect(v.frames).toEqual([]);
  expect(r.images).toHaveLength(2);

  const d = await run(
    `return (await deldot.frames({ ids: ["deldot-cam1"] })).features[0].properties`,
  );
  expect(JSON.parse(d.text)).toMatchObject({ id: "deldot-cam1", dropped: "stream needs ffmpeg" });
  expect(d.images).toEqual([]);
  expect(requests.some((q) => q.url.host === "tmc.deldot.gov")).toBe(true);
  for (const q of requests) expect(q.ua, q.url.href).toBe(config.userAgent);
});
