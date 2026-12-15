import { EventEmitter } from "node:events";
import { beforeEach, expect, test, vi } from "vite-plus/test";

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  kill = vi.fn(() => {
    queueMicrotask(() => this.emit("close", null));
    return true;
  });
}
let behave: (child: FakeChild) => void = () => {};
const spawn = vi.fn((_path: string, _args: string[], _o: unknown) => {
  const child = new FakeChild();
  queueMicrotask(() => behave(child));
  return child;
});
vi.mock("node:child_process", () => ({ spawn }));

const { grabFrame, hasFfmpeg, playlistOk, resetFfmpeg } =
  await import("../src/sources/cameras/ffmpeg.ts");

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const opts = (signal = new AbortController().signal) => ({
  path: "ffmpeg",
  userAgent: "generic-ua",
  timeoutMs: 50,
  maxBytes: 100,
  maxWidth: 768,
  signal,
});
const enoent = (c: FakeChild) =>
  c.emit("error", Object.assign(new Error("spawn"), { code: "ENOENT" }));

beforeEach(() => {
  resetFfmpeg();
  spawn.mockClear();
});

test("hasFfmpeg: ENOENT is absent, exit 0 is present, memoized per path", async () => {
  behave = enoent;
  expect(await hasFfmpeg("nope", 50)).toBe(false);
  behave = (c) => c.emit("close", 0);
  expect(await hasFfmpeg("ffmpeg", 50)).toBe(true);
  expect(await hasFfmpeg("ffmpeg", 50)).toBe(true);
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(spawn.mock.calls[1]?.slice(0, 2)).toEqual(["ffmpeg", ["-version"]]);
});

test("grabFrame returns the JPEG with exact args and no shell", async () => {
  behave = (c) => {
    c.stdout.emit("data", JPEG);
    c.emit("close", 0);
  };
  expect(await grabFrame("https://video.test/live/a/playlist.m3u8", opts())).toEqual(
    new Uint8Array(JPEG),
  );
  const [path, args, o] = spawn.mock.calls[0] ?? [];
  expect(path).toBe("ffmpeg");
  expect(args).toEqual([
    "-nostdin",
    "-loglevel",
    "error",
    "-user_agent",
    "generic-ua",
    "-protocol_whitelist",
    "https,tls,tcp,crypto",
    "-i",
    "https://video.test/live/a/playlist.m3u8",
    "-frames:v",
    "1",
    "-vf",
    "scale='min(768,iw)':-2",
    "-q:v",
    "5",
    "-f",
    "image2pipe",
    "-vcodec",
    "mjpeg",
    "pipe:1",
  ]);
  expect(o).not.toHaveProperty("shell");
});

test("a hung grab is killed on timeout", async () => {
  let child: FakeChild | undefined;
  behave = (c) => (child = c);
  await expect(grabFrame("https://v.test/x.m3u8", opts())).rejects.toThrow("timeout");
  expect(child?.kill).toHaveBeenCalledWith("SIGKILL");
});

test("abort kills a running grab; an aborted signal spawns nothing", async () => {
  const ac = new AbortController();
  let child: FakeChild | undefined;
  behave = (c) => {
    child = c;
    ac.abort();
  };
  await expect(grabFrame("https://v.test/x.m3u8", opts(ac.signal))).rejects.toThrow("aborted");
  expect(child?.kill).toHaveBeenCalledWith("SIGKILL");
  spawn.mockClear();
  await expect(grabFrame("https://v.test/x.m3u8", opts(ac.signal))).rejects.toThrow("aborted");
  expect(spawn).not.toHaveBeenCalled();
});

test("over maxBytes kills; non-JPEG output and non-zero exit reject", async () => {
  let child: FakeChild | undefined;
  behave = (c) => {
    child = c;
    c.stdout.emit("data", Buffer.alloc(101));
  };
  await expect(grabFrame("https://v.test/x.m3u8", opts())).rejects.toThrow("over 100 bytes");
  expect(child?.kill).toHaveBeenCalled();
  behave = (c) => {
    c.stdout.emit("data", Buffer.from("<html>"));
    c.emit("close", 0);
  };
  await expect(grabFrame("https://v.test/x.m3u8", opts())).rejects.toThrow("not an image");
  behave = (c) => c.emit("close", 1);
  await expect(grabFrame("https://v.test/x.m3u8", opts())).rejects.toThrow("ffmpeg exit 1");
});

test("a hung -version probe is killed, reads as absent, and is retried next call", async () => {
  let child: FakeChild | undefined;
  behave = (c) => (child = c);
  expect(await hasFfmpeg("slow", 20)).toBe(false);
  expect(child?.kill).toHaveBeenCalledWith("SIGKILL");
  behave = (c) => c.emit("close", 0);
  expect(await hasFfmpeg("slow", 20)).toBe(true);
});

test("grabs run one at a time; a failed grab does not block the next", async () => {
  const children: FakeChild[] = [];
  behave = (c) => children.push(c);
  const a = grabFrame("https://v.test/a.m3u8", opts());
  const b = grabFrame("https://v.test/b.m3u8", opts());
  await new Promise((r) => setTimeout(r, 10));
  expect(spawn).toHaveBeenCalledTimes(1);
  children[0]?.emit("close", 1);
  await expect(a).rejects.toThrow("ffmpeg exit 1");
  await new Promise((r) => setTimeout(r, 10));
  expect(spawn).toHaveBeenCalledTimes(2);
  children[1]?.stdout.emit("data", JPEG);
  children[1]?.emit("close", 0);
  expect(await b).toEqual(new Uint8Array(JPEG));
});

test("playlistOk: every line and URI attribute must stay on the playlist's origin", () => {
  const base = "https://video.deldot.gov/live/a/playlist.m3u8";
  expect(playlistOk("#EXTM3U\nchunks.m3u8\n/live/a/seg1.ts\n", base)).toBe(true);
  expect(playlistOk("#EXTM3U\nhttps://evil.test/seg.ts\n", base)).toBe(false);
  expect(playlistOk("#EXTM3U\n//evil.test/seg.ts\n", base)).toBe(false);
  expect(
    playlistOk('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://evil.test/k"\nseg.ts\n', base),
  ).toBe(false);
  expect(playlistOk("\xff\xd8\xff", base)).toBe(false);
});
