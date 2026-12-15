import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createHost } from "./bridge.ts";
import type { Config } from "./config.ts";
import { execute } from "./execute.ts";
import { buildPrelude } from "./prelude.ts";
import { createQuickjsRuntime } from "./runtime/quickjs.ts";
import type { Runtime } from "./runtime/types.ts";
import { search } from "./search.ts";
import type { Source } from "./sources/types.ts";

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
    async ({ query }) => ({
      content: [{ type: "text", text: JSON.stringify(search(query, { sources, host }), null, 2) }],
    }),
  );

  server.registerTool(
    "execute",
    {
      description:
        "Run TypeScript (erasable types only, no imports) in a sandbox. Source ids (e.g. photon to geocode a place, then usgs, nws, news) are globals whose ops return Promise<BridgeResult>; use Promise.all or Promise.allSettled to call several at once, filter in code, and `return` the value. Call `search` first for every source and its signatures.",
      inputSchema: z.object({ code: z.string() }),
    },
    async ({ code }) => {
      const r = await execute(code, { runtime, host, config, prelude, log });
      const content: (
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      )[] = [{ type: "text", text: r.text }];
      if (r.logs.length) content.push({ type: "text", text: `logs:\n${r.logs.join("\n")}` });
      for (const i of r.images) content.push({ type: "image", data: i.data, mimeType: i.mimeType });
      return { content, isError: !r.ok };
    },
  );

  return server;
}
