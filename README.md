# SuperCompress

**Send your model less context. Keep the lines that answer.**

SuperCompress takes bulky text (logs, diffs, file reads, tool output, retrieved documents) and the current question. It returns the original lines that answer it and drops the rest. It never rewrites or summarizes, and your question is never compressed.

[Website](https://www.supercompress.dev) · [Docs](https://docs.supercompress.dev) · [Playground](https://www.supercompress.dev/playground) · [Benchmarks](https://www.supercompress.dev/benchmarks) · [npm](https://www.npmjs.com/package/supercompress-proxy) · [PyPI](https://pypi.org/project/supercompress/)

## Coding agents

One command finds the agents on your machine (Claude Code, Cursor, Codex and 40+ more), adds SuperCompress to each and links your account:

```bash
npx -y -p supercompress-ai supercompress setup
```

Restart your agent, then run `npx -y -p supercompress-ai supercompress doctor` to check the connection. You keep your normal agent login.

MCP clients that support OAuth can connect by URL instead: `https://www.supercompress.dev/api/mcp`

More: [coding agent docs](https://docs.supercompress.dev/coding-agents) · [`packages/proxy`](./packages/proxy)

## API

Create a key in the [dashboard](https://www.supercompress.dev/dashboard), then:

```bash
curl https://www.supercompress.dev/api/v1/compress \
  -H "X-API-Key: $SUPERCOMPRESS_API_KEY" \
  --data-urlencode "context=$(cat build.log)" \
  --data-urlencode "query=Why did the build fail?"
```

The response has the kept text in `compressed_text`, with `original_tokens` and `kept_tokens`. Inputs under 4,000 characters come back unchanged. The most one request can hold is 120,000 characters.

More: [quickstart](https://docs.supercompress.dev/quickstart) · [API reference](https://docs.supercompress.dev/api-reference) · [framework examples](./integrations)

## What to expect

- **Savings depend on the text.** A long log with one error shrinks a lot. Short or dense text may not shrink at all.
- **When nothing can be dropped safely, you get your text back unchanged.**
- **Every call reports the tokens before and after**, so you can measure it on your own work. The [benchmarks](https://www.supercompress.dev/benchmarks) check whether the needed evidence survives, not whether a model then answers correctly.
- **Keep files whole when your agent is about to edit them.** Edits need the exact text.

| | Truncate | Summarize | SuperCompress |
|---|:---:|:---:|:---:|
| Uses your question | no | sometimes | yes |
| Keeps original wording | yes | no | yes |
| Can keep a line from the middle | no | reworded | yes |

## Gateway

This repository also holds an OpenAI-compatible gateway: it compresses each request, picks a model that fits, applies spend and rate limits, and records what the call cost. The code is in [`services/gateway`](./services/gateway) and [`packages/control-plane`](./packages/control-plane). The hosted gateway is not open yet.

## Repository

| Path | What is in it |
|---|---|
| [`packages/proxy`](./packages/proxy) | The `supercompress` command, MCP server and agent hooks (npm) |
| [`supercompress`](./supercompress) | Python package |
| [`api`](./api) | Hosted API and billing |
| [`services/gateway`](./services/gateway), [`packages/control-plane`](./packages/control-plane) | Gateway, routing, budgets and activity |
| [`integrations`](./integrations) | Framework examples and agent marketplace plugins |
| [`docs`](./docs) | Contributor and operator docs |

Developing from source needs Node.js 22.13+ and Python 3.10+. Full steps are in [CONTRIBUTING.md](./CONTRIBUTING.md#development-setup).

```bash
npm ci
npm run sync:assets   # generates gitignored api/_lib copies; tests fail without it
npm test
pip install -e ".[test]" && pytest -q
```

See [SECURITY.md](./SECURITY.md) to report a vulnerability.

## License

[MIT](./LICENSE)
