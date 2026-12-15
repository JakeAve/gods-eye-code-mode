import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { createHost } from "../src/bridge.ts";
import { configSchema } from "../src/config.ts";
import type { BridgeResult, Feature, Source } from "../src/sources/types.ts";

const KEY = "s3cr3t/k+y=";
const ENC = encodeURIComponent(KEY);
const feature = (properties: Record<string, unknown>): Feature => ({
  type: "Feature",
  geometry: null,
  properties,
});

let started = 0;
let imgRuns = 0;
let gate: () => void = () => {};
let gateOpen = new Promise<void>((r) => (gate = r));

const fake: Source = {
  id: "fake",
  description: "fake",
  attribution: "Fake Inc.",
  rateLimit: { requests: 1000, perMs: 1000 },
  keyEnv: "FAKE_KEY",
  ops: {
    get: {
      description: "",
      signature: "",
      args: z.strictObject({ path: z.string() }),
      async run(a: { path: string }, ctx) {
        const res = await ctx.fetch(new URL(`https://api.test/${a.path}?key=${ctx.key}`));
        return [feature({ body: await res.text() })];
      },
    },
    fail: {
      description: "",
      signature: "",
      args: z.strictObject({}),
      async run(_a, ctx) {
        throw new Error(`upstream rejected ${ctx.key} (${encodeURIComponent(ctx.key ?? "")})`);
      },
    },
    slow: {
      description: "",
      signature: "",
      args: z.strictObject({}),
      run: () => new Promise<Feature[]>(() => {}),
    },
    wait: {
      description: "",
      signature: "",
      args: z.strictObject({ i: z.number() }),
      async run() {
        started++;
        await gateOpen;
        return [];
      },
    },
    img: {
      description: "",
      signature: "",
      args: z.strictObject({ n: z.number(), i: z.number().optional() }),
      async run(a: { n: number }, ctx) {
        imgRuns++;
        return [feature({ ref: ctx.putImage(new Uint8Array(a.n), "image/png") })];
      },
    },
  },
};

const tight: Source = {
  id: "tight",
  description: "",
  attribution: "Tight",
  rateLimit: { requests: 1, perMs: 1000 },
  ops: { ping: { description: "", signature: "", args: z.strictObject({}), run: async () => [] } },
};

function setup(
  o: { config?: unknown; env?: Record<string, string>; respond?: (url: URL) => Response } = {},
) {
  const fetched: URL[] = [];
  const logs: string[] = [];
  const config = configSchema.parse(o.config ?? {});
  const host = createHost({
    config,
    sources: [fake, tight],
    env: o.env ?? { FAKE_KEY: KEY },
    log: (l) => logs.push(l),
    fetch: (async (input: URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).get("user-agent")).toBe(config.userAgent);
      fetched.push(new URL(input));
      return (o.respond ?? (() => new Response("ok")))(new URL(input));
    }) as typeof fetch,
  });
  const run = host.forRun("run1");
  const signal = new AbortController().signal;
  const call = (source: string, op: string, args: unknown = {}, s = signal) =>
    run.bridge({ source, op, args }, s) as Promise<BridgeResult>;
  return { host, run, call, fetched, logs, config };
}

afterEach(() => {
  vi.useRealTimers();
  started = 0;
  imgRuns = 0;
  gateOpen = new Promise<void>((r) => (gate = r));
});

const noKey = (s: string) => {
  expect(s).not.toContain(KEY);
  expect(s).not.toContain(ENC);
};

