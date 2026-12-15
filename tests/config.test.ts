import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { configSchema, loadConfig, resolveSource } from "../src/config.ts";
import type { Source } from "../src/sources/types.ts";

const src = new URL("../src/", import.meta.url).pathname;
const write = (json: unknown) => {
  const p = join(mkdtempSync(join(tmpdir(), "cfg-")), "c.json");
  writeFileSync(p, JSON.stringify(json));
  return p;
};
const source: Source = {
  id: "s",
  description: "",
  attribution: "",
  rateLimit: { requests: 5, perMs: 1000 },
  ops: {},
};

test("defaults parse", () => {
  const c = loadConfig([]);
  expect(c.runtime).toBe("quickjs");
  expect(c.limits.wallClockMs).toBe(60_000);
  expect(c.limits.redirects).toBe(3);
  expect(c.sources).toEqual({});
  expect(c.ais).toEqual({ windowMs: 10_000, positionTtlMs: 900_000, maxVessels: 1000 });
  expect(c.gdacs).toEqual({ listTtlMs: 900_000, windowDays: 14, timeoutMs: 45_000 });
});

test("ais.windowMs must leave 2 s inside the ais op timeout and the wall clock", () => {
  const issue = (json: unknown) => configSchema.safeParse(json).error?.issues[0]?.path;
  expect(issue({ ais: { windowMs: 19_000 } })).toEqual(["ais", "windowMs"]);
  expect(
    configSchema.parse({ ais: { windowMs: 19_000 }, sources: { ais: { timeoutMs: 30_000 } } }).ais
      .windowMs,
  ).toBe(19_000);
  expect(issue({ limits: { wallClockMs: 10_000, cpuMs: 5_000 } })).toEqual(["ais", "windowMs"]);
  for (const bad of [
    { ais: { windowMs: 999 } },
    { ais: { windowMs: 60_001 } },
    { ais: { maxVessels: 10_001 } },
    { ais: { nope: 1 } },
    { gdacs: { listTtlMs: 0 } },
  ]) {
    expect(() => configSchema.parse(bad)).toThrow();
  }
});

test("override merges and keeps the rest", () => {
  const c = loadConfig(["--config", write({ limits: { memoryMb: 64 } })]);
  expect(c.limits.memoryMb).toBe(64);
  expect(c.limits.stackKb).toBe(64);
});

test("out-of-bounds and unknown keys are rejected", () => {
  for (const bad of [
    { limits: { stackKb: 8 } },
    { limits: { stackKb: 2048 } },
    { limits: { wallClockMs: 0 } },
    { limits: { wallClockMs: 301_000 } },
    { limits: { cpuMs: 61_000 } },
    { limits: { wallClockMs: 2_000, cpuMs: 3_000 } },
    { opTimeoutMs: 2 ** 31 },
    { sources: { s: { timeoutMs: 2 ** 31 } } },
    { nope: 1 },
    { limits: { nope: 1 } },
  ]) {
    expect(() => configSchema.parse(bad)).toThrow();
  }
});

test("a looser source rate limit is rejected, a tighter one kept", () => {
  const loose = configSchema.parse({
    sources: { s: { rateLimit: { requests: 10, perMs: 1000 } } },
  });
  expect(() => resolveSource(loose, source)).toThrow(/looser/);
  const tight = configSchema.parse({ sources: { s: { rateLimit: { requests: 1, perMs: 1000 } } } });
  expect(resolveSource(tight, source).rateLimit).toEqual({ requests: 1, perMs: 1000 });
  expect(resolveSource(configSchema.parse({}), source)).toMatchObject({
    timeoutMs: 20_000,
    cacheTtlMs: 60_000,
    rateLimit: source.rateLimit,
  });
});

test("gdacs gets its own default timeout; a sources override still wins", () => {
  const g = { ...source, id: "gdacs" };
  expect(resolveSource(configSchema.parse({}), g).timeoutMs).toBe(45_000);
  const o = configSchema.parse({ sources: { gdacs: { timeoutMs: 5_000 }, x: {} } });
  expect(resolveSource(o, g).timeoutMs).toBe(5_000);
  expect(resolveSource(configSchema.parse({ sources: { x: {} } }), g).timeoutMs).toBe(45_000);
});

test("config.schema.json is current", () => {
  const file = JSON.parse(readFileSync(new URL("../config.schema.json", import.meta.url), "utf8"));
  expect(file).toEqual(JSON.parse(JSON.stringify(z.toJSONSchema(configSchema))));
});

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  );

test("process.env, process.argv and --config stay out of src except bin.ts and config.ts", () => {
  for (const f of files(src)) {
    const rel = relative(src, f);
    if (rel === "bin.ts" || rel === "config.ts") continue;
    expect(readFileSync(f, "utf8"), rel).not.toMatch(/process\.(env|argv)|--config/);
  }
});

// Per-file allowlist of exact literal values that are constants, not tunables.
const numericAllowlist: Record<string, number[]> = {
  "prelude.ts": [6371, 180, 90], // Earth radius km, degree bounds
  "runtime/quickjs.ts": [1024], // MB/KB to bytes
};

test("no numeric literal of 10 or more in src outside config.ts and sources/", () => {
  for (const f of files(src)) {
    const rel = relative(src, f);
    if (rel === "config.ts" || rel.startsWith("sources/")) continue;
    const code = readFileSync(f, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "")
      .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
    expect(
      code
        .match(/(?<![\w.])\d[\d_]*(\.\d+)?(?![\w.])/g)
        ?.map((n) => Number(n.replace(/_/g, "")))
        .filter((n) => n >= 10 && !numericAllowlist[rel]?.includes(n)) ?? [],
      rel,
    ).toEqual([]);
  }
});
