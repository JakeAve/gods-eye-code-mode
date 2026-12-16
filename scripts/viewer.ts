/**
 * The run viewer's web server: the built page, plus the trace file from a byte offset.
 * Traces hold full scripts and results, so it binds to loopback, checks Host and sends no CORS.
 * POST /ask runs one question through `claude -p`, limited to the code mode tools.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { parseEnv } from "node:util";
import { loadConfig } from "../src/config.ts";
import { tracePath } from "../src/telemetry.ts";
import type { Ask } from "../viewer/src/runs.ts";

export const PORT = 4545;
/** The checkout: `claude` runs here so `.mcp.json` and the MCP server's own env file resolve. */
const ROOT = resolve(import.meta.dirname, "..");
const MAX_PROMPT = 4000;
// ponytail: one question at a time, killed after 10 minutes; a queue if that gets in the way.
const ASK_MS = 10 * 60_000;
const TOOLS = ["mcp__gods-eye-code-mode__search", "mcp__gods-eye-code-mode__execute"];

// ponytail: a first load reads at most the last 8 MB; older runs are not shown.
const TAIL_BYTES = 8 * 1024 * 1024;

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
};

/**
 * The one key `claude` needs, from the environment or the checkout's env file. Read here and
 * not loaded into process.env, so no other key in that file reaches Claude or the page.
 */
export function oauthToken(dir = ROOT): string | undefined {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    return parseEnv(readFileSync(join(dir, ".env"), "utf8")).CLAUDE_CODE_OAUTH_TOKEN || undefined;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/**
 * This server's environment without the variables that would change whose account Claude uses
 * (an API key wins over the token) or tie it to the Claude session that started the viewer.
 */
export function childEnv(env: NodeJS.ProcessEnv, token: string | undefined) {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env))
    if (!/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$)/.test(k)) out[k] = v;
  if (token) out.CLAUDE_CODE_OAUTH_TOKEN = token;
  return out;
}

/** Whole lines from `from` onward. `reset` means the reader must drop what it has. */
export async function readFrom(file: string, from: number, tail = TAIL_BYTES) {
  let handle;
  try {
    handle = await open(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return { text: "", next: 0, reset: from > 0 };
  }
  try {
    const { size } = await handle.stat();
    const reset = from > size; // truncated or replaced
    let start = reset ? 0 : from;
    const skipped = size - start > tail;
    if (skipped) start = size - tail;
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const bytes = buffer.subarray(0, bytesRead);
    // A skip lands mid-line; drop up to the first newline. Hold back a half-written last line.
    const first = skipped ? bytes.indexOf(10) + 1 : 0;
    const end = Math.max(bytes.lastIndexOf(10) + 1, first);
    return { text: bytes.toString("utf8", first, end), next: start + end, reset: reset || skipped };
  } finally {
    await handle.close();
  }
}

async function readBody(req: IncomingMessage, limit: number) {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > limit) return "";
  }
  return text;
}

