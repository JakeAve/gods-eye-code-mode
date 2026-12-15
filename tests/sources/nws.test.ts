import { expect, test } from "vite-plus/test";
import { nws } from "../../src/sources/nws.ts";
import { expectContract, stubCtx } from "../stub.ts";

const op = nws.ops.alerts!;
const alert = (p: Record<string, unknown>, geometry: unknown = null) => ({
  type: "Feature",
  geometry,
  properties: {
    event: "Flood Watch",
    severity: "Moderate",
    urgency: "Future",
    areaDesc: "X",
    senderName: "NWS Y",
    ...p,
  },
});

test("builds the URL and headers; offset onset becomes UTC; null geometry survives", async () => {
  const body = {
    features: [
      alert({
        headline: "H",
        onset: "2026-12-14T07:00:00-05:00",
        sent: "2026-12-14T00:00:00Z",
        expires: "2026-12-15T00:00:00-05:00",
      }),
      alert({ sent: "2026-12-14T00:00:00Z" }),
    ],
  };
  const { ctx, urls, inits } = stubCtx(() => new Response(JSON.stringify(body)));
  const out = await op.run(op.args.parse({ lat: 40.7, lon: -74 }), ctx);
  expect(urls[0]!.origin + urls[0]!.pathname).toBe("https://api.weather.gov/alerts/active");
  expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({ point: "40.7000,-74.0000" });
  expect(inits[0]).toEqual({ headers: { Accept: "application/geo+json" } });
  expect(out).toHaveLength(2);
  expect(out[0]!.geometry).toBeNull();
  expect(out[0]!.properties).toMatchObject({
    title: "H",
    time: "2026-12-14T12:00:00.000Z",
    expires: "2026-12-15T05:00:00.000Z",
    sender: "NWS Y",
  });
  expect(out[1]!.properties).toMatchObject({
    title: "Flood Watch",
    time: "2026-12-14T00:00:00.000Z",
  });
  expectContract(out);
});

test("an HTTP error rejects", async () => {
  const { ctx } = stubCtx(() => new Response("", { status: 404 }));
  await expect(op.run({ lat: 0, lon: 0 }, ctx)).rejects.toThrow("nws: HTTP 404");
});
