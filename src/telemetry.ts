import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { trace } from "@opentelemetry/api";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { SimpleSpanProcessor, type ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import type { Config } from "./config.ts";

/** A no-op until startTelemetry registers a provider. */
export const tracer = trace.getTracer("gods-eye-code-mode");

const ms = ([s, ns]: [number, number]) => s * 1e3 + ns / 1e6;

/** One JSON line per finished span. The stock console exporter writes to stdout, which MCP owns. */
// ponytail: sync append, never rotated; add rotation if the file grows enough to matter.
export function fileExporter(path: string, log: (line: string) => void) {
  return {
    export(spans: ReadableSpan[], done: (r: ExportResult) => void) {
      try {
        mkdirSync(dirname(path), { recursive: true });
        const lines = spans.map((s) =>
          JSON.stringify({
            time: new Date(ms(s.startTime)).toISOString(),
            traceId: s.spanContext().traceId,
            spanId: s.spanContext().spanId,
            parentSpanId: s.parentSpanContext?.spanId,
            name: s.name,
            durationMs: Math.round(ms(s.duration)),
            attributes: s.attributes,
          }),
        );
        appendFileSync(path, lines.join("\n") + "\n", { mode: 0o600 });
        done({ code: ExportResultCode.SUCCESS });
      } catch (e) {
        log(`trace file: ${(e as Error).message}`);
        done({ code: ExportResultCode.FAILED });
      }
    },
    shutdown: async () => {},
  };
}

/** Traces go to the file, and over OTLP when the standard OTEL_EXPORTER_OTLP_* env vars are set. */
export function startTelemetry(
  config: Config,
  env: Record<string, string | undefined>,
  log: (line: string) => void,
): void {
  const exporters = [];
  if (config.telemetry.file)
    exporters.push(fileExporter(config.telemetry.file.replace(/^~(?=\/|$)/, homedir()), log));
  if (env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT)
    exporters.push(new OTLPTraceExporter());
  if (!exporters.length) return;
  new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": "gods-eye-code-mode" }),
    // Not batched: there are few spans, and a batch is lost when the client closes stdin.
    spanProcessors: exporters.map((e) => new SimpleSpanProcessor(e)),
  }).register();
}
