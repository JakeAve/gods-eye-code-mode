import { z } from "zod";
import { commonsFile, photoFeature } from "./commons.ts";
import type { Source } from "./types.ts";

const args = z
  .strictObject({
    imo: z
      .string()
      .regex(/^\d{7}$/)
      .optional(),
    mmsi: z
      .string()
      .regex(/^\d{9}$/)
      .optional(),
  })
  .refine((a) => a.imo || a.mmsi, "imo or mmsi required");

async function wd(ctx: Parameters<typeof commonsFile>[0], params: Record<string, string>) {
  const url = new URL("https://www.wikidata.org/w/api.php");
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("format", "json");
  const res = await ctx.fetch(url);
  if (!res.ok) throw new Error(`wikidata: HTTP ${res.status}`);
  return (await res.json()) as any; // oxlint-disable-line typescript/no-explicit-any
}

export const vessels: Source = {
  id: "vessels",
  description: "Ship photos from Wikimedia Commons, found through Wikidata by IMO or MMSI.",
  attribution: "Photos from Wikimedia Commons; credit and licence are in each caption.",
  rateLimit: { requests: 1, perMs: 1000 },
  ops: {
    photo: {
      description: "A photo of a ship by IMO number or MMSI. Empty when none is catalogued.",
      signature:
        "vessels.photo(args: { imo?: string; mmsi?: string }): Promise<BridgeResult> // 0 or 1 feature; properties: { ref, caption, provider, credit, licence?, pageUrl, capturedAt? }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        const [prop, id] = a.imo ? ["P458", a.imo] : ["P587", a.mmsi!];
        const found = await wd(ctx, {
          action: "query",
          list: "search",
          srsearch: `haswbstatement:${prop}=${id}`,
        });
        const q = found.query?.search?.[0]?.title as string | undefined;
        if (!q || !/^Q\d+$/.test(q)) return [];
        const ent = await wd(ctx, { action: "wbgetentities", ids: q, props: "claims" });
        const file = ent.entities?.[q]?.claims?.P18?.[0]?.mainsnak?.datavalue?.value;
        if (typeof file !== "string") return [];
        return [photoFeature(ctx, await commonsFile(ctx, file), "Wikimedia Commons")];
      },
    },
  },
};
