import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { createHost } from "../src/bridge.ts";
import { configSchema } from "../src/config.ts";
import { execute } from "../src/execute.ts";
import { buildPrelude } from "../src/prelude.ts";
import { createQuickjsRuntime } from "../src/runtime/quickjs.ts";
import { executeContent } from "../src/server.ts";
import { sources as real } from "../src/sources/index.ts";
import type { Source } from "../src/sources/types.ts";
import { briefScript } from "./stub.ts";

const KEY = "fk/AB+12=";
const runtime = createQuickjsRuntime();

// Loose limits so call-count and image tests do not wait on the real sources' buckets.
const fake: Source = {
  id: "fake",
  description: "fake",
  attribution: "Fake Inc.",
  rateLimit: { requests: 1000, perMs: 1000 },
  ops: {
    ping: {
      description: "",
      signature: "",
      args: z.strictObject({ i: z.number() }),
      run: async () => [],
    },
    img: {
      description: "",
      signature: "",
      args: z.strictObject({}),
      async run(_a, ctx) {
        const ref = ctx.putImage(new Uint8Array([1, 2, 3]), "image/png");
        return [{ type: "Feature", geometry: null, properties: { ref, caption: "Cam 1\n12:00" } }];
      },
    },
  },
};

const quakes = {
  features: [
    { mag: 5.2, place: "Big", c: [-122.1, 37.5, 8] },
    { mag: 2.1, place: "Small", c: [-122.2, 37.6, 3] },
  ].map(({ c, ...p }) => ({
    type: "Feature",
    geometry: { type: "Point", coordinates: c },
    properties: { ...p, time: 1, url: "u", tsunami: 0, title: `M ${p.mag} ${p.place}` },
  })),
};
const csv = [
  "latitude,longitude,bright_ti4,acq_date,acq_time,satellite,confidence,frp,daynight",
  "37.5,-122.1,330.1,2026-12-14,0130,N20,h,12.5,N",
  "37.6,-122.2,300.2,2026-12-14,0131,N20,l,1.5,N",
].join("\n");

function setup(o: { config?: unknown; env?: Record<string, string> } = {}) {
  const config = configSchema.parse(o.config ?? {});
  const all = [...real, fake];
  const lines: string[] = [];
  const host = createHost({
    config,
    sources: all,
    env: o.env ?? { FIRMS_MAP_KEY: KEY },
    log: (l) => lines.push(l),
    fetch: (async (input: URL) => {
      const u = new URL(input);
      if (u.host === "earthquake.usgs.gov") return Response.json(quakes);
      if (u.host === "firms.modaps.eosdis.nasa.gov") return new Response(csv);
      throw new Error(`unexpected fetch ${u.host}`);
    }) as typeof fetch,
  });
  const run = (code: string) =>
    execute(code, {
      runtime,
      host,
      config,
      prelude: buildPrelude(all),
      log: (l) => lines.push(l),
    });
  return { run, lines };
}

test("typed script calls two sources in Promise.all and filters", async () => {
  const { run, lines } = setup();
  const r = await run(`
type Feature = { properties: { mag?: number; frp?: number } };
const [q, h] = await Promise.all([
  usgs.query({ lat: 37.5, lon: -122.1, radiusKm: 50 }),
  firms.hotspots({ bbox: [-123, 37, -121, 38] }),
]);
const big = (q.features as Feature[]).filter((f) => f.properties.mag! >= 5);
const hot = h.features.filter((f: Feature) => (f.properties.frp as number) > 10);
return { quakes: big.length, fires: hot.length };
`);
  expect(r).toMatchObject({ ok: true, images: [] });
  expect(JSON.parse(r.text)).toEqual({ quakes: 1, fires: 1 });
  expect(lines.filter((l) => / execute \d+ms ok$/.test(l))).toHaveLength(1);
});

