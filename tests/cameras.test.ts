import { EventEmitter } from "node:events";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { createHost } from "../src/bridge.ts";
import { configSchema } from "../src/config.ts";
import type { Feature, OpContext, Source } from "../src/sources/types.ts";

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  kill = vi.fn(() => {
    queueMicrotask(() => this.emit("close", null));
    return true;
  });
}
let behave: (child: FakeChild, args: string[]) => void = () => {};
const spawn = vi.fn((_path: string, args: string[]) => {
  const child = new FakeChild();
  queueMicrotask(() => behave(child, args));
  return child;
});
vi.mock("node:child_process", () => ({ spawn }));

const { cameraSource, resetCameraIndexes } = await import("../src/sources/cameras/core.ts");
const { resetFfmpeg } = await import("../src/sources/cameras/ffmpeg.ts");
type Camera = import("../src/sources/cameras/core.ts").Camera;

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toUTCString();
const img = (i: string) => `https://img.test/${i}.jpg`;
const cam = (id: string, lat: number, lon: number, o: Partial<Camera> = {}): Camera => ({
  id,
  name: `Cam ${id}`,
  lat,
  lon,
  still: img(id),
  ...o,
});

let catalog: Camera[];
let catalogCalls: number;
let catalogFails: boolean;
let staleIds: Set<string>;
let dir: string;

const provider = (frameStatus = false) =>
  cameraSource({
    id: "fake",
    description: "fake cams",
    attribution: "Fake DOT",
    rateLimit: { requests: 100, perMs: 1000 },
    coverage: [-125, 45, -116, 49.5],
    allows: (u: URL) => u.origin === "https://img.test" || u.origin === "https://v.test",
    async catalog() {
      catalogCalls++;
      if (catalogFails) throw new Error("catalog down");
      return catalog;
    },
    ...(frameStatus
      ? {
          frameStatus: async (c: Camera) => ({
            capturedAt: new Date(c.id === "fbad" ? Number.NaN : Date.now() - 60_000),
            stale: staleIds.has(c.id),
          }),
        }
      : {}),
  });

// Each image path answers with its own behaviour.
const respond: Record<string, () => Response | Promise<Response>> = {};
let playlist: string;
function ctx(o: { signal?: AbortSignal; cap?: number; config?: object } = {}) {
  const put: Uint8Array[] = [];
  const c: OpContext = {
    fetch: async (url) => {
      if (url.pathname.endsWith(".m3u8")) return new Response(playlist);
      const r = respond[url.pathname.slice(1, -4)];
      return r ? r() : new Response(JPEG, { headers: { "last-modified": minutesAgo(1) } });
    },
    signal: o.signal ?? new AbortController().signal,
    putImage(bytes) {
      if (put.length >= (o.cap ?? 6)) throw new Error("image limit 6 reached");
      put.push(bytes);
      return `ref${put.length}`;
    },
    addSecret: () => {},
    config: configSchema.parse({
      cameras: { cacheDir: dir, frameTimeoutMs: 80, ffmpegTimeoutMs: 60 },
      ...o.config,
    }),
  };
  return { c, put };
}
async function run(src: Source, op: string, args: unknown, c = ctx().c): Promise<Feature[]> {
  const o = src.ops[op];
  if (!o) throw new Error(op);
  return o.run(o.args.parse(args), c);
}
const props = (fs: Feature[]) => fs.map((f) => f.properties);
const SEATTLE = { lat: 47.61, lon: -122.33 };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cams-"));
  catalog = [cam("fake-1", 47.62, -122.33), cam("fake-2", 47.7, -122.33)];
  catalogCalls = 0;
  catalogFails = false;
  staleIds = new Set();
  playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:2\nseg1.ts\n";
  for (const k of Object.keys(respond)) delete respond[k];
  resetCameraIndexes();
  resetFfmpeg();
  spawn.mockClear();
  behave = (c) => c.emit("error", Object.assign(new Error("spawn"), { code: "ENOENT" }));
});
afterEach(() => vi.useRealTimers());

