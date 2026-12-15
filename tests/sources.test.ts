import { afterEach, expect, test, vi } from "vite-plus/test";
import { configSchema } from "../src/config.ts";
import { firms } from "../src/sources/firms.ts";
import { sources } from "../src/sources/index.ts";
import type { OpContext } from "../src/sources/types.ts";
import { usgs } from "../src/sources/usgs.ts";

function stub(body: string, key?: string) {
  const urls: URL[] = [];
  const ctx: OpContext = {
    fetch: async (url) => {
      urls.push(url);
      return new Response(body);
    },
    key,
    signal: new AbortController().signal,
    putImage: () => "",
    addSecret: () => {},
    config: configSchema.parse({}),
  };
  return { ctx, urls };
}

afterEach(() => vi.useRealTimers());

test("usgs builds the FDSN URL and maps features", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-14T12:00:00Z") });
  const body = JSON.stringify({
    features: [
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [-122.1, 37.5, 8.2] },
        properties: {
          mag: 4.1,
          place: "X",
          time: 1,
          url: "u",
          tsunami: 0,
          title: "M 4.1",
          extra: 1,
        },
      },
    ],
  });
  const { ctx, urls } = stub(body);
  const args = usgs.ops.query!.args.parse({
    lat: 37,
    lon: -122,
    radiusKm: 100,
    sinceHours: 6,
    minMagnitude: 3,
  });
  const out = await usgs.ops.query!.run(args, ctx);
  const u = urls[0]!;
  expect(u.origin + u.pathname).toBe("https://earthquake.usgs.gov/fdsnws/event/1/query");
  expect(Object.fromEntries(u.searchParams)).toEqual({
    format: "geojson",
    latitude: "37",
    longitude: "-122",
    maxradiuskm: "100",
    starttime: "2026-12-14T06:00:00.000Z",
    orderby: "time",
    limit: "100",
    minmagnitude: "3",
  });
  expect(out).toEqual([
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [-122.1, 37.5, 8.2] },
      properties: {
        mag: 4.1,
        place: "X",
        time: 1,
        url: "u",
        tsunami: 0,
        depthKm: 8.2,
        title: "M 4.1",
      },
    },
  ]);
});

test("firms puts the key in the path and parses CSV", async () => {
  const csv =
    "latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight\n" +
    "34.5,-118.2,330.1,0.4,0.4,2026-12-14,0042,N20,VIIRS,n,2.0NRT,290.2,5.5,N\n";
  const { ctx, urls } = stub(csv, "KEY123");
  const args = firms.ops.hotspots!.args.parse({ bbox: [-119, 34, -118, 35], days: 2 });
  const out = await firms.ops.hotspots!.run(args, ctx);
  expect(urls[0]!.href).toBe(
    "https://firms.modaps.eosdis.nasa.gov/api/area/csv/KEY123/VIIRS_NOAA20_NRT/-119,34,-118,35/2",
  );
  expect(out).toHaveLength(1);
  expect(out[0]!.geometry).toEqual({ type: "Point", coordinates: [-118.2, 34.5] });
  expect(out[0]!.properties).toMatchObject({
    acq_time: "0042",
    confidence: "n",
    frp: 5.5,
    bright_ti4: 330.1,
  });
});

test("firms rejects a missing key and a non-CSV body", async () => {
  const args = firms.ops.hotspots!.args.parse({ bbox: [0, 0, 1, 1] });
  await expect(firms.ops.hotspots!.run(args, stub("").ctx)).rejects.toThrow(
    "not configured: FIRMS_MAP_KEY",
  );
  await expect(firms.ops.hotspots!.run(args, stub("Invalid MAP_KEY", "k").ctx)).rejects.toThrow(
    "not CSV",
  );
});

test("arg schemas reject bad input", () => {
  const q = usgs.ops.query!.args;
  expect(q.safeParse({ lat: 91, lon: 0, radiusKm: 10 }).success).toBe(false);
  expect(q.safeParse({ lat: 0, lon: 181, radiusKm: 10 }).success).toBe(false);
  expect(q.safeParse({ lat: 0, lon: 0, radiusKm: 10, extra: 1 }).success).toBe(false);
  const h = firms.ops.hotspots!.args;
  expect(h.safeParse({ bbox: [0, 0, 1, 1], source: "world" }).success).toBe(false);
  expect(h.safeParse({ bbox: [0, 0, 1, 91] }).success).toBe(false);
  expect(h.safeParse({ bbox: [0, 0, 1, 1], days: 6 }).success).toBe(false);
  expect(h.safeParse({ bbox: [0, 0, 1, 1], extra: 1 }).success).toBe(false);
});

test("index contains usgs, firms and the show-me sources", () => {
  expect(sources.map((s) => s.id)).toEqual(
    expect.arrayContaining([
      "usgs",
      "firms",
      "caltrans",
      "wsdot",
      "drivebc",
      "tfl",
      "deldot",
      "worldview",
      "sentinel2",
      "vessels",
      "aircraft",
    ]),
  );
});
