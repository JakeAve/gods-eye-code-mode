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
