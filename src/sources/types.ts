import type { z } from "zod";
import type { Config } from "../config.ts";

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
