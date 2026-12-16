<script lang="ts">
  import { onMount } from "svelte";
  import RunDetail from "./RunDetail.svelte";
  import { parseLines, toRuns, type Ask, type Draft, type Line } from "./runs.ts";
  import { clock, duration, used } from "./format.ts";

  // ponytail: keeps the last 5000 lines in the page and regroups them all on each update.
  const KEEP = 5000;

  let lines = $state.raw<Line[]>([]);
  let draft = $state.raw<Draft>();
  let now = $state(Date.now());
  let picked = $state<string>();
  let connected = $state(true);
  let ask = $state.raw<Ask | null>(null);
  let prompt = $state("");
  let refused = $state("");

  const runs = $derived(toRuns(lines, now, draft));
  // Follows the newest run until one is picked from the list.
  const run = $derived(runs.find((r) => r.id === picked) ?? runs[0]);

  let pane = $state<HTMLElement>();
  const shown = $derived(run?.id);

  // A different run starts at its top, not where the last one was scrolled to.
  $effect(() => {
    void shown;
    pane?.scrollTo(0, 0);
  });

  onMount(() => {
    let offset = 0;
    let timer: number;
    let stopped = false;
    async function poll() {
      try {
        const response = await fetch(`/spans?from=${offset}`);
        if (!response.ok) throw new Error(String(response.status));
        const added = parseLines(await response.text());
        const reset = response.headers.get("x-reset") === "true";
        offset = Number(response.headers.get("x-next-offset"));
        if (reset || added.length) lines = [...(reset ? [] : lines), ...added].slice(-KEEP);
        const text = await (await fetch("/draft")).text();
        // Empty or half-written mid-rewrite: keep the last good one. toRuns retires a stale draft.
        try {
          draft = JSON.parse(text) as Draft;
        } catch {}
        ask = (await (await fetch("/ask")).json()) as Ask | null;
        connected = true;
      } catch {
        connected = false;
      }
      now = Date.now();
      // Faster while a script is being written, so it grows a few characters at a time.
      if (!stopped) timer = window.setTimeout(poll, runs[0]?.status === "writing" ? 100 : 500);
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  });

  async function send(event: SubmitEvent) {
    event.preventDefault();
    refused = "";
    const response = await fetch("/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt }),
    }).catch(() => undefined);
    if (!response?.ok) {
      refused =
        response?.status === 409
          ? "Another question is still running."
          : "Could not start the question.";
      return;
    }
    ask = (await response.json()) as Ask;
    picked = undefined;
  }

  function pick(id: string) {
    picked = id === runs[0]?.id ? undefined : id;
  }
</script>

<div class="app">
  <section class="ask" aria-label="Ask Claude">
    <form onsubmit={send}>
      <label for="prompt" class="muted">Ask Claude</label>
      <input
        id="prompt"
        bind:value={prompt}
        maxlength="4000"
        required
        placeholder="Which satellites are over Salt Lake City right now?"
      />
      <button type="submit" disabled={ask?.status === "running"}>
        {ask?.status === "running" ? "Running…" : "Ask"}
      </button>
    </form>
    {#if refused}<p class="bad" role="alert">{refused}</p>{/if}
    {#if ask}
      <div class="answer" role="status">
        <p class="muted">{ask.prompt}</p>
        {#if ask.status === "running"}
          <p class="muted">Claude is working. Its script shows below as it is written.</p>
        {:else if ask.status === "failed"}
          <p class="bad">{ask.error}</p>
        {:else}
          <p class="text">{ask.answer}</p>
        {/if}
      </div>
    {/if}
  </section>
  <nav aria-label="Runs">
    <header>
      <h1>Runs</h1>
      {#if !connected}
        <p class="bad" role="status">Viewer server not reachable. Run npm run viewer.</p>
      {:else if picked}
        <button class="follow" onclick={() => (picked = undefined)}>Follow the newest run</button>
      {:else}
        <p class="muted" role="status">Following new runs</p>
      {/if}
    </header>
    {#each runs as r (r.id)}
      <button class="run" aria-current={r.id === run?.id} onclick={() => pick(r.id)}>
        <span class="row">
          <span>{clock(r.time)}</span>
          <span class={r.status === "failed" || r.status === "unfinished" ? "bad" : "muted"}>
            {#if r.status === "failed"}failed ·{:else if r.status === "running"}running ·{:else if r.status === "writing"}writing ·{/if}
            {r.status === "unfinished" ? "never finished" : duration(r.ms)}
          </span>
        </span>
        <span class="what muted">{used(r)}</span>
      </button>
    {/each}
  </nav>
  <main bind:this={pane}>
    {#if run}
      {#key run.id}
        <RunDetail {run} />
      {/key}
    {:else}
      <p class="empty muted">
        No runs yet. Ask Claude something that uses the execute tool, and it appears here.
      </p>
    {/if}
  </main>
</div>

<style>
  .app {
    display: grid;
    grid-template-columns: var(--size-nav) minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    height: 100vh;
  }
  .ask {
    grid-column: 1 / -1;
    padding: var(--space-3) var(--space-4);
    border-bottom: var(--border-width) solid var(--color-border);
  }
  form {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  form label {
    font-size: var(--text-xs);
  }
  input {
    flex: 1;
    min-width: 0;
    padding: var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-sm);
    background: var(--color-bg);
  }
  form button {
    padding: var(--space-2) var(--space-4);
    border-radius: var(--radius-sm);
    background: var(--color-accent);
    color: var(--color-bg);
  }
  form button:disabled {
    opacity: 0.6;
  }
  .answer {
    max-height: var(--size-result);
    overflow: auto;
    margin-top: var(--space-2);
  }
  .answer p {
    margin: var(--space-1) 0;
  }
  .text {
    white-space: pre-wrap;
  }
  nav {
    border-right: var(--border-width) solid var(--color-border);
    overflow: auto;
    background: var(--color-surface);
  }
  header {
    padding: var(--space-4);
    font-size: var(--text-xs);
  }
  .follow {
    padding: 0;
    color: var(--color-accent);
    text-decoration: underline;
  }
  .run {
    display: block;
    width: 100%;
    padding: var(--space-3) var(--space-4);
    border-top: var(--border-width) solid var(--color-border);
  }
  .run:hover {
    background: var(--color-bg);
  }
  .run[aria-current="true"] {
    background: var(--color-select);
  }
  .row {
    display: flex;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .what {
    display: block;
    font-size: var(--text-xs);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  main {
    overflow: auto;
  }
  .empty {
    padding: var(--space-5);
  }
  @media (max-width: 45rem) {
    .app {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto;
      height: auto;
    }
    nav {
      max-height: var(--size-nav);
      border-right: 0;
      border-bottom: var(--border-width) solid var(--color-border);
    }
  }
</style>
