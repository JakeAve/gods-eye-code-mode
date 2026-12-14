# gods-eye-code-mode

Code mode for the free APIs listed in `free-apis.md` (from gods-eye).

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

`--config` is optional (see `config.schema.json`). The wall-clock limit is soft against long-running native built-ins: a run that finishes late returns `ok: false`, but cannot be interrupted mid-call.
