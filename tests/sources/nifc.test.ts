import { expect, test } from "vite-plus/test";
import { nifc } from "../../src/sources/nifc.ts";
import { expectContract, stubCtx } from "../stub.ts";

const op = nifc.ops.perimeters!;

test("builds the query and maps epoch-ms fields to ISO", async () => {
  const body = {
    features: [
      {
        type: "Feature",
        geometry: { type: "Polygon", coordinates: [] },
        properties: {
          poly_IncidentName: "Test Fire",
          poly_DateCurrent: 1_765_713_600_000,
          attr_IncidentSize: 120.5,
          attr_PercentContained: 10,
          attr_FireDiscoveryDateTime: 1_765_627_200_000,
        },
      },
      { type: "Feature", geometry: null, properties: { poly_IncidentName: null } },
    ],
  };
  const { ctx, urls } = stubCtx(() => new Response(JSON.stringify(body)));
  const out = await op.run(op.args.parse({ bbox: [-120, 35, -119, 36] }), ctx);
  const u = urls[0]!;
  expect(u.origin + u.pathname).toBe(
    "https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/services/WFIGS_Interagency_Perimeters_Current/FeatureServer/0/query",
  );
  expect(Object.fromEntries(u.searchParams)).toEqual({
    where: "1=1",
    outFields:
      "poly_IncidentName,poly_DateCurrent,attr_IncidentSize,attr_PercentContained,attr_FireDiscoveryDateTime",
    geometry: "-120,35,-119,36",
    geometryType: "esriGeometryEnvelope",
    inSR: "4326",
    spatialRel: "esriSpatialRelIntersects",
    outSR: "4326",
    maxAllowableOffset: "0.01",
    resultRecordCount: "50",
    f: "geojson",
  });
  expect(out[0]!.properties).toEqual({
    title: "Test Fire",
    time: "2025-12-14T12:00:00.000Z",
    acres: 120.5,
    containedPct: 10,
    discovered: "2025-12-13T12:00:00.000Z",
  });
  expect(out[1]!.properties).toMatchObject({ title: "Wildfire perimeter", time: null });
  expectContract(out);
});

test("limit is bounded and an HTTP error rejects", async () => {
  expect(() => op.args.parse({ bbox: [0, 0, 1, 1], limit: 201 })).toThrow();
  const { ctx } = stubCtx(() => new Response("", { status: 500 }));
  await expect(op.run(op.args.parse({ bbox: [0, 0, 1, 1] }), ctx)).rejects.toThrow(
    "nifc: HTTP 500",
  );
});
