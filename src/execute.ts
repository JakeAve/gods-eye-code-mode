import { randomUUID } from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import { StringDecoder } from "node:string_decoder";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import type { Host } from "./bridge.ts";
import type { Config } from "./config.ts";
import { SCRIPT_FILENAME, wrapScript, type Runtime } from "./runtime/types.ts";
import { tracer } from "./telemetry.ts";

export type ExecuteResult = {
  ok: boolean;
  /** The returned value as JSON text, or the error. */
  text: string;
  logs: string[];
  /** `data` is base64. */
  images: { data: string; mimeType: string; caption?: string }[];
};

const SUBSET =
  "Allowed: JavaScript plus erasable TypeScript types only (annotations, interfaces, type aliases, `as`). No enums, namespaces, parameter properties or imports.";

const lineRef = new RegExp(`${SCRIPT_FILENAME.replace(".", "\\.")}:(\\d+)`, "g");

type Deps = {
  runtime: Runtime;
  host: Host;
  config: Config;
  prelude: string;
  log: (line: string) => void;
};

/** Runs the script inside a span holding the code and the result; bridge calls are its children. */
export function execute(code: string, deps: Deps): Promise<ExecuteResult> {
  // At creation, so the start record in the trace file already holds the script.
  const attributes = {
    "mcp.method.name": "tools/call",
    "gen_ai.tool.name": "execute",
    "gen_ai.tool.call.arguments": deps.host.redact(code),
  };
  return tracer.startActiveSpan("tools/call execute", { attributes }, async (span) => {
    try {
      const r = await run(code, deps);
      span.setAttributes({
        "gen_ai.tool.call.result": r.text,
        "execute.logs": r.logs,
        "execute.images": r.images.length,
      });
      if (!r.ok) span.setStatus({ code: SpanStatusCode.ERROR });
      span.setAttribute("execute.ok", r.ok);
      return r;
    } catch (e) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw e;
    } finally {
      span.end();
    }
  });
}

async function run(code: string, deps: Deps): Promise<ExecuteResult> {
  const { host, config, log } = deps;
  const { limits } = config;
  const runId = randomUUID();
  trace.getActiveSpan()?.setAttribute("execute.run_id", runId);
  const started = Date.now();
  const done = (r: ExecuteResult) => {
    log(host.redact(`${runId} execute ${Date.now() - started}ms ${r.ok ? "ok" : "error"}`));
    return r;
  };

  let js: string;
  try {
    js = stripTypeScriptTypes(wrapScript(code), { mode: "strip" });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return done({ ok: false, text: host.redact(`${why}\n${SUBSET}`), logs: [], images: [] });
  }

  const run = host.forRun(runId);
  try {
    const r = await deps.runtime.run(js, {
      bridge: run.bridge,
      timeoutMs: limits.wallClockMs,
      cpuMs: limits.cpuMs,
      memoryMb: limits.memoryMb,
      stackKb: limits.stackKb,
      logBytes: limits.logBytes,
      prelude: deps.prelude,
    });
    const logs = r.logs.map((l) => host.redact(l));
    const images = run.imageRefs().flatMap((ref) => {
      const img = host.takeImage(ref);
      return img
        ? [
            {
              data: Buffer.from(img.data).toString("base64"),
              mimeType: img.mimeType,
              ...(img.caption === undefined ? {} : { caption: img.caption }),
            },
          ]
        : [];
    });
    if (!r.ok) {
      const error = (r.error ?? "script failed").replace(
        lineRef,
        (_, n: string) => `${SCRIPT_FILENAME}:${Number(n) - 1}`,
      );
      return done({ ok: false, text: host.redact(error), logs, images });
    }
    // The runtime already parsed the value; this one stringify is the only serialization here.
    // Redact before cutting so a key straddling the cut cannot survive as a prefix.
    // StringDecoder holds back a partial trailing character instead of emitting U+FFFD.
    const text = host.redact(JSON.stringify(r.value) ?? "undefined");
    const bytes = Buffer.from(text);
    return done({
      ok: true,
      text:
        bytes.byteLength > limits.valueBytes
          ? `${new StringDecoder("utf8").write(bytes.subarray(0, limits.valueBytes))}\n[value truncated at ${limits.valueBytes} bytes of ${bytes.byteLength}]`
          : text,
      logs,
      images,
    });
  } finally {
    run.release();
  }
}
