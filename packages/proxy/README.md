# SuperCompress

**Send your coding agent's model less context.** SuperCompress takes bulky text (logs, diffs, file reads, tool output) and the current question, and returns the original lines that answer it. It never rewrites or summarizes, and your question is never compressed.

This package connects Claude Code, Cursor, Codex and 40+ other agents to SuperCompress with one command.

[Website](https://www.supercompress.dev) · [Docs](https://www.supercompress.dev/docs/coding-agents) · [Playground](https://www.supercompress.dev/playground) · [Benchmarks](https://www.supercompress.dev/benchmarks)

---

## Install

```bash
npm install -g supercompress-proxy
```

Requires Node.js 18+.

---

## Quick start (recommended)

One command finds the agents on your machine, adds SuperCompress to each and links your account in the browser:

```bash
supercompress setup
supercompress doctor
```

Then restart your agent so it loads the new tools.

Re-detect later (new agent installed, etc.):

```bash
supercompress plugin
supercompress agents
supercompress doctor
```

**Any other agent** (custom harness, closed-source, DIY):

```bash
supercompress agents connect
```

That prints a stdio MCP snippet and writes an Agent Plugins 1.0 pack you can drop into any compatible client.

---

## How it works

```
Your agent ──→ SuperCompress (hooks / MCP) ──→ smaller context ──→ model
                      ↑
                 query stays whole; only context is compressed
```

1. You ask a question (never rewritten).
2. Bulky text is scored against that question.
3. Lines that answer it are kept word for word; the rest is dropped.
4. If nothing can be dropped safely, the text comes back unchanged.

Every call reports the tokens before and after, so you can see the saving on your own work. How much you save depends on the text: long logs shrink a lot, short or dense text may not shrink at all.

---

## Commands

| Command | What it does |
|---------|----------------|
| `supercompress` / `tui` | Interactive terminal UI (default in a terminal; needs [Bun](https://bun.sh)) |
| `supercompress setup` | **Recommended** — link account, detect agents, install MCP + hooks |
| `supercompress plugin` | Refresh agent integrations anytime |
| `supercompress doctor` | Per-harness health matrix (account / MCP / hooks) |
| `supercompress agents` | 40+ catalog — auto-plugin vs recipe/connect |
| `supercompress start` / `stop` / `status` | Optional local proxy (`setup --proxy`) |
| `supercompress usage` | Plan, quota, savings (`--json` ok) |
| `supercompress limits` | Provider rate-limit runway — 5h / weekly windows (`--json` for agents) |
| `supercompress uninstall` | Remove configs under `~/.supercompress` |

Optional localhost API proxy (base-URL rewrite) if you explicitly need it:

```bash
supercompress setup --proxy
supercompress start
```

Then point OpenAI/Anthropic-compatible clients at `http://localhost:8080/v1`.

---

## MCP

`setup` / `plugin` registers the MCP server on every detected host. You can also run it directly:

```bash
supercompress-mcp
```

Manual registration:

```json
{
  "mcpServers": {
    "supercompress": {
      "command": "supercompress-mcp"
    }
  }
}
```

| Tool | Purpose |
|------|---------|
| `compress_context` | Compress bulky context for a query |
| `connect_account` | Link this install to your dashboard |
| `usage_summary` | Savings for the connected account |
| `runway_check` | Provider rate-limit runway (local, no account needed) |

---

## Runway (rate limits)

`supercompress limits --json` / MCP `runway_check` tell the agent how much provider quota is left and what to do with it. Built from [limitcheck](https://github.com/arjunkshah12345-hash/limitcheck), extended to every harness SuperCompress plugs into. Runway runs **locally, inside this package**; your usage data never goes through the hosted API, and the hosted MCP has no runway tool. Each check (`limits` status or `runway_check`, not the statusline) sends one anonymous count to the public total at [limitcheck.supercompress.dev](https://limitcheck.supercompress.dev/live): just the verdict (`go` / `land` / `pace` / `wait` / `unknown`) and `cli` or `mcp`. No ids, usage numbers, prompts or paths. Opt out with `SUPERCOMPRESS_TELEMETRY=0`, `DO_NOT_TRACK=1` or `SUPERCOMPRESS_RUNWAY=0`. `setup` / `plugin` install it automatically: they add the runway rule to every agent's instructions and skill, register `runway_check` on the local MCP, copy a standalone runtime to `~/.supercompress/runway/`, and connect Claude Code's statusline. `uninstall` reverses all of it.

| Source | Harnesses |
|--------|-----------|
| `~/.codex/sessions` rate-limit events (zero config) | Codex |
| Statusline tee, wired by `setup` (or `supercompress limits connect claude-code`). Your own statusline keeps working unchanged | Claude Code |
| Upstream rate-limit headers seen by the local proxy (Anthropic, OpenAI, xAI, OpenRouter, Codex) | Any harness routed through `localhost:8080` (Aider, Continue, Cline, OpenCode, Goose, …) |
| `supercompress limits ingest --provider <id>` (stdin JSON) / `SUPERCOMPRESS_LIMITS_SNAPSHOT` / `LIMITCHECK_SNAPSHOT` | Anything else (Cursor, Windsurf, Grok Build, Gemini CLI, custom hooks) |

Actions: `go` (with `scope`), `land` (keep working, checkpoint before each step), `pace` (balanced policy only), `wait` (actually exhausted — `waitMinutes`, `alternatives`), `unknown` (no source; never invented).

The default `max` policy uses a 5h window all the way to the provider's cutoff instead of stopping at a fixed 10% floor: short windows reset on their own, so unused quota is wasted. Weekly/monthly windows are judged by pace (remaining % vs time left). `--policy conservative` keeps limitcheck's 25% / 10% thresholds. In a seeded simulation (`node test/runway-sim.js`) `max` uses 100% of a binding 5h window vs 91.5%, for +7.8% completed steps, and checkpoints before 59 of 60 cutoffs. `SUPERCOMPRESS_RUNWAY=0` stops `setup` from touching the statusline and disables proxy header capture. Only rate-limit numbers are stored (`~/.supercompress/limits/`), never prompts or responses.

---

## Account & pricing

SuperCompress Pro is **$10 a month** with 100M tokens, after a 7-day free trial. See [pricing](https://www.supercompress.dev/pricing) and manage it from the [dashboard](https://www.supercompress.dev/dashboard).

---

## Privacy

Hooks / MCP run on your machine. Provider API keys stay with your agent. Context text is sent to the SuperCompress API over HTTPS so it can be compressed. See the [privacy policy](https://www.supercompress.dev/privacy).

---

## More

- Coding agents: https://www.supercompress.dev/docs/coding-agents  
- HTTP and Python: https://www.supercompress.dev/docs/quickstart  
- Source: https://github.com/Supercompress/Supercompress  

## License

MIT — see [LICENSE](LICENSE).
