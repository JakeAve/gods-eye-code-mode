import { afterEach, expect, test, vi } from "vite-plus/test";
import { adsb } from "../../src/sources/adsb.ts";
import { expectContract, stubCtx } from "../stub.ts";

afterEach(() => vi.useRealTimers());

test("adsb converts km to nm, maps ground and military", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-14T12:00:00Z") });
  const now = Date.now();
  const body = {
    now,
    ac: [
      {
        hex: "a1",
        flight: "UAL12  ",
        r: "N1",
        t: "B738",
        alt_baro: "ground",
        gs: 5,
        lat: 1,
        lon: 2,
        seen_pos: 2,
        dbFlags: 1,
      },
      { hex: "b2", alt_baro: 35000, lat: 3, lon: 4 },
      { hex: "c3" }, // no position: skipped
    ],
  };
  const { ctx, urls } = stubCtx(() => new Response(JSON.stringify(body)));
  const out = await adsb.ops.aircraft!.run(
    adsb.ops.aircraft!.args.parse({ lat: 40.5, lon: -74, radiusKm: 100 }),
    ctx,
  );
  expect(urls[0]!.pathname).toBe("/v2/lat/40.5000/lon/-74.0000/dist/54");
  expect(out).toHaveLength(2);
  expect(out[0]!.properties).toMatchObject({
    title: "UAL12",
    time: "2026-12-14T11:59:58.000Z",
    altFt: "ground",
    military: true,
    reg: "N1",
  });
  expect(out[1]!.properties).toMatchObject({ title: "b2", altFt: 35000, military: false });
  expectContract(out);
});

test("adsb falls back to Date.now when now is implausible, and caps radius", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-14T12:00:00Z") });
  const { ctx } = stubCtx(
    () => new Response(JSON.stringify({ now: 1, ac: [{ hex: "a", lat: 0, lon: 0 }] })),
  );
  const out = await adsb.ops.aircraft!.run({ lat: 0, lon: 0, radiusKm: 10 }, ctx);
  expect(out[0]!.properties.time).toBe("2026-12-14T12:00:00.000Z");
  expect(adsb.ops.aircraft!.args.safeParse({ lat: 0, lon: 0, radiusKm: 464 }).success).toBe(false);
});

test("adsb nulls an out-of-range time instead of failing the op", async () => {
  const { ctx } = stubCtx(
    () => new Response(JSON.stringify({ ac: [{ hex: "a", lat: 0, lon: 0, seen_pos: 1e15 }] })),
  );
  const out = await adsb.ops.aircraft!.run({ lat: 0, lon: 0, radiusKm: 10 }, ctx);
  expect(out[0]!.properties.time).toBeNull();
});
