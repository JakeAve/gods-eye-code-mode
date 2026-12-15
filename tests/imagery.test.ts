import { expect, test } from "vite-plus/test";
import { configSchema } from "../src/config.ts";
import { sentinel2 } from "../src/sources/sentinel2.ts";
import type { OpContext } from "../src/sources/types.ts";
import { worldview } from "../src/sources/worldview.ts";

const BIG = new Uint8Array(5000).fill(1);
BIG.set([0xff, 0xd8, 0xff]);
const BLANK = new Uint8Array([0xff, 0xd8, 0xff, 0, 0]);

function mk(respond: (url: URL, init?: RequestInit) => Response) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  const images: string[] = [];
  const ctx: OpContext = {
    fetch: async (url, init) => {
      calls.push({ url, init });
      return respond(url, init);
    },
    signal: new AbortController().signal,
    putImage: (_b, m) => (images.push(m), `img${images.length}`),
    addSecret: () => {},
    config: configSchema.parse({}),
  };
  return { ctx, calls, images };
}
const snap = worldview.ops.snapshot;
const prev = sentinel2.ops.preview;
const bbox = [10, 40, 12, 41];

test("worldview: exact URL, BBOX lat first, aspect scaled by cos(lat)", async () => {
  const { ctx, calls, images } = mk(() => new Response(BIG));
  const [f] = await snap.run(snap.args.parse({ bbox, date: "2026-12-10" }), ctx);
  expect(calls).toHaveLength(1);
  const u = calls[0]!.url;
  expect(u.origin + u.pathname).toBe("https://wvs.earthdata.nasa.gov/api/v1/snapshot");
  expect(u.search).toBe(
    "?REQUEST=GetSnapshot&LAYERS=VIIRS_NOAA20_CorrectedReflectance_TrueColor&CRS=EPSG%3A4326&TIME=2026-12-10&BBOX=40%2C10%2C41%2C12&WIDTH=512&HEIGHT=337&FORMAT=image%2Fjpeg",
  );
  expect(images).toEqual(["image/jpeg"]);
  expect(f!.properties).toMatchObject({ ref: "img1", date: "2026-12-10" });
  expect(String(f!.properties.caption)).toContain("2026-12-10");
  expect(String(f!.properties.caption)).toContain("NASA Worldview");
});

test("worldview: blank probe steps to next layer, then back a day", async () => {
  const seen: string[] = [];
  const { ctx } = mk((u) => {
    seen.push(
      `${u.searchParams.get("TIME")} ${u.searchParams.get("LAYERS")!.split("_")[0]}${u.searchParams.get("LAYERS")!.split("_")[1]}`,
    );
    return new Response(seen.length === 5 ? BIG : BLANK);
  });
  const [f] = await snap.run(snap.args.parse({ bbox, date: "2026-12-10" }), ctx);
  expect(seen).toEqual([
    "2026-12-10 VIIRSNOAA20",
    "2026-12-10 VIIRSNOAA21",
    "2026-12-10 MODISAqua",
    "2026-12-09 VIIRSNOAA20",
    "2026-12-09 VIIRSNOAA21",
  ]);
  expect(f!.properties).toMatchObject({
    date: "2026-12-09",
    layer: "VIIRS_NOAA21_CorrectedReflectance_TrueColor",
  });
});

test("worldview: stops at worldviewMaxProbes; explicit layer skips the chain", async () => {
  const { ctx, calls } = mk(() => new Response(BLANK));
  await expect(snap.run(snap.args.parse({ bbox, date: "2026-12-10" }), ctx)).rejects.toThrow(
    /within 6 requests/,
  );
  expect(calls).toHaveLength(6);
  const t = mk(() => new Response(BLANK));
  await expect(
    snap.run(snap.args.parse({ bbox, layer: "MODIS_Terra_CorrectedReflectance_TrueColor" }), t.ctx),
  ).rejects.toThrow(/within 6 requests/);
  expect(new Set(t.calls.map((c) => c.url.searchParams.get("LAYERS")))).toEqual(
    new Set(["MODIS_Terra_CorrectedReflectance_TrueColor"]),
  );
  expect(t.calls).toHaveLength(6);
});

