import { randomUUID } from "node:crypto";
import { context, SpanStatusCode } from "@opentelemetry/api";
import { type Config, resolveSource } from "./config.ts";
import type { Bridge } from "./runtime/types.ts";
import type { BridgeResult, OpContext, RateLimit, Source } from "./sources/types.ts";
import { tracer } from "./telemetry.ts";

export interface Host {
  forRun(runId: string): { bridge: Bridge; imageRefs(): string[]; release(): void };
  redact(text: string): string;
  takeImage(ref: string): { data: Uint8Array; mimeType: string; caption?: string } | undefined;
  configured(source: Source): boolean;
  /** Whether the contact value is set, for a source with `contactHost`. */
  contact(source: Source): boolean;
}

const MARKER = "[REDACTED]";

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

/** Security rule, not config: args never carry a URL (or a scheme, or a backslash). */
function hasUrl(v: unknown): boolean {
  if (typeof v === "string")
    return (
      v.includes("://") || v.startsWith("//") || v.includes("\\") || /^[a-z][a-z0-9+.-]*:/i.test(v)
    );
  if (v && typeof v === "object") return Object.entries(v).some(([k, x]) => hasUrl(k) || hasUrl(x));
  return false;
}

export function createHost(deps: {
  config: Config;
  sources: Source[];
  env: Record<string, string | undefined>;
  fetch?: typeof fetch;
  log: (line: string) => void;
}): Host {
  const { config, env, log } = deps;
  const { limits } = config;
  const doFetch = deps.fetch ?? fetch;
  // Resolve up front so a bad override fails at startup.
  const sources = new Map(
    deps.sources.map((source) => {
      const resolved = resolveSource(config, source);
      const bucket = { tokens: resolved.rateLimit.requests, t: Date.now() };
      return [source.id, { source, ...resolved, bucket }];
    }),
  );

  const secrets = new Set<string>();
  const addSecret = (s: string) => {
    if (!s) return;
    for (const form of [s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1)])
      secrets.add(form);
  };
  const keyOf = (s: Source) => (s.keyEnv && env[s.keyEnv]) || undefined;
  for (const s of deps.sources) addSecret(keyOf(s) ?? "");
  const { contactEnv } = config.planespotters;
  const contact = env[contactEnv] || undefined;
  // Never echo the value: it is a secret and may be malformed.
  if (contact !== undefined && (contact.length < 6 || /[\r\n]/.test(contact)))
    throw new Error(`${contactEnv} must be at least 6 characters on one line`);
  addSecret(contact ?? "");

  const redact = (text: string) => {
    for (const s of [...secrets].sort((a, b) => b.length - a.length))
      text = text.replaceAll(s, MARKER);
    return text;
  };
  // Guest-controlled text: redact first (a cut could split a key), then one line, capped.
  const clip = (text: string) =>
    redact(text)
      .replace(/[\r\n\u2028\u2029]/g, " ")
      .slice(0, limits.errorBytes);

  // Bounded by limits.cacheBytes (serialized length); oldest first out (Map insertion order).
  const cache = new Map<string, { expires: number; size: number; result: BridgeResult }>();
  let cacheUsed = 0;
  const uncache = (k: string) => {
    cacheUsed -= cache.get(k)?.size ?? 0;
    cache.delete(k);
  };
  function cachePut(k: string, expires: number, result: BridgeResult) {
    const size = JSON.stringify(result).length;
    uncache(k);
    if (size > limits.cacheBytes) return;
    const now = Date.now();
    for (const [key, v] of cache) if (v.expires <= now) uncache(key);
    for (const key of cache.keys()) {
      if (cacheUsed + size <= limits.cacheBytes) break;
      uncache(key);
    }
    cache.set(k, { expires, size, result });
    cacheUsed += size;
  }
  const images = new Map<string, { data: Uint8Array; mimeType: string; caption?: string }>();

  async function takeToken(b: { tokens: number; t: number }, rl: RateLimit, signal: AbortSignal) {
    for (;;) {
      const now = Date.now();
      b.tokens = Math.min(rl.requests, b.tokens + ((now - b.t) * rl.requests) / rl.perMs);
      b.t = now;
      if (b.tokens >= 1) {
        b.tokens -= 1;
        return;
      }
      await sleep(((1 - b.tokens) * rl.perMs) / rl.requests, signal);
    }
  }

  function makeFetch(signal: AbortSignal, source: Source): OpContext["fetch"] {
    return async (url, init) => {
      const headers = new Headers(init?.headers);
      let current = new URL(url);
      if (current.protocol !== "https:" && current.protocol !== "http:")
        throw new Error(`refused scheme ${current.protocol}`);
      for (let hops = 0; ; hops++) {
        // Per hop: only the source's contact host ever sees the contact.
        let ua = config.userAgent;
        if (current.protocol === "https:" && current.host === source.contactHost) {
          if (!contact) throw new Error("contact not configured");
          ua = `${config.userAgent} contact: ${contact}`;
        }
        headers.set("User-Agent", ua);
        const res = await doFetch(current, { ...init, headers, redirect: "manual", signal });
        const location = res.headers.get("location");
        if (String(res.status).startsWith("3") && location) {
          await res.body?.cancel();
          if (hops >= limits.redirects) throw new Error("too many redirects");
          const next = new URL(location, current);
          if (next.host !== current.host) throw new Error("cross-host redirect refused");
          if (
            next.protocol !== "https:" &&
            !(next.protocol === "http:" && current.protocol === "http:")
          )
            throw new Error("redirect to insecure or unknown scheme refused");
          current = next;
          continue;
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        if (res.body) {
          for await (const chunk of res.body) {
            size += chunk.byteLength;
            // Leaving the loop cancels the stream.
            if (size > limits.responseBytes)
              throw new Error(`response over ${limits.responseBytes} bytes`);
            chunks.push(chunk);
          }
        }
        // Null-body statuses (204, 304) reject any body, even an empty one.
        const out = new Response(chunks.length ? Buffer.concat(chunks) : null, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        });
        // A built Response has url "": report the final hop so ops can re-check their allow-list.
        Object.defineProperty(out, "url", { value: current.href });
        return out;
      }
    };
  }

  function forRun(runId: string) {
    // Taken here, not per call: the guest's callbacks need not keep the async context.
    const parent = context.active();
    const refs: string[] = [];
    // Never decremented: a failed call's images are dropped but stay charged.
    let imageCount = 0;
    let calls = 0;
    let active = 0;
    let imageBytes = 0;
    let released = false;
    const waiters = new Set<() => void>();

    async function acquire(signal: AbortSignal) {
      while (active >= limits.concurrentFetches) {
        await new Promise<void>((resolve, reject) => {
          const wake = () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          };
          const onAbort = () => {
            waiters.delete(wake);
            reject(new Error("aborted"));
          };
          if (signal.aborted) return onAbort();
          waiters.add(wake);
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      active++;
    }
    function releaseSlot() {
      active--;
      const all = [...waiters];
      waiters.clear();
      for (const w of all) w();
    }

    const call = async (
      c: { source: string; op: string; args: unknown },
      signal: AbortSignal,
    ): Promise<{ result: BridgeResult; hit: boolean }> => {
      if (++calls > limits.bridgeCalls)
        throw new Error(`bridge call limit ${limits.bridgeCalls} reached`);
      const entry = typeof c.source === "string" ? sources.get(c.source) : undefined;
      if (!entry) throw new Error(`unknown source: ${String(c.source)}`);
      const { source } = entry;
      if (typeof c.op !== "string" || !Object.hasOwn(source.ops, c.op))
        throw new Error(`unknown op: ${source.id}.${String(c.op)}`);
      const op = source.ops[c.op];
      if (hasUrl(c.args)) throw new Error("URL-shaped args are not allowed");
      const parsed = op.args.safeParse(c.args);
      // Issue codes and paths only: never echo received key names or values.
      if (!parsed.success)
        throw new Error(
          `invalid args: ${parsed.error.issues.map((i) => `${i.code} at ${i.path.map(String).join(".") || "(root)"}`).join("; ")}`,
        );
      const key = keyOf(source);
      if (source.keyEnv && !key) throw new Error(`not configured: ${source.keyEnv}`);
      if (signal.aborted) throw new Error("aborted");

      const cacheKey = JSON.stringify([source.id, c.op, parsed.data]);
      const cached = cache.get(cacheKey);
      if (cached && Date.now() < cached.expires) return { result: cached.result, hit: true };

      await acquire(signal);
      const ac = new AbortController();
      let rejectAborted: (e: Error) => void = () => {};
      const aborted = new Promise<never>((_, reject) => (rejectAborted = reject));
      aborted.catch(() => {});
      const onAbort = () => {
        ac.abort();
        rejectAborted(new Error("aborted"));
      };
      if (signal.aborted) onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const callRefs: string[] = [];
      let ok = false;
      let usedImage = false;
      let refusedImage = false; // a budget refusal makes the result run-specific: never cached
      let settled = false;
      try {
        await takeToken(entry.bucket, entry.rateLimit, signal);
        const ctx: OpContext = {
          fetch: makeFetch(ac.signal, source),
          key,
          signal: ac.signal,
          addSecret,
          config,
          putImage(bytes, mimeType) {
            if (settled || released) throw new Error("call already finished");
            if (imageCount >= limits.images || imageBytes + bytes.byteLength > limits.imageBytes) {
              refusedImage = true;
              throw new Error(
                imageCount >= limits.images
                  ? `image limit ${limits.images} reached`
                  : `image bytes over ${limits.imageBytes}`,
              );
            }
            usedImage = true;
            imageCount++;
            imageBytes += bytes.byteLength;
            const ref = randomUUID();
            images.set(ref, { data: bytes, mimeType });
            refs.push(ref);
            callRefs.push(ref);
            return ref;
          },
        };
        const running = op.run(parsed.data, ctx);
        running.catch(() => {});
        const timedOut = new Promise<"timeout">((r) => {
          timer = setTimeout(() => r("timeout"), entry.timeoutMs);
        });
        const out = await Promise.race([running, timedOut, aborted]);
        const base = { source: source.id, attribution: source.attribution };
        if (out === "timeout")
          return { result: { ...base, features: [], timedOut: true }, hit: false };
        const result: BridgeResult = { ...base, features: out };
        // Every image leaves with a caption: the op's own, else the source's attribution.
        for (const ref of callRefs) {
          const caption = out.find((f) => f?.properties?.ref === ref)?.properties.caption;
          const img = images.get(ref); // gone if the run was released meanwhile
          if (img) img.caption = clip(typeof caption === "string" ? caption : source.attribution);
        }
        ok = true;
        if (!usedImage && !refusedImage && entry.cacheTtlMs > 0)
          cachePut(cacheKey, Date.now() + entry.cacheTtlMs, result);
        return { result, hit: false };
      } finally {
        settled = true;
        if (!ok)
          for (const ref of callRefs) {
            images.delete(ref);
            refs.splice(refs.indexOf(ref), 1);
          }
        clearTimeout(timer);
        ac.abort();
        signal.removeEventListener("abort", onAbort);
        releaseSlot();
      }
    };

    const bridge: Bridge = async (c, signal) => {
      const started = Date.now();
      let outcome = "error";
      let hit = false;
      const name = clip(`${String(c?.source)}.${String(c?.op)}`);
      const span = tracer.startSpan(name, {}, parent);
      try {
        // Guest-controlled, so capped like every other logged value.
        span.setAttribute("bridge.args", clip(JSON.stringify(c?.args) ?? "undefined"));
        const r = await call(c, signal);
        hit = r.hit;
        outcome = r.result.timedOut ? "timeout" : `ok ${r.result.features.length} features`;
        // Redact the serialized result so no form of a key ever enters the sandbox.
        return JSON.parse(redact(JSON.stringify(r.result))) as BridgeResult;
      } catch (e) {
        const message = clip(e instanceof Error ? e.message : String(e));
        outcome = `error: ${message}`;
        span.setStatus({ code: SpanStatusCode.ERROR, message });
        // Only the redacted message crosses: no cause, no host stack.
        const err = new Error(message);
        err.stack = message;
        throw err;
      } finally {
        span.setAttributes({ "bridge.cache_hit": hit, "bridge.outcome": outcome });
        span.end();
        log(
          clip(
            `${runId} ${String(c?.source)}.${String(c?.op)} ${Date.now() - started}ms cache=${hit ? "hit" : "miss"} ${outcome}`,
          ),
        );
      }
    };

    return {
      bridge,
      imageRefs: () => [...refs],
      release() {
        released = true;
        for (const r of refs) images.delete(r);
      },
    };
  }

  return {
    forRun,
    redact,
    takeImage(ref) {
      const img = images.get(ref);
      images.delete(ref);
      return img;
    },
    configured: (s) => !s.keyEnv || !!env[s.keyEnv],
    contact: (s) => !!s.contactHost && !!contact,
  };
}
