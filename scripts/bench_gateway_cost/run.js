"use strict";

/**
 * What one agent session costs through the gateway, against calling the provider directly.
 *
 *   node scripts/bench_gateway_cost/run.js [--json]
 *
 * No network. The gateway is the real one; the upstream is a stand-in that does what OpenAI
 * and Anthropic document: prompt tokens matching an earlier request's prefix are cache reads,
 * new ones are cache writes (Anthropic only when the request asks for caching). Tokens are
 * chars / 4 and prices are list prices, so read the ratios, not the absolute dollars.
 */

const path = require("path");
const root = path.join(__dirname, "../..");
const { createWiredGateway } = require(path.join(root, "services/gateway"));
const { buildAnthropicBody } = require(path.join(root, "services/gateway/providers/anthropic"));
const { buildOpenAIBody } = require(path.join(root, "services/gateway/providers/openai"));
const { sessionRequests } = require("./session");

// Published list prices, USD per 1M tokens, kept apart from the catalog on purpose: this is
// what the provider charges us, whatever the catalog says.
const PROVIDER_PRICES = {
  "claude-opus-5-5": { provider: "anthropic", input: 4, write: 5, read: 0.2, output: 20 },
  "claude-sonnet-5-5": { provider: "anthropic", input: 2, write: 2.5, read: 0.1, output: 10 },
  "gpt-6.1-sol": { provider: "openai", input: 2, write: 2.5, read: 0.1, output: 10 },
};
const OUTPUT_TOKENS = 250;
const MIN_CACHE_TOKENS = 1024;

const tokens = (s) => Math.ceil(s.length / 4);

/** The prompt as the provider sees it, in order, as text segments, plus where caching ends. */
function segments(provider, body) {
  if (provider === "openai") {
    const segs = [JSON.stringify(body.tools || []), ...body.messages.map((m) => JSON.stringify(m))];
    return { segs, cacheUpTo: segs.length };
  }
  const segs = [];
  let cacheUpTo = 0;
  const add = (block) => {
    const { cache_control: mark, ...rest } = block;
    segs.push(JSON.stringify(rest));
    if (mark) cacheUpTo = segs.length;
  };
  add({ tools: body.tools || [] });
  for (const b of typeof body.system === "string" ? [{ type: "text", text: body.system }] : body.system || []) add(b);
  for (const m of body.messages) for (const b of m.content) add(b);
  if (body.cache_control) cacheUpTo = segs.length;
  return { segs, cacheUpTo };
}

/** Prefix cache: a request reads the longest prefix an earlier request wrote. */
function createUpstream(model) {
  const p = PROVIDER_PRICES[model];
  const written = new Set();
  const total = { usd: 0, input: 0, read: 0, write: 0, requests: 0 };
  return {
    total,
    call(body) {
      const { segs, cacheUpTo } = segments(p.provider, body);
      let key = "";
      let sum = 0;
      let read = 0;
      let cacheable = 0;
      const keys = [];
      segs.forEach((s, i) => {
        key = require("crypto").createHash("sha1").update(key + s).digest("hex");
        sum += tokens(s);
        if (written.has(key)) read = sum;
        if (i < cacheUpTo) {
          cacheable = sum;
          keys.push(key);
        }
      });
      if (cacheUpTo === 0 || cacheable < MIN_CACHE_TOKENS) read = 0;
      else keys.forEach((k) => written.add(k));
      const write = cacheable >= MIN_CACHE_TOKENS ? Math.max(0, cacheable - read) : 0;
      const usage = { input: sum - read - write, read, write };
      total.usd += (usage.input * p.input + read * p.read + write * p.write + OUTPUT_TOKENS * p.output) / 1e6;
      total.input += sum;
      total.read += read;
      total.write += write;
      total.requests += 1;
      return usage;
    },
  };
}

