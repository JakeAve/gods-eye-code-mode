import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { createHost } from "../src/bridge.ts";
import { configSchema } from "../src/config.ts";
import { search } from "../src/search.ts";
import { sources } from "../src/sources/index.ts";
import type { Source } from "../src/sources/types.ts";

const deps = (env: Record<string, string> = {}) => ({
  sources,
  host: createHost({ config: configSchema.parse({}), sources, env, log: () => {} }),
});

test('search("") lists real sources with signatures; firms unconfigured without its key', () => {
  const r = search("", deps());
  expect(r.map((x) => `${x.source}.${x.op}`)).toEqual(
    expect.arrayContaining(["usgs.query", "firms.hotspots"]),
  );
  for (const x of r) {
    expect(x.signature).toContain("Promise<BridgeResult>");
    expect(x.description).not.toBe("");
    expect(x.attribution).not.toBe("");
  }
  expect(r.find((x) => x.source === "usgs")!.configured).toBe(true);
  expect(r.find((x) => x.source === "firms")!.configured).toBe(false);
  const keyed = search("", deps({ FIRMS_MAP_KEY: "k", AISSTREAM_API_KEY: "k" }));
  for (const id of ["firms", "ais"])
    expect(keyed.find((x) => x.source === id)!.configured).toBe(true);
  expect(r.some((x) => "contact" in x && x.source === "usgs")).toBe(false);
});

test("case-insensitive substring over id, op name and descriptions", () => {
  const ops = (q: string) =>
    search(q, deps())
      .filter((x) => x.source === "usgs" || x.source === "firms")
      .map((x) => x.op);
  expect(ops("FIRE")).toEqual(["hotspots"]);
  expect(ops("quer")).toEqual(["query"]);
  expect(ops("Earthquake")).toEqual(["query"]);
  expect(ops("usgs")).toEqual(["query"]);
  expect(ops("no such thing")).toEqual([]);
});

test("a source with contactHost shows contact: false, then true once the contact is set", () => {
  const spot: Source = {
    id: "spot",
    description: "aircraft photos",
    attribution: "Spot",
    rateLimit: { requests: 1, perMs: 1000 },
    contactHost: "api.spot.test",
    ops: {
      photo: { description: "", signature: "", args: z.strictObject({}), run: async () => [] },
    },
  };
  const rows = (env: Record<string, string>) =>
    search("aircraft", {
      sources: [spot],
      host: createHost({ config: configSchema.parse({}), sources: [spot], env, log: () => {} }),
    });
  expect(rows({})).toMatchObject([{ source: "spot", contact: false }]);
  expect(rows({ PLANESPOTTERS_CONTACT: "me@contact.test" })).toMatchObject([
    { source: "spot", contact: true },
  ]);
});
