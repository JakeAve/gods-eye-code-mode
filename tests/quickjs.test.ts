import { expect, test } from "vite-plus/test";
import { buildPrelude } from "../src/prelude.ts";
import { createQuickjsRuntime } from "../src/runtime/quickjs.ts";
import { wrapScript } from "../src/runtime/types.ts";
import { runConformance } from "./runtime.conformance.ts";

runConformance("quickjs", createQuickjsRuntime);

const prelude = buildPrelude([{ id: "fake", ops: {} }]);
const opts = {
  bridge: async () => null,
  timeoutMs: 2000,
  cpuMs: 2000,
  memoryMb: 32,
  stackKb: 64,
  logBytes: 1024,
  prelude,
};
const runtime = createQuickjsRuntime();

test("globalThis holds only built-ins, console, geo and source ids", async () => {
  const r = await runtime.run(
    wrapScript("return Object.getOwnPropertyNames(globalThis).sort()"),
    opts,
  );
  expect(r.value).toEqual(
    [
      "AggregateError",
      "Array",
      "ArrayBuffer",
      "BigInt",
      "BigInt64Array",
      "BigUint64Array",
      "Boolean",
      "DataView",
      "Date",
      "Error",
      "EvalError",
      "FinalizationRegistry",
      "Float16Array",
      "Float32Array",
      "Float64Array",
      "Function",
      "Infinity",
      "Int16Array",
      "Int32Array",
      "Int8Array",
      "InternalError",
      "Iterator",
      "JSON",
      "Map",
      "Math",
      "NaN",
      "Number",
      "Object",
      "Promise",
      "Proxy",
      "RangeError",
      "ReferenceError",
      "Reflect",
      "RegExp",
      "Set",
      "SharedArrayBuffer",
      "String",
      "Symbol",
      "SyntaxError",
      "TypeError",
      "URIError",
      "Uint16Array",
      "Uint32Array",
      "Uint8Array",
      "Uint8ClampedArray",
      "WeakMap",
      "WeakRef",
      "WeakSet",
      "console",
      "decodeURI",
      "decodeURIComponent",
      "encodeURI",
      "encodeURIComponent",
      "escape",
      "eval",
      "fake",
      "geo",
      "globalThis",
      "isFinite",
      "isNaN",
      "parseFloat",
      "parseInt",
      "undefined",
      "unescape",
    ].sort(),
  );
});

test("prelude internals are not reachable as globals or lexical bindings", async () => {
  const r = await runtime.run(
    wrapScript("return [typeof bridge, typeof log, typeof stringify, typeof call, typeof R]"),
    opts,
  );
  expect(r.value).toEqual(["undefined", "undefined", "undefined", "undefined", "undefined"]);
});

test("recursion at the largest configurable stack fails the run, not the host", async () => {
  // At stackKb 1024 the host's own stack runs out before QuickJS's limit trips.
  const [bad, good] = await Promise.all([
    runtime.run(wrapScript("const f = () => f() + 1; return f()"), { ...opts, stackKb: 1024 }),
    runtime.run(wrapScript("return 1"), opts),
  ]);
  expect(bad.ok).toBe(false);
  expect(good).toMatchObject({ ok: true, value: 1 });
  expect(await runtime.run(wrapScript("return 2"), opts)).toMatchObject({ ok: true, value: 2 });
});

test("a thrown error keeps its script line", async () => {
  const r = await runtime.run(wrapScript("const a = 1;\nthrow new Error('x')"), opts);
  expect(r.error).toMatch(/^Error: x\n.*script\.ts:3/);
});

test("a run that finishes past its deadline is still a timeout", async () => {
  // Native builtins never poll QuickJS's interrupt handler, so this overruns the
  // deadline; the late result must not count as success.
  const r = await runtime.run(wrapScript("return Array(1e7).indexOf(1)"), {
    ...opts,
    timeoutMs: 20,
  });
  expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/timed out/) });
});
