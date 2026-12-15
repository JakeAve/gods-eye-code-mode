/**
 * Runtime contract. Before the prelude runs, the runtime installs two globals:
 * `__bridge(call)` returning a promise and `__log(line)`. The prelude captures
 * and deletes them so scripts cannot reach them.
 */
export type Bridge = (
  call: { source: string; op: string; args: unknown },
  signal: AbortSignal,
) => Promise<unknown>;

export type RunResult = {
  ok: boolean;
  value?: unknown;
  error?: string;
  logs: string[];
  imageRefs: string[];
};

export interface Runtime {
  run(
    js: string,
    o: {
      bridge: Bridge;
      timeoutMs: number;
      /** Budget for time spent in synchronous guest code (eval and job slices). */
      cpuMs: number;
      memoryMb: number;
      stackKb: number;
      logBytes: number;
      prelude: string;
    },
  ): Promise<RunResult>;
}

export const SCRIPT_FILENAME = "script.ts";

/** One line, so the first user line is line 2 and error lines shift back by one. */
export const wrapScript = (code: string): string => `(async () => {\n${code}\n})()`;
