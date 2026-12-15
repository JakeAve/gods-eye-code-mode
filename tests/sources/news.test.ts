import { expect, test } from "vite-plus/test";
import { news } from "../../src/sources/news.ts";
import { expectContract, stubCtx } from "../stub.ts";

const item = (title: string, pub?: string) =>
  `<item><title>${title}</title><link>https://x.test/a</link>${pub ? `<pubDate>${pub}</pubDate>` : ""}<source url="https://p.test">Pub &amp; Co</source></item>`;

const xml = `<rss><channel><title>skip</title>
${item("<![CDATA[Fire <b>hits</b> town &amp; more]]>", "Mon, 14 Dec 2026 10:00:00 GMT")}
${item("Rock &amp; roll &#39;26 &#x41;", "Mon, 14 Dec 2026 09:00:00 GMT")}
${item("No date")}
${item("Third", "Mon, 14 Dec 2026 08:00:00 GMT")}
</channel></rss>`;

test("news decodes entities once", async () => {
  const one = `<rss><channel>${item("A &amp;#39; B", "Mon, 14 Dec 2026 10:00:00 GMT")}</channel></rss>`;
  const { ctx } = stubCtx(() => new Response(one));
  const out = await news.ops.search!.run(news.ops.search!.args.parse({ query: "q" }), ctx);
  expect(out[0]!.properties.title).toBe("A &#39; B");
});

test("news builds the query, decodes, skips undated, honours limit", async () => {
  const { ctx, urls } = stubCtx(() => new Response(xml));
  const args = news.ops.search!.args.parse({ query: "Paris, France", limit: 2 });
  const out = await news.ops.search!.run(args, ctx);
  expect(urls[0]!.searchParams.get("q")).toBe("Paris, France when:1d");
  expect(out.map((f) => f.properties.title)).toEqual([
    "Fire <b>hits</b> town &amp; more",
    "Rock & roll '26 A",
  ]);
  expect(out[0]).toMatchObject({
    geometry: null,
    properties: {
      time: "2026-12-14T10:00:00.000Z",
      url: "https://x.test/a",
      publisher: "Pub & Co",
    },
  });
  expectContract(out);
  const all = await news.ops.search!.run(news.ops.search!.args.parse({ query: "q" }), ctx);
  expect(all).toHaveLength(3); // undated item skipped
});