test("a script written from the two signatures reads features and attribution", async () => {
  const { run } = setup();
  const r = await run(`
const [q, h] = await Promise.all([
  usgs.query({ lat: 37.5, lon: -122.1, radiusKm: 50, minMagnitude: 2 }),
  firms.hotspots({ bbox: [-123, 37, -121, 38], source: "VIIRS_NOAA20_NRT", days: 1 }),
]);
return {
  attribution: [q.attribution, h.attribution],
  places: q.features.map((f) => f.properties.place),
  fires: h.features.map((f) => [f.properties.acq_time, f.geometry.coordinates]),
};
`);
  expect(r.ok).toBe(true);
  expect(JSON.parse(r.text)).toEqual({
    attribution: [real[0]!.attribution, real[1]!.attribution],
    places: ["Big", "Small"],
    fires: [
      ["0130", [-122.1, 37.5]],
      ["0131", [-122.2, 37.6]],
    ],
  });
});

test.each([
  ["enum", "enum E { A }\nreturn E.A"],
  ["import", 'import x from "node:fs";\nreturn x'],
  ["namespace", "namespace N { export const a = 1 }\nreturn N.a"],
])("%s gives the subset error", async (_, code) => {
  const r = await setup().run(code);
  expect(r.ok).toBe(false);
  expect(r.text).toContain("No enums, namespaces, parameter properties or imports");
});

test("a thrown error reports the script's own line number", async () => {
  const r = await setup().run(`interface P {
  a: number;
  b: string;
}
const p: P = { a: 1, b: "x" };
throw new Error("boom " + p.b);`);
  expect(r.ok).toBe(false);
  expect(r.text).toMatch(/^Error: boom x\n.*script\.ts:6:/);
});

test("a value far over valueBytes is cut and noted", async () => {
  const { run } = setup();
  const r = await run('return "x".repeat(5_000_000)');
  const cap = configSchema.parse({}).limits.valueBytes;
  expect(r.ok).toBe(true);
  const [body, note] = r.text.split("\n");
  expect(Buffer.byteLength(body!)).toBe(cap);
  expect(note).toBe(`[value truncated at ${cap} bytes of 5000002]`);
});

test("valueBytes counts bytes, not characters", async () => {
  const { run } = setup({ config: { limits: { valueBytes: 100 } } });
  const r = await run('return "é".repeat(80)'); // 82 chars of JSON, 162 bytes
  expect(r.text).toContain("[value truncated at 100 bytes of 162]");
  expect(Buffer.byteLength(r.text.split("\n")[0]!)).toBeLessThanOrEqual(100);
});

test("a key assembled in the script is redacted in value, logs and error", async () => {
  const { run, lines } = setup();
  const make = 'const k = "fk/AB" + "+12=";\nconsole.log("key", k, encodeURIComponent(k));';
  const ok = await run(`${make}\nreturn { k, enc: encodeURIComponent(k) }`);
  const bad = await run(`${make}\nthrow new Error(k)`);
  expect(ok.ok).toBe(true);
  expect(bad.ok).toBe(false);
  for (const s of [ok.text, bad.text, ...ok.logs, ...bad.logs, ...lines]) {
    expect(s).not.toContain(KEY);
    expect(s).not.toContain(encodeURIComponent(KEY));
  }
  expect(ok.text).toContain("[REDACTED]");
  expect(ok.logs[0]).toBe("key [REDACTED] [REDACTED]");
  expect(bad.text).toContain("[REDACTED]");
});

test("an image op's ref comes back as base64 in images", async () => {
  const r = await setup().run("const r = await fake.img({});\nreturn r.features.length");
  expect(r).toMatchObject({
    ok: true,
    text: "1",
    images: [
      {
        data: Buffer.from([1, 2, 3]).toString("base64"),
        mimeType: "image/png",
        caption: "Cam 1 12:00",
      },
    ],
  });
});

test("each image's caption is a text block right before it in the MCP content", async () => {
  const r = await setup().run("await fake.img({});\nreturn 1");
  expect(executeContent(r)).toEqual([
    { type: "text", text: "1" },
    { type: "text", text: "Cam 1 12:00" },
    { type: "image", data: Buffer.from([1, 2, 3]).toString("base64"), mimeType: "image/png" },
  ]);
});

