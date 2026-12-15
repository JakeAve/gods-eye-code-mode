import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test } from "vite-plus/test";
import { configSchema } from "../src/config.ts";
import { resetCameraIndexes } from "../src/sources/cameras/core.ts";
import { drivebc } from "../src/sources/cameras/drivebc.ts";
import { parseWsdot, wsdot } from "../src/sources/cameras/wsdot.ts";
import type { OpContext } from "../src/sources/types.ts";

const R = 6378137;
const x = (lon: number) => (lon * Math.PI * R) / 180;
const y = (lat: number) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cams-"));
  resetCameraIndexes();
});

function ctx(respond: (url: URL) => Response): OpContext {
  return {
    fetch: async (url) => respond(url),
    signal: new AbortController().signal,
    putImage: () => "ref",
    addSecret: () => {},
    config: configSchema.parse({ cameras: { cacheDir: dir } }),
  };
}

test("wsdot: Windows-1252 body, 3857 to WGS84, partner hosts skipped, http upgraded", async () => {
  const body = {
    features: [
      {
        attributes: {
          CameraID: 1234,
          ImageURL: "http://images.wsdot.wa.gov/nw/005vc00001.jpg",
          CameraTitle: "I-5 – Seattle",
          CompassDirection: "N",
        },
        geometry: { x: x(-122.33), y: y(47.61) },
      },
      {
        attributes: {
          CameraID: 7,
          ImageURL: "https://partner.example.com/a.jpg",
          CameraTitle: "Partner",
        },
        geometry: { x: x(-122), y: y(47) },
      },
      {
        attributes: {
          CameraID: -3,
          ImageURL: "https://images.wsdot.wa.gov/b.jpg",
          CameraTitle: "Bad id",
        },
        geometry: { x: x(-122), y: y(47) },
      },
    ],
  };
  // 0x96 is an en dash in Windows-1252.
  const bytes = Uint8Array.from(JSON.stringify(body).replace("–", "\u0001"), (c) =>
    c.charCodeAt(0),
  );
  bytes[bytes.indexOf(1)] = 0x96;
  const near = wsdot.ops.near!;
  const c = ctx(() => new Response(bytes));
  const fs = await near.run(near.args.parse({ lat: 47.61, lon: -122.33 }), c);
  expect(fs).toHaveLength(1);
  expect(fs[0]?.properties).toMatchObject({
    id: "wsdot-1234",
    name: "I-5 – Seattle",
    heading: "N",
  });
  const [lon, lat] = (fs[0]!.geometry as unknown as { coordinates: [number, number] }).coordinates;
  expect(Math.abs(lon + 122.33)).toBeLessThan(1e-4);
  expect(Math.abs(lat - 47.61)).toBeLessThan(1e-4);
});

const row = (id: number, o: object = {}) => ({
  id,
  name: `Cam ${id}`,
  is_on: true,
  should_appear: true,
  orientation: "NE",
  location: { type: "Point", coordinates: [-123.1, 49.28] },
  ...o,
});

test("drivebc: skips switched-off rows; frameStatus reads ?t= and flags delayed", async () => {
  const seen: string[] = [];
  const c = ctx((url) => {
    seen.push(url.pathname);
    if (url.pathname === "/api/webcams/")
      return Response.json([row(1), row(2, { is_on: false }), row(3, { should_appear: false })]);
    const delayed = url.pathname === "/api/webcams/9/";
    return Response.json({
      marked_delayed: delayed,
      links: { imageDisplay: "/images/1.jpg?t=1765000000" },
    });
  });
  const near = drivebc.ops.near!;
  const fs = await near.run(near.args.parse({ lat: 49.28, lon: -123.1 }), c);
  expect(fs.map((f) => f.properties)).toEqual([
    { id: "drivebc-1", name: "Cam 1", distanceKm: 0, heading: "NE", kind: "still" },
  ]);
  // frameStatus is exercised through frames: delayed camera is dropped, the other keeps its capture time.
  const frames = drivebc.ops.frames!;
  dir = mkdtempSync(join(tmpdir(), "cams-"));
  resetCameraIndexes();
  const all = ctx((url) => {
    if (url.pathname === "/api/webcams/") return Response.json([row(1), row(9)]);
    if (url.pathname.startsWith("/api/webcams/"))
      return Response.json({
        marked_delayed: url.pathname === "/api/webcams/9/",
        links: { imageDisplay: "/images/1.jpg?t=1765000000" },
      });
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1]));
  });
  const out = await frames.run(
    frames.args.parse({ ids: ["drivebc-9", "drivebc-1"], maxAgeMinutes: 1440 }),
    all,
  );
  expect(out[0]?.properties).toMatchObject({ id: "drivebc-9", dropped: "flagged stale" });
  expect(out[1]?.properties?.capturedAt).toBe(new Date(1765000000 * 1000).toISOString());
});

test("wsdot: an explicit port is another origin and is skipped", () => {
  const f = (ImageURL: string) => ({
    attributes: { CameraID: 5, ImageURL, CameraTitle: "t" },
    geometry: { x: x(-122), y: y(47) },
  });
  expect(parseWsdot({ features: [f("https://images.wsdot.wa.gov:8443/a.jpg")] })).toEqual([]);
  expect(parseWsdot({ features: [f("http://images.wsdot.wa.gov:8080/a.jpg")] })).toEqual([]);
  expect(parseWsdot({ features: [f("http://images.wsdot.wa.gov/a.jpg")] })).toHaveLength(1);
});

test("drivebc: a disk index entry off the /images/<id>.jpg shape is dropped", async () => {
  const still = (s: string) => ({
    id: `drivebc-${s.length}`, // distinct per URL below
    name: "n",
    lat: 49.3,
    lon: -123.1,
    still: s,
  });
  mkdirSync(join(dir, "cameras"), { recursive: true });
  writeFileSync(
    join(dir, "cameras", "drivebc.json"),
    JSON.stringify({
      fetchedAt: Date.now(),
      cameras: [
        still("https://www.drivebc.ca/images/12.jpg"),
        still("https://www.drivebc.ca/api/webcams/1.jpg"),
        still("https://evil.test/images/1.jpg"),
      ],
    }),
  );
  const near = drivebc.ops.near!;
  const c = ctx(() => new Response("[]"));
  const fs = await near.run(near.args.parse({ lat: 49.3, lon: -123.1 }), c);
  expect(fs.map((f) => f.properties.id)).toEqual(["drivebc-36"]);
});
