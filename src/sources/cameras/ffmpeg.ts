import { spawn } from "node:child_process";
import { sniffImage } from "../image.ts";

const present = new Map<string, Promise<boolean>>();

/** Whether `<path> -version` runs; any spawn error (ENOENT) means absent. Memoized per path, except a timeout. */
export function hasFfmpeg(path: string, timeoutMs: number): Promise<boolean> {
  let p = present.get(path);
  if (!p) {
    p = new Promise<boolean>((resolve) => {
      const child = spawn(path, ["-version"], { stdio: "ignore" });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        present.delete(path); // a slow probe is retried next call, not remembered as absent
        resolve(false);
      }, timeoutMs);
      const done = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      };
      child.on("error", () => done(false));
      child.on("close", (code) => done(code === 0));
    });
    present.set(path, p);
  }
  return p;
}

/** Tests only. */
export function resetFfmpeg(): void {
  present.clear();
  queue = Promise.resolve();
}

/** Lines and `URI="..."` attributes of an HLS playlist, as written. */
function playlistUris(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (!line.startsWith("#")) out.push(line);
    else for (const m of line.matchAll(/URI="([^"]*)"/g)) out.push(m[1] as string);
  }
  return out;
}

/**
 * Whether every URI in the playlist resolves to the playlist's own origin.
 * Security: ffmpeg still fetches the playlist again, any variant playlists and the segments
 * itself, so those (and their redirects) are not bridge-checked; only this first copy is vetted.
 */
export function playlistOk(text: string, playlistUrl: string): boolean {
  if (!text.startsWith("#EXTM3U")) return false;
  const origin = new URL(playlistUrl).origin;
  return playlistUris(text).every((u) => URL.parse(u, playlistUrl)?.origin === origin);
}

// ponytail: one grab at a time process-wide; queue time counts against the caller's frame timer.
let queue: Promise<unknown> = Promise.resolve();

/** One scaled JPEG from a stream, one grab at a time. No shell; killed on timeout, abort or over `maxBytes`. */
export function grabFrame(url: string, o: Parameters<typeof grabOnce>[1]): Promise<Uint8Array> {
  const run = queue.then(() => grabOnce(url, o));
  queue = run.catch(() => {});
  return run;
}

function grabOnce(
  url: string,
  o: {
    path: string;
    userAgent: string;
    timeoutMs: number;
    maxBytes: number;
    maxWidth: number;
    signal: AbortSignal;
  },
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    if (o.signal.aborted) return reject(new Error("aborted"));
    // Quotes are for ffmpeg's filter parser (the comma in min()), not a shell.
    const child = spawn(
      o.path,
      [
        "-nostdin",
        "-loglevel",
        "error",
        "-user_agent",
        o.userAgent,
        "-protocol_whitelist",
        "https,tls,tcp,crypto",
        "-i",
        url,
        "-frames:v",
        "1",
        "-vf",
        `scale='min(${o.maxWidth},iw)':-2`,
        "-q:v",
        "5",
        "-f",
        "image2pipe",
        "-vcodec",
        "mjpeg",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal.removeEventListener("abort", onAbort);
      if (err) {
        child.kill("SIGKILL");
        return reject(err);
      }
      const bytes = new Uint8Array(Buffer.concat(chunks));
      if (sniffImage(bytes) !== "image/jpeg") return reject(new Error("not an image"));
      resolve(bytes);
    };
    const onAbort = () => settle(new Error("aborted"));
    const timer = setTimeout(() => settle(new Error("timeout")), o.timeoutMs);
    o.signal.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (c: Buffer) => {
      size += c.byteLength;
      if (size > o.maxBytes) settle(new Error(`over ${o.maxBytes} bytes`));
      else chunks.push(c);
    });
    child.on("error", (e: NodeJS.ErrnoException) =>
      settle(new Error(`ffmpeg: ${e.code ?? "error"}`)),
    );
    child.on("close", (code) => settle(code === 0 ? undefined : new Error(`ffmpeg exit ${code}`)));
  });
}
