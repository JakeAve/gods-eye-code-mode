import { spawn } from "node:child_process";
import { sniffImage } from "../image.ts";

const present = new Map<string, Promise<boolean>>();

/** Whether `<path> -version` runs; any spawn error (ENOENT) means absent. Memoized per path. */
export function hasFfmpeg(path: string): Promise<boolean> {
  let p = present.get(path);
  if (!p) {
    p = new Promise<boolean>((resolve) => {
      const child = spawn(path, ["-version"], { stdio: "ignore" });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    });
    present.set(path, p);
  }
  return p;
}

/** Tests only. */
export function resetFfmpeg(): void {
  present.clear();
}

/** One scaled JPEG from a stream. No shell; killed on timeout, abort or over `maxBytes`. */
export function grabFrame(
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
