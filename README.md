# gods-eye-code-mode

An MCP server that puts free public APIs (fires, quakes, weather, aircraft, ships, news, cameras, satellite imagery) behind a code mode tool. Instead of one tool call per API, the model writes a script that calls them together, filters in a sandbox and returns only what matters.

Two tools: `search` finds the function signatures, `execute` runs the script. [`docs/brief.md`](docs/brief.md) is an example script ("what's happening here?").

## Setup

Needs Node 24 or later.

```bash
npm install
```

```bash
npm run build
```

API keys go in a gitignored `.env` in the repo root, one per line. All are optional; every other source works without one.

```
FIRMS_MAP_KEY=your-key
AISSTREAM_API_KEY=your-key
```

| Variable                | What it enables                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------- |
| `FIRMS_MAP_KEY`         | Fire hotspots. [Get a NASA FIRMS key](https://firms.modaps.eosdis.nasa.gov/api/map_key/).       |
| `AISSTREAM_API_KEY`     | Live ship positions. [Get an aisstream.io key](https://aisstream.io/).                          |
| `PLANESPOTTERS_CONTACT` | Not a key: your email, sent only to Planespotters for aircraft photos (else Wikimedia Commons). |

DelDOT cameras also need `ffmpeg` on your `PATH`.

## Run it in Claude Code

Start Claude Code in this folder and approve the `gods-eye-code-mode` server from `.mcp.json`. Then ask a question, or watch the script being written and run:

```
/watch-code any fires or quakes near Los Angeles today?
```

The script shows in a viewer at http://localhost:4545. The desktop app opens it for you; in a terminal, run `npm run viewer` and open that address.

## Ask from the viewer

The viewer's prompt box runs the question with `claude -p` in this folder, with only `search` and `execute` allowed, so no Claude session needs to be open. It needs a build (`npm run build`) and a token:

```bash
claude setup-token
```

Put the token in `.env` as `CLAUDE_CODE_OAUTH_TOKEN=...`. The viewer reads only that key from the file and passes Claude no other one; it also drops any `ANTHROPIC_*` variable, which would bill an API key instead. One question runs at a time.

## Run it from another MCP client

Use absolute paths, and keep the keys (same format as above) in a file outside git:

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

Leave out the `--env-file` line if you have no keys. To change limits, add `"--config", "/absolute/path/to/config.json"` after the bin path ([options](config.schema.json)).
