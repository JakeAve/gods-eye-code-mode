import type { Register } from "claude-code";

/**
 * Writes the execute tool's arguments, as far as the model has written them, to a draft file
 * the run viewer polls. Every chunk passes through untouched, and a failed write is dropped.
 */
// ponytail: assumes the default trace folder; a custom telemetry.file leaves the viewer without drafts.
export const register: Register = (on) => {
  on("turn.step", async function* ($, e, next) {
    const calls = new Map<number, { id: string; time: string; json: string }>();
    // One write at a time, of the newest text only.
    let pending: string | undefined;
    let writing = false;
    const flush = async () => {
      if (writing) return;
      writing = true;
      while (pending !== undefined) {
        const text = pending;
        pending = undefined;
        try {
          const home = await $.env.get("HOME");
          if (home) await $.fs.write(`${home}/.cache/gods-eye-code-mode/draft.json`, text);
        } catch {}
      }
      writing = false;
    };
    for await (const c of next(e)) {
      yield c;
      if (c.kind === "tool" && c.name.endsWith("gods-eye-code-mode__execute"))
        calls.set(c.index, { id: c.id, time: new Date().toISOString(), json: "" });
      else if (c.kind === "input" && calls.has(c.index)) {
        const call = calls.get(c.index)!;
        call.json += c.json;
        pending = JSON.stringify({ ...call, updated: Date.now() });
        void flush();
      }
    }
  });
};
