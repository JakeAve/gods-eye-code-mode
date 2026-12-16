# gods-eye-code-mode

Code mode for the free APIs listed in `free-apis.md` (from gods-eye). Requires Node ≥ 24.

## MCP client config

This repo ships a project `.mcp.json` for Claude Code. Build first (`npm run build`), then give Claude Code the key without pasting it into any MCP config:

- put it in the gitignored `.claude/settings.local.json` as `{ "env": { "FIRMS_MAP_KEY": "<your key>" } }` (Claude Code applies settings `env` to its own environment),
- export `FIRMS_MAP_KEY` in the shell that launches Claude Code, or
- put `NAME=<your key>` lines in a gitignored `.env` in the directory the server starts in (the repo root for `.mcp.json`). The server loads it at startup; variables already in the environment win.

Approve the project server when Claude Code asks on first use.

Both keys are optional; every other source needs none:

- `FIRMS_MAP_KEY` for `firms` (NASA FIRMS fire hotspots).
- `AISSTREAM_API_KEY` for `ais` (live ship positions from aisstream.io).

Without a key, that source reports `not configured: <KEY>` and the rest keep working.

## Example: "what's happening here?"

[`docs/brief.md`](docs/brief.md) is a complete `execute` script: it geocodes a place, asks every source at once, and returns a short summary per source. Calling `ais` keeps the stream open for up to `ais.windowMs` (default 10 s), which adds up to that much to every brief that calls it.

For clients outside this repo (e.g. Claude Desktop), use an absolute bin path and Node's `--env-file` flag pointing at a key file you keep outside git, instead of an inline key:

```json
{
  "mcpServers": {
    "gods-eye-code-mode": {
      "command": "node",
      "args": [
        "--env-file=/absolute/path/to/your/key-file",
        "/absolute/path/to/gods-eye-code-mode/dist/bin.mjs"
      ]
    }
  }
}
```

The key file holds one `NAME=<your key>` line per key (`FIRMS_MAP_KEY`, `AISSTREAM_API_KEY`). Add `"--config", "/absolute/path/to/config.json"` after the bin path to override limits.

`--config` is optional (see `config.schema.json`). CPU-bound script code is cut at `limits.cpuMs` (time spent in synchronous script code, default 5 s), so a busy loop cannot hold the server for the whole wall clock. Both limits are soft against long-running native built-ins: a single long built-in call cannot be interrupted mid-call, though a run that finishes late still returns `ok: false`.

## Traces

The server records OpenTelemetry traces: one `tools/call execute` span per run, holding the script and its result, with a child span per source call (args, outcome, cache hit). Keys are redacted. A run also writes a `"start": true` line, holding the script, as soon as it begins. Spans are appended as JSON lines to `~/.cache/gods-eye-code-mode/traces.jsonl` (`telemetry.file` in the config; `""` turns it off; the file is not rotated). They also go over OTLP/HTTP when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.

To watch runs in a browser (script, calls as they finish, result), start the viewer and open http://localhost:4545:

```bash
npm run viewer
```

In Claude Code, `/watch-code <question>` does that and runs the question. The viewer listens on this machine only.

The `watch-code` skill folder is also a Claude Code mod (`watch-code@skills-dir`, loaded in sessions started in this folder once it is trusted). It writes the `execute` script to `~/.cache/gods-eye-code-mode/draft.json` while Claude writes it, so the viewer shows the script being typed before the run starts.

## Satellites overhead

`celestrak.overhead` lists the satellites above a place. Positions are computed from CelesTrak element sets, cached under `~/.cache/gods-eye-code-mode/celestrak/` for two hours (`celestrak.cacheTtlMs`).

## Show me

`execute` can return images: before/after satellite snapshots (`worldview`, `sentinel2`), live traffic camera frames (`caltrans`, `wsdot`, `drivebc`, `tfl`, `deldot`) and vessel or aircraft photos (`vessels`, `aircraft`). Each image comes with a caption naming its attribution and capture time, and stale or broken camera frames are dropped with a reason.

- **ffmpeg (optional):** DelDOT cameras are HLS streams, so their frames need `ffmpeg` on `PATH` (or `cameras.ffmpegPath` in the config). Without it, DelDOT cameras are left out and every other source still works.
- **`PLANESPOTTERS_CONTACT` (optional):** a contact (e.g. `you@example.com`) sent only to `api.planespotters.net`, as that API asks. When it is unset, `aircraft.photo` uses Wikimedia Commons instead.
- **Camera index cache:** each provider's camera list is cached for 24 h (`cameras.indexTtlMs`) under `~/.cache/gods-eye-code-mode/cameras/` (`cameras.cacheDir`). Delete that folder to force a refresh.

## Worktrees

`npm install` in a new git worktree links the main checkout's env file into it and prints which keys are present (yes/no).