export function createViewer({
  traceFile,
  assets,
  claude = "claude",
  token,
  cwd = ROOT,
}: {
  traceFile: string;
  assets: string;
  /** The command to run; tests pass a fake. */
  claude?: string;
  token?: string;
  cwd?: string;
}) {
  const draftFile = join(dirname(traceFile), "draft.json");
  let ask: Ask | undefined;

  /** Runs one question, streaming the execute call's arguments to the draft file as Claude writes them. */
  function startAsk(prompt: string) {
    const current: Ask = { prompt, status: "running", started: Date.now() };
    ask = current;
    const redact = (t: string) => (token ? t.replaceAll(token, "[token]") : t);
    const finish = (patch: Partial<Ask>) => {
      if (current.status !== "running") return;
      clearTimeout(timer);
      Object.assign(current, patch);
    };
    const child = spawn(
      claude,
      [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--mcp-config",
        join(cwd, ".mcp.json"),
        "--strict-mcp-config",
        "--tools",
        "",
        "--allowedTools",
        ...TOOLS,
        "--append-system-prompt",
        "Answer with the gods-eye-code-mode tools: call search for signatures, then execute. Reply in a few lines.",
      ],
      { cwd, env: childEnv(process.env, token), stdio: ["pipe", "pipe", "pipe"] },
    );
    const timer = setTimeout(() => {
      child.kill();
      finish({ status: "failed", error: `Stopped after ${ASK_MS / 60_000} minutes` });
    }, ASK_MS);
    // On stdin, not argv: a prompt starting with "-" is not read as a flag.
    child.stdin.on("error", () => {}); // a child that never started; "error" below reports it
    child.stdin.end(prompt);
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d).slice(-2000)));
    const calls = new Map<number, { id: string; time: string; json: string }>();
    let result: { is_error?: boolean; result?: string } | undefined;
    createInterface({ input: child.stdout }).on("line", (line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m?.type === "result") result = m;
      if (m?.type !== "stream_event") return;
      const e = m.event;
      // Block indexes restart with each message.
      if (e?.type === "message_start") calls.clear();
      else if (
        e?.type === "content_block_start" &&
        e.content_block?.type === "tool_use" &&
        String(e.content_block.name).endsWith("gods-eye-code-mode__execute")
      )
        calls.set(e.index, { id: e.content_block.id, time: new Date().toISOString(), json: "" });
      else if (e?.type === "content_block_delta" && e.delta?.type === "input_json_delta") {
        const call = calls.get(e.index);
        if (!call) return;
        call.json += e.delta.partial_json;
        try {
          mkdirSync(dirname(draftFile), { recursive: true });
          writeFileSync(draftFile, JSON.stringify({ ...call, updated: Date.now() }));
        } catch {} // the run still shows once it starts
      }
    });
    child.on("error", (e) => finish({ status: "failed", error: redact(e.message) }));
    child.on("close", (code) => {
      if (result && !result.is_error) finish({ status: "done", answer: result.result ?? "" });
      else
        finish({
          status: "failed",
          error: redact(result?.result || stderr.trim() || `claude exited with code ${code}`),
        });
    });
  }

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : PORT;
    // Refuses a web page that resolves its own name to 127.0.0.1 to read the traces.
    if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(req.headers.host ?? ""))
      return void res.writeHead(403).end();
    res.setHeader("content-security-policy", "default-src 'self'");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("cache-control", "no-store");
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/ask" && req.method === "POST") {
      // Any page can POST to localhost: only this page's own JSON requests start a run.
      if (
        !(req.headers["content-type"] ?? "").startsWith("application/json") ||
        ![`http://localhost:${port}`, `http://127.0.0.1:${port}`].includes(req.headers.origin ?? "")
      )
        return void res.writeHead(403).end();
      let prompt: unknown;
      try {
        prompt = JSON.parse(await readBody(req, MAX_PROMPT * 2)).prompt;
      } catch {}
      if (typeof prompt !== "string" || !prompt.trim() || prompt.length > MAX_PROMPT)
        return void res.writeHead(400).end();
      // After the await above, so two requests sent together cannot both start.
      if (ask?.status === "running") return void res.writeHead(409).end();
      startAsk(prompt.trim());
      return void res
        .writeHead(202, { "content-type": "application/json" })
        .end(JSON.stringify(ask));
    }
    if (url.pathname === "/ask")
      return void res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(ask ?? null));
    if (url.pathname === "/spans") {
      const from = Math.max(0, Number(url.searchParams.get("from")) || 0);
      const { text, next, reset } = await readFrom(traceFile, from);
      res.writeHead(200, {
        "content-type": "application/x-ndjson",
        "x-next-offset": String(next),
        "x-reset": String(reset),
      });
      return void res.end(text);
    }
    if (url.pathname === "/draft") {
      // Rewritten whole and not atomically: the page skips a half-written one.
      const body = await readFile(draftFile).catch((e) => {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
        throw e;
      });
      return void res.writeHead(200, { "content-type": "application/json" }).end(body);
    }
    const path = resolve(assets, `.${url.pathname === "/" ? "/index.html" : url.pathname}`);
    const type = types[extname(path)];
    if (!type || !path.startsWith(assets + sep)) return void res.writeHead(404).end();
    try {
      const body = await readFile(path);
      res.writeHead(200, { "content-type": type }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  };
  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      console.error(e instanceof Error ? e.message : String(e));
      res.writeHead(500).end();
    });
  });
  return server;
}

// Not import.meta.main: Node 24.0 and 24.1 do not have it, and engines allows them.
if (process.argv[1] === import.meta.filename) {
  const traceFile = tracePath(loadConfig(process.argv.slice(2)));
  if (!traceFile) throw new Error('telemetry.file is "", so there are no runs to show');
  const assets = resolve(import.meta.dirname, "../dist/viewer");
  createViewer({ traceFile, assets, token: oauthToken() }).listen(PORT, "127.0.0.1", () =>
    console.log(`viewer: http://localhost:${PORT} reading ${traceFile}`),
  );
}
