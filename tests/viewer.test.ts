import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { createViewer, readFrom } from "../scripts/viewer.ts";
import { parseLines, partialCode, splitLines, toRuns } from "../viewer/src/runs.ts";

const at = (ms: number) => new Date(1_000_000 + ms).toISOString();
const line = (spanId: string, extra: object) =>
  JSON.stringify({ time: at(0), traceId: "t", spanId, attributes: {}, ...extra });
const run = { name: "tools/call execute" };

test("pairs start and end lines, with a run missing either one", () => {
  const lines = parseLines(
    [
      line("done", { ...run, start: true }),
      line("c", {
        name: "usgs.query",
        parentSpanId: "done",
        time: at(5),
        durationMs: 7,
        attributes: { "bridge.outcome": "timeout" },
      }),
      line("done", { ...run, durationMs: 20, attributes: { "execute.ok": true } }),
      line("old", { ...run, durationMs: 3, attributes: { "execute.ok": false } }),
      line("live", { ...run, start: true, time: at(10) }),
      line("killed", { ...run, start: true, time: at(-400_000) }),
      "not json",
      '{"half',
    ].join("\n"),
  );
  const runs = toRuns(lines, 1_000_100);
  expect(Object.fromEntries(runs.map((r) => [r.id, r.status]))).toEqual({
    done: "ok",
    old: "failed",
    live: "running",
    killed: "unfinished",
  });
  expect(runs[0]!.id).toBe("live");
  expect(runs[0]!.ms).toBe(90);
  expect(runs.find((r) => r.id === "done")!.calls).toMatchObject([{ at: 5, failed: true }]);
});

test("decodes a script cut anywhere, even mid-escape", () => {
  const json = JSON.stringify({ code: 'const a = "x\\y";\nreturn a + "\u00e9" // done' });
  const full = partialCode(json);
  expect(full).toBe('const a = "x\\y";\nreturn a + "\u00e9" // done');
  for (let cut = 0; cut <= json.length; cut++)
    expect(full.startsWith(partialCode(json.slice(0, cut)))).toBe(true);
  expect(partialCode('{"code": "a\\u00')).toBe("a");
});

test("lists a draft until a run starts after it", () => {
  const draft = { id: "toolu", time: at(10), json: '{"code": "return 1', updated: 1_000_050 };
  const before = parseLines(line("old", { ...run, durationMs: 3, attributes: {} }));
  expect(toRuns(before, 1_000_060, draft)[0]).toMatchObject({
    id: "toolu",
    status: "writing",
    code: "return 1",
  });
  const started = parseLines(line("new", { ...run, start: true, time: at(20) }));
  expect(toRuns([...before, ...started], 1_000_060, draft).map((r) => r.id)).toEqual([
    "new",
    "old",
  ]);
  expect(toRuns(before, 1_040_000, draft).map((r) => r.id)).toEqual(["old"]);
});

test("closes and reopens highlight spans across lines", () => {
  expect(splitLines('<span class="a">x\ny</span> z')).toEqual([
    '<span class="a">x</span>',
    '<span class="a">y</span> z',
  ]);
});

test("reads whole lines from an offset and resets when the file shrinks", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "view-")), "traces.jsonl");
  expect(await readFrom(file, 0)).toEqual({ text: "", next: 0, reset: false });
  writeFileSync(file, "one\ntw");
  expect(await readFrom(file, 0)).toEqual({ text: "one\n", next: 4, reset: false });
  appendFileSync(file, "o\n");
  expect(await readFrom(file, 4)).toEqual({ text: "two\n", next: 8, reset: false });
  expect(await readFrom(file, 0, 6)).toEqual({ text: "two\n", next: 8, reset: true });
  writeFileSync(file, "new\n");
  expect(await readFrom(file, 8)).toEqual({ text: "new\n", next: 4, reset: true });
});

test("answers only local Host headers and serves nothing outside the page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "view-"));
  writeFileSync(join(dir, "secret.html"), "secret");
  const server = createViewer({ traceFile: join(dir, "none"), assets: join(dir, "assets") });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const status = (path: string, host: string) =>
    new Promise<number>((done, fail) => {
      request({ port, host: "127.0.0.1", path, headers: { host } }, (res) => {
        res.resume();
        done(res.statusCode!);
      })
        .on("error", fail)
        .end();
    });
  try {
    expect(await status("/spans", `localhost:${port}`)).toBe(200);
    expect(await status("/spans", "evil.example")).toBe(403);
    expect(await status("/draft", `localhost:${port}`)).toBe(200);
    expect(await status("/draft", "evil.example")).toBe(403);
    expect(await status("/%2e%2e/secret.html", `localhost:${port}`)).toBe(404);
  } finally {
    server.close();
  }
});
