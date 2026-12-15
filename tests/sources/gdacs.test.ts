import { afterEach, expect, test, vi } from "vite-plus/test";
import { configSchema } from "../../src/config.ts";
import { gdacs } from "../../src/sources/gdacs.ts";
import { expectContract, stubCtx } from "../stub.ts";

afterEach(() => vi.useRealTimers());

const feat = (lon: number, lat: number, eventtype: string, country: string) => ({
  type: "Feature",
  geometry: { type: "Point", coordinates: [lon, lat] },
  properties: {
    eventtype,
    name: `${eventtype} ${country}`,
    description: "d",
    alertlevel: "Orange",
    country,
    fromdate: "2026-12-10T06:00:00",
    todate: "2026-12-12T06:00:00",
    url: { report: "https://example.test/r" },
  },
});
const body = JSON.stringify({
  features: [
    feat(10, 10, "EQ", "Nowhere"),
    feat(100, 50, "TC", "Far Land"),
    feat(120, -40, "FL", "Elsewhere"),
  ],
});
const run = (ctx: Parameters<typeof gdacs.ops.events.run>[1], extra = {}) =>
  gdacs.ops.events.run(
    gdacs.ops.events.args.parse({ lat: 10, lon: 10.1, radiusKm: 50, ...extra }),
    ctx,
  );

test("gdacs filters by radius or country, maps props, and memoizes by TTL", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-14T12:00:00Z") });
  const { ctx, urls } = stubCtx(() => new Response(body), {
    config: configSchema.parse({ gdacs: { listTtlMs: 1000 } }),
  });
  const near = await run(ctx);
  expect(near).toHaveLength(1);
  expect(near[0]!.properties).toMatchObject({
    kind: "EQ",
    level: "Orange",
    url: "https://example.test/r",
    time: "2026-12-10T06:00:00.000Z",
    to: "2026-12-12T06:00:00.000Z",
    country: "Nowhere",
  });
  expectContract(near);

  const withCountry = await run(ctx, { country: "far LAND" });
  expect(withCountry.map((f) => f.properties.kind)).toEqual(["EQ", "TC"]);
  expect(withCountry[1]!.properties.kind).toBe("TC");
  expect(urls).toHaveLength(1);

  vi.advanceTimersByTime(1000);
  await run(ctx);
  expect(urls).toHaveLength(2);
  expect(urls[0]!.searchParams.get("eventlist")).toBe("EQ;TC;FL;VO;DR;WF");
});