test("near: nearest first, cached in memory and on disk for 24 h, then refetched", async () => {
  const src = provider();
  const first = await run(src, "near", SEATTLE);
  expect(props(first)).toEqual([
    { id: "fake-1", name: "Cam fake-1", distanceKm: 1.11, kind: "still" },
    { id: "fake-2", name: "Cam fake-2", distanceKm: 10.01, kind: "still" },
  ]);
  expect(first[0]?.geometry).toEqual({ type: "Point", coordinates: [-122.33, 47.62] });
  await run(src, "near", SEATTLE);
  resetCameraIndexes();
  expect(await run(src, "near", SEATTLE)).toEqual(first);
  expect(catalogCalls).toBe(1);

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 86_400_001);
  catalog = [cam("fake-3", 47.61, -122.33)];
  expect(props(await run(src, "near", SEATTLE)).map((p) => p.id)).toEqual(["fake-3"]);
  expect(catalogCalls).toBe(2);
  const disk = JSON.parse(await readFile(join(dir, "cameras", "fake.json"), "utf8"));
  expect(disk.cameras.map((c: Camera) => c.id)).toEqual(["fake-3"]);

  vi.setSystemTime(Date.now() + 86_400_001);
  catalogFails = true;
  expect(props(await run(src, "near", SEATTLE)).map((p) => p.id)).toEqual(["fake-3"]);
  expect(catalogCalls).toBe(3);
});

test("a failing first catalog rethrows; a corrupt index file is rebuilt", async () => {
  const src = provider();
  catalogFails = true;
  await expect(run(src, "near", SEATTLE)).rejects.toThrow("catalog down");
  catalogFails = false;
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(dir, "cameras"), { recursive: true });
  for (const bad of ["{not json", "null", "{}"]) {
    resetCameraIndexes();
    await writeFile(join(dir, "cameras", "fake.json"), bad);
    expect(await run(src, "near", SEATTLE)).toHaveLength(2);
  }
  expect(catalogCalls).toBe(4);
  expect(
    JSON.parse(await readFile(join(dir, "cameras", "fake.json"), "utf8")).cameras,
  ).toHaveLength(2);
});

test("outside coverage makes no request; duplicate and invalid ids collapse", async () => {
  const src = provider();
  expect(await run(src, "near", { lat: 51.5, lon: -0.1 })).toEqual([]);
  expect(catalogCalls).toBe(0);
  catalog = [
    cam("fake-1", 47.62, -122.33),
    cam("fake-1", 47.63, -122.33, { name: "dupe" }),
    cam("Bad:ID", 47.62, -122.33),
    cam("fake-9", 47.62, -122.33, { still: "http://img.test/x.jpg" }),
  ];
  expect(props(await run(src, "near", SEATTLE))).toEqual([
    { id: "fake-1", name: "Cam fake-1", distanceKm: 1.11, kind: "still" },
  ]);
});

test("frames keeps fresh JPEGs with captions and drops the broken and stale", async () => {
  const src = provider();
  const ids = ["fake-1", "nope", "f404", "fhtml", "fbig", "fnolm", "fold"];
  catalog = ids.filter((i) => i !== "nope").map((i) => cam(i, 47.6, -122.3));
  respond.f404 = () => new Response("", { status: 404 });
  respond.fhtml = () => new Response("<html>", { headers: { "last-modified": minutesAgo(1) } });
  respond.fbig = () => new Response(new Uint8Array(200 * 1024));
  respond.fnolm = () => new Response(JPEG);
  respond.fold = () => new Response(JPEG, { headers: { "last-modified": minutesAgo(120) } });
  const { c, put } = ctx();
  const out = props(await run(src, "frames", { ids }, c));
  expect(put).toHaveLength(1);
  expect(out[0]).toMatchObject({
    id: "fake-1",
    name: "Cam fake-1",
    ref: "ref1",
    attribution: "Fake DOT",
  });
  expect(out[0]?.caption).toBe(
    `Fake DOT. Captured ${out[0]?.capturedAt as string}. Cam fake-1 [fake-1].`,
  );
  expect(out[0]?.ageSeconds).toBeGreaterThanOrEqual(60);
  expect(out.map((p) => p.dropped)).toEqual([
    undefined,
    "unknown id",
    "HTTP 404",
    "not an image",
    `over ${120 * 1024} bytes`,
    "age unknown",
    "stale (120 min)",
  ]);
  expect(out[6]).not.toHaveProperty("ref");
});

