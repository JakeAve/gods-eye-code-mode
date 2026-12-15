import { readFileSync } from "node:fs";
import { expect } from "vite-plus/test";
import { type Config, configSchema } from "../src/config.ts";
import type { Feature, OpContext } from "../src/sources/types.ts";

/** An offline OpContext whose fetch calls `handler` and records every request. */
export function stubCtx(
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  opts: { key?: string; config?: Config } = {},
): { ctx: OpContext; urls: URL[]; inits: (RequestInit | undefined)[] } {
  const urls: URL[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const ctx: OpContext = {
    fetch: async (url, init) => {
      urls.push(url);
      inits.push(init);
      return handler(url, init);
    },
    key: opts.key,
    signal: new AbortController().signal,
    putImage: () => "",
    addSecret: () => {},
    config: opts.config ?? configSchema.parse({}),
  };
  return { ctx, urls, inits };
}

/** Every feature has a string title and an ISO-8601 UTC time or null. */
export function expectContract(features: Feature[]): void {
  for (const f of features) {
    expect(f.type).toBe("Feature");
    expect(typeof f.properties.title).toBe("string");
    const time = f.properties.time;
    if (time !== null) {
      expect(typeof time).toBe("string");
      expect(new Date(time as string).toISOString()).toBe(time);
    }
  }
}

/** The one fenced js block in docs/brief.md, i.e. the documented brief script. */
export function briefScript(place: string): string {
  const md = readFileSync(new URL("../docs/brief.md", import.meta.url), "utf8");
  const code = /```js\n([\s\S]*?)```/.exec(md)![1]!;
  return code.replace(/const PLACE = "[^"]*";/, `const PLACE = ${JSON.stringify(place)};`);
}
