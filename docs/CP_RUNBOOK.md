# Control Plane gateway runbook

The gateway (OpenAI-compatible `POST /v1/chat/completions` and `GET /v1/models`) runs as its
own Fly app, `supercompress-gateway`, at `https://gateway.supercompress.dev`. It uses the same
image as `supercompress-api`, with `SC_API_SURFACE=gateway`, so it serves only gateway routes.
`supercompress-api` keeps every `SC_CP_*` flag off (`node scripts/check-control-plane-release.js`).

## How a request is paid for

Model spend comes out of the account's prepaid SuperCompress credit balance, the same balance
`/v1/compress` burns (`api/_lib/cp-billing.js`):

1. Admission prices the worst case (requested model, or the dearest model for `auto`; every
   message; `max_tokens`, else the model's default cap: 16,384 for GPT-6 reasoning models,
   4,096 otherwise, which is also sent upstream; a fallback model gets its own default but
   never more than the hold covers) and places a hold on the balance. No credit means 402 `credits_required`;
   free accounts cannot spend on models.
2. Each account has a daily gateway spend cap: `SC_CP_DAILY_CAP_USD` (default $25), or the
   per-account `sc_cp_daily_cap_usd` claim. Today's spend is `sc_cp_day` on the gateway record (below).
3. After the response, the actual cost (catalog price × reported usage, with cache reads, cache
   writes and long-context prompts at their own rates) plus the gateway fee (`SC_CP_FEE_PCT`, default 10%) is charged, never
   more than the hold or the remaining balance. What that leaves unpaid is ours, and is logged as
   `[cp] charge capped at hold` or `[cp] charge short`. Holds reserve list price plus the fee.
4. The new-customer bonus (`sc_first_pay_bonus_usd`) covers compression only: the gateway can
   spend only the balance above it. A balance that is all bonus gets 402 `credits_required`. Failures before
   the provider answers release the hold and charge nothing.

### Where the money is recorded

Firebase Auth claims have no conditional writes, so two apps writing one record undo each other's
changes. Each record therefore has one writer (`api/_lib/gateway-spend.js`):

| Record | Holds | Written by |
| --- | --- | --- |
| Auth user `<uid>` | `sc_credit_balance_usd`: credit added minus compression charges | `supercompress-api` |
| Auth user `sc_gw_<uid>` (disabled, cannot sign in) | `sc_cp_spent_usd`: everything the gateway ever charged; `sc_cp_day`; `sc_cp_cap` | `supercompress-gateway` |

**Spendable balance = `sc_credit_balance_usd` - `sc_cp_spent_usd`.** The dashboard, `/v1/compress`, usage
and top-ups all subtract. The gateway creates the record at an account's first charge; no record means nothing
spent. The gateway is refused if it tries to write an account's own claims.

- **Refund or chargeback:** nothing handles these automatically. Read both records, then lower
  `sc_credit_balance_usd` on the account by the amount. Never edit `sc_cp_spent_usd` while the gateway runs.
- **Never delete an `sc_gw_` user while its account exists:** that gives back everything the gateway charged.
  When deleting an account, delete both.
- **Never run an older `supercompress-api` release while the gateway is on.** Releases without
  `gateway-spend.js` do not subtract, so compression can spend credit that is gone and the dashboard shows
  too much. `deploy-gateway.sh` checks for `"gateway_spend": true` in the API's `/health`.
- **Claims ledger only.** With `SUPERCOMPRESS_USE_FIRESTORE=1` the API does not subtract gateway spend, so
  `/health` reports `"gateway_spend": false` and the gateway will not deploy.
- **Run one API machine too.** Top-ups and compression charges share the account's record, and only the API
  process's own queue keeps them apart.

Holds and the idempotency replay cache are in-process: run **one machine**. Scaling out needs
a shared hold store first.

## Prompt caching

Agents resend their whole history on every call, and providers charge 2.5-25% of the input price
for the part they have cached. Rewriting any earlier message loses that discount for everything
after it, so the gateway keeps the prompt prefix byte-identical between calls:

- A tool result is compressed once, against the user message it was answering, and the result is
  reused. It is not recompressed for a later question; if a dropped line matters later, the agent
  has to run the tool again.
- User messages are never compressed, including old ones.
- At most 400,000 new characters are compressed per request. The rest is sent as is and picked up
  on the next call, which costs one cache miss. A single block over 400,000 is never compressed.
- Compressed results are kept in memory (32M characters per process). After a restart or an
  eviction they are worked out again and come out the same, except that a history with over
  400,000 characters of tool output takes extra calls to catch up, each a cache miss.
