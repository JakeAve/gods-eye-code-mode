import { expect, test } from "vite-plus/test";
import { openmeteo } from "../../src/sources/openmeteo.ts";
import { expectContract, stubCtx } from "../stub.ts";

const wx = {
  current: {
    time: "2026-12-14T12:00",
    temperature_2m: 3.5,
    relative_humidity_2m: 80,
    precipitation: 0.2,
    weather_code: 61,
    wind_speed_10m: 12,
    wind_direction_10m: 270,
  },
};
const aq = {
  current: {
    time: "2026-12-14T12:00",
    us_aqi: 42,
    pm2_5: 9,
    pm10: 14,
    ozone: 60,
    nitrogen_dioxide: 11,
  },
};
const args = openmeteo.ops.current!.args.parse({ lat: 40.5, lon: -111.9 });

test("builds both URLs and merges weather with air quality", async () => {
  const { ctx, urls } = stubCtx((u) => Response.json(u.hostname.startsWith("air") ? aq : wx));
  const out = await openmeteo.ops.current!.run(args, ctx);
  const w = urls.find((u) => u.hostname === "api.open-meteo.com")!;
  const q = urls.find((u) => u.hostname === "air-quality-api.open-meteo.com")!;
  expect(w.pathname).toBe("/v1/forecast");
  expect(w.searchParams.get("timezone")).toBe("GMT");
  expect(w.searchParams.get("latitude")).toBe("40.5");
  expect(q.pathname).toBe("/v1/air-quality");
  expect(q.searchParams.get("domains")).toBe("cams_global");
  expect(out).toHaveLength(1);
  expect(out[0]!.properties).toMatchObject({
    title: "Current conditions",
    time: "2026-12-14T12:00:00.000Z",
    tempC: 3.5,
    windKmh: 12,
    aqiUs: 42,
    no2: 11,
  });
  expectContract(out);
});

test("air quality failure still returns the weather feature", async () => {
  const { ctx } = stubCtx((u) =>
    u.hostname.startsWith("air") ? new Response("no", { status: 500 }) : Response.json(wx),
  );
  const out = await openmeteo.ops.current!.run(args, ctx);
  expect(out).toHaveLength(1);
  expect(out[0]!.properties.tempC).toBe(3.5);
  expect("aqiUs" in out[0]!.properties).toBe(false);
  expectContract(out);
});

test("args reject out-of-range and extra keys", () => {
  const s = openmeteo.ops.current!.args;
  expect(s.safeParse({ lat: 91, lon: 0 }).success).toBe(false);
  expect(s.safeParse({ lat: 0, lon: -181 }).success).toBe(false);
  expect(s.safeParse({ lat: 0, lon: 0, x: 1 }).success).toBe(false);
});
