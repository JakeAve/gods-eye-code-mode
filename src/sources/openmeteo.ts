import { z } from "zod";
import type { Feature, OpContext, Source } from "./types.ts";

const args = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});

type Current = Record<string, unknown> & { time?: string };

async function current(url: URL, ctx: OpContext): Promise<Current> {
  const res = await ctx.fetch(url);
  if (!res.ok) throw new Error(`openmeteo: HTTP ${res.status}`);
  const body = (await res.json()) as { current?: Current };
  if (!body.current) throw new Error("openmeteo: no current block");
  return body.current;
}

function iso(t: unknown): string | null {
  if (typeof t !== "string") return null;
  const d = new Date(t + "Z"); // timezone=GMT yields zoneless strings
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export const openmeteo: Source = {
  id: "openmeteo",
  description: "Open-Meteo current weather plus CAMS air quality for any point on Earth.",
  attribution:
    "Weather data by Open-Meteo.com (CC BY 4.0). Air quality: Copernicus Atmosphere Monitoring Service (CAMS).",
  // Published 600/min; each call makes 2 requests.
  rateLimit: { requests: 300, perMs: 60_000 },
  ops: {
    current: {
      description: "Current weather and modelled air quality at a point.",
      signature:
        "openmeteo.current(args: { lat: number; lon: number }): Promise<BridgeResult> // one Point feature; properties: { title, time (ISO UTC), tempC, rh, precipMm, wmoCode, windKmh, windDir, aqiUs?, pm25?, pm10?, o3?, no2? }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        const wx = new URL("https://api.open-meteo.com/v1/forecast");
        const aq = new URL("https://air-quality-api.open-meteo.com/v1/air-quality");
        for (const u of [wx, aq]) {
          u.searchParams.set("latitude", String(a.lat));
          u.searchParams.set("longitude", String(a.lon));
          u.searchParams.set("timezone", "GMT");
        }
        wx.searchParams.set(
          "current",
          "temperature_2m,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,wind_direction_10m",
        );
        aq.searchParams.set("domains", "cams_global");
        aq.searchParams.set("current", "us_aqi,pm2_5,pm10,ozone,nitrogen_dioxide");
        const [w, q] = await Promise.all([
          current(wx, ctx),
          // AQ is optional: its failure drops the AQ props, not the feature.
          current(aq, ctx).catch(() => null),
        ]);
        const feature: Feature = {
          type: "Feature",
          geometry: { type: "Point", coordinates: [a.lon, a.lat] },
          properties: {
            title: "Current conditions",
            time: iso(w.time),
            tempC: w.temperature_2m,
            rh: w.relative_humidity_2m,
            precipMm: w.precipitation,
            wmoCode: w.weather_code,
            windKmh: w.wind_speed_10m,
            windDir: w.wind_direction_10m,
            ...(q && {
              aqiUs: q.us_aqi,
              pm25: q.pm2_5,
              pm10: q.pm10,
              o3: q.ozone,
              no2: q.nitrogen_dioxide,
            }),
          },
        };
        return [feature];
      },
    },
  },
};
