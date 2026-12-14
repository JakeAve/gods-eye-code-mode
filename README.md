# gods-eye-code-mode

Code mode for the free APIs listed in `free-apis.md` (from gods-eye). Requires Node ≥ 24.

## MCP client config

Build first (`npm run build`), then point the client at the built bin:

```json
{
  "mcpServers": {
    "gods-eye-code-mode": {
      "command": "node",
      "args": [
        "/absolute/path/to/gods-eye-code-mode/dist/bin.mjs",
        "--config",
        "/absolute/path/to/config.json"
      ],
      "env": { "FIRMS_MAP_KEY": "your-firms-map-key" }
    }
  }
}
```

`--config` is optional (see `config.schema.json`). CPU-bound script code is cut at `limits.cpuMs` (time spent in synchronous script code, default 5 s), so a busy loop cannot hold the server for the whole wall clock. Both limits are soft against long-running native built-ins: a single long built-in call cannot be interrupted mid-call, though a run that finishes late still returns `ok: false`.