describe("redaction", () => {
  test("key in an upstream body is redacted raw and URL-encoded, before entering the sandbox", async () => {
    const { call } = setup({ respond: () => new Response(`raw=${KEY} enc=${ENC}`) });
    const r = await call("fake", "get", { path: "x" });
    const text = JSON.stringify(r);
    noKey(text);
    expect(text).toContain("[REDACTED]");
    // A script reversing the string still finds no form of the key.
    const reversed = String(r.features[0].properties.body).split("").reverse().join("");
    noKey(reversed.split("").reverse().join(""));
    noKey(reversed);
    expect(r.attribution).toBe("Fake Inc.");
  });

  test("thrown error crosses as a redacted message only, and its log line is redacted", async () => {
    const { call, logs } = setup();
    const err = await call("fake", "fail").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    noKey((err as Error).message);
    expect((err as Error).message).toContain("[REDACTED]");
    expect((err as Error).stack).toBe((err as Error).message);
    expect((err as Error).cause).toBeUndefined();
    const line = logs.find((l) => l.includes("fake.fail"));
    expect(line).toMatch(/^run1 fake\.fail \d+ms cache=miss error: /);
    noKey(line!);
  });

  test("host.redact and addSecret-derived values", async () => {
    const host = createHost({
      config: configSchema.parse({}),
      sources: [
        {
          ...fake,
          ops: {
            tok: {
              description: "",
              signature: "",
              args: z.strictObject({}),
              async run(_a, ctx) {
                ctx.addSecret("bearer-xyz");
                return [feature({ t: "bearer-xyz" })];
              },
            },
          },
        },
      ],
      env: { FAKE_KEY: KEY },
      log: () => {},
    });
    const r = await host
      .forRun("r")
      .bridge({ source: "fake", op: "tok", args: {} }, new AbortController().signal);
    expect(JSON.stringify(r)).not.toContain("bearer-xyz");
    expect(host.redact(`a ${KEY} b ${ENC} c bearer-xyz`)).toBe(
      "a [REDACTED] b [REDACTED] c [REDACTED]",
    );
  });
});

describe("validation", () => {
  test("missing key rejects with not configured", async () => {
    const { call, fetched, host } = setup({ env: {} });
    await expect(call("fake", "get", { path: "x" })).rejects.toThrow("not configured: FAKE_KEY");
    expect(fetched).toHaveLength(0);
    expect(host.configured(fake)).toBe(false);
    expect(host.configured(tight)).toBe(true);
  });

  test("empty key counts as not configured", async () => {
    const { call, fetched, host } = setup({ env: { FAKE_KEY: "" } });
    await expect(call("fake", "get", { path: "x" })).rejects.toThrow("not configured: FAKE_KEY");
    expect(fetched).toHaveLength(0);
    expect(host.configured(fake)).toBe(false);
  });

  test("unknown source, unknown op and URL-shaped args are rejected without a fetch", async () => {
    const { call, fetched } = setup();
    await expect(call("nope", "get", { path: "x" })).rejects.toThrow("unknown source");
    await expect(call("fake", "nope")).rejects.toThrow("unknown op");
    await expect(call("fake", "toString")).rejects.toThrow("unknown op");
    await expect(call("__proto__", "get")).rejects.toThrow("unknown source");
    await expect(call("fake", "get", { path: "https://evil.test/x" })).rejects.toThrow(
      "URL-shaped",
    );
    for (const path of [
      "//evil.test/x",
      "http:evil.test/x",
      "HTTPS:evil.test",
      "/\\evil.test/x",
      "\\\\evil.test/x",
      "a\\b",
    ])
      await expect(call("fake", "get", { path }), path).rejects.toThrow("URL-shaped");
    await expect(call("fake", "get", { path: "x", extra: 1 })).rejects.toThrow("invalid args");
    expect(fetched).toHaveLength(0);
  });

  test("invalid args report codes and paths only, one capped line", async () => {
    const { call, logs, config } = setup();
    const big = "k".repeat(1 << 20);
    const e1 = await call("fake", "get", { path: "x", [big]: 1 }).catch((e: Error) => e);
    expect((e1 as Error).message).toBe("invalid args: unrecognized_keys at (root)");
    const e2 = await call("fake", "get", { path: 1, "a\nFORGED line": 1 }).catch((e: Error) => e);
    expect((e2 as Error).message).not.toMatch(/FORGED|\n/);
    expect((e2 as Error).message).toContain("invalid_type at path");
    await expect(call(`x\nFORGED ${big}`, "get")).rejects.toThrow("unknown source");
    const e3 = await call(`x\nFORGED ${big}`, "get").catch((e: Error) => e);
    expect((e3 as Error).message.length).toBeLessThanOrEqual(config.limits.errorBytes);
    expect((e3 as Error).message).not.toContain("\n");
    for (const l of logs) {
      expect(l.length).toBeLessThanOrEqual(config.limits.errorBytes);
      expect(l).not.toContain("\n");
    }
  });

  test("a looser rate-limit override makes createHost throw", () => {
    expect(() =>
      setup({ config: { sources: { tight: { rateLimit: { requests: 2, perMs: 1000 } } } } }),
    ).toThrow("looser");
  });
});

