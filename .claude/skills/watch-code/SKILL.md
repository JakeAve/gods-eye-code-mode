---
name: watch-code
description: Use when asked to watch code mode work, "watch-code", "view work", or to run a question while showing the generated script live. Opens the run viewer in the Browser pane, then answers the question with the gods-eye-code-mode execute tool.
---

# watch-code

The argument is the question to run. With none, open the viewer, ask what to run and wait.

1. Check this session has the `search` and `execute` tools of the `gods-eye-code-mode`
   MCP server. If it does not, stop: tell the user to run `npm run build` in this folder,
   start a new session here and approve the server. Do not answer the question another way.
2. Start the viewer with the Browser pane's `preview_start`, `name: "run-viewer"`
   (from `.claude/launch.json`; it reuses a running one). With no Browser pane, or if it
   finds no `run-viewer` entry (it reads the folder the session started in), tell the user to
   run `npm run viewer` in this folder and open http://localhost:4545.
3. Answer the question with `execute` (call `search` first for signatures). The page shows
   each run by itself, so do not read it or take screenshots.
4. Reply with the answer in a few lines. If you had to fix a script and run it again, say
   what was wrong: that is what the user is testing.
