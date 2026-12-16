import type { Run } from "./runs.ts";

export const duration = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

export const clock = (time: number) =>
  new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });

export function size(text: string) {
  const bytes = new TextEncoder().encode(text).length;
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

export const used = (run: Run) =>
  [...new Set(run.calls.map((c) => c.name.split(".")[0]))].join(", ") ||
  (run.status === "writing"
    ? "writing the script"
    : run.status === "running"
      ? "waiting for calls"
      : "no source calls");

export function pretty(text: string) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}
