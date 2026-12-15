import { expect, test } from "vite-plus/test";
import { configSchema } from "../src/config.ts";
import { aircraft } from "../src/sources/aircraft.ts";
import type { OpContext } from "../src/sources/types.ts";
import { vessels } from "../src/sources/vessels.ts";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const json = (o: unknown) => new Response(JSON.stringify(o));

function harness(route: (u: URL) => Response | Promise<Response>) {
  const urls: URL[] = [];
  const puts: string[] = [];
  const ctx: OpContext = {
    fetch: async (u) => {
      urls.push(u);
      return route(u);
    },
    signal: new AbortController().signal,
    putImage: (_b, mime) => (puts.push(mime), `ref${puts.length}`),
    addSecret: () => {},
    config: configSchema.parse({}),
  };
  return { ctx, urls, puts };
}

const imageinfo = (thumb: string, extra: object = {}) => ({
  query: {
    pages: {
      "1": {
        title: "File:Ship.jpg",
        imageinfo: [
          {
            thumburl: thumb,
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Ship.jpg",
            extmetadata: {
              Artist: { value: '<a href="x">Jane &amp; Co</a>' },
              LicenseShortName: { value: "CC BY-SA 4.0" },
              ...extra,
            },
          },
        ],
      },
    },
  },
});

const wikiRoute =
  (thumb = "https://upload.wikimedia.org/t/ship.jpg", extra = {}) =>
  (u: URL) => {
    if (u.host === "www.wikidata.org" && u.searchParams.get("list") === "search")
      return json({ query: { search: [{ title: "Q42" }] } });
    if (u.host === "www.wikidata.org")
      return json({
        entities: {
          Q42: { claims: { P18: [{ mainsnak: { datavalue: { value: "Ship.jpg" } } }] } },
        },
      });
    if (u.host === "commons.wikimedia.org") return json(imageinfo(thumb, extra));
    if (u.host === "upload.wikimedia.org") return new Response(JPEG);
    return new Response("no", { status: 404 });
  };

test("vessels.photo by IMO and MMSI hits exact URLs and puts one captioned image", async () => {
  for (const [a, prop] of [
    [{ imo: "9811000" }, "P458=9811000"],
    [{ mmsi: "366123456" }, "P587=366123456"],
  ] as const) {
    const h = harness(wikiRoute());
    const out = await vessels.ops.photo!.run(a, h.ctx);
    expect(h.urls[0]!.toString()).toBe(
      `https://www.wikidata.org/w/api.php?action=query&list=search&srsearch=haswbstatement%3A${prop.replace("=", "%3D")}&format=json`,
    );
    expect(h.urls[1]!.searchParams.get("ids")).toBe("Q42");
    expect(h.urls[1]!.searchParams.get("props")).toBe("claims");
    expect(h.urls[2]!.searchParams.get("titles")).toBe("File:Ship.jpg");
    expect(h.urls[2]!.searchParams.get("iiurlwidth")).toBe("500");
    expect(h.urls[3]!.toString()).toBe("https://upload.wikimedia.org/t/ship.jpg");
    expect(h.puts).toEqual(["image/jpeg"]);
    const p = out[0]!.properties;
    expect(p.ref).toBe("ref1");
    expect(p.credit).toBe("Jane & Co");
    expect(p.licence).toBe("CC BY-SA 4.0");
    expect(p.caption).toContain("Jane & Co");
    expect(p.caption).toContain("capture time unknown");
  }
});

test("vessels.photo returns [] with no P18 or no match; captured date is in the caption", async () => {
  const noP18 = harness((u) =>
    u.searchParams.get("list") === "search"
      ? json({ query: { search: [{ title: "Q1" }] } })
      : json({ entities: { Q1: { claims: {} } } }),
  );
  expect(await vessels.ops.photo!.run({ imo: "9811000" }, noP18.ctx)).toEqual([]);
  const none = harness(() => json({ query: { search: [] } }));
  expect(await vessels.ops.photo!.run({ imo: "9811000" }, none.ctx)).toEqual([]);
  const dated = harness(wikiRoute(undefined, { DateTimeOriginal: { value: "2020-05-01" } }));
  const out = await vessels.ops.photo!.run({ imo: "9811000" }, dated.ctx);
  expect(out[0]!.properties.caption).toContain("captured 2020-05-01");
  expect(vessels.ops.photo!.args.safeParse({}).success).toBe(false);
  expect(vessels.ops.photo!.args.safeParse({ imo: "123" }).success).toBe(false);
});

test("an off-host thumbnail is refused (parsed host, not a string prefix)", async () => {
  for (const bad of [
    "https://upload.wikimedia.org.evil.test/x.jpg",
    "https://upload.wikimedia.org@evil.test/x.jpg",
    "http://upload.wikimedia.org/x.jpg",
  ]) {
    const h = harness(wikiRoute(bad));
    await expect(vessels.ops.photo!.run({ imo: "9811000" }, h.ctx)).rejects.toThrow("host refused");
    expect(h.puts).toEqual([]);
  }
});

