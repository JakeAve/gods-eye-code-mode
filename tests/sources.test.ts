import { afterEach, expect, test, vi } from "vite-plus/test";
import { ais } from "../src/sources/ais.ts";
import { eonet } from "../src/sources/eonet.ts";
import { firms } from "../src/sources/firms.ts";
import { sources } from "../src/sources/index.ts";
import { nifc } from "../src/sources/nifc.ts";
import { usgs } from "../src/sources/usgs.ts";
import { expectContract, stubCtx } from "./stub.ts";

const stub = (body: string, key?: string) => stubCtx(() => new Response(body), { key });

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
          time: 1_765_713_600_000,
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
        time: "2025-12-14T12:00:00.000Z",
        url: "u",
        tsunami: 0,
        depthKm: 8.2,
        title: "M 4.1",
      },
    },
  ]);
  expectContract(out);
});

test("firms puts the key in the path and parses CSV", async () => {
  const csv =
    "latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight\n" +
    "34.5,-118.2,330.1,0.4,0.4,2026-12-14,0042,N20,VIIRS,n,2.0NRT,290.2,5.5,N\n" +
    "34.6,-118.3,331.0,0.4,0.4,2026-12-14,956,N20,VIIRS,h,2.0NRT,291.0,7.1,D\n";
  const { ctx, urls } = stub(csv, "KEY123");
  const args = firms.ops.hotspots!.args.parse({ bbox: [-119, 34, -118, 35], days: 2 });
  const out = await firms.ops.hotspots!.run(args, ctx);
  expect(urls[0]!.href).toBe(
    "https://firms.modaps.eosdis.nasa.gov/api/area/csv/KEY123/VIIRS_NOAA20_NRT/-119,34,-118,35/2",
  );
  expect(out).toHaveLength(2);
  expect(out[0]!.geometry).toEqual({ type: "Point", coordinates: [-118.2, 34.5] });
  expect(out[0]!.properties).toMatchObject({
    title: "Fire hotspot",
    time: "2026-12-14T00:42:00.000Z",
    acq_date: "2026-12-14",
    acq_time: "0042",
    confidence: "n",
    frp: 5.5,
    bright_ti4: 330.1,
  });
  expect(out[1]!.properties).toMatchObject({ time: "2026-12-14T09:56:00.000Z", acq_time: "956" });
  expectContract(out);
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
  for (const op of [h, ais.ops.vessels!.args, eonet.ops.events!.args, nifc.ops.perimeters!.args]) {
    expect(op.safeParse({ bbox: [170, 0, -170, 1] }).success).toBe(false); // west > east
    expect(op.safeParse({ bbox: [0, 1, 1, 0] }).success).toBe(false); // south > north
  }
});

test("index contains every source once", () => {
  const ids = sources.map((s) => s.id);
  expect(ids).toEqual(
    expect.arrayContaining([
      "usgs",
      "firms",
      "photon",
      "news",
      "ais",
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
  expect(new Set(ids).size).toBe(ids.length);
});
