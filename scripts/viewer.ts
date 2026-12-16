/**
 * The run viewer's web server: the built page, plus the trace file from a byte offset.
 * Traces hold full scripts and results, so it binds to loopback, checks Host and sends no CORS.
 */
import { open, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { loadConfig } from "../src/config.ts";
import { tracePath } from "../src/telemetry.ts";

export const PORT = 4545;

// ponytail: a first load reads at most the last 8 MB; older runs are not shown.
const TAIL_BYTES = 8 * 1024 * 1024;

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
};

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

export function createViewer({ traceFile, assets }: { traceFile: string; assets: string }) {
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
      // The watch-code mod rewrites it whole and not atomically: the page skips a half-written one.
      const body = await readFile(join(dirname(traceFile), "draft.json")).catch((e) => {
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
  createViewer({ traceFile, assets }).listen(PORT, "127.0.0.1", () =>
    console.log(`viewer: http://localhost:${PORT} reading ${traceFile}`),
  );
}