describe("fetch", () => {
  test("redirect chain past the hop cap is refused", async () => {
    const { call, fetched, config } = setup({
      respond: () => new Response(null, { status: 302, headers: { location: "/next" } }),
    });
    await expect(call("fake", "get", { path: "x" })).rejects.toThrow("too many redirects");
    expect(fetched).toHaveLength(config.limits.redirects + 1);
  });

  test("same-host redirect within the cap is followed", async () => {
    const { call, fetched } = setup({
      respond: (u) =>
        u.pathname === "/x"
          ? new Response(null, { status: 301, headers: { location: "/y" } })
          : new Response("done"),
    });
    const r = await call("fake", "get", { path: "x" });
    expect(r.features[0].properties.body).toBe("done");
    expect(fetched.map((u) => u.pathname)).toEqual(["/x", "/y"]);
  });

  test("https-to-http and cross-host redirects are refused", async () => {
    const down = setup({
      respond: () =>
        new Response(null, { status: 302, headers: { location: "http://api.test/x" } }),
    });
    await expect(down.call("fake", "get", { path: "x" })).rejects.toThrow("insecure");
    const cross = setup({
      respond: () =>
        new Response(null, { status: 302, headers: { location: "https://evil.test/x" } }),
    });
    await expect(cross.call("fake", "get", { path: "x" })).rejects.toThrow("cross-host");
    expect(cross.fetched).toHaveLength(1);
  });

  test("a 204 response reaches the op with an empty body", async () => {
    const { call } = setup({ respond: () => new Response(null, { status: 204 }) });
    expect((await call("fake", "get", { path: "x" })).features[0].properties.body).toBe("");
  });

  test("oversized body is refused", async () => {
    const { call } = setup({
      config: { limits: { responseBytes: 8 } },
      respond: () => new Response("123456789"),
    });
    await expect(call("fake", "get", { path: "x" })).rejects.toThrow("response over 8 bytes");
  });
});

