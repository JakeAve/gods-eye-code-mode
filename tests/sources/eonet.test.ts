import { expect, test } from "vite-plus/test";
import { eonet } from "../../src/sources/eonet.ts";
import { expectContract, stubCtx } from "../stub.ts";

test("eonet sends bbox as minLon,maxLat,maxLon,minLat and maps features", async () => {
  const body = JSON.stringify({
    features: [
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [-120, 40] },
        properties: {
          title: "Fire X",
          date: "2026-12-13T00:00:00Z",
          categories: [{ id: "wildfires", title: "Wildfires" }],
          magnitudeValue: 500,
          magnitudeUnit: "acres",
        },
      },
    ],
  });
  const { ctx, urls } = stubCtx(
    () => new Response(body, { headers: { "content-type": "application/rss+xml" } }),
  );
  const out = await eonet.ops.events.run(
    eonet.ops.events.args.parse({ bbox: [-125, 35, -115, 45] }),
    ctx,
  );
  expect(urls[0]!.origin + urls[0]!.pathname).toBe(
    "https://eonet.gsfc.nasa.gov/api/v3/events/geojson",
  );
  expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({
    status: "open",
    bbox: "-125,45,-115,35",
    days: "30",
    limit: "100",
  });
  expect(out[0]!.properties).toEqual({
    title: "Fire X",
    time: "2026-12-13T00:00:00.000Z",
    category: "Wildfires",
    magnitudeValue: 500,
    magnitudeUnit: "acres",
  });
  expectContract(out);
});

test("eonet caps features at limit, which the endpoint ignores", async () => {
  const f = { type: "Feature", geometry: null, properties: { title: "E" } };
  const { ctx } = stubCtx(() => Response.json({ features: [f, f, f] }));
  const out = await eonet.ops.events.run(
    eonet.ops.events.args.parse({ bbox: [0, 0, 1, 1], limit: 2 }),
    ctx,
  );
  expect(out).toHaveLength(2);
});
