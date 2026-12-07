# agy-context-sidebar

[中文](README.zh-CN.md) · MIT

A local, read-only sidebar for Antigravity Desktop showing the current conversation's context window usage, cache hit rate, cumulative token trend, per-model usage and estimated cost.

## Install
```bash
git clone https://github.com/Menghuan1918/agy-context-sidebar ~/.gemini/config/plugins/agy-context-sidebar
```
Restart Antigravity Desktop and open the **Context** side pane. Requires Node.js ≥ 20.

## Privacy
Only reads transcripts under `~/.gemini/antigravity/brain` (override with `AGY_HOME`). The server binds to `127.0.0.1` only and sends no data anywhere.

## Configuration
| Env var | Meaning |
|---|---|
| `AGY_HOME` | Antigravity data dir (default `~/.gemini/antigravity`) |
| `ANTIGRAVITY_SIDECAR_WEB_PORT` | Port (set by the host; default 5173) |

Model prices live in `sidecars/context-panel/pricing-catalog.json`; edit to fit your plan.

## Development
```bash
node --test test/server.test.mjs
ANTIGRAVITY_SIDECAR_WEB_PORT=5199 node sidecars/context-panel/server.mjs
```

## Acknowledgements
Inspired by [antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor) (GPL-3.0). No code from it is included.

## License
[MIT](LICENSE)
