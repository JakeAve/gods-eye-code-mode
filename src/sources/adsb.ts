import { z } from "zod";
import type { Feature, Source } from "./types.ts";

const args = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  radiusKm: z.number().positive().max(463), // 250 nm, the API's cap
});

type Ac = {
  hex?: string;
  flight?: string;
  r?: string;
  t?: string;
  alt_baro?: number | "ground";
  gs?: number;
  track?: number;
  lat?: number;
  lon?: number;
  seen_pos?: number;
  dbFlags?: number;
};

const num = (v: unknown) => (typeof v === "number" ? v : undefined);

export const adsb: Source = {
  id: "adsb",
  description: "Live aircraft (ADS-B) within a radius of a point, from adsb.lol.",
  attribution: "adsb.lol, ODbL 1.0",
  rateLimit: { requests: 1, perMs: 1000 },
  ops: {
    aircraft: {
      description: "Aircraft currently reporting a position within radiusKm of a point.",
      signature:
        'adsb.aircraft(args: { lat: number; lon: number; radiusKm: number /* <= 463 */ }): Promise<BridgeResult> // Point features; properties: { title, time (ISO UTC), hex, callsign?, reg?, type?, altFt?: number | "ground", speedKt?, track?, military }. Query strings passed to other sources must not start with `word:`.',
      args,
      async run(a: z.infer<typeof args>, ctx) {
        const nm = Math.ceil(a.radiusKm / 1.852);
        const url = new URL(
          `https://api.adsb.lol/v2/lat/${a.lat.toFixed(4)}/lon/${a.lon.toFixed(4)}/dist/${nm}`,
        );
        const res = await ctx.fetch(url);
        if (!res.ok) throw new Error(`adsb: HTTP ${res.status}`);
        const body = (await res.json()) as { ac?: Ac[]; now?: number };
        const wall = Date.now();
        const now =
          typeof body.now === "number" && Math.abs(body.now - wall) <= 86_400_000 ? body.now : wall;
        const out: Feature[] = [];
        for (const ac of body.ac ?? []) {
          if (
            typeof ac.hex !== "string" ||
            typeof ac.lat !== "number" ||
            typeof ac.lon !== "number"
          )
            continue;
          const flight = typeof ac.flight === "string" ? ac.flight.trim() : "";
          out.push({
            type: "Feature",
            geometry: { type: "Point", coordinates: [ac.lon, ac.lat] },
            properties: {
              title: flight || ac.r || ac.hex,
              time: new Date(now - (num(ac.seen_pos) ?? 0) * 1000).toISOString(),
              hex: ac.hex,
              callsign: flight || undefined,
              reg: ac.r,
              type: ac.t,
              altFt: ac.alt_baro === "ground" ? "ground" : num(ac.alt_baro),
              speedKt: num(ac.gs),
              track: num(ac.track),
              military: ((num(ac.dbFlags) ?? 0) & 1) === 1,
            },
          });
        }
        return out;
      },
    },
  },
};
