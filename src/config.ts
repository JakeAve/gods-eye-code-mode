import { readFileSync } from "node:fs";
import { z } from "zod";
import type { RateLimit, Source } from "./sources/types.ts";

const rateLimit = z.strictObject({
  requests: z.number().int().positive(),
  perMs: z.number().int().positive().max(86_400_000), // one day; keeps setTimeout from overflowing
});

// Node's setTimeout overflows past 2^31-1 ms; nothing here needs more than the wall-clock cap.
const timeoutMs = z.number().int().positive().max(300_000);

const limits = z
  .strictObject({
    wallClockMs: z.number().int().min(1_000).max(300_000).default(60_000),
    // Time inside synchronous guest code; a busy loop holds the shared Node thread.
    cpuMs: z.number().int().min(1_000).max(300_000).default(5_000),
    memoryMb: z.number().int().min(8).max(1024).default(128),
    stackKb: z.number().int().min(16).max(1024).default(64),
    logBytes: z
      .number()
      .int()
      .positive()
      .default(64 * 1024),
    bridgeCalls: z.number().int().positive().default(200),
    concurrentFetches: z.number().int().positive().default(8),
    responseBytes: z
      .number()
      .int()
      .positive()
      .default(5 * 1024 * 1024),
    images: z.number().int().nonnegative().default(6),
    imageBytes: z
      .number()
      .int()
      .nonnegative()
      .default(600 * 1024),
    valueBytes: z
      .number()
      .int()
      .positive()
      .default(100 * 1024),
    redirects: z.number().int().nonnegative().default(3),
    // Serialized length of all cached results.
    cacheBytes: z
      .number()
      .int()
      .positive()
      .default(32 * 1024 * 1024),
    // Cap on each bridge log line and each error message sent to the sandbox.
    errorBytes: z
      .number()
      .int()
      .min(64)
      .max(64 * 1024)
      .default(1024),
  })
  .refine((l) => l.cpuMs <= l.wallClockMs, {
    message: "cpuMs must not exceed wallClockMs",
    path: ["cpuMs"],
  });

const cameras = z
  .strictObject({
    // "~" is expanded at use, so the committed schema holds no user path.
    cacheDir: z.string().min(1).default("~/.cache/gods-eye-code-mode"),
    indexTtlMs: z.number().int().positive().max(604_800_000).default(86_400_000), // 7 days max
    maxAgeMinutes: z.number().int().min(1).max(1440).default(30),
    frameTimeoutMs: timeoutMs.default(8_000),
    frameBytes: z
      .number()
      .int()
      .positive()
      .default(120 * 1024),
    ffmpegPath: z.string().min(1).default("ffmpeg"),
    ffmpegTimeoutMs: timeoutMs.default(7_000),
    ffmpegMaxWidth: z.number().int().positive().default(768),
    // Keep below the op timeout (opTimeoutMs, or the source's override): not checkable here.
    catalogTimeoutMs: timeoutMs.default(15_000),
    // After a failed catalog refresh, the old index is served this long before the next try.
    catalogRetryMs: z.number().int().positive().max(86_400_000).default(300_000),
    // Cap on each free-text field (camera name, photo credit) inside an image caption.
    captionFieldChars: z.number().int().positive().default(200),
  })
  .refine((c) => c.ffmpegTimeoutMs <= c.frameTimeoutMs, {
    message: "ffmpegTimeoutMs must not exceed frameTimeoutMs",
    path: ["ffmpegTimeoutMs"],
  });

const imagery = z.strictObject({
  maxBytes: z
    .number()
    .int()
    .positive()
    .default(200 * 1024),
  worldviewSize: z.number().int().positive().default(512),
  worldviewBlankBytes: z.number().int().nonnegative().default(3_000),
  worldviewMaxProbes: z.number().int().positive().default(6),
  photoWidth: z.number().int().positive().default(500),
});

const planespotters = z.strictObject({
  // Name of the env var holding the contact; the value itself is never in config.
  contactEnv: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
    .default("PLANESPOTTERS_CONTACT"),
});

const ais = z.strictObject({
  // How long one ais call listens to the stream; must fit inside the op timeout and wall clock.
  windowMs: z.number().int().min(1_000).max(60_000).default(10_000),
  positionTtlMs: z.number().int().positive().default(900_000),
  maxVessels: z.number().int().positive().max(10_000).default(1000),
});

const gdacs = z.strictObject({
  listTtlMs: z.number().int().positive().default(900_000),
  // Look-back of the event list request; a wider window makes GDACS much slower.
  windowDays: z.number().int().min(1).max(365).default(14),
});

const celestrak = z.strictObject({
  // CelesTrak updates every two hours; do not lower this without a reason.
  cacheTtlMs: z.number().int().positive().default(7_200_000),
});

const telemetry = z.strictObject({
  // Trace file, one JSON line per span; "" turns it off. "~" is expanded at use.
  file: z.string().default("~/.cache/gods-eye-code-mode/traces.jsonl"),
});

// Slack between the AIS window closing and the op timing out.
const AIS_MARGIN_MS = 2_000;

export const configSchema = z
  .strictObject({
    runtime: z.literal("quickjs").default("quickjs"),
    // Generic on purpose: no project name or URL leaves the machine.
    userAgent: z.string().min(1).default("Mozilla/5.0 (compatible; data-client)"),
    opTimeoutMs: timeoutMs.default(20_000),
    cacheTtlMs: z.number().int().nonnegative().default(60_000),
    limits: limits.prefault({}),
    sources: z
      .record(
        z.string(),
        z.strictObject({
          timeoutMs: timeoutMs.optional(),
          cacheTtlMs: z.number().int().nonnegative().optional(),
          rateLimit: rateLimit.optional(),
        }),
      )
      .default({}),
    cameras: cameras.prefault({}),
    imagery: imagery.prefault({}),
    celestrak: celestrak.prefault({}),
    planespotters: planespotters.prefault({}),
    ais: ais.prefault({}),
    gdacs: gdacs.prefault({}),
    telemetry: telemetry.prefault({}),
  })
  .refine(
    (c) =>
      c.ais.windowMs + AIS_MARGIN_MS <= (c.sources.ais?.timeoutMs ?? c.opTimeoutMs) &&
      c.ais.windowMs + AIS_MARGIN_MS <= c.limits.wallClockMs,
    {
      message: "ais.windowMs + 2000 must fit within the ais op timeout and limits.wallClockMs",
      path: ["ais", "windowMs"],
    },
  );

export type Config = z.infer<typeof configSchema>;

/** Reads `--config <path>` from argv (JSON, merged over defaults). Throws on invalid. */
export function loadConfig(argv: string[]): Config {
  const i = argv.indexOf("--config");
  if (i === -1) return configSchema.parse({});
  const path = argv[i + 1];
  if (!path) throw new Error("--config needs a path");
  return configSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

/** Effective per-source settings. Throws if the override is looser than the published limit. */
export function resolveSource(
  config: Config,
  source: Source,
): { timeoutMs: number; cacheTtlMs: number; rateLimit: RateLimit } {
  const o = config.sources[source.id] ?? {};
  const rateLimit = o.rateLimit ?? source.rateLimit;
  // Compare rates as requests per ms; a higher rate is looser.
  if (rateLimit.requests / rateLimit.perMs > source.rateLimit.requests / source.rateLimit.perMs) {
    throw new Error(`config.sources.${source.id}.rateLimit is looser than the published limit`);
  }
  return {
    timeoutMs: o.timeoutMs ?? config.opTimeoutMs,
    cacheTtlMs: o.cacheTtlMs ?? config.cacheTtlMs,
    rateLimit,
  };
}
