import { resetCameraIndexes } from "../src/sources/cameras/core.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { parseCaltrans, caltrans } from "../src/sources/cameras/caltrans.ts";
import { parseDeldot } from "../src/sources/cameras/deldot.ts";
import { parseTfl, tfl } from "../src/sources/cameras/tfl.ts";
import { configSchema } from "../src/config.ts";
import type { OpContext } from "../src/sources/types.ts";

const ct = (
  code: string,
  o: Record<string, unknown> = {},
  url = "https://cwwp2.dot.ca.gov/a/b.jpg",
) => ({
  cctv: {
    inService: "true",
    location: {
      locationName: `${code} -- I-5 : at Main`,
      latitude: "37.5",
      longitude: "-122.1",
      direction: "West",
    },
    imageData: { static: { currentImageURL: url } },
    ...o,
  },
});

test("caltrans: keeps good rows, skips out-of-service, off-host, bad coords, codeless", () => {
  const body = {
    data: [
      ct("TV102"),
      ct("TV103", { inService: "false" }),
      ct("TV104", {}, "https://evil.test/a.jpg"),
      ct("TV105", {}, "https://cwwp2.dot.ca.gov.evil.test/a.jpg"),
      ct("TV106", { location: { locationName: "TV106 -- x", latitude: "", longitude: "1" } }),
      ct("", { location: { locationName: "no code here", latitude: "37", longitude: "-122" } }),
      null,
      { cctv: null },
    ],
  };
  expect(parseCaltrans(4, body)).toEqual([
    {
      id: "caltrans-d4-tv102",
      name: "I-5 : at Main",
      lat: 37.5,
      lon: -122.1,
      still: "https://cwwp2.dot.ca.gov/a/b.jpg",
      heading: "West",
    },
  ]);
  expect(parseCaltrans(1, "junk")).toEqual([]);
});

test("caltrans: one failed district still returns the others; all failed throws", async () => {
  const mk = (fail: (u: string) => boolean) =>
    ({
      fetch: async (u: URL) =>
        fail(u.href) ? new Response("no", { status: 500 }) : Response.json({ data: [ct("A1")] }),
      config: configSchema.parse({}),
    }) as unknown as OpContext;
  const urls: string[] = [];
  const c = mk((u) => (urls.push(u), u.includes("/d3/")));
  expect(caltrans.id).toBe("caltrans");
  // near() drives catalog(); coverage covers (37.5, -122.1)
  const out = await caltrans.ops.near!.run(
    caltrans.ops.near!.args.parse({ lat: 37.5, lon: -122.1, limit: 50 }),
    {
      ...c,
      config: configSchema.parse({ cameras: { cacheDir: mkdtempSync(join(tmpdir(), "ct-")) } }),
    } as OpContext,
  );
  expect(urls).toHaveLength(12);
  expect(urls[0]).toBe("https://cwwp2.dot.ca.gov/data/d1/cctv/cctvStatusD01.json");
  expect(out.length).toBe(11); // d3 failed, the other 11 returned the same id per district
  resetCameraIndexes();
  const bad = { ...c, fetch: async () => new Response("no", { status: 500 }) } as OpContext;
  await expect(
    caltrans.ops.near!.run(caltrans.ops.near!.args.parse({ lat: 37.5, lon: -122.1, limit: 50 }), {
      ...bad,
      config: configSchema.parse({ cameras: { cacheDir: mkdtempSync(join(tmpdir(), "ct-")) } }),
    } as OpContext),
  ).rejects.toThrow();
});

const dd = (id: string, o: Record<string, unknown> = {}) => ({
  id,
  title: `US 13 @ ${id}`,
  status: "Active",
  lat: 39.1,
  lon: -75.5,
  urls: { m3u8s: `https://video.deldot.gov/live/${id}/playlist.m3u8` },
  ...o,
});

