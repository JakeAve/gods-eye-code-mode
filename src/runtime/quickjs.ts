import {
  newQuickJSWASMModule,
  RELEASE_SYNC,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from "quickjs-emscripten";
import { SCRIPT_FILENAME, type Runtime, type RunResult } from "./types.ts";

type Outcome = Pick<RunResult, "ok" | "value" | "error">;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createQuickjsRuntime(): Runtime {
  return {
    run: (js, o) =>
      runOnce(js, o).catch((e: unknown) => ({
        ok: false,
        error: `sandbox error: ${message(e)}`,
        logs: [],
        imageRefs: [],
      })),
  };
}

async function runOnce(js: string, o: Parameters<Runtime["run"]>[1]): Promise<RunResult> {
  // One WASM module per run: a host-side failure in this run cannot touch another.
  const vm = await newQuickJSWASMModule(RELEASE_SYNC);
  const deadline = Date.now() + o.timeoutMs;
  return new Promise<RunResult>((resolve) => {
    const rt = vm.newRuntime();
    const ctx = rt.newContext();
    const ac = new AbortController();
    const pending = new Set<QuickJSDeferredPromise>();
    const logs: string[] = [];
    let logUsed = 0;
    let logCut = false;
    let timedOut = false;
    // Time spent in synchronous guest slices (every `guard` call); the shared
    // Node thread is blocked for exactly this long.
    let cpuUsed = 0;
    let sliceStart = 0;
    let cpuOut = false;
    const overCpu = () => (cpuOut ||= cpuUsed + Date.now() - sliceStart > o.cpuMs);
    let done = false;
    let stringify: QuickJSHandle | undefined;
    let result: QuickJSHandle | undefined;

    const cap = (s: string) => s.slice(0, o.logBytes);
    const timeoutError = () => `timed out after ${o.timeoutMs} ms`;

    // Single exit. Order matters: abort host work, dispose deferreds and handles,
    // then the context, then the runtime, or JS_FreeRuntime asserts.
    const finish = (out: Outcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ac.abort();
      try {
        for (const d of pending) d.dispose();
        result?.dispose();
        stringify?.dispose();
        ctx.dispose();
        rt.dispose();
      } catch {
        // The module is dropped with this closure either way.
      }
      if (logCut) logs.push(`[logs truncated at ${o.logBytes} bytes]`);
      resolve({ ...out, logs, imageRefs: [] });
    };
    const fail = (error: string) =>
      finish({
        ok: false,
        error: timedOut ? timeoutError() : cpuOut ? `CPU budget exceeded (${o.cpuMs} ms)` : error,
      });

    // A thrown guest value as text: name, message and the top frames (which carry
    // `script.ts:<line>`), never the whole stack.
    const describe = (h: QuickJSHandle): string => {
      try {
        if (ctx.typeof(h) !== "object") return cap(String(ctx.dump(h)));
        const str = (k: string) =>
          ctx.getProp(h, k).consume((v) => (ctx.typeof(v) === "string" ? ctx.getString(v) : ""));
        const head = `${str("name") || "Error"}: ${str("message")}`;
        const frames = str("stack").split("\n").filter(Boolean).slice(0, 3);
        return cap([head, ...frames].join("\n"));
      } catch {
        return "script failed";
      } finally {
        h.dispose();
      }
    };

    // Drain guest jobs, then settle if the script's promise has.
    const pump = () => {
      if (done || !result) return;
      const jobs = rt.executePendingJobs();
      if (jobs.error) return fail(describe(jobs.error));
      const s = ctx.getPromiseState(result);
      if (s.type === "pending") {
        // No jobs left and no bridge call in flight: nothing can ever settle it.
        if (pending.size === 0) fail("script awaited a promise that can never settle");
        return;
      }
      if (s.type === "rejected") return fail(describe(s.error));
      const json = ctx.callFunction(stringify!, ctx.undefined, s.value);
      if (s.value !== result) s.value.dispose();
      if (json.error) return fail(describe(json.error));
      const text = json.value.consume((v) =>
        ctx.typeof(v) === "string" ? ctx.getString(v) : undefined,
      );
      // A native builtin (e.g. indexOf over a huge sparse array) never polls the
      // interrupt handler, so a late finisher is still a timeout.
      if (Date.now() > deadline) timedOut = true;
      if (timedOut || overCpu()) return fail("");
      finish({ ok: true, value: text === undefined ? undefined : JSON.parse(text) });
    };
    const guard = (fn: () => void) => {
      if (done) return;
      sliceStart = Date.now();
      try {
        fn();
      } catch (e) {
        fail(`sandbox error: ${message(e)}`);
      } finally {
        cpuUsed += Date.now() - sliceStart;
      }
    };

    const timer = setTimeout(
      () => {
        timedOut = true;
        fail(timeoutError());
      },
      Math.max(0, deadline - Date.now()),
    );

    guard(() => {
      rt.setMemoryLimit(o.memoryMb * 1024 * 1024);
      rt.setMaxStackSize(o.stackKb * 1024);
      // Stays tripped once past the deadline or the CPU budget; only polled inside
      // a guard slice, so sliceStart is current.
      rt.setInterruptHandler(() => timedOut || (timedOut = Date.now() > deadline) || overCpu());

      ctx
        .newFunction("__log", (h) => {
          if (ctx.typeof(h) !== "string") return;
          const line = ctx.getString(h);
          // +1 per line, so empty lines still count.
          const bytes = Buffer.byteLength(line) + 1;
          if (logCut || logUsed + bytes > o.logBytes) logCut = true;
          else {
            logUsed += bytes;
            logs.push(line);
          }
        })
        .consume((f) => ctx.setProp(ctx.global, "__log", f));

      ctx
        .newFunction("__bridge", (h) => {
          const d = ctx.newPromise();
          pending.add(d);
          const payload = ctx.typeof(h) === "string" ? ctx.getString(h) : "null";
          const settle = (ok: boolean, text: () => string) =>
            guard(() => {
              pending.delete(d);
              ctx.newString(text()).consume((v) => (ok ? d.resolve(v) : d.reject(v)));
              d.dispose();
              pump();
            });
          // Async wrapper: a synchronous bridge throw becomes a rejection.
          (async () => o.bridge(JSON.parse(payload), ac.signal))().then(
            (v) => settle(true, () => JSON.stringify(v) ?? "null"),
            (e: unknown) => settle(false, () => message(e)),
          );
          return d.handle;
        })
        .consume((f) => ctx.setProp(ctx.global, "__bridge", f));

      const prelude = ctx.evalCode(o.prelude, "prelude.js", { type: "global" });
      if (prelude.error) return fail(describe(prelude.error));
      prelude.value.dispose();

      // Captured before the script runs, so the script cannot swap it out.
      stringify = ctx.getProp(ctx.global, "JSON").consume((j) => ctx.getProp(j, "stringify"));

      const r = ctx.evalCode(js, SCRIPT_FILENAME, { type: "global" });
      if (r.error) return fail(describe(r.error));
      result = r.value;
      pump();
    });
  });
}
