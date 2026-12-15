import { describe, expect, test } from "vite-plus/test";
import { buildPrelude } from "../src/prelude.ts";
import type { Bridge, Runtime } from "../src/runtime/types.ts";
import { wrapScript } from "../src/runtime/types.ts";
import type { Op } from "../src/sources/types.ts";

/** Behavioural suite every `Runtime` must pass. Uses only the `Runtime` contract. */
export function runConformance(name: string, make: () => Runtime): void {
  const hostDir = new URL(".", import.meta.url).pathname;
  const op = {} as Op;
  const prelude = buildPrelude([{ id: "fake", ops: { echo: op, fail: op, wait: op, hang: op } }]);

  let inFlight = 0;
  let peak = 0;
  let signals: AbortSignal[] = [];
  let onHang: (signal: AbortSignal) => Promise<unknown> = () => new Promise(() => {});

  const bridge: Bridge = async ({ op, args }, signal) => {
    if (op === "echo") return { args };
    if (op === "fail") throw new Error("boom");
    if (op === "hang") {
      signals.push(signal);
      return onHang(signal);
    }
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight--;
    return { ok: true };
  };

  const runtime = make();
  const run = (code: string, over: Partial<Parameters<Runtime["run"]>[1]> = {}) =>
    runtime.run(wrapScript(code), {
      bridge,
      timeoutMs: 2000,
      cpuMs: 2000,
      memoryMb: 32,
      stackKb: 64,
      logBytes: 1024,
      prelude,
      ...over,
    });
  const stillWorks = async () =>
    expect(await run("return 'alive'")).toMatchObject({ ok: true, value: "alive" });

  describe(`runtime conformance: ${name}`, () => {
    test("returns a value", async () => {
      expect(await run("return { n: 1 + 1, s: 'x' }")).toEqual({
        ok: true,
        value: { n: 2, s: "x" },
        logs: [],
        imageRefs: [],
      });
      expect(await run("const r = await fake.echo({ a: 1 }); return r.args.a")).toMatchObject({
        ok: true,
        value: 1,
      });
    });

    test("bridge rejection gives ok: false, and only a message string reaches the script", async () => {
      const r = await run("await fake.fail()");
      expect(r.ok).toBe(false);
      expect(r.error).toContain("boom");

      const caught = await run(`
        try { await fake.fail() } catch (e) {
          return { isError: e instanceof Error, message: e.message, all: String(e.stack) + JSON.stringify(e) }
        }`);
      expect(caught).toMatchObject({ ok: true, value: { isError: true, message: "boom" } });
      const all = (caught.value as { all: string }).all;
      expect(all).not.toContain(hostDir);
      expect(all).not.toContain("node:");
    });

    test("logs are captured and capped", async () => {
      expect(
        (await run("console.log('a', 1, { x: 1 }); console.error(new TypeError('t'))")).logs,
      ).toEqual(['a 1 {"x":1}', "TypeError: t"]);
      const { logs } = await run("for (let i = 0; i < 50; i++) console.log('0123456789')", {
        logBytes: 64,
      });
      // Each line costs its bytes plus one.
      expect(logs.length).toBe(6);
      expect(logs.slice(0, -1).every((l) => l === "0123456789")).toBe(true);
      expect(logs.at(-1)).toMatch(/truncated/);
      const empty = await run("for (let i = 0; i < 1e4; i++) console.log('')", { logBytes: 64 });
      expect(empty.logs.length).toBe(65);
      expect(empty.logs.at(-1)).toMatch(/truncated/);
    });

    test("Promise.all of 5 bridge calls runs them in parallel", async () => {
      peak = 0;
      const r = await run("return (await Promise.all([1,2,3,4,5].map(() => fake.wait()))).length");
      expect(r).toMatchObject({ ok: true, value: 5 });
      expect(peak).toBe(5);
    });

    for (const [label, code] of [
      ["busy loop", "while (true) {}"],
      ["microtask loop", "for (;;) await null"],
      ["never-resolving await", "await new Promise(() => {})"],
      ["deep recursion", "const f = () => f() + 1; return f()"],
      [
        "deep JSON.stringify",
        "let o = {}; for (let i = 0; i < 1e5; i++) o = { o }; return JSON.stringify(o).length",
      ],
      ["deep return value", "let o = {}; for (let i = 0; i < 1e5; i++) o = { o }; return o"],
    ]) {
      test(`${label} ends ok: false and the next run works`, async () => {
        const r = await run(code, { timeoutMs: 500, memoryMb: 16 });
        expect(r.ok).toBe(false);
        expect(r.error).toBeTruthy();
        await stillWorks();
      });
    }

    test("allocation bomb is stopped by the memory cap, not the clock", async () => {
      const r = await run("const a = []; while (true) a.push(new Uint8Array(1 << 20))", {
        timeoutMs: 10_000,
        memoryMb: 16,
      });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/memory/i);
      await stillWorks();
    });

    test("a busy loop ends near cpuMs, not timeoutMs", async () => {
      const started = Date.now();
      const r = await run("while (true) {}", { timeoutMs: 10_000, cpuMs: 200 });
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/CPU budget exceeded/) });
      expect(Date.now() - started).toBeLessThan(2000);
      await stillWorks();
    });

    test("a hostile run does not stop an overlapping one", async () => {
      // Same wall clock for both: only the CPU budget can save the good run.
      const o = { timeoutMs: 1000, cpuMs: 200 };
      const [bad, good] = await Promise.all([
        run("await fake.wait(); while (true) {}", o),
        run("await fake.wait(); await fake.wait(); return 7", o),
      ]);
      expect(bad).toMatchObject({ ok: false, error: expect.stringMatching(/CPU budget/) });
      expect(good).toMatchObject({ ok: true, value: 7 });
    });

    test("geo.distanceKm matches a known distance", async () => {
      // London to Paris, great circle on a 6371 km sphere.
      const r = await run(
        "return geo.distanceKm({ lat: 51.5074, lon: -0.1278 }, { lat: 48.8566, lon: 2.3522 })",
      );
      expect(r.value).toBeCloseTo(343.6, 0);
      const box = await run(
        "const p = { lat: 10, lon: 20 }; const b = geo.bboxAround(p, 50); return [b, geo.inBbox(p, b), geo.inBbox({ lat: 11, lon: 20 }, b)]",
      );
      expect(box.value).toMatchObject([
        [expect.any(Number), expect.any(Number), expect.any(Number), expect.any(Number)],
        true,
        false,
      ]);
    });

    test("timeout aborts the bridge signal", async () => {
      signals = [];
      onHang = () => new Promise(() => {});
      const r = await run("await fake.hang()", { timeoutMs: 200 });
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/timed out/) });
      expect(signals.length).toBe(1);
      expect(signals[0]!.aborted).toBe(true);
    });

    test("timing out with a bridge call pending tears down cleanly", async () => {
      signals = [];
      const late: Promise<void>[] = [];
      // Settle (resolve and reject) only after the run is torn down.
      onHang = (signal) =>
        new Promise((resolve, reject) => {
          const odd = signals.length % 2;
          signal.addEventListener("abort", () => {
            const t = new Promise<void>((r) => setTimeout(r, 10)).then(() =>
              odd ? resolve({ late: true }) : reject(new Error("aborted")),
            );
            late.push(t);
          });
        });
      const problems: unknown[] = [];
      const note = (e: unknown) => problems.push(e);
      process.on("unhandledRejection", note);
      process.on("uncaughtException", note);
      try {
        const r = await run("await Promise.all([fake.hang(), fake.hang()])", { timeoutMs: 200 });
        expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/timed out/) });
        expect(signals.every((s) => s.aborted)).toBe(true);
        await Promise.all(late);
        await new Promise((r) => setTimeout(r, 20));
        expect(problems).toEqual([]);
        await stillWorks();
      } finally {
        process.off("unhandledRejection", note);
        process.off("uncaughtException", note);
      }
    });

    test("no env, files, modules, network or timers", async () => {
      const names = [
        "process",
        "require",
        "module",
        "fetch",
        "XMLHttpRequest",
        "WebSocket",
        "setTimeout",
        "setInterval",
        "setImmediate",
        "Deno",
        "Bun",
        "std",
        "os",
        "__bridge",
        "__log",
      ];
      const r = await run(`return ${JSON.stringify(names)}.map((n) => typeof globalThis[n])`);
      expect(r).toMatchObject({ ok: true, value: names.map(() => "undefined") });
      expect(
        (await run("const m = await import('node:fs'); return typeof m.readFileSync")).ok,
      ).toBe(false);
      expect((await run("return eval(\"import('fs')\")")).ok).toBe(false);
      expect((await run("import fs from 'fs'")).ok).toBe(false);
    });
  });
}