- Anthropic caches only when asked: follow-up calls cache the whole prompt, an agent's first call
  caches its instructions, one-off prompts are not cached. A caller's own `cache_control`
  breakpoints replace these (5-minute lifetime).

Cache reads and writes are charged at the catalog's `cached_input_usd_per_mtok` and
`cache_write_usd_per_mtok`, and returned in `usage.prompt_tokens_details`. Set both when adding a
model whose provider bills them; without them cached tokens are charged as plain input.

`node scripts/bench_gateway_cost/run.js` prices one simulated agent session against calling the
provider directly. `prompt-cache.test.js` fails if the gateway stops being cheaper.

## Idempotency keys

Send `Idempotency-Key` as a header, or `idempotency_key` in the body. One key means one request body,
per API key. What a retry with the same key gets:

- **First call still running:** 409 `idempotency_key_in_progress` with `Retry-After: 5`. This ends when
  that call does: at most the upstream timeout (290 s) for each model tried.
- **It succeeded:** the saved answer, streamed or not, for 24 hours. The provider is not called and
  nothing is charged. A different body under the same key gets 422 `idempotency_key_reused`.
- **It failed** (provider error, timeout, 402, stream cut off): the key is free again, so the retry runs
  as a new call.
- **The client gave up waiting:** a plain call carries on, is charged, and the retry gets its answer (or
  409 until it is ready). A stream stops, what it used is charged, and the retry is a new call.

Saved answers are in memory: after a deploy or a crash, or once 1,000 newer ones are saved, a retry
runs, and is charged, as a new call.

## How `model: "auto"` routes

A request naming a catalog model gets that model. `model: "auto"` asks the gateway to pick:

1. `packages/control-plane/request-classifier.js` grades the task the person asked for, not the
   request size. It skips harness text (system prompts, `<system-reminder>`, tool output),
   inherits the task through "keep going" turns, and escalates after repeated tool failures or
   `reasoning_effort: "high"`. Tiers: 1 quick (rename, docs, commit), 2 ordinary (features,
   tests, wiring, unclear asks), 3 hard (debug, plan, migrate, review, concurrency, edge cases).
2. The router serves it from the cheapest viable model in the lowest catalog `tier` at or above
   that grade (`catalog.js` documents the bands). This holds under every policy strategy:
   `prefer_order`, `fixed` and `weighted` choose in their own way, but only among models that
   clear the grade. Fallbacks stay in that tier, then go up (operator `fallbacks` first within
   each tier); never down. If nothing at the grade is viable the strongest viable tier serves it and the
   decision carries `below_request_tier: true`.
3. The trace records `route_request_tier`, `route_category` and `route_band_tier`.

Operators can turn grading off with `"routing": {"complexity_routing": false}` in
`SC_CP_POLICY` (`"false"` as a string also works); `auto` then uses the policy strategy
(default `cheapest_fit`) over every allowed model. Before enabling a provider, check its
models' `tier`: a model in tier 3 receives the hardest tasks. Only OpenAI and Anthropic
flagships (Astra, Opus, Fable 5.1 and 5.2) are tier 3 today; Gemini 4 Argon, Mistral Large, Grok 4.7 and
DeepSeek V4 Pro are capped at tier 2 until they pass an eval on hard coding work.

Offline check: `node scripts/bench_router_autorouter/run.js` (routing decisions and list-price
cost only; no model calls, so it says nothing about answer quality or latency).

## Environment

Config (`fly.gateway.toml`, checked by `node scripts/check-control-plane-release.js --gateway`):