test("deldot: keeps active in-box https streams on the host path", () => {
  const body = {
    videoCameras: [
      dd("AB-1"),
      dd("c2", { status: "inactive" }),
      dd("c3", { lat: 40.5 }),
      dd("c4", { urls: { m3u8s: "https://video.deldot.gov/live/../x/playlist.m3u8" } }),
      dd("c5", { urls: { m3u8s: "https://video.deldot.gov/other/c5/playlist.m3u8" } }),
      dd("c6", { urls: { m3u8s: "http://video.deldot.gov/live/c6/playlist.m3u8" } }),
      dd("c7", { urls: { m3u8s: "https://video.deldot.gov.evil.test/live/c7/playlist.m3u8" } }),
      dd("c8", { lat: "x" }),
      {},
    ],
  };
  expect(parseDeldot(body)).toEqual([
    {
      id: "deldot-ab-1",
      name: "US 13 @ AB-1",
      lat: 39.1,
      lon: -75.5,
      stream: "https://video.deldot.gov/live/AB-1/playlist.m3u8",
    },
  ]);
  expect(parseDeldot(null)).toEqual([]);
});

const bucket = "https://s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/";
const tf = (id: string, img: string, o: Record<string, unknown> = {}, available = "true") => ({
  id,
  commonName: `Cam ${id}`,
  lat: 51.5,
  lon: -0.1,
  additionalProperties: [
    { key: "available", value: available },
    { key: "imageUrl", value: img },
  ],
  ...o,
});

test("tfl: keeps available in-bucket stills, skips traversal, off-bucket, unavailable", () => {
  const body = [
    tf("JamCams_00001.00865", `${bucket}00001.00865.jpg`),
    tf("JamCams_2", `${bucket}2.jpg`, {}, "false"),
    tf("JamCams_3", `${bucket}../evil/3.jpg`),
    tf("JamCams_4", "https://s3-eu-west-1.amazonaws.com/other/4.jpg"),
    tf("JamCams_5", "https://example.test/jamcams.tfl.gov.uk/5.jpg"),
    tf("JamCams_6", `${bucket}6.jpg`, { lat: "n/a" }),
    tf("", `${bucket}7.jpg`),
    { additionalProperties: "junk" },
  ];
  expect(parseTfl(body)).toEqual([
    {
      id: "tfl-00001.00865",
      name: "Cam JamCams_00001.00865",
      lat: 51.5,
      lon: -0.1,
      still: `${bucket}00001.00865.jpg`,
    },
  ]);
  expect(parseTfl({})).toEqual([]);
});

// A tiny JPEG (magic number only) with a fresh Last-Modified, served for any image path.
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const frameCtx = (route: (u: URL) => Response | undefined): OpContext => ({
  fetch: async (u: URL) =>
    route(u) ??
    new Response(JPEG, {
      headers: { "last-modified": new Date(Date.now() - 60_000).toUTCString() },
    }),
  signal: new AbortController().signal,
  putImage: () => "ref1",
  addSecret: () => {},
  config: configSchema.parse({ cameras: { cacheDir: mkdtempSync(join(tmpdir(), "cf-")) } }),
});

test("caltrans: a frame is fetched by id through frames", async () => {
  resetCameraIndexes();
  const c = frameCtx((u) =>
    u.pathname.endsWith(".json") ? Response.json({ data: [ct("TV102")] }) : undefined,
  );
  const frames = caltrans.ops.frames!;
  const [f] = await frames.run(frames.args.parse({ ids: ["caltrans-d4-tv102"] }), c);
  expect(f?.properties).toMatchObject({
    id: "caltrans-d4-tv102",
    ref: "ref1",
    capturedAt: expect.any(String),
  });
  expect(f?.properties).not.toHaveProperty("dropped");
});

test("tfl: a frame is fetched by id through frames", async () => {
  resetCameraIndexes();
  const c = frameCtx((u) =>
    u.host === "api.tfl.gov.uk"
      ? Response.json([tf("JamCams_00001.00865", `${bucket}00001.00865.jpg`)])
      : undefined,
  );
  const frames = tfl.ops.frames!;
  const [f] = await frames.run(frames.args.parse({ ids: ["tfl-00001.00865"] }), c);
  expect(f?.properties).toMatchObject({
    id: "tfl-00001.00865",
    ref: "ref1",
    capturedAt: expect.any(String),
  });
  expect(f?.properties).not.toHaveProperty("dropped");
});
