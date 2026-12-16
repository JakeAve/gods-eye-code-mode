import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { describe, expect, test } from "vite-plus/test";
import { briefScript } from "./stub.ts";

const BIN = new URL("../dist/bin.mjs", import.meta.url).pathname;
const hasBin = existsSync(BIN);

// Load the local env file if there is one; its values go only into the child's env.
try {
  process.loadEnvFile();
} catch {}
const key = process.env.FIRMS_MAP_KEY;
const aisKey = process.env.AISSTREAM_API_KEY;
const live = !!process.env.LIVE;

// Test runs must not land in the user's trace file.
const quiet = join(mkdtempSync(join(tmpdir(), "smoke-")), "quiet.json");
writeFileSync(quiet, JSON.stringify({ telemetry: { file: "" } }));

async function connect(args = ["--config", quiet], extra: Record<string, string> = {}) {
  const client = new Client({ name: "smoke", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [BIN, ...args],
      // The transport passes only a safe default subset, so the key is added by hand.
      env: { ...getDefaultEnvironment(), ...extra },
      stderr: "ignore",
    }),
  );
  return client;
}

const text = (r: unknown) =>
  (r as { content: { type: string; text?: string }[] }).content.find((c) => c.type === "text")!
    .text!;

describe.skipIf(!hasBin)("built bin, offline", () => {
  test("lists tools, searches, executes", async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(["execute", "search"]);

      const found = JSON.parse(
        text(await client.callTool({ name: "search", arguments: { query: "" } })),
      );
      const ids = new Set(found.map((f: { source: string }) => f.source));
      for (const id of [
        "usgs",
        "firms",
        "photon",
        "openmeteo",
        "news",
        "ais",
        "wsdot",
        "worldview",
        "aircraft",
      ])
        expect(ids).toContain(id);

      const r = await client.callTool({ name: "execute", arguments: { code: "return 1 + 1" } });
      expect(r.isError).toBeFalsy();
      expect(JSON.parse(text(r))).toBe(2);
    } finally {
      await client.close();
    }
  });

  test("bad --config exits non-zero", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "smoke-")), "bad.json");
    writeFileSync(file, JSON.stringify({ nope: 1 }));
    await expect(connect(["--config", file])).rejects.toThrow();
  });
});

describe.skipIf(!hasBin || !key || !live)("built bin, live", () => {
  test("usgs and firms in parallel", { timeout: 90_000 }, async () => {
    const client = await connect(undefined, { FIRMS_MAP_KEY: key! });
    try {
      const started = Date.now();
      const code = `
        const [q, f] = await Promise.all([
          usgs.query({ lat: 37.8, lon: -122.3, radiusKm: 1000, sinceHours: 168 }),
          firms.hotspots({ bbox: [-125, 32, -114, 42] }),
        ]);
        const strong = q.features.filter((x) => (x.properties.mag ?? 0) >= 2);
        return { attributions: [q.attribution, f.attribution], total: q.features.length, filtered: strong.length };`;
      const r = await client.callTool({ name: "execute", arguments: { code } });
      console.error(`live half took ${Date.now() - started} ms`);
      expect(r.isError).toBeFalsy();
      const v = JSON.parse(text(r));
      expect(v.attributions.every((a: string) => a.length > 0)).toBe(true);
      expect(v.filtered).toBeLessThanOrEqual(v.total);
    } finally {
      await client.close();
    }
  });
});

describe.skipIf(!hasBin || !live)("built bin, live brief", () => {
  test("docs/brief.md for Paradise, California", { timeout: 90_000 }, async () => {
    const extra: Record<string, string> = {};
    if (key) extra.FIRMS_MAP_KEY = key;
    if (aisKey) extra.AISSTREAM_API_KEY = aisKey;
    const client = await connect(undefined, extra);
    try {
      const started = Date.now();
      const r = await client.callTool(
        { name: "execute", arguments: { code: briefScript("Paradise, California") } },
        { timeout: 85_000 },
      );
      console.error(
        `live brief took ${Date.now() - started} ms; keys firms=${!!key} ais=${!!aisKey}`,
      );
      expect(r.isError, text(r)).toBeFalsy();
      const { sources } = JSON.parse(text(r));
      for (const [id, s] of Object.entries(sources))
        console.error(`  ${id}: ${JSON.stringify(s).slice(0, 300)}`);
      for (const id of [
        "photon",
        "openmeteo",
        "usgs",
        "firms",
        "nws",
        "nifc",
        "gdacs",
        "eonet",
        "adsb",
        "ais",
        "news",
      ])
        expect(sources).toHaveProperty(id);
      expect(sources.photon.ok).toBe(true);
      expect(sources.openmeteo.n).toBe(1);
      expect(sources.news.n).toBeGreaterThan(0);
      for (const id of ["usgs", "nws", "nifc", "eonet", "adsb", "gdacs"])
        expect(sources[id].error, id).toBeUndefined();
      if (key) expect(sources.firms.error).toBeUndefined();
      if (aisKey) expect(sources.ais.error).toBeUndefined();
      for (const s of Object.values(sources) as { top3?: { title: unknown; time: unknown }[] }[])
        for (const t of s.top3 ?? []) {
          expect(typeof t.title).toBe("string");
          if (t.time !== null) expect(new Date(t.time as string).toISOString()).toBe(t.time);
        }
    } finally {
      await client.close();
    }
  });
});
