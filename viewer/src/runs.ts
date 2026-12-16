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
  /** `unfinished`: no end was recorded and none can still come. */
  status: "running" | "ok" | "failed" | "unfinished";
  ms: number;
  code: string;
  result: string;
  logs: string[];
  images: number;
  calls: Call[];
};

const RUN = "tools/call execute";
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

/** Newest first. A run is its start line, its end line or both. */
export function toRuns(lines: Line[], now: number): Run[] {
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
