#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "./config.ts";
import { createServer } from "./server.ts";
import { sources } from "./sources/index.ts";
import { startTelemetry } from "./telemetry.ts";

// stdout carries MCP frames only; everything else goes to stderr.
const log = (line: string) => console.error(line);

// Keys may live in a dotenv file in the cwd; vars already in the environment win.
try {
  process.loadEnvFile();
} catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
}

let config;
try {
  config = loadConfig(process.argv.slice(2));
} catch (e) {
  log(e instanceof Error ? e.message : String(e));
  process.exit(1);
}

startTelemetry(config, process.env, log);

await createServer({ config, sources, env: process.env, log }).connect(new StdioServerTransport());
