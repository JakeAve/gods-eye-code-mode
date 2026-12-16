<script lang="ts">
  import { onMount } from "svelte";
  import RunDetail from "./RunDetail.svelte";
  import { parseLines, toRuns, type Draft, type Line } from "./runs.ts";
  import { clock, duration, used } from "./format.ts";

  // ponytail: keeps the last 5000 lines in the page and regroups them all on each update.
  const KEEP = 5000;

  let lines = $state.raw<Line[]>([]);
  let draft = $state.raw<Draft>();
  let now = $state(Date.now());
  let picked = $state<string>();
  let connected = $state(true);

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

  function pick(id: string) {
    picked = id === runs[0]?.id ? undefined : id;
  }
</script>

<div class="app">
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
    height: 100vh;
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
      height: auto;
    }
    nav {
      max-height: var(--size-nav);
      border-right: 0;
      border-bottom: var(--border-width) solid var(--color-border);
    }
  }
</style>