test("frameStatus supplies the time and the stale flag", async () => {
  const src = provider(true);
  staleIds.add("fake-2");
  respond["fake-1"] = () => new Response(JPEG); // no Last-Modified
  catalog.push(cam("fbad", 47.6, -122.3));
  const out = props(await run(src, "frames", { ids: ["fake-1", "fake-2", "fbad"] }));
  expect(out[0]).toMatchObject({ ref: "ref1", ageSeconds: 60 });
  expect(out[1]?.dropped).toBe("flagged stale");
  expect(out[2]?.dropped).toBe("age unknown");
});

test("frames: the 7th image and a putImage cap error are image cap", async () => {
  const ids = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"];
  catalog = ids.map((i) => cam(i, 47.6, -122.3));
  const src = provider();
  const out = props(await run(src, "frames", { ids, limit: 6 }));
  expect(out.map((p) => p.dropped)).toEqual([...Array(6).fill(undefined), "image cap"]);
  const two = props(
    await run(src, "frames", { ids: ids.slice(0, 3), limit: 6 }, ctx({ cap: 2 }).c),
  );
  expect(two.map((p) => p.dropped)).toEqual([undefined, undefined, "image cap"]);
});

test("a never-resolving still times out while the others return frames", async () => {
  catalog = ["a1", "hang", "a2"].map((i) => cam(i, 47.6, -122.3));
  respond.hang = () => new Promise<Response>(() => {});
  const out = props(await run(provider(), "frames", { ids: ["a1", "hang", "a2"] }));
  expect(out.map((p) => p.dropped)).toEqual([undefined, "timeout", undefined]);
  expect(out.map((p) => p.ref)).toEqual(["ref1", undefined, "ref2"]);
});

test("stream cameras: hidden and refused without ffmpeg, grabbed with it, killed on abort", async () => {
  catalog = [cam("s1", 47.62, -122.33, { still: undefined, stream: "https://v.test/s1.m3u8" })];
  const src = provider();
  expect(await run(src, "near", SEATTLE)).toEqual([]);
  expect(props(await run(src, "frames", { ids: ["s1"] }))[0]?.dropped).toBe("stream needs ffmpeg");

  resetFfmpeg();
  behave = (c, args) => {
    if (args[0] === "-version") return void c.emit("close", 0);
    c.stdout.emit("data", Buffer.from(JPEG));
    c.emit("close", 0);
  };
  expect(props(await run(src, "near", SEATTLE))[0]).toMatchObject({ id: "s1", kind: "stream" });
  const ok = props(await run(src, "frames", { ids: ["s1"] }));
  expect(ok[0]).toMatchObject({ ref: "ref1", ageSeconds: 0 });
  expect(spawn.mock.calls.at(-1)?.[1]).toContain("https://v.test/s1.m3u8");

  const ac = new AbortController();
  let grab: FakeChild | undefined;
  behave = (c, args) => {
    if (args[0] === "-version") return void c.emit("close", 0);
    grab = c;
    ac.abort();
  };
  const aborted = props(await run(src, "frames", { ids: ["s1"] }, ctx({ signal: ac.signal }).c));
  expect(aborted[0]?.dropped).toBe("aborted");
  expect(grab?.kill).toHaveBeenCalledWith("SIGKILL");
});