describe("cache, rate limit, timeout", () => {
  test("second identical call is a cache hit; after cacheTtlMs it fetches again", async () => {
    vi.useFakeTimers();
    const { call, fetched, logs, config } = setup();
    await call("fake", "get", { path: "x" });
    const hit = await call("fake", "get", { path: "x" });
    expect(fetched).toHaveLength(1);
    expect(hit.attribution).toBe("Fake Inc.");
    expect(logs.at(-1)).toContain("cache=hit");
    vi.advanceTimersByTime(config.cacheTtlMs);
    await call("fake", "get", { path: "x" });
    expect(fetched).toHaveLength(2);
  });

  test("cache evicts oldest past cacheBytes and never holds an oversize result", async () => {
    const { call, fetched } = setup({
      // Each "get" result serializes to roughly 100 bytes plus its body.
      respond: (u) => new Response("x".repeat(u.pathname === "/big" ? 2000 : 300)),
      config: { limits: { cacheBytes: 1000 } },
    });
    for (const path of ["a", "b", "c"]) await call("fake", "get", { path });
    expect(fetched).toHaveLength(3);
    await call("fake", "get", { path: "c" });
    await call("fake", "get", { path: "b" });
    expect(fetched).toHaveLength(3);
    await call("fake", "get", { path: "a" });
    expect(fetched).toHaveLength(4);
    await call("fake", "get", { path: "big" });
    await call("fake", "get", { path: "big" });
    expect(fetched).toHaveLength(6);
  });

  test("errors are not cached", async () => {
    let n = 0;
    const { call, fetched } = setup({
      respond: () => (n++ === 0 ? new Response("123456789".repeat(2)) : new Response("ok")),
      config: { limits: { responseBytes: 16 } },
    });
    await expect(call("fake", "get", { path: "x" })).rejects.toThrow();
    await call("fake", "get", { path: "x" });
    expect(fetched).toHaveLength(2);
  });

  test("bucket delays a call past its limit, and an aborted signal ends the wait", async () => {
    vi.useFakeTimers();
    const { call } = setup({ config: { cacheTtlMs: 0 } });
    await call("tight", "ping");
    let done = false;
    const second = call("tight", "ping").then(() => (done = true));
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await second;
    expect(done).toBe(true);

    const ac = new AbortController();
    const third = call("tight", "ping", {}, ac.signal);
    await vi.advanceTimersByTimeAsync(1); // now inside the bucket sleep
    ac.abort();
    await expect(third).rejects.toThrow("aborted");
  });

  test("op slower than its timeout resolves timedOut with empty features, not cached", async () => {
    vi.useFakeTimers();
    const { call, config, logs } = setup();
    const p = call("fake", "slow");
    await vi.advanceTimersByTimeAsync(config.opTimeoutMs);
    expect(await p).toEqual({
      source: "fake",
      attribution: "Fake Inc.",
      features: [],
      timedOut: true,
    });
    expect(logs.at(-1)).toContain("timeout");
    const q = call("fake", "slow");
    await vi.advanceTimersByTimeAsync(config.opTimeoutMs);
    expect((await q).timedOut).toBe(true);
    expect(logs.at(-1)).toContain("cache=miss");
  });
});

describe("per-run caps", () => {
  test("the 201st call is rejected", async () => {
    const { call, config } = setup();
    expect(config.limits.bridgeCalls).toBe(200);
    for (let i = 0; i < 200; i++) await call("fake", "get", { path: "x" });
    await expect(call("fake", "get", { path: "x" })).rejects.toThrow("call limit");
  });

  test("the 9th concurrent call is queued until a slot frees", async () => {
    const { call, config } = setup();
    const n = config.limits.concurrentFetches + 1;
    const all = Promise.all(Array.from({ length: n }, (_, i) => call("fake", "wait", { i })));
    await new Promise((r) => setTimeout(r, 5));
    expect(started).toBe(config.limits.concurrentFetches);
    gate();
    await all;
    expect(started).toBe(n);
  });

  test("images over the count or byte cap are rejected", async () => {
    const { host, config } = setup();
    const signal = new AbortController().signal;
    const run = host.forRun("a");
    for (let i = 0; i < config.limits.images; i++)
      await run.bridge({ source: "fake", op: "img", args: { n: 1, i } }, signal);
    await expect(
      run.bridge({ source: "fake", op: "img", args: { n: 1, i: 99 } }, signal),
    ).rejects.toThrow("image limit");
    const run2 = host.forRun("b");
    await expect(
      run2.bridge({ source: "fake", op: "img", args: { n: config.limits.imageBytes + 1 } }, signal),
    ).rejects.toThrow("image bytes");
  });

  test("identical image calls fetch again with a new ref; take removes; release frees untaken", async () => {
    const { host, run, call } = setup();
    const a = await call("fake", "img", { n: 4 });
    const b = await call("fake", "img", { n: 4 });
    expect(imgRuns).toBe(2);
    const [ra, rb] = [
      a.features[0].properties.ref as string,
      b.features[0].properties.ref as string,
    ];
    expect(ra).not.toBe(rb);
    expect(run.imageRefs()).toEqual([ra, rb]);
    expect(host.takeImage(ra)?.mimeType).toBe("image/png");
    expect(host.takeImage(ra)).toBeUndefined();
    run.release();
    expect(host.takeImage(rb)).toBeUndefined();
  });
});
