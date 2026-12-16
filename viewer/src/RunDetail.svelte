<script lang="ts">
  import hljs from "highlight.js/lib/core";
  import typescript from "highlight.js/lib/languages/typescript";
  import { duration, pretty, size } from "./format.ts";
  import { splitLines, type Run } from "./runs.ts";

  hljs.registerLanguage("typescript", typescript);

  let { run }: { run: Run } = $props();
  let openId = $state<string>();

  // highlight.js escapes the source, so its output is safe to insert as HTML.
  const lines = $derived(splitLines(hljs.highlight(run.code, { language: "typescript" }).value));
  const source = $derived(run.code.split("\n"));

  // While the script is being written, keep its newest line in view, unless the reader scrolled
  // up: one of the last few lines must still be on screen to keep following.
  let code = $state<HTMLElement>();
  $effect(() => {
    const rows = code?.children;
    const pane = code?.closest("main");
    if (run.status !== "writing" || !lines.length || !rows?.length || !pane) return;
    const near = rows[Math.max(0, rows.length - 8)]!;
    if (near.getBoundingClientRect().top < pane.getBoundingClientRect().bottom)
      rows[rows.length - 1]!.scrollIntoView({ block: "nearest" });
  });
  const open = $derived(run.calls.find((c) => c.id === openId));
  const end = $derived(Math.max(run.ms, ...run.calls.map((c) => c.at + c.ms), 1));
  const slowest = $derived([...run.calls].sort((a, b) => b.ms - a.ms)[0]);
  const failed = $derived(run.calls.filter((c) => c.failed).length);
  const finished = $derived(run.status === "ok" || run.status === "failed");
  const titles = {
    writing: "Writing the script for",
    running: "Running for",
    ok: "Succeeded in",
    failed: "Failed in",
    unfinished: "Never finished",
  };
</script>

<div class="summary">
  <h1 class:bad={run.status === "failed" || run.status === "unfinished"}>
    {titles[run.status]}
    {run.status === "unfinished" ? "" : duration(run.ms)}
  </h1>
  {#if run.status !== "writing"}<ul class="muted">
    <li>
      {run.calls.length} source calls{run.status === "running" ? " finished" : ""}{#if failed}, <span
          class="bad">{failed} failed</span
        >{/if}
    </li>
    {#if slowest}<li>Slowest: {slowest.name}, {duration(slowest.ms)}</li>{/if}
    {#if run.status === "ok"}
      <li>
        Returned {size(run.result)} of text (about {Math.round(run.result.length / 4).toLocaleString()}
        tokens)
      </li>
    {/if}
    {#if finished}<li>{run.images} images, size not recorded</li>{/if}
  </ul>{/if}
  {#if run.status === "failed"}<pre class="error bad">{run.result}</pre>{/if}
</div>

<div class="work">
  <section>
    <h2>Script</h2>
    <pre class="code" bind:this={code}>{#each lines as html, i (i)}<span
          class="line"
          class:hit={open && source[i]?.includes(`${open.name}(`)}
          ><i>{i + 1}</i><span>{@html html || " "}</span></span
        >{/each}</pre>
  </section>
  <div class="side">
    <section>
      <h2>Calls</h2>
      {#each run.calls as call (call.id)}
        <button
          class="call"
          class:bad={call.failed}
          aria-expanded={call.id === openId}
          onclick={() => (openId = call.id === openId ? undefined : call.id)}
        >
          <span class="row">
            <span>{call.name}</span>
            <span>{call.outcome.replace(/^ok /, "")} · {duration(call.ms)}</span>
          </span>
          <span class="track">
            <span
              class="bar"
              style:left="{(call.at / end) * 100}%"
              style:width="{(call.ms / end) * 100}%"
            ></span>
          </span>
          {#if call.id === openId}<pre class="args muted">{call.args}</pre>{/if}
        </button>
      {:else}
        <p class="muted">
          {run.status === "running" ? "Each call appears when it finishes." : "No source was called."}
        </p>
      {/each}
    </section>
    {#if run.status === "ok"}
      <section>
        <h2>Result</h2>
        <pre class="result">{pretty(run.result)}</pre>
      </section>
    {/if}
    {#if run.logs.length}
      <section>
        <h2>Logs</h2>
        <pre class="result">{run.logs.join("\n")}</pre>
      </section>
    {/if}
  </div>
</div>

<style>
  .summary {
    padding: var(--space-4) var(--space-5);
    border-bottom: var(--border-width) solid var(--color-border);
  }
  h1 {
    font-size: var(--text-lg);
  }
  ul {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1) var(--space-5);
    margin: var(--space-1) 0 0;
    padding: 0;
    list-style: none;
  }
  .error {
    margin-top: var(--space-3);
  }
  .work {
    display: grid;
    grid-template-columns: minmax(0, 1.6fr) minmax(var(--size-side), 1fr);
    align-items: start;
  }
  section {
    min-width: 0;
    padding: var(--space-4) var(--space-5) var(--space-6);
  }
  h2 {
    margin-bottom: var(--space-3);
  }
  .side {
    border-left: var(--border-width) solid var(--color-border);
  }
  .side section + section {
    border-top: var(--border-width) solid var(--color-border);
  }
  .code {
    white-space: normal;
  }
  .line {
    display: grid;
    grid-template-columns: var(--size-gutter) minmax(0, 1fr);
    border-radius: var(--radius-sm);
  }
  .line > i {
    font-style: normal;
    color: var(--color-text-muted);
    user-select: none;
  }
  .line > span {
    white-space: pre-wrap;
  }
  .line.hit {
    background: var(--color-select);
  }
  .code :global(:is(.hljs-keyword, .hljs-literal, .hljs-built_in)) {
    color: var(--color-accent);
  }
  .code :global(:is(.hljs-string, .hljs-regexp)) {
    color: var(--color-string);
  }
  .code :global(.hljs-number) {
    color: var(--color-number);
  }
  .code :global(.hljs-comment) {
    color: var(--color-text-muted);
    font-style: italic;
  }
  .code :global(.hljs-subst) {
    color: var(--color-text);
  }
  .call {
    display: block;
    width: 100%;
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-sm);
    font-size: var(--text-xs);
  }
  .call:hover,
  .call[aria-expanded="true"] {
    background: var(--color-select);
  }
  .row {
    display: flex;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .row > span:last-child {
    text-align: right;
    overflow-wrap: anywhere;
  }
  .track {
    display: block;
    position: relative;
    height: var(--size-bar);
    background: var(--color-surface);
    border-radius: var(--radius-sm);
  }
  .bar {
    position: absolute;
    inset-block: 0;
    min-width: var(--size-bar-min);
    background: var(--color-accent);
    border-radius: var(--radius-sm);
  }
  .call.bad .bar {
    background: var(--color-danger);
  }
  .args {
    margin-top: var(--space-1);
  }
  .result {
    max-height: var(--size-result);
    overflow: auto;
  }
  @media (max-width: 70rem) {
    .work {
      grid-template-columns: minmax(0, 1fr);
    }
    .side {
      border-left: 0;
      border-top: var(--border-width) solid var(--color-border);
    }
  }
</style>