test("a hung grab is killed when the frame times out", async () => {
  catalog = [cam("s1", 47.62, -122.33, { still: undefined, stream: "https://v.test/s1.m3u8" })];
  let grab: FakeChild | undefined;
  behave = (c, args) => {
    if (args[0] === "-version") return void c.emit("close", 0);
    grab = c;
  };
  const out = props(await run(provider(), "frames", { ids: ["s1"] }));
  expect(out[0]?.dropped).toBe("timeout");
  expect(grab?.kill).toHaveBeenCalledWith("SIGKILL");
});

test("a real camera id passes the bridge without the URL-shaped refusal", async () => {
  catalog = [cam("wsdot-1234", 47.6, -122.3)];
  const config = configSchema.parse({ cameras: { cacheDir: dir } });
  const host = createHost({
    config,
    sources: [provider()],
    env: {},
    log: () => {},
    fetch: (async () =>
      new Response(JPEG, { headers: { "last-modified": minutesAgo(1) } })) as typeof fetch,
  });
  const r = await host
    .forRun("r")
    .bridge(
      { source: "fake", op: "frames", args: { ids: ["wsdot-1234"] } },
      new AbortController().signal,
    );
  expect((r as { features: Feature[] }).features[0]?.properties).toMatchObject({
    id: "wsdot-1234",
  });
  expect((r as { features: Feature[] }).features[0]?.properties).not.toHaveProperty("dropped");
});

test("a playlist pointing off its origin is refused before ffmpeg runs", async () => {
  catalog = [cam("s1", 47.62, -122.33, { still: undefined, stream: "https://v.test/s1.m3u8" })];
  behave = (c, args) => {
    if (args[0] === "-version") return void c.emit("close", 0);
    c.stdout.emit("data", Buffer.from(JPEG));
    c.emit("close", 0);
  };
  playlist = "#EXTM3U\nhttps://evil.test/seg.ts\n";
  const out = props(await run(provider(), "frames", { ids: ["s1"] }));
  expect(out[0]?.dropped).toBe("stream refused");
  expect(spawn.mock.calls.map((c) => c[1][0])).toEqual(["-version"]);
});

function hostFor(src: Source, fetchImpl: (u: URL) => Response, limits: object = {}) {
  const config = configSchema.parse({ cameras: { cacheDir: dir }, limits });
  return createHost({
    config,
    sources: [src],
    env: {},
    log: () => {},
    fetch: (async (u: URL) => fetchImpl(new URL(u))) as typeof fetch,
  });
}
const frames = async (host: ReturnType<typeof hostFor>, run: string, ids: string[]) =>
  props(
    (
      (await host
        .forRun(run)
        .bridge({ source: "fake", op: "frames", args: { ids } }, new AbortController().signal)) as {
        features: Feature[];
      }
    ).features,
  );

test("a result whose image the budget refused is not cached for the next run", async () => {
  catalog = [cam("a1", 47.6, -122.3), cam("a2", 47.6, -122.3)];
  const host = hostFor(
    provider(),
    () => new Response(JPEG, { headers: { "last-modified": minutesAgo(1) } }),
    { images: 1 },
  );
  const runA = host.forRun("A");
  const call = (ids: string[]) =>
    runA.bridge({ source: "fake", op: "frames", args: { ids } }, new AbortController().signal);
  await call(["a1"]);
  expect(((await call(["a2"])) as { features: Feature[] }).features[0]?.properties.dropped).toBe(
    "image cap",
  );
  expect((await frames(host, "B", ["a2"]))[0]).toMatchObject({ ref: expect.any(String) });
});

test("a same-host redirect off the allowed path is refused", async () => {
  catalog = [cam("a1", 47.6, -122.3)];
  const src = cameraSource({
    id: "fake",
    description: "fake",
    attribution: "Fake DOT",
    rateLimit: { requests: 100, perMs: 1000 },
    coverage: [-125, 45, -116, 49.5],
    allows: (u) => u.origin === "https://img.test" && u.pathname.startsWith("/cams/"),
    catalog: async () => [cam("a1", 47.6, -122.3, { still: "https://img.test/cams/a1.jpg" })],
  });
  const host = hostFor(src, (u) =>
    u.pathname.startsWith("/cams/")
      ? new Response(null, { status: 302, headers: { location: "/other/a1.jpg" } })
      : new Response(JPEG, { headers: { "last-modified": minutesAgo(1) } }),
  );
  expect((await frames(host, "r", ["a1"]))[0]?.dropped).toBe("redirect refused");
});

