import { z } from "zod";
import { bboxSchema, type Feature, type Source } from "./types.ts";

const STREAM = "wss://stream.aisstream.io/v0/stream";

const args = z.strictObject({
  bbox: bboxSchema,
});

/** Latest position per MMSI across runs; Map order is recency (oldest first). */
export const aisCache = new Map<number, { feature: Feature; at: number }>();

// "2026-12-14 18:33:10.99 +0000 UTC" (fraction length varies, up to nanoseconds).
function parseTime(s: unknown): string | null {
  const m =
    typeof s === "string" && /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(\.\d+)? \+0000 UTC$/.exec(s);
  if (!m) return null;
  const ms = Date.parse(`${m[1]}T${m[2]}${(m[3] ?? "").slice(0, 4)}Z`);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function toFeature(msg: unknown): Feature | undefined {
  const { MetaData: meta, Message: body } = (msg ?? {}) as {
    MetaData?: Record<string, unknown>;
    Message?: { PositionReport?: Record<string, unknown> };
  };
  const pr = body?.PositionReport;
  const mmsi = Number(meta?.MMSI ?? pr?.UserID);
  // Numbers only: Number(null) or Number("") would put a ship at 0,0.
  const pick = (a: unknown, b: unknown) =>
    typeof a === "number" ? a : typeof b === "number" ? b : NaN;
  const lat = pick(pr?.Latitude, meta?.latitude);
  const lon = pick(pr?.Longitude, meta?.longitude);
  if (!Number.isInteger(mmsi) || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return;
  const name = typeof meta?.ShipName === "string" ? meta.ShipName.replace(/@+/g, "").trim() : "";
  const sog = Number(pr?.Sog);
  const cog = Number(pr?.Cog);
  const nav = Number(pr?.NavigationalStatus);
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [lon, lat] },
    properties: {
      title: name || `MMSI ${mmsi}`,
      time: parseTime(meta?.time_utc),
      mmsi,
      // AIS sentinels: SOG 102.3 and COG 360 mean "not available".
      ...(name && { name }),
      ...(Number.isFinite(sog) && sog < 102.3 && { sogKt: sog }),
      ...(Number.isFinite(cog) && cog < 360 && { cog }),
      ...(Number.isInteger(nav) && { navStatus: nav }),
    },
  };
}

export const ais: Source = {
  id: "ais",
  description: "Live ship positions (AIS) in a bounding box, from AISStream.",
  attribution: "AIS data from AISStream.io",
  // None published.
  rateLimit: { requests: 1, perMs: 1000 },
  keyEnv: "AISSTREAM_API_KEY",
  ops: {
    vessels: {
      description:
        "Ships in bbox [west, south, east, north]. Listens to the live stream for a few seconds, so each new bbox is slow; sparse areas may return few or no ships. Positions seen recently by earlier calls are included.",
      signature:
        "ais.vessels(args: { bbox: [west: number, south: number, east: number, north: number] }): Promise<BridgeResult> // Point features; properties: { title, time (ISO UTC), mmsi, name?, sogKt?, cog?, navStatus? }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        if (!ctx.key) throw new Error("not configured: AISSTREAM_API_KEY");
        const key = ctx.key;
        ctx.addSecret(key);
        const { windowMs, positionTtlMs, maxVessels } = ctx.config.ais;
        // The deadline counts from the call, so socket setup time is inside the window.
        const deadline = Date.now() + windowMs;
        const [w, s, e, n] = a.bbox;
        let gotData = false;

        let authFailed = false;
        const failure = await new Promise<string | undefined>((resolve) => {
          // Node's WebSocket (undici) accepts a `headers` init; the DOM type does not know it.
          const ws = new WebSocket(STREAM, {
            headers: { "User-Agent": ctx.config.userAgent },
          } as unknown as string[]);
          ws.binaryType = "arraybuffer";
          let done = false;
          const finish = (why?: string) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            ctx.signal.removeEventListener("abort", onAbort);
            ws.close();
            resolve(why);
          };
          const onAbort = () => finish("ais: aborted");
          const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
          ctx.signal.addEventListener("abort", onAbort, { once: true });
          if (ctx.signal.aborted) onAbort();
          ws.onopen = () => {
            if (done) return;
            ws.send(
              JSON.stringify({
                APIKey: key,
                BoundingBoxes: [
                  [
                    [s, w],
                    [n, e],
                  ],
                ],
                FilterMessageTypes: ["PositionReport"],
              }),
            );
          };
          ws.onmessage = (ev: MessageEvent) => {
            if (done) return;
            let msg: unknown;
            try {
              const text =
                typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data);
              msg = JSON.parse(text);
            } catch {
              return;
            }
            const f = toFeature(msg);
            if (!f) return;
            gotData = true;
            const mmsi = f.properties.mmsi as number;
            aisCache.delete(mmsi);
            aisCache.set(mmsi, { feature: f, at: Date.now() });
            while (aisCache.size > maxVessels) aisCache.delete(aisCache.keys().next().value!);
          };
          // Code and reason only: never the sent payload.
          ws.onerror = () => finish("ais: stream error");
          ws.onclose = (ev: CloseEvent) => {
            // 1008 is a rejected key: never hide it behind cached ships.
            if (ev.code === 1008) authFailed = true;
            finish(`ais: stream closed (code ${ev.code}${ev.reason ? `, ${ev.reason}` : ""})`);
          };
        });

        const now = Date.now();
        for (const [mmsi, v] of aisCache) {
          if (now - v.at <= positionTtlMs) break;
          aisCache.delete(mmsi);
        }
        const inBox = [...aisCache.values()]
          .map((v) => v.feature)
          .filter((f) => {
            const [lon, lat] = (f.geometry as { coordinates: [number, number] }).coordinates;
            return lon >= w && lon <= e && lat >= s && lat <= n;
          });
        if (failure && (authFailed || (!gotData && inBox.length === 0))) throw new Error(failure);
        return inBox;
      },
    },
  },
};
