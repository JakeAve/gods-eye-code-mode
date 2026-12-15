import { z } from "zod";
import type { Feature, OpContext, Source } from "./types.ts";

const search = z.strictObject({
  query: z.string().min(1).max(200),
  limit: z.number().int().min(1).max(10).default(5),
});
const reverse = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});

type PhotonFeature = {
  geometry?: unknown;
  properties?: Record<string, unknown>;
};

function map(body: { features?: PhotonFeature[] }): Feature[] {
  return (body.features ?? []).map((f) => {
    const p = f.properties ?? {};
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const name = str(p.name);
    const state = str(p.state);
    const country = str(p.country);
    // Photon extent is [w, n, e, s]; bbox is [w, s, e, n].
    const e = p.extent;
    const bbox = Array.isArray(e) && e.length === 4 ? [e[0], e[3], e[2], e[1]] : undefined;
    return {
      type: "Feature",
      geometry: f.geometry ?? null,
      properties: {
        title: [name, state, country].filter(Boolean).join(", ") || "Place",
        time: null,
        name,
        country,
        countrycode: str(p.countrycode),
        state,
        type: str(p.type),
        bbox,
      },
    };
  });
}

async function get(url: URL, ctx: OpContext) {
  const res = await ctx.fetch(url);
  if (!res.ok) throw new Error(`photon: HTTP ${res.status}`);
  return map((await res.json()) as { features?: PhotonFeature[] });
}

export const photon: Source = {
  id: "photon",
  description: "Photon geocoder over OpenStreetMap: place name to coordinates and back.",
  attribution: "Geocoding © OpenStreetMap contributors (ODbL), Photon by komoot",
  // Fair use, no published limit; 1 per second.
  rateLimit: { requests: 1, perMs: 1000 },
  ops: {
    search: {
      description: "Forward geocode free text to up to limit places.",
      signature:
        "photon.search(args: { query: string; limit?: number }): Promise<BridgeResult> // Point features; properties: { title, time: null, name, country, countrycode, state?, type, bbox?: [w,s,e,n] }",
      args: search,
      run(a: z.infer<typeof search>, ctx) {
        const url = new URL("https://photon.komoot.io/api");
        url.searchParams.set("q", a.query);
        url.searchParams.set("limit", String(a.limit));
        return get(url, ctx);
      },
    },
    reverse: {
      description: "Reverse geocode a point to the nearest place.",
      signature:
        "photon.reverse(args: { lat: number; lon: number }): Promise<BridgeResult> // same properties as search",
      args: reverse,
      run(a: z.infer<typeof reverse>, ctx) {
        const url = new URL("https://photon.komoot.io/reverse");
        url.searchParams.set("lat", String(a.lat));
        url.searchParams.set("lon", String(a.lon));
        return get(url, ctx);
      },
    },
  },
};