test("concurrent executes keep separate call counts", async () => {
  const { run } = setup({ config: { limits: { bridgeCalls: 3 } } });
  const calls = (n: number) =>
    `await Promise.all(Array.from({ length: ${n} }, (_, i) => fake.ping({ i })));\nreturn ${n}`;
  const [a, b, c] = await Promise.all([run(calls(3)), run(calls(3)), run(calls(4))]);
  expect(a).toMatchObject({ ok: true, text: "3" });
  expect(b).toMatchObject({ ok: true, text: "3" });
  expect(c.ok).toBe(false);
  expect(c.text).toContain("bridge call limit 3 reached");
});

const BRIEF_KEYS = [
  "adsb",
  "ais",
  "eonet",
  "firms",
  "gdacs",
  "news",
  "nifc",
  "nws",
  "openmeteo",
  "photon",
  "usgs",
];

/** Runs docs/brief.md offline; photon and nws answer as given, adsb never answers. */
async function runBrief(
  script: string,
  photon: () => Response,
  nws: () => Response,
): Promise<{ r: Awaited<ReturnType<typeof execute>>; urls: URL[] }> {
  const config = configSchema.parse({ sources: { adsb: { timeoutMs: 50 } } });
  const json = (v: unknown) => Response.json(v);
  const urls: URL[] = [];
  const host = createHost({
    config,
    sources: real,
    env: {},
    log: () => {},
    fetch: (async (input: URL, init?: RequestInit) => {
      const u = new URL(input);
      urls.push(u);
      switch (u.host) {
        case "photon.komoot.io":
          return photon();
        case "api.open-meteo.com":
        case "air-quality-api.open-meteo.com":
          return json({ current: { time: "2026-12-14T12:00", temperature_2m: 10 } });
        case "api.weather.gov":
          return nws();
        case "api.adsb.lol":
          return new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
          );
        case "news.google.com":
          return new Response("<rss><channel></channel></rss>");
        case "earthquake.usgs.gov":
        case "services3.arcgis.com":
        case "www.gdacs.org":
        case "eonet.gsfc.nasa.gov":
          return json({ features: [] });
      }
      throw new Error(`unexpected fetch ${u.host}`);
    }) as typeof fetch,
  });
  const r = await execute(script, {
    runtime,
    host,
    config,
    prelude: buildPrelude(real),
    log: () => {},
  });
  return { r, urls };
}

test("the documented brief degrades per source", async () => {
  const { r, urls } = await runBrief(
    briefScript("Paradise, California"),
    () =>
      Response.json({
        features: [
          {
            geometry: { type: "Point", coordinates: [-121.6, 39.76] },
            properties: { name: "Paradise", state: "California", country: "United States" },
          },
        ],
      }),
    () => new Response("not found", { status: 404 }),
  );
  expect(r.ok).toBe(true);
  const { sources } = JSON.parse(r.text);
  expect(Object.keys(sources).sort()).toEqual(BRIEF_KEYS);
  for (const id of ["nws", "firms", "ais"]) expect(sources[id].error).toBeTruthy();
  expect(sources.adsb).toMatchObject({ ok: true, n: 0, timedOut: true });
  for (const id of ["photon", "openmeteo", "usgs", "nifc", "gdacs", "eonet", "news"])
    expect(sources[id].n).toBeGreaterThanOrEqual(0);
  expect(sources.openmeteo.n).toBe(1);
  const q = urls.find((u) => u.host === "news.google.com")!.searchParams.get("q");
  expect(q).toBe("Paradise, California, United States when:1d");
});

test("the brief runs at an ocean point with no geocoder name and a failing geocoder", async () => {
  const script = briefScript("x")
    .replace('const PLACE = "x";', "const PLACE = null;")
    .replace("const POINT = null;", "const POINT = { lat: -40, lon: -120 };");
  for (const photon of [
    () => Response.json({ features: [] }),
    () => new Response("busy", { status: 429 }),
  ]) {
    const { r } = await runBrief(script, photon, () => new Response("bad", { status: 400 }));
    expect(r.ok).toBe(true);
    const out = JSON.parse(r.text);
    expect(Object.keys(out.sources).sort()).toEqual(BRIEF_KEYS);
    expect(out.place).toMatchObject({ label: "news", lat: -40, lon: -120 });
    expect(out.sources.nws.error).toBeTruthy();
  }
});
