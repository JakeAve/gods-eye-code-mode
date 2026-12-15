import { z } from "zod";
import { commonsSearch, photoFeature, type Photo } from "./commons.ts";
import { fetchImage } from "./image.ts";
import type { OpContext, Source } from "./types.ts";

const args = z
  .strictObject({
    registration: z
      .string()
      .regex(/^[A-Za-z0-9-]{2,10}$/)
      .optional(),
    icao24: z
      .string()
      .regex(/^[0-9a-fA-F]{6}$/)
      .optional(),
  })
  .refine((a) => a.registration || a.icao24, "registration or icao24 required");

const https = (s: unknown): URL | undefined => {
  try {
    const u = new URL(String(s));
    return u.protocol === "https:" ? u : undefined;
  } catch {
    return undefined;
  }
};

/** Undefined when Planespotters has no usable photo; throws `contact not configured` when unset. */
async function planespotters(ctx: OpContext, icao24: string): Promise<Photo | undefined> {
  const res = await ctx.fetch(
    new URL(`https://api.planespotters.net/pub/photos/hex/${icao24.toLowerCase()}`),
  );
  if (!res.ok) throw new Error(`planespotters: HTTP ${res.status}`);
  const p = ((await res.json()) as any).photos?.[0]; // oxlint-disable-line typescript/no-explicit-any
  const src = https(p?.thumbnail_large?.src ?? p?.thumbnail?.src);
  const link = https(p?.link);
  // Hosts are checked on the parsed URL; anything else means "no usable photo".
  if (!src || !src.hostname.endsWith(".plnspttrs.net") || typeof p.photographer !== "string")
    return undefined;
  if (!link || link.origin !== "https://www.planespotters.net") return undefined;
  const img = await fetchImage(ctx, src, ctx.config.imagery.maxBytes);
  return {
    bytes: img.bytes,
    mimeType: img.mimeType,
    credit: p.photographer.replace(/\s+/g, " ").trim(),
    pageUrl: link.href,
  };
}

export const aircraft: Source = {
  id: "aircraft",
  description:
    "Aircraft photos: Planespotters by ICAO24 when the contact is configured, else Wikimedia Commons by registration.",
  attribution:
    "Photos from Planespotters.net or Wikimedia Commons; photographer credit in each caption.",
  rateLimit: { requests: 1, perMs: 1000 },
  contactHost: "api.planespotters.net",
  ops: {
    photo: {
      description:
        "A photo of an aircraft by registration or ICAO24 hex. Empty when none is found.",
      signature:
        "aircraft.photo(args: { registration?: string; icao24?: string }): Promise<BridgeResult> // 0 or 1 feature; properties: { ref, caption, provider, credit, licence?, pageUrl, capturedAt? }",
      args,
      async run(a: z.infer<typeof args>, ctx) {
        let off = false;
        if (a.icao24) {
          try {
            const photo = await planespotters(ctx, a.icao24);
            if (photo) return [photoFeature(ctx, photo, "Planespotters.net")];
          } catch (e) {
            if (!(e instanceof Error && e.message.includes("contact not configured"))) throw e;
            off = true;
          }
        }
        if (!a.registration) {
          if (!off) return [];
          throw new Error(
            `aircraft: registration needed (Planespotters off; set ${ctx.config.planespotters.contactEnv})`,
          );
        }
        const photo = await commonsSearch(ctx, a.registration);
        return photo ? [photoFeature(ctx, photo, "Wikimedia Commons")] : [];
      },
    },
  },
};
