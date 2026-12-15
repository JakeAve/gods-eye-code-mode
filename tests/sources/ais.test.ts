import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { createHost } from "../../src/bridge.ts";
import { configSchema } from "../../src/config.ts";
import { ais, aisCache } from "../../src/sources/ais.ts";
import { expectContract, stubCtx } from "../stub.ts";

const KEY = "SECRET-AIS-KEY-123";

/** Offline stand-in for the global WebSocket; the test drives every event. */
class Fake {
  static all: Fake[] = [];
  static open = 0;
  static maxOpen = 0;
  readyState = 0;
  binaryType = "blob";
  sent: string[] = [];
  closed = false;
  onopen?: () => void;
  onmessage?: (ev: { data: unknown }) => void;
  onerror?: () => void;
  onclose?: (ev: { code: number; reason: string }) => void;
  constructor(
    public url: string,
    public init: unknown,
  ) {
    Fake.all.push(this);
    Fake.maxOpen = Math.max(Fake.maxOpen, ++Fake.open);
  }
  send(s: string) {
    this.sent.push(s);
  }
  close() {
    if (!this.closed) Fake.open--;
    this.closed = true;
    this.readyState = 3;
  }
  serverOpen() {
    this.readyState = 1;
    this.onopen?.();
  }
  push(mmsi: number, lon: number, lat: number, extra: Record<string, unknown> = {}) {
    const data = JSON.stringify({
      MessageType: "PositionReport",
      MetaData: {
        MMSI: mmsi,
        ShipName: "TEST SHIP   @@",
        time_utc: "2026-12-14 18:33:10.99 +0000 UTC",
      },
      Message: {
        PositionReport: {
          Latitude: lat,
          Longitude: lon,
          Sog: 12.5,
          Cog: 360,
          NavigationalStatus: 0,
          ...extra,
        },
      },
    });
    // AISStream frames arrive as binary.
    this.onmessage?.({ data: new TextEncoder().encode(data).buffer });
  }
  serverClose(code: number, reason = "") {
    this.onclose?.({ code, reason });
  }
}

const last = () => Fake.all.at(-1)!;
const run = (bbox: number[], ctx = stubCtx(() => new Response(), { key: KEY }).ctx) =>
  ais.ops.vessels!.run(ais.ops.vessels!.args.parse({ bbox }), ctx);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-14T18:33:00Z") });
  vi.stubGlobal("WebSocket", Fake);
  Fake.all = [];
  Fake.open = Fake.maxOpen = 0;
  aisCache.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("subscribes with the key, [[s,w],[n,e]] corners and the generic UA", async () => {
  const added: string[] = [];
  const { ctx } = stubCtx(() => new Response(), { key: KEY });
  ctx.addSecret = (s) => added.push(s);
  const p = run([-10, 40, 5, 50], ctx);
  last().serverOpen();
  expect(last().url).toBe("wss://stream.aisstream.io/v0/stream");
  expect(last().init).toEqual({ headers: { "User-Agent": ctx.config.userAgent } });
  expect(JSON.parse(last().sent[0]!)).toEqual({
    APIKey: KEY,
    BoundingBoxes: [
      [
        [40, -10],
        [50, 5],
      ],
    ],
    FilterMessageTypes: ["PositionReport"],
  });
  expect(added).toEqual([KEY]);
  await vi.advanceTimersByTimeAsync(10_000);
  await p;
});

test("returns positions seen inside the window (measured from the call) and closes", async () => {
  const p = run([-10, 40, 5, 50]);
  await vi.advanceTimersByTimeAsync(4_000); // slow socket open counts toward the window
  last().serverOpen();
  last().push(111, 0, 45);
  last().push(222, 50, 45); // outside the bbox
  await vi.advanceTimersByTimeAsync(5_999);
  expect(last().closed).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  const out = await p;
  expect(last().closed).toBe(true);
  expect(out).toEqual([
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [0, 45] },
      properties: {
        title: "TEST SHIP",
        time: "2026-12-14T18:33:10.990Z",
        mmsi: 111,
        name: "TEST SHIP",
        sogKt: 12.5,
        navStatus: 0,
      },
    },
  ]);
  expectContract(out);
  last().push(333, 0, 45); // after close: ignored
  expect(aisCache.has(333)).toBe(false);
});

