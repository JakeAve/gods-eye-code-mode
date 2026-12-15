# gods-eye-code-mode

Code mode for the free APIs listed in `free-apis.md` (from gods-eye). Requires Node ≥ 24.

## MCP client config

This repo ships a project `.mcp.json` for Claude Code. Build first (`npm run build`), then give Claude Code the key without pasting it into any MCP config:

- put it in the gitignored `.claude/settings.local.json` as `{ "env": { "FIRMS_MAP_KEY": "<your key>" } }` (Claude Code applies settings `env` to its own environment), or
- export `FIRMS_MAP_KEY` in the shell that launches Claude Code.

Approve the project server when Claude Code asks on first use. Without a key, `usgs` still works and `firms` reports `not configured: FIRMS_MAP_KEY`.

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

The key file holds one line, `FIRMS_MAP_KEY=<your key>`. Add `"--config", "/absolute/path/to/config.json"` after the bin path to override limits.

`--config` is optional (see `config.schema.json`). CPU-bound script code is cut at `limits.cpuMs` (time spent in synchronous script code, default 5 s), so a busy loop cannot hold the server for the whole wall clock. Both limits are soft against long-running native built-ins: a single long built-in call cannot be interrupted mid-call, though a run that finishes late still returns `ok: false`.

## Show me

`execute` can return images: before/after satellite snapshots (`worldview`, `sentinel2`), live traffic camera frames (`caltrans`, `wsdot`, `drivebc`, `tfl`, `deldot`) and vessel or aircraft photos (`vessels`, `aircraft`). Each image comes with a caption naming its attribution and capture time, and stale or broken camera frames are dropped with a reason.

- **ffmpeg (optional):** DelDOT cameras are HLS streams, so their frames need `ffmpeg` on `PATH` (or `cameras.ffmpegPath` in the config). Without it, DelDOT cameras are left out and every other source still works.
- **`PLANESPOTTERS_CONTACT` (optional):** a contact (e.g. `you@example.com`) sent only to `api.planespotters.net`, as that API asks. When it is unset, `aircraft.photo` uses Wikimedia Commons instead.
- **Camera index cache:** each provider's camera list is cached for 24 h (`cameras.indexTtlMs`) under `~/.cache/gods-eye-code-mode/cameras/` (`cameras.cacheDir`). Delete that folder to force a refresh.
