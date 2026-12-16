import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createHost } from "./bridge.ts";
import type { Config } from "./config.ts";
import { execute, type ExecuteResult } from "./execute.ts";
import { buildPrelude } from "./prelude.ts";
import { createQuickjsRuntime } from "./runtime/quickjs.ts";
import type { Runtime } from "./runtime/types.ts";
import { search } from "./search.ts";
import type { Source } from "./sources/types.ts";
import { tracer } from "./telemetry.ts";

/** The one runtime switch: add a case here to swap the sandbox. */
const runtimes: Record<Config["runtime"], () => Runtime> = { quickjs: createQuickjsRuntime };

export function createServer(deps: {
  config: Config;
  sources: Source[];
  env: Record<string, string | undefined>;
  log: (line: string) => void;
}): McpServer {
  const { config, sources, log } = deps;
  const host = createHost(deps);
  const runtime = runtimes[config.runtime]();
  const prelude = buildPrelude(sources);
  const server = new McpServer({ name: "gods-eye-code-mode", version: "0.0.0" });

  server.registerTool(
    "search",
    {
      description:
        "Find data sources and their operations. Returns each op's TypeScript signature, description, attribution and whether it is configured. Empty query lists all.",
      inputSchema: z.object({ query: z.string().describe("Substring; empty lists everything") }),
    },
    async ({ query }) => {
      const attributes = {
        "mcp.method.name": "tools/call",
        "gen_ai.tool.name": "search",
        "gen_ai.tool.call.arguments": host.redact(query),
      };
      tracer.startSpan("tools/call search", { attributes }).end();
      return {
        content: [
          { type: "text", text: JSON.stringify(search(query, { sources, host }), null, 2) },
        ],
      };
    },
  );

  server.registerTool(
    "execute",
    {
      description:
        "Run TypeScript (erasable types only, no imports) in a sandbox. Source ids (e.g. photon to geocode a place, then usgs, nws, news) are globals whose ops return Promise<BridgeResult>; use Promise.all or Promise.allSettled to call several at once, filter in code, and `return` the value. Call `search` first for every source and its signatures." +
        " To show a place: worldview.snapshot twice (dates ~10 days apart) for a before/after pair first, then `near` on every camera source (caltrans, wsdot, drivebc, tfl, deldot) in Promise.all, sort by distanceKm, then in up to 3 rounds take the next (4 - frames so far) nearest ids, group them by provider and call `frames` for each group, so a dropped camera is replaced by the next nearest; at most 4 frames in total. Images come back captioned with attribution and capture time.",
      inputSchema: z.object({ code: z.string() }),
    },
    async ({ code }) => {
      const r = await execute(code, { runtime, host, config, prelude, log });
      return { content: executeContent(r), isError: !r.ok };
    },
  );

  return server;
}

/** MCP content for an execute result; each image's caption is a text block right before it. */
export function executeContent(r: ExecuteResult) {
  const content: (
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  )[] = [{ type: "text", text: r.text }];
  if (r.logs.length) content.push({ type: "text", text: `logs:\n${r.logs.join("\n")}` });
  for (const i of r.images) {
    if (i.caption !== undefined) content.push({ type: "text", text: i.caption });
    content.push({ type: "image", data: i.data, mimeType: i.mimeType });
  }
  return content;
}
