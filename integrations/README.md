# SuperCompress integrations

Example wrappers that compress long context before it reaches the model. Copy the file for your framework into your project.

## Coding-agent marketplaces

The [`plugins/supercompress/`](./plugins/supercompress/) directory is a single plugin tree published to the **Claude Code**, **Codex**, and **Cursor** marketplaces (MCP tools + skill, with browser account linking via `connect_account`). See its [README](./plugins/supercompress/README.md) for install commands.

## Available Integrations

| Integration | Language/Framework | Description |
|------------|-------------------|-------------|
| [OpenAI SDK](/integrations/openai_middleware.py) | Python | Transparent middleware — wrap any OpenAI client call |
| [Vercel AI SDK](/integrations/vercel-ai-sdk.ts) | TypeScript / Next.js | Drop-in `wrapLanguageModel` for Vercel AI SDK apps |
| [LangChain](/integrations/langchain_callback.py) | Python | LangChain callback handler that auto-compresses prompts |
| [Anthropic SDK](/integrations/anthropic_middleware.py) | Python | Middleware for Anthropic/Claude API calls |
| [Express Middleware](/integrations/express-middleware.ts) | TypeScript / Node.js | Express/Next.js API route middleware |

## Quick Start

### 1. Get an API Key

```bash
# Sign up at https://supercompress.dev/dashboard
export SUPERCOMPRESS_API_KEY=sc_live_YOUR_KEY
```

### 2. Install

```bash
pip install supercompress  # Python
npm install supercompress-proxy  # Node.js
```

### 3. Use the integration for your framework

See each integration file for usage examples.

## How it works

Each wrapper finds the long context in the messages, shortens it for the latest question, and passes the result to the model. The response comes back as normal. Kept lines are never reworded.

The languages differ in where that happens:

- **Node.js** wrappers call the hosted API. When nothing can be dropped safely, the text comes back unchanged. See [how compression works](https://www.supercompress.dev/docs/architecture).
- **Python** wrappers run on your machine and need no key. They keep the share of lines set by `budget_ratio`, choosing the ones closest to the question, and have no safety check. For the hosted engine, call `compress_for_turn(..., mode="precision")` with `SUPERCOMPRESS_API_KEY` set.