const psBody = (src: string, link = "https://www.planespotters.net/photo/1/x") => ({
  photos: [{ thumbnail_large: { src }, photographer: "Sam Spotter", link }],
});

test("aircraft.photo uses Planespotters with photographer credit", async () => {
  const h = harness((u) => {
    if (u.host === "api.planespotters.net") return json(psBody("https://t.plnspttrs.net/a.jpg"));
    if (u.host === "t.plnspttrs.net") return new Response(JPEG);
    return new Response("no", { status: 404 });
  });
  const out = await aircraft.ops.photo!.run({ icao24: "A1B2C3" }, h.ctx);
  expect(h.urls[0]!.toString()).toBe("https://api.planespotters.net/pub/photos/hex/a1b2c3");
  const p = out[0]!.properties;
  expect(p.credit).toBe("Sam Spotter");
  expect(p.pageUrl).toBe("https://www.planespotters.net/photo/1/x");
  expect(p.caption).toContain("Sam Spotter");
  expect(p.caption).toContain("capture time unknown");
  expect(aircraft.contactHost).toBe("api.planespotters.net");
});

test("aircraft.photo falls back to Commons when the contact is not configured", async () => {
  const h = harness((u) => {
    if (u.host === "api.planespotters.net") throw new Error("contact not configured");
    if (u.host === "commons.wikimedia.org") {
      expect(u.searchParams.get("gsrsearch")).toBe('"N12345"');
      expect(u.searchParams.get("gsrnamespace")).toBe("6");
      return json(imageinfo("https://upload.wikimedia.org/t/p.jpg"));
    }
    return new Response(JPEG);
  });
  const out = await aircraft.ops.photo!.run({ icao24: "a1b2c3", registration: "N12345" }, h.ctx);
  expect(out[0]!.properties.provider).toBe("Wikimedia Commons");
  // with no registration the op cannot fall back
  await expect(aircraft.ops.photo!.run({ icao24: "a1b2c3" }, h.ctx)).rejects.toThrow(
    "registration needed (Planespotters off; set PLANESPOTTERS_CONTACT)",
  );
});

test("aircraft.photo falls back on an off-host Planespotters thumbnail", async () => {
  const h = harness((u) => {
    if (u.host === "api.planespotters.net") return json(psBody("https://evil.test/a.jpg"));
    if (u.host === "commons.wikimedia.org") return json({ query: {} });
    return new Response("no", { status: 404 });
  });
  expect(await aircraft.ops.photo!.run({ icao24: "a1b2c3", registration: "N1" }, h.ctx)).toEqual(
    [],
  );
  expect(h.urls.some((u) => u.host === "evil.test")).toBe(false);
});

test("commons search skips a refused or invalid thumbnail and takes the next result", async () => {
  const { commonsSearch, photoFeature } = await import("../src/sources/commons.ts");
  const page = (index: number, thumburl: string) => ({
    index,
    title: `File:${index}.jpg`,
    imageinfo: [{ thumburl, extmetadata: { Artist: { value: "x".repeat(500) } } }],
  });
  const h = harness((u) =>
    u.host === "thumb.wikimedia.org"
      ? new Response(JPEG)
      : json({
          query: {
            pages: {
              a: page(1, "https://evil.test/1.jpg"),
              b: page(2, "not a url"),
              c: page(3, "https://thumb.wikimedia.org/3.jpg"),
            },
          },
        }),
  );
  const photo = await commonsSearch(h.ctx, "ship");
  expect(photo?.pageUrl).toContain("3.jpg");
  // A long credit is capped, and the capture time still precedes the page URL.
  const caption = String(photoFeature(h.ctx, photo!, "Wikimedia Commons").properties.caption);
  expect(caption).toMatch(/^Photo: x{199}…\. via Wikimedia Commons\. capture time unknown\. https/);
});

test("commons search prefers a file whose title names the registration", async () => {
  const { commonsSearch } = await import("../src/sources/commons.ts");
  const page = (index: number, title: string) => ({
    index,
    title,
    imageinfo: [{ thumburl: `https://thumb.wikimedia.org/${index}.jpg` }],
  });
  const h = harness((u) =>
    u.host === "thumb.wikimedia.org"
      ? new Response(JPEG)
      : json({
          query: {
            pages: { a: page(1, "File:A380 model.jpg"), b: page(2, "File:D-AIMA at FRA.jpg") },
          },
        }),
  );
  expect((await commonsSearch(h.ctx, "d-aima"))?.pageUrl).toContain("D-AIMA");
});