test("worldview: dateline-crossing bbox and bad dates fail the schema", () => {
  expect(snap.args.safeParse({ bbox: [170, 0, -170, 10] }).success).toBe(false);
  expect(snap.args.safeParse({ bbox, date: "2026-02-30" }).success).toBe(false);
  expect(snap.args.safeParse({ bbox, date: "2026-12-10" }).success).toBe(true);
});

const item = (href: string) => ({
  features: [
    {
      id: "S2A_T32TQM_20261210_0_L2A",
      properties: { datetime: "2026-12-10T10:00:00Z", "eo:cloud_cover": 3.2 },
      assets: { thumbnail: { href } },
    },
  ],
});
const GOOD = "https://sentinel-cogs.s3.us-west-2.amazonaws.com/x/thumb.jpg";

test("sentinel2: exact STAC body, one image, caption names date and source", async () => {
  const { ctx, calls, images } = mk((u) =>
    u.pathname === "/v1/search" ? Response.json(item(GOOD)) : new Response(BIG),
  );
  const [f] = await prev.run(prev.args.parse({ lat: 41, lon: 12, date: "2026-12-14" }), ctx);
  expect(calls[0]!.url.href).toBe("https://earth-search.aws.element84.com/v1/search");
  expect(calls[0]!.init?.method).toBe("POST");
  expect(JSON.parse(calls[0]!.init!.body as string)).toEqual({
    collections: ["sentinel-2-l2a"],
    intersects: { type: "Point", coordinates: [12, 41] },
    datetime: "2026-11-14T00:00:00Z/2026-12-14T23:59:59Z",
    query: { "eo:cloud_cover": { lte: 20 } },
    sortby: [{ field: "properties.datetime", direction: "desc" }],
    limit: 5,
  });
  expect(calls[1]!.url.href).toBe(GOOD);
  expect(images).toEqual(["image/jpeg"]);
  expect(f!.properties).toMatchObject({
    ref: "img1",
    date: "2026-12-10",
    sceneId: "S2A_T32TQM_20261210_0_L2A",
    cloudPct: 3.2,
    attribution: "Contains modified Copernicus Sentinel data 2026 (Element 84 Earth Search)",
  });
  expect(String(f!.properties.caption)).toMatch(/2026-12-10.*110 km tile.*320 m\/px/);
});

test("sentinel2: off-host or look-alike thumbnails are refused; no scene is a clear error", async () => {
  for (const href of [
    "https://evil.test/thumb.jpg",
    "http://sentinel-cogs.s3.us-west-2.amazonaws.com/x.jpg",
    "https://sentinel-cogs.s3.us-west-2.amazonaws.com.evil.test/x.jpg",
    "https://sentinel-cogs.s3.us-west-2.amazonaws.com@evil.test/x.jpg",
  ]) {
    const { ctx, calls } = mk(() => Response.json(item(href)));
    await expect(prev.run(prev.args.parse({ lat: 1, lon: 1 }), ctx)).rejects.toThrow(/not allowed/);
    expect(calls).toHaveLength(1);
  }
  const { ctx } = mk(() => Response.json({ features: [] }));
  await expect(prev.run(prev.args.parse({ lat: 1, lon: 1 }), ctx)).rejects.toThrow(/no scene/);
});

test("worldview: a failed probe counts and the chain goes on; all failing throws the last reason", async () => {
  let n = 0;
  const { ctx } = mk(() => (++n === 1 ? new Response("", { status: 503 }) : new Response(BIG)));
  const [f] = await snap.run(snap.args.parse({ bbox, date: "2026-12-10" }), ctx);
  expect(f!.properties.layer).toBe("VIIRS_NOAA21_CorrectedReflectance_TrueColor");
  const down = mk(() => new Response("", { status: 500 }));
  await expect(snap.run(snap.args.parse({ bbox, date: "2026-12-10" }), down.ctx)).rejects.toThrow(
    "worldview: HTTP 500",
  );
  expect(down.calls).toHaveLength(6);
});