test("frames fetches two ids at a time and keeps input order", async () => {
  const ids = ["b1", "b2", "b3", "b4", "b5"];
  catalog = ids.map((i) => cam(i, 47.6, -122.3));
  let inFlight = 0;
  let peak = 0;
  for (const i of ids)
    respond[i] = async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, i === "b1" ? 30 : 5));
      inFlight--;
      return new Response(JPEG, { headers: { "last-modified": minutesAgo(1) } });
    };
  const out = props(await run(provider(), "frames", { ids, limit: 6 }));
  expect(peak).toBe(2);
  expect(out.map((p) => p.id)).toEqual(ids);
  expect(out.map((p) => p.ref)).toEqual(["ref1", "ref2", "ref3", "ref4", "ref5"]);
});

test("a hung catalog times out to the old index, which is kept until catalogRetryMs", async () => {
  const src = provider();
  const config = { cameras: { cacheDir: dir, catalogTimeoutMs: 30, catalogRetryMs: 60_000 } };
  await run(src, "near", SEATTLE, ctx({ config }).c);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 86_400_001);
  catalog = new Promise(() => {}) as unknown as Camera[]; // awaited by the fake catalog
  expect(await run(src, "near", SEATTLE, ctx({ config }).c)).toHaveLength(2);
  expect(await run(src, "near", SEATTLE, ctx({ config }).c)).toHaveLength(2);
  expect(catalogCalls).toBe(2);
  vi.setSystemTime(Date.now() + 60_001);
  catalog = [cam("fake-3", 47.61, -122.33)];
  expect(props(await run(src, "near", SEATTLE, ctx({ config }).c)).map((p) => p.id)).toEqual([
    "fake-3",
  ]);
  expect(catalogCalls).toBe(3);
});

test("off-allow-list cameras are dropped; a future disk index is ignored", async () => {
  catalog = [
    cam("fake-1", 47.62, -122.33),
    cam("fake-x", 47.62, -122.33, { still: "https://evil.test/x.jpg" }),
  ];
  expect(props(await run(provider(), "near", SEATTLE)).map((p) => p.id)).toEqual(["fake-1"]);
  resetCameraIndexes();
  await writeFile(
    join(dir, "cameras", "fake.json"),
    JSON.stringify({
      fetchedAt: Date.now() + 86_400_000,
      cameras: [cam("fake-9", 47.62, -122.33)],
    }),
  );
  expect(props(await run(provider(), "near", SEATTLE)).map((p) => p.id)).toEqual(["fake-1"]);
  expect(catalogCalls).toBe(2);
});

test("a long camera name is capped; attribution and time lead the caption", async () => {
  catalog = [cam("a1", 47.6, -122.3, { name: "n".repeat(500) })];
  const caption = String(props(await run(provider(), "frames", { ids: ["a1"] }))[0]?.caption);
  expect(caption).toMatch(/^Fake DOT\. Captured \S+Z\. n{199}… \[a1\]\.$/);
});

test("per-id timers stop a second before the op timeout", async () => {
  catalog = [cam("hang", 47.6, -122.3)];
  respond.hang = () => new Promise<Response>(() => {});
  const config = {
    cameras: { cacheDir: dir, frameTimeoutMs: 5_000, ffmpegTimeoutMs: 60 },
    sources: { fake: { timeoutMs: 1_050 } },
  };
  const t = Date.now();
  const out = props(await run(provider(), "frames", { ids: ["hang"] }, ctx({ config }).c));
  expect(out[0]?.dropped).toBe("timeout");
  expect(Date.now() - t).toBeLessThan(1_000);
});
