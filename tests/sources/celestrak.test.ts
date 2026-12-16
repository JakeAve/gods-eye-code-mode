import { mkdtempSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { configSchema } from "../../src/config.ts";
import { celestrak } from "../../src/sources/celestrak.ts";
import { expectContract, stubCtx } from "../stub.ts";

const csv = [
  "OBJECT_NAME,OBJECT_ID,EPOCH,MEAN_MOTION,ECCENTRICITY,INCLINATION,RA_OF_ASC_NODE,ARG_OF_PERICENTER,MEAN_ANOMALY,EPHEMERIS_TYPE,CLASSIFICATION_TYPE,NORAD_CAT_ID,ELEMENT_SET_NO,REV_AT_EPOCH,BSTAR,MEAN_MOTION_DOT,MEAN_MOTION_DDOT",
  "ISS (ZARYA),1998-067A,2026-12-15T12:00:00.000000,15.50,.0005,51.64,100.0,90.0,0.0,0,U,25544,999,50000,.0001,.00005,0",
].join("\n");

const config = configSchema.parse({
  cameras: { cacheDir: mkdtempSync(join(tmpdir(), "celestrak-")) },
});
const overhead = celestrak.ops.overhead!;
const run = (ctx: Parameters<typeof overhead.run>[1], args: object) =>
  overhead.run(overhead.args.parse(args), ctx);
const at = "2026-12-15T12:00:00Z";

test("finds what is above a point, caches the list, and falls back to it", async () => {
  const ok = stubCtx(() => new Response(csv), { config });
  const all = await run(ok.ctx, { lat: 0, lon: 0, at, minElevationDeg: 0 });
  expect(ok.urls[0]!.href).toBe(
    "https://celestrak.org/NORAD/elements/gp.php?GROUP=visual&FORMAT=csv",
  );
  // Wherever the satellite is, standing right under it must see it overhead.
  let found = all[0];
  for (let y = -50; !found && y <= 50; y += 10)
    for (let x = -180; !found && x <= 180; x += 10)
      found = (await run(ok.ctx, { lat: y, lon: x, at }))[0];
  const [subLon, subLat] = (found!.geometry as { coordinates: number[] }).coordinates;
  const [under] = await run(ok.ctx, { lat: subLat, lon: subLon, at });
  expectContract([under!]);
  expect(under!.properties.title).toBe("ISS (ZARYA)");
  expect(under!.properties.elevationDeg).toBeGreaterThan(89);
  expect(under!.properties.altKm).toBeGreaterThan(350);
  expect(under!.properties.altKm).toBeLessThan(450);
  expect(ok.urls).toHaveLength(1); // everything after the first call came from disk

  expect(under!.properties.epoch).toBe("2026-12-15T12:00:00.000000Z");

  // Expired cache and a refusing server: the old copy still answers.
  const file = join(config.cameras.cacheDir, "celestrak", "visual.csv");
  utimesSync(file, 0, 0);
  const down = stubCtx(() => new Response("no new data", { status: 403 }), { config });
  expect(await run(down.ctx, { lat: subLat, lon: subLon, at })).toHaveLength(1);
  expect(await run(down.ctx, { lat: subLat, lon: subLon, at })).toHaveLength(1);
  expect(down.urls).toHaveLength(1); // the refusal is not retried until the TTL passes again
  // With no copy at all the error surfaces.
  await expect(run(down.ctx, { lat: 0, lon: 0, group: "stations" })).rejects.toThrow("HTTP 403");
});
