import { expect, test } from "vite-plus/test";
import { photon } from "../../src/sources/photon.ts";
import { expectContract, stubCtx } from "../stub.ts";

const body = JSON.stringify({
  features: [
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [2.35, 48.85] },
      properties: {
        name: "Paris",
        state: "Ile-de-France",
        country: "France",
        countrycode: "FR",
        type: "city",
        extent: [2.2, 49.0, 2.5, 48.8],
      },
    },
  ],
});

test("search encodes the query and reorders extent to bbox", async () => {
  const { ctx, urls } = stubCtx(() => new Response(body));
  const args = photon.ops.search!.args.parse({ query: "São Paulo & co" });
  const out = await photon.ops.search!.run(args, ctx);
  expect(urls[0]!.href).toBe("https://photon.komoot.io/api?q=S%C3%A3o+Paulo+%26+co&limit=5");
  expect(out[0]!.properties.bbox).toEqual([2.2, 48.8, 2.5, 49.0]);
  expect(out[0]!.properties.title).toBe("Paris, Ile-de-France, France");
  expect(out[0]!.properties.time).toBeNull();
  expectContract(out);
});

test("reverse builds the URL", async () => {
  const { ctx, urls } = stubCtx(() => new Response(body));
  const out = await photon.ops.reverse!.run(
    photon.ops.reverse!.args.parse({ lat: 48.85, lon: 2.35 }),
    ctx,
  );
  expect(urls[0]!.href).toBe("https://photon.komoot.io/reverse?lat=48.85&lon=2.35");
  expectContract(out);
});

test("args reject bad input", () => {
  const s = photon.ops.search!.args;
  const r = photon.ops.reverse!.args;
  expect(s.safeParse({ query: "" }).success).toBe(false);
  expect(s.safeParse({ query: "x", limit: 11 }).success).toBe(false);
  expect(s.safeParse({ query: "x", extra: 1 }).success).toBe(false);
  expect(r.safeParse({ lat: 91, lon: 0 }).success).toBe(false);
  expect(r.safeParse({ lat: 0, lon: 181 }).success).toBe(false);
  expect(r.safeParse({ lat: 0, lon: 0, extra: 1 }).success).toBe(false);
});
