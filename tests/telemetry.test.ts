import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { createHost } from "../src/bridge.ts";
import { configSchema } from "../src/config.ts";
import { execute } from "../src/execute.ts";
import { buildPrelude } from "../src/prelude.ts";
import { createQuickjsRuntime } from "../src/runtime/quickjs.ts";
import type { Source } from "../src/sources/types.ts";
import { fileExporter, startRecorder } from "../src/telemetry.ts";

const KEY = "secret-key-123";
const fake: Source = {
  id: "fake",
  description: "",
  attribution: "Fake",
  keyEnv: "FAKE_KEY",
  rateLimit: { requests: 10, perMs: 1000 },
  ops: {
    ping: { description: "", signature: "", args: z.any(), run: async () => [] },
  },
};

test("execute span holds the script, bridge calls are children, keys are redacted", async () => {
  const memory = new InMemorySpanExporter();
  const file = join(mkdtempSync(join(tmpdir(), "trace-")), "sub", "traces.jsonl");
  new NodeTracerProvider({
    spanProcessors: [
      startRecorder(file, () => {}),
      ...[memory, fileExporter(file, () => {})].map((e) => new SimpleSpanProcessor(e)),
    ],
  }).register();

  const config = configSchema.parse({});
  const log = () => {};
  const host = createHost({ config, sources: [fake], env: { FAKE_KEY: KEY }, log });
  const code = `await fake.ping({ note: "${KEY}" }); return "${KEY}";`;
  const r = await execute(code, {
    runtime: createQuickjsRuntime(),
    host,
    config,
    prelude: buildPrelude([fake]),
    log,
  });
  expect(r.ok).toBe(true);

  const [bridge, run] = memory.getFinishedSpans();
  expect(bridge!.name).toBe("fake.ping");
  expect(bridge!.attributes["bridge.outcome"]).toBe("ok 0 features");
  expect(bridge!.parentSpanContext?.spanId).toBe(run!.spanContext().spanId);
  expect(run!.attributes["gen_ai.tool.call.arguments"]).toContain("fake.ping");
  const written = readFileSync(file, "utf8");
  const [start, ...ended] = written
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(start).toMatchObject({ name: "tools/call execute", start: true });
  expect(start.attributes["gen_ai.tool.call.arguments"]).toContain("fake.ping");
  expect(ended).toHaveLength(2);
  expect(written).not.toContain(KEY);
});
