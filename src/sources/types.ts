import { z } from "zod";
import type { Config } from "../config.ts";

const lon = z.number().min(-180).max(180);
const lat = z.number().min(-90).max(90);
/** [west, south, east, north]; boxes across the antimeridian are refused, not wrapped. */
export const bboxSchema = z
  .tuple([lon, lat, lon, lat])
  .refine(
    ([w, s, e, n]) => w <= e && s <= n,
    "bbox must be [west, south, east, north] with west <= east and south <= north",
  );

/** ISO UTC for an epoch-ms number, or null when it is not a valid date. */
export function isoMs(v: unknown): string | null {
  if (typeof v !== "number") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export type RateLimit = { requests: number; perMs: number };

export type Feature = {
  type: "Feature";
  geometry: unknown;
  properties: Record<string, unknown>;
};

export interface OpContext {
  fetch(url: URL, init?: RequestInit): Promise<Response>;
  key?: string;
  signal: AbortSignal;
  putImage(bytes: Uint8Array, mimeType: string): string;
  addSecret(value: string): void;
  config: Config;
}

export interface Op {
  description: string;
  /** Hand-written TS signature shown to the model. */
  signature: string;
  args: z.ZodType;
  // oxlint-disable-next-line typescript/no-explicit-any
  run(args: any, ctx: OpContext): Promise<Feature[]>;
}

export interface Source {
  id: string;
  description: string;
  attribution: string;
  /** The provider's published limit; config may tighten it, never loosen it. */
  rateLimit: RateLimit;
  keyEnv?: string;
  /** Requests to exactly this host (https) carry the contact UA; refused when it is unset. */
  contactHost?: string;
  ops: Record<string, Op>;
}

/** What every bridge call resolves to inside a script. */
export type BridgeResult = {
  source: string;
  attribution: string;
  features: Feature[];
  timedOut?: true;
};
