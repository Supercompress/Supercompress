# Changelog

All notable changes to SuperCompress are documented here.

The format is inspired by [Keep a Changelog](https://keepachangelog.com/).
Versions below track the **coding-agent plugin** (`supercompress-proxy` on npm) unless noted otherwise.
Product site + API ship continuously from `main`.

Releases: https://github.com/Supercompress/Supercompress/releases  
Public page: https://www.supercompress.dev/changelog

---

## [Unreleased]

### Added
- **Ambassador program** at `/ambassadors`: a monthly compression allowance and 30% of each customer's first 12 monthly Pro payments when they sign up through a `/c/<code>` link. New accounts from an active ambassador's link get 5M free tokens a month for 30 days. Ambassadors see each payment and get an email on a customer's first one. Replaces the 40% affiliate program; `/affiliates` and `/affiliate-creator-kit` redirect there. A guide at `/disclose-affiliate-links` covers how to say you get paid.
- **Ambassador dashboard** at `/ambassadors/dashboard`: visitors, signups, customers and earnings, payout history with CSV export, links tagged by channel, QR codes, posts to copy and images. `?example` shows it with made-up numbers.
- Guide: what AI coding tools pay affiliates (`/ai-coding-affiliate-programs`).

### Fixed (API + hosted MCP)
- **No more silent over-compression on queryless requests.** With no `query`, or a filler ask such as "Summarize this context.", `/api/v1/compress` used query-anchored extraction with nothing to anchor on and could return about 20 tokens of an 11,000-token page. Those requests now use dump mode, which keeps about half the input, and the response says so in `notice` and `query_mode: "dump"`.
- **Deep cuts carry a warning.** When a query keeps under 3% of an input of 1,500 tokens or more, the response includes `compression_warning` with the exact numbers.
- **Passthrough instead of bloat.** A result that saves less than 5%, or comes out larger than the input, returns the input unchanged with `passthrough: true` and is not billed.
- **Long logs with one clear error are compressed again.** When the answer was a single line, the digest came out under 1% of the input, the safety check called that a collapse, and the whole log was returned (and, on the gateway, sent to the model at full price). The engine now adds the lines around the evidence and the end of the log, about 100 tokens in all, and the digest is used.
- **Quota warnings.** Billed responses include `quota` (tokens used, free allowance, free remaining) and `quota_warning` when under 10% of the free tier is left or it is used up. `usage_summary` warns at zero too.
- **Hosted MCP:** `query` is optional on `compress_context`. Results return the digest once, warnings first, and a passthrough is not echoed back.

## [MCP OAuth launch] — 2026-10-01

### Added
- Public launch note at `/mcp-oauth`: one hosted MCP URL + Google OAuth sign-in for coding agents.
- Blog featured card + changelog entry; `/mcp-integration` setup rewritten OAuth-first.

## [0.5.39] — 2026-09-30

### Changed
- Homepage hero restored to **Cut your API Costs by 65%.**
- Restored B5 benchmark numbers (64.1% / 24/24) across site surfaces — no blank/pending placeholder cells.

## [0.5.38] — 2026-09-30

### Changed
- Removed unbacked **64.1% / 24/24** headlines from public copy (site, README, llms.txt, mail, SEO pages). `launch-benchmark.json` remains summary-only until per-task B5 rows ship.
- Safe MCP line: Hosted MCP now supports OAuth 2.1 sign-in (PKCE). Plugin no-key setup is next.

## [0.5.37] — 2026-09-30

### Fixed
- Claude Code installs `.mcp.json` — removed `Authorization: Bearer ${SUPERCOMPRESS_API_KEY}` so hosts can prompt OAuth instead of silently sending an empty/missing key.
- Cursor plugin no longer marks `SUPERCOMPRESS_API_KEY` as required.
- Hosted MCP returns **401 + WWW-Authenticate on `initialize`** (not only `tools/call`) so clients prompt sign-in on connect.
- Dropped `?key=` query-string auth on `/api/mcp`.

### Changed
- Honest OAuth copy: server-side OAuth 2.1 is up; plugin no-key cutover is next. Sunday stays on setup-command installs. Dropped unbacked 64.1%/24/24 claims from plugin marketplace descriptions.

## [0.5.36] — 2026-09-30

### Added
- Hosted MCP **OAuth 2.1 + PKCE** (`.well-known/oauth-*`, register / authorize / token / approve). Same Google login as CLI device-link. Plugin no-key cutover was incomplete in this cut — see 0.5.37.
- Public launch-benchmark.json + `/benchmarks` rewritten for v2 Neural Keep with a legacy compiler section. Summary JSON alone does not back 64.1% / 24/24 headline claims.

### Changed
- Homepage hero + Neural v2 vs Compiler split; harness count standardized to **40+**; README / launch article honesty pass.
- Coding-agent plugin **0.5.36** (`supercompress-proxy`): OAuth-first hosted MCP (server-side).

---

## [Unreleased — archived notes]


## [0.5.23] — 2026-08-15

### Coding agent plugin
- **`supercompress-proxy@0.5.23`**: `plugin` saves configured agents; `account` no longer false-negatives “not linked”

### API / dashboard
- `/api/account?op=me` treats API-key auth / Auth `sc_agent_plugin` claim as linked

---

## [0.5.22] — 2026-08-15

### Coding agent plugin
- **`supercompress-proxy@0.5.22`**: TUI follows terminal dark/light (`SUPERCOMPRESS_THEME` override); `account` uses `/api/account?op=me` for API-key auth

### API / dashboard
- `/api/me` accepts API keys (`sc_live_…`) as well as Firebase session tokens (CLI + dashboard)

---

## [0.5.17] — 2026-08-10

### Coding agent plugin (`supercompress-proxy`)

- **Fix agent attribution**: Cursor postToolUse no longer mislabels usage as `claude_code`
- Cursor hooks set `SUPERCOMPRESS_AGENT_NAME=Cursor` explicitly
- Stop using `configured_agents[0]` as the compress agent name

---

## [0.5.16] — 2026-08-09

### Coding agent plugin (`supercompress-proxy`)

- **Hard paywall surfacing**: hooks + MCP no longer silently fail-open on HTTP 402
- Loud `[SuperCompress PAYWALL]` CTA; proxy returns 402 with billing URL
- Restore missing `compressIncremental` export used by MCP `compress_context`

---

## [0.5.7] — 2026-08-01

### Coding agent plugin (`supercompress-proxy`)

- **Auto across agents:** `supercompress plugin` / `setup` installs MCP on every detected host (Cursor, Claude, Codex, OpenCode, FreeBuff, Windsurf, Continue, Gemini, Goose, Crush, Amp, Zed, Copilot, Roo, Cline, …).
- **Claude Code + Codex:** `UserPromptSubmit` + `PostToolUse` hooks for every-message + large tool-dump auto-compress.
- **Cursor:** every-message inbox + broader `postToolUse` matchers; always-on rule kept.
- **Always-on instructions** written for Claude / Codex / Aider / Goose / OpenCode when present.
- **`supercompress wrap <agent>`** — Headroom-style proxy launch (`claude`, `codex`, `aider`, `opencode`, `gemini`, …) so *all traffic* is auto-compressed.

### Repository & site

- Public source of truth on [github.com/Supercompress/Supercompress](https://github.com/Supercompress/Supercompress).
- Product site, docs, and package metadata link to GitHub; GitLab kept as a private CI mirror.
- Changelog page + shared landing footer across site pages.

---

## [0.5.6] — 2026-07-31

### Coding agent plugin (`supercompress-proxy`)

- Every-message compress threshold lowered (compress prompts ≥40 chars; tiny ones still write inbox).

---

## [0.5.5] — 2026-07-31

### Coding agent plugin

- **Every-message auto-compress**: IDE `beforeSubmitPrompt` writes `~/.supercompress/inbox/latest.md` on every submit; Claude Code + Codex `UserPromptSubmit` inject compressed digests; `postToolUse` threshold lowered to 800 chars.
- Always-on agent rule forces Read of inbox digest first every turn.

---

## [0.5.4] — 2026-07-28

### Coding agent plugin

- OpenCode MCP: write `enabled: true`, `timeout: 60000`, and `experimental.mcp_timeout` (OpenCode’s default tool-fetch timeout is 5s). Prefer `supercompress-mcp` on PATH over a baked absolute Node path.

---

## [0.5.3] — 2026-07-28

### Coding agent plugin

- Harden MCP stdio server against `-32000: Connection closed`: catch unhandled errors, keep process alive on tool failures, timeouts on API calls, stderr-only logging, drop unused elicitation capability.

---

## [0.5.2] — 2026-07-26

### Coding agent plugin

- Ship LICENSE + CHANGELOG in the npm tarball.

---

## [0.5.1] — 2026-07-26

### Coding agent plugin

- **postinstall is guidance-only** — no longer rewrites agent MCP configs on `npm install`. Use `supercompress setup` or `supercompress plugin`.
- **FreeBuff dual-launch** — MCP compress handshake waits for tool responses (no early timeout flake).
- Docs/README aligned with MCP-first install path; agent catalog count 49.

---

## [0.5.0] — 2026-07-26

### Coding agent plugin

- MCP-first coding-agent plugin (`compress_context`, `connect_account`, `usage_summary`).
- Optional localhost API proxy via `supercompress setup --proxy`.
- Hard launch of SuperCompress coding agent integrations (Cursor, Claude Code, Codex, and more).

---

## Links

- [GitHub releases](https://github.com/Supercompress/Supercompress/releases)
- [npm: supercompress-proxy](https://www.npmjs.com/package/supercompress-proxy)
- [Coding agents docs](https://docs.supercompress.dev/coding-agents)