test("abort closes early, also while CONNECTING", async () => {
  const ac = new AbortController();
  const { ctx } = stubCtx(() => new Response(), { key: KEY });
  ctx.signal = ac.signal;
  const p = run([-10, 40, 5, 50], ctx);
  expect(last().readyState).toBe(0);
  ac.abort();
  await expect(p).rejects.toThrow("aborted");
  expect(last().closed).toBe(true);
  last().serverOpen(); // late open must not send the key
  expect(last().sent).toEqual([]);

  const ac2 = new AbortController();
  ctx.signal = ac2.signal;
  const p2 = run([-10, 40, 5, 50], ctx);
  last().serverOpen();
  last().push(111, 0, 45);
  ac2.abort();
  expect((await p2).map((f) => f.properties.mmsi)).toEqual([111]);
  expect(last().closed).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

test("a second call whose socket closes at once returns the cached vessel", async () => {
  const p = run([-10, 40, 5, 50]);
  last().serverOpen();
  last().push(111, 0, 45);
  await vi.advanceTimersByTimeAsync(10_000);
  await p;
  const p2 = run([-1, 44, 1, 46]);
  last().serverClose(1006);
  expect((await p2).map((f) => f.properties.mmsi)).toEqual([111]);
});

test("drops entries past positionTtlMs and evicts the oldest past maxVessels", async () => {
  const config = configSchema.parse({ ais: { windowMs: 1_000, maxVessels: 2 } });
  const ctx = stubCtx(() => new Response(), { key: KEY, config }).ctx;
  let p = run([-10, 40, 5, 50], ctx);
  last().serverOpen();
  last().push(1, 0, 41);
  last().push(2, 0, 42);
  last().push(3, 0, 43); // evicts 1
  await vi.advanceTimersByTimeAsync(1_000);
  expect((await p).map((f) => f.properties.mmsi)).toEqual([2, 3]);

  await vi.advanceTimersByTimeAsync(config.ais.positionTtlMs - 500);
  p = run([-10, 40, 5, 50], ctx);
  last().serverOpen();
  last().push(3, 0, 43); // refreshed: 2 is now oldest and past its TTL at window end
  await vi.advanceTimersByTimeAsync(1_000);
  expect((await p).map((f) => f.properties.mmsi)).toEqual([3]);
  expect([...aisCache.keys()]).toEqual([3]);
});

test("a rejected key (1008) throws even with cached vessels", async () => {
  const p = run([-10, 40, 5, 50]);
  last().serverOpen();
  last().push(111, 0, 45);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await p).toHaveLength(1);
  const p2 = run([-10, 40, 5, 50]);
  last().serverClose(1008, "Api Key Is Not Valid");
  await expect(p2).rejects.toThrow("code 1008");
});

test("a position without numeric coordinates is dropped, not put at 0,0", async () => {
  const p = run([-10, -10, 10, 10]);
  last().serverOpen();
  last().push(111, 0, 0, { Latitude: null, Longitude: "" });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await p).toEqual([]);
});

test("an error before any data with an empty cache rejects without the key", async () => {
  const p = run([-10, 40, 5, 50]);
  last().serverOpen();
  last().onerror?.();
  const err = await p.catch((e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe("ais: stream error");
  expect((err as Error).message).not.toContain(KEY);

  const p2 = run([-10, 40, 5, 50]);
  last().serverClose(1008, "Api Key Is Not Valid");
  await expect(p2).rejects.toThrow("ais: stream closed (code 1008, Api Key Is Not Valid)");
});

test("concurrent vessels calls are bounded by concurrentFetches", async () => {
  const config = configSchema.parse({
    ais: { windowMs: 3_000 },
    limits: { concurrentFetches: 1 },
    sources: { ais: { cacheTtlMs: 0 } },
  });
  const host = createHost({
    config,
    sources: [ais],
    env: { AISSTREAM_API_KEY: KEY },
    log: () => {},
  });
  const { bridge } = host.forRun("r");
  const signal = new AbortController().signal;
  const calls = [0, 1, 2].map((i) =>
    bridge({ source: "ais", op: "vessels", args: { bbox: [i, 0, i + 1, 1] } }, signal),
  );
  await vi.advanceTimersByTimeAsync(10_000);
  await Promise.all(calls);
  expect(Fake.all).toHaveLength(3);
  expect(Fake.maxOpen).toBe(1);
});
