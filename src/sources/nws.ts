import { z } from "zod";
import type { Feature, Source } from "./types.ts";

const args = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});

const iso = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

export const nws: Source = {
  id: "nws",
  description: "US National Weather Service active alerts at a point (US only).",
  attribution: "Alerts from the U.S. National Weather Service (public domain).",
  // NWS publishes no number; 1 per second is a polite self-imposed ceiling.
  rateLimit: { requests: 1, perMs: 1000 },
  ops: {
    alerts: {
      description: "Active weather alerts covering a US point. Non-US points are rejected.",
      signature:
        "nws.alerts(args: { lat: number; lon: number }): Promise<BridgeResult> // features may have null geometry; properties: { title, time (ISO UTC), event, severity, urgency, expires, areaDesc, sender }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        const url = new URL("https://api.weather.gov/alerts/active");
        url.searchParams.set("point", `${a.lat.toFixed(4)},${a.lon.toFixed(4)}`);
        const res = await ctx.fetch(url, { headers: { Accept: "application/geo+json" } });
        if (!res.ok) throw new Error(`nws: HTTP ${res.status}`);
        const body = (await res.json()) as { features?: Feature[] };
        return (body.features ?? []).map((f) => {
          const p = f.properties;
          const str = (v: unknown) => (typeof v === "string" ? v : undefined);
          return {
            type: "Feature",
            geometry: f.geometry ?? null,
            properties: {
              title: str(p.headline) ?? str(p.event) ?? "Weather alert",
              time: iso(p.onset) ?? iso(p.sent),
              event: p.event,
              severity: p.severity,
              urgency: p.urgency,
              expires: iso(p.expires),
              areaDesc: p.areaDesc,
              sender: p.senderName,
            },
          };
        });
      },
    },
  },
};