async function runGateway(model, options = {}) {
  const p = PROVIDER_PRICES[model];
  const upstream = createUpstream(model);
  const fetchImpl = async (_url, init) => {
    const u = upstream.call(JSON.parse(init.body));
    const json =
      p.provider === "anthropic"
        ? {
            model,
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: u.input, cache_read_input_tokens: u.read, cache_creation_input_tokens: u.write, output_tokens: OUTPUT_TOKENS },
          }
        : {
            model,
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: {
              prompt_tokens: u.input + u.read + u.write,
              completion_tokens: OUTPUT_TOKENS,
              prompt_tokens_details: { cached_tokens: u.read, cache_write_tokens: u.write },
            },
          };
    return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
  };
  const gw = createWiredGateway({
    enableLedger: true,
    enableTrace: true,
    enableRouting: true,
    enforceReserve: false,
    fetchImpl,
    openaiApiKey: "bench",
    anthropicApiKey: "bench",
    ...options,
  });
  let billed = 0;
  let saved = 0;
  let compressMs = 0;
  for (const body of sessionRequests({ model })) {
    const ctx = await gw.handleChatCompletions(body, { org_id: "bench", key_id: "k" });
    if (ctx.aborted) throw new Error(`${model}: ${ctx.error?.message}`);
    billed += ctx.actual_usd;
    saved += ctx.obs?.cost?.saved_compression_usd || 0;
    compressMs += ctx.timings?.compress_ms || 0;
  }
  return { billed, saved, compressMs, upstream: upstream.total };
}

/** The same session sent straight to the provider with its caching switched on. */
function runDirect(model) {
  const p = PROVIDER_PRICES[model];
  const upstream = createUpstream(model);
  for (const req of sessionRequests({ model })) {
    const ctx = { model_routed: model, normalized: { ...req, params: {} } };
    const body =
      p.provider === "anthropic"
        ? { ...buildAnthropicBody(ctx, model), cache_control: { type: "ephemeral" } }
        : buildOpenAIBody(ctx, model, "openai");
    upstream.call(body);
  }
  return upstream.total;
}

async function runBench() {
  const rows = [];
  for (const model of Object.keys(PROVIDER_PRICES)) {
    const direct = runDirect(model);
    const g = await runGateway(model);
    rows.push({
      model,
      requests: direct.requests,
      direct_usd: direct.usd,
      gateway_provider_usd: g.upstream.usd,
      gateway_billed_usd: g.billed,
      gateway_billed_with_fee_usd: g.billed * 1.1,
      reported_saving_usd: g.saved,
      prompt_tokens_direct: direct.input,
      prompt_tokens_gateway: g.upstream.input,
      cache_read_share_direct: direct.read / direct.input,
      cache_read_share_gateway: g.upstream.read / g.upstream.input,
      compress_ms: g.compressMs,
    });
  }
  return rows;
}

if (require.main === module) {
  runBench().then((rows) => {
    if (process.argv.includes("--json")) return console.log(JSON.stringify(rows, null, 2));
    const usd = (n) => `$${n.toFixed(3)}`;
    const pct = (n) => `${Math.round(n * 100)}%`;
    console.table(
      rows.map((r) => ({
        model: r.model,
        requests: r.requests,
        direct: usd(r.direct_usd),
        "provider bills us": usd(r.gateway_provider_usd),
        "customer pays": usd(r.gateway_billed_with_fee_usd),
        "vs direct": `${r.gateway_billed_with_fee_usd <= r.direct_usd ? "-" : "+"}${pct(Math.abs(1 - r.gateway_billed_with_fee_usd / r.direct_usd))}`,
        "reported saving": usd(r.reported_saving_usd),
        "prompt tokens": `${Math.round(r.prompt_tokens_direct / 1e3)}k → ${Math.round(r.prompt_tokens_gateway / 1e3)}k`,
        "cache reads": `${pct(r.cache_read_share_direct)} → ${pct(r.cache_read_share_gateway)}`,
        "compress ms": Math.round(r.compress_ms),
      }))
    );
  });
}

module.exports = { runBench, runGateway, runDirect, PROVIDER_PRICES };
