/** Turns trace file lines into runs. No DOM and no Node, so both the page and tests can use it. */
export type Line = {
  time: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  start?: boolean;
  durationMs?: number;
  attributes: Record<string, unknown>;
};

export type Call = {
  id: string;
  name: string;
  /** Milliseconds after the run started. */
  at: number;
  ms: number;
  outcome: string;
  args: string;
  failed: boolean;
};

export type Run = {
  id: string;
  time: number;
  /** `writing`: the model is still writing the script. `unfinished`: no end was recorded and none can still come. */
  status: "writing" | "running" | "ok" | "failed" | "unfinished";
  ms: number;
  code: string;
  result: string;
  logs: string[];
  images: number;
  calls: Call[];
};

/** A question asked from the page (POST /ask), as GET /ask reports it. */
export type Ask = {
  prompt: string;
  status: "running" | "done" | "failed";
  started: number;
  answer?: string;
  error?: string;
};

/** The execute call's arguments as far as the model has written them (the watch-code mod's file). */
export type Draft = { id: string; time: string; json: string; updated: number };

const RUN = "tools/call execute";
/** A draft not written to for this long was denied or cut off, and has no run to hand over to. */
const DRAFT_IDLE_MS = 30_000;
/** The config's largest wall clock; a run older than this has been killed. */
const MAX_RUN_MS = 300_000;

export function parseLines(text: string): Line[] {
  return text.split("\n").flatMap((line) => {
    try {
      const parsed = JSON.parse(line) as Line;
      return typeof parsed?.name === "string" && parsed.attributes ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

const text = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * Newest first. A run is its start line, its end line or both. A draft is listed until a run
 * starts after it: a run starts only once its arguments are complete, so that run is the draft's.
 */
export function toRuns(lines: Line[], now: number, draft?: Draft): Run[] {
  const runs = toFinishedRuns(lines, now);
  const time = draft ? Date.parse(draft.time) : NaN;
  if (draft && now - draft.updated < DRAFT_IDLE_MS && !runs.some((r) => r.time >= time))
    runs.unshift({
      id: draft.id,
      time,
      status: "writing",
      ms: Math.max(0, now - time),
      code: partialCode(draft.json),
      result: "",
      logs: [],
      images: 0,
      calls: [],
    });
  return runs;
}

/** The `code` string of a cut-off `{"code": "...` JSON text, decoded as far as it goes. */
export function partialCode(json: string): string {
  const key = /"code"\s*:\s*"/.exec(json);
  if (!key) return "";
  const rest = json.slice(key.index + key[0].length);
  let code = "";
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '"') break;
    if (rest[i] !== "\\") {
      code += rest[i];
      continue;
    }
    const escape = rest.slice(i, i + (rest[i + 1] === "u" ? 6 : 2));
    try {
      code += JSON.parse(`"${escape}"`);
    } catch {
      break; // cut mid-escape; the next piece completes it
    }
    i += escape.length - 1;
  }
  return code;
}

function toFinishedRuns(lines: Line[], now: number): Run[] {
  const found = new Map<string, { start?: Line; end?: Line }>();
  const calls = new Map<string, Line[]>();
  for (const line of lines) {
    if (line.name === RUN) {
      const run = found.get(line.spanId) ?? {};
      run[line.start ? "start" : "end"] = line;
      found.set(line.spanId, run);
    } else if (line.parentSpanId) {
      const list = calls.get(line.parentSpanId);
      if (list) list.push(line);
      else calls.set(line.parentSpanId, [line]);
    }
  }
  return [...found]
    .map(([id, { start, end }]): Run => {
      const attributes = { ...start?.attributes, ...end?.attributes };
      const time = Date.parse((start ?? end)!.time);
      const status = end
        ? attributes["execute.ok"] === true
          ? "ok"
          : "failed"
        : now - time < MAX_RUN_MS
          ? "running"
          : "unfinished";
      const own = (calls.get(id) ?? [])
        .map((c): Call => {
          const outcome = text(c.attributes["bridge.outcome"]);
          return {
            id: c.spanId,
            name: c.name,
            at: Math.max(0, Date.parse(c.time) - time),
            ms: c.durationMs ?? 0,
            outcome,
            args: text(c.attributes["bridge.args"]),
            failed: !outcome.startsWith("ok"),
          };
        })
        .sort((a, b) => a.at - b.at);
      return {
        id,
        time,
        status,
        ms: end?.durationMs ?? (status === "running" ? Math.max(0, now - time) : 0),
        code: text(attributes["gen_ai.tool.call.arguments"]).trim(),
        result: text(attributes["gen_ai.tool.call.result"]),
        logs: Array.isArray(attributes["execute.logs"])
          ? attributes["execute.logs"].map(String)
          : [],
        images: Number(attributes["execute.images"]) || 0,
        calls: own,
      };
    })
    .sort((a, b) => b.time - a.time);
}

/** Splits highlighter HTML at newlines, closing and reopening the spans that cross them. */
export function splitLines(html: string): string[] {
  const open: string[] = [];
  return html.split("\n").map((line) => {
    const before = open.join("");
    for (const [tag] of line.matchAll(/<span[^>]*>|<\/span>/g))
      if (tag === "</span>") open.pop();
      else open.push(tag);
    return before + line + "</span>".repeat(open.length);
  });
}