| Name | Value | Notes |
| --- | --- | --- |
| `SC_API_SURFACE` | `gateway` | required; serves only gateway routes |
| `NODE_ENV` | `production` | required |
| `SUPERCOMPRESS_USE_FIRESTORE` | `0` | required; billing runs on Auth claims. Must not be a secret |
| `SC_CP_GATEWAY` | `1` | required |
| `SC_CP_LEDGER`, `SC_CP_TRACE`, `SC_CP_ROUTE` | `1` | approved; each needs `SC_CP_GATEWAY`. With routing on, a request naming a catalog model is served by that model (operator `fallbacks` only on provider failure); only `model: "auto"` lets the policy strategy pick. Unknown models are a 400 |
| `SC_CP_RESERVE`, `SC_CP_ENTERPRISE`, `SC_CP_OPS` | `0` | not approved for launch |
| `SC_CP_DAILY_CAP_USD` | `25` | default per-account daily cap |
| `SC_CP_FEE_PCT` | `10` | gateway fee, percent of list price, added to every model charge; `0` turns it off |
| `SC_CP_FEE_MODE` | unset (`flat`) | `savings_cap` caps each call's fee at what compression saved on it (routed model's input list price), so no call costs more than going direct; calls with nothing to compress pay list price only |
| `SC_CP_NK_BUDGET_MS` | `1500` | Neural Keep budget inside a request; then the local compiler |
| `SC_CP_UPSTREAM_TIMEOUT_MS` | `290000` | whole-response timeout per provider call |
| `SC_SHUTDOWN_GRACE_MS` | `295000` | drain window after SIGTERM: above the upstream timeout, below Fly `kill_timeout` (300s), so streams running at deploy time finish and settle |
| `SC_API_MAX_BUFFERED_BYTES` | `100663296` | request bodies held at once across all accounts (96 MB); past it, 503 with `Retry-After`. Sized for the 1 GB machine: raise it only with more memory |
| `SC_CP_ACTIVITY_DIR` | unset | where `/v1/activity` keeps its history. Unset: in memory, so it starts over with each deploy (the reply's `since` says when). See "What customers see" |
| `SC_CP_POLICY` / `SC_CP_POLICY_FILE` | optional | gateway-wide policy (allowlist, strategy, fallbacks, ceilings) |
| `SC_CP_CATALOG` / `SC_CP_CATALOG_FILE` | optional | extra or overriding catalog models |

Forbidden in production (guard fails): `SC_CP_ALLOW_STUB`, `SC_AUTH_DEV`, `SC_CP_WALLET_SEED`,
and any `SC_CP_*` flag set as a Fly secret.

Secrets (`flyctl secrets import -a supercompress-gateway`; names only, never paste values in a PR):

- Firebase Admin: `FIREBASE_SERVICE_ACCOUNT_JSON` (or `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`,
  `FIREBASE_PRIVATE_KEY`): same project as `supercompress-api`.
- Neural Keep: `SC_NEURAL_KEEP`, `SC_NEURAL_KEEP_URL`, `SC_NEURAL_KEEP_SECRET`.
- Provider keys, one per provider you launch with: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
  `GEMINI_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY`,
  `TOGETHER_API_KEY`, `FIREWORKS_API_KEY`, `PERPLEXITY_API_KEY`, `OPENROUTER_API_KEY`,
  `CEREBRAS_API_KEY`, `COHERE_API_KEY`, `AZURE_OPENAI_API_KEY` + `AZURE_OPENAI_ENDPOINT`,
  `OLLAMA_BASE_URL`. A provider's models are routable only when its key is set; with none
  set, every call fails (there is no stub in production).

## Launch

1. Merge the launch PR; CI runs `npm run test:cp` and `npm run test:api`.
   Deploy `supercompress-api` from that merge first: it must subtract gateway spend before the gateway charges
   anyone (see "Where the money is recorded").
2. From a clean worktree of `github/main`: `bash scripts/deploy-gateway.sh --check`.
3. `flyctl apps create supercompress-gateway --org <org>`; allocate IPs
   (`flyctl ips allocate-v4 -a supercompress-gateway`, `flyctl ips allocate-v6 …`).
4. Import the secrets above.
5. `bash scripts/deploy-gateway.sh` (guard, tests, clean-main check, deploy, smoke).
6. DNS (Vercel DNS): A/AAAA `gateway.supercompress.dev` → the gateway IPs;
   `flyctl certs add gateway.supercompress.dev -a supercompress-gateway`.
7. Live smoke with a funded test account:
   `SC_GATEWAY_HOST=https://gateway.supercompress.dev SC_GATEWAY_SMOKE_KEY=sc_… node scripts/gateway-smoke.js`
8. Only then publish the docs and landing that point at `gateway.supercompress.dev/v1`. That copy
   lives in the launch site (`supercompress-vibrant-local`: `content.json`, `llms.txt`,
   `llms-full.txt`, `ai-search.json`), not in this repo's `web/`, which never mentions the gateway.
   Its `launch.sh go` runs steps 3–7 and stops before moving www if the live smoke fails.

9. Once `/v1/compress` answers with mode `fast`, compression no longer calls Neural Keep. Its machine
   (`sc-neural-keep`, 4 shared CPUs, 8 GB, always on) is the largest compute cost, so stop it:
   `flyctl scale count 0 -a sc-neural-keep`. Scale it back to 1 before setting
   `SC_COMPRESS_ENGINE=legacy` again. `POST /api/arena/compare` also runs its hosted comparators
   there unless `ARENA_TOOLS_URL` points elsewhere, so those rows fail while it is stopped
   (the arena page itself redirects away).

## What customers see

`GET /v1/activity` returns the caller's own recent calls, daily totals per model, today's spend against
the daily cap, and the models and prices this deployment serves. It accepts an API key or a dashboard
session and never returns prompts or answers. `PATCH /v1/limits {"daily_cap_usd": 5}` lowers the
account's cap (`sc_cp_cap` on the gateway record; `null` clears it). It needs a dashboard session, so an agent cannot
lift its own limit, and it cannot go above `SC_CP_DAILY_CAP_USD` or the operator's
`sc_cp_daily_cap_usd` override.

History is in memory by default. To keep it across deploys, add a volume (Fly bills it by the GB):
`flyctl volumes create activity --size 1 -r sjc -a supercompress-gateway`, a `[mounts]` block with
`source = "activity"` and `destination = "/data"`, and `SC_CP_ACTIVITY_DIR = "/data/activity"`. The
image runs as `node`, and a new volume belongs to root, so run this once:
`flyctl ssh console -a supercompress-gateway -C "chown node /data"`, then restart. If the directory
cannot be written, the gateway logs `activity log … failed` once and keeps going in memory.

## Watching it

Every request logs one JSON line, `{"evt":"cp_chat", request_id, org, key_id, model_requested,
model_routed, provider, status, usd, tokens_saved, ms, err}`; no prompts, completions or keys.
`flyctl logs -a supercompress-gateway | grep cp_chat`. Settle failures log
`[cp] settle failed <request_id>`: the response was served but the charge did not land. It
is retried in the background (5s, 30s, 2min) with the hold kept, and logs
`[cp] settle recovered`. Reconcile by hand only for `[cp] settle abandoned`; use the log line's
`usd`. A process that crashes loses its waiting retries, so also check a `settle failed` with no `recovered` or
`abandoned` line after it. `[cp] charge overwritten <request_id> usd=…` should never appear: it means something
else wrote or deleted the account's `sc_gw_` record (a second gateway machine, or a hand edit) and that charge is gone.

## Rollback

- Bad API release after the gateway launched: roll back only to a release whose `/health` says
  `"gateway_spend": true`. To go further back, fold gateway spend into the account balances first:
  1. Announce the downtime: compression, sign-in and billing calls to the API fail until step 5. Then:
     - Put `sc-conversion-daily`, the reminder-email machine, in dry-run mode, because a live run writes account
       claims. Let any run in progress finish, note whether its command has `--send`, then update it without
       `--send` (commands in `POWER_QUOTA_REMINDERS.md`). Stopping it does not cancel its daily schedule.
     - List the machines with `flyctl machine list -a supercompress-gateway` and
       `flyctl machine list -a supercompress-api`. Run `flyctl machine destroy <id> -a <app> --force` on every
       gateway machine, then on the API's web machine. Do not use `flyctl scale count 0` on the API: it could
       also remove `sc-conversion-daily`, which a deploy does not recreate.
     - List both apps again: only `sc-conversion-daily` may remain. Stopping the web machines is not enough: Fly
       starts a stopped one on the next request, and a top-up or charge during the conversion would be
       overwritten. Stripe retries webhooks it could not deliver.
  2. For every `sc_gw_` user with `sc_cp_spent_usd` above 0, save uid, credit, spend and target (credit -
     spend) to a private file outside the repo. Leave out users with no spend: some only hold a daily cap, and
     writing a balance to an account that has none can move it from metered to prepaid billing. Finish the
     file before changing anything, and never regenerate it after step 3 starts.
  3. For each row, set `sc_credit_balance_usd` to the saved target, then `sc_cp_spent_usd` to 0. Keep
     every other claim: a claims write replaces them all. Mark the row done.
  4. If interrupted, repeat step 3 from the same file for rows not marked done. It writes saved values rather
     than subtracting, so repeating is safe. Keep both apps down until every row is done.
  5. Check each row reads back as target and 0, then deploy the older API release with `--ha=false` (one
     machine). Check that a web machine is running and that `sc-conversion-daily` still has its own command and
     schedule. Put `--send` back if it was on. Leave the gateway off.
- Bad gateway release: `flyctl releases -a supercompress-gateway`, then
  `flyctl deploy -a supercompress-gateway --image <previous image>`. Holds in flight are lost
  with the old process (nothing was charged for them); settled charges are already on the gateway record.
- Turn the gateway off: set `SC_CP_GATEWAY = "0"` in `fly.gateway.toml` and deploy, or
  `flyctl scale count 0 -a supercompress-gateway`. Every gateway path then returns 404.
  `supercompress-api` (compress, billing, MCP) is unaffected either way.
- Do not set `SC_CP_*` as Fly secrets to flip flags: the guard rejects it on the next deploy.
