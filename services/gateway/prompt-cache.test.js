"use strict";

// Provider prompt caching: cached input costs 2.5-25% of the input price, so a gateway that
// breaks the cache costs its customers more than it saves them.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createWiredGateway, createCompressFn } = require("./index");
const { buildAnthropicBody, mapUsage: anthropicUsage } = require("./providers/anthropic");
const { buildOpenAIBody, mapUsage: openaiUsage } = require("./providers/openai");
const { writeOpenAiSse } = require("./http");
const { defaultCatalog, normalizePolicy, priceUsage } = require("../../packages/control-plane");
const { runBench } = require("../../scripts/bench_gateway_cost/run");
const { sessionRequests } = require("../../scripts/bench_gateway_cost/session");

const MARK = { type: "ephemeral" };
const AUTH = { org_id: "org_cache", key_id: "k" };

describe("cost of an agent session", () => {
  it("is lower through the gateway than direct, fee included, and the reported saving is real", async () => {
    for (const r of await runBench()) {
      assert.ok(r.gateway_billed_with_fee_usd < r.direct_usd * 0.85, `${r.model}: ${r.gateway_billed_with_fee_usd} vs ${r.direct_usd} direct`);
      assert.ok(Math.abs(r.gateway_billed_usd - r.gateway_provider_usd) < 0.001, `${r.model}: billed what the provider charges`);
      assert.ok(r.cache_read_share_gateway > 0.9, `${r.model}: cache reads ${r.cache_read_share_gateway}`);
      const real = r.direct_usd - r.gateway_provider_usd;
      assert.ok(r.reported_saving_usd > 0 && r.reported_saving_usd <= real * 1.02, `${r.model}: reported ${r.reported_saving_usd}, real ${real}`);
    }
  });

  it("sends every earlier message unchanged on the next request", async () => {
    const compress = createCompressFn({ localCompress: (text, ask) => ({ compressed_text: `${ask}|${text.slice(0, 300)}` }) });
    let previous = [];
    let compressed = 0;
    for (const body of sessionRequests({ model: "m" })) {
      const { messages } = (await compress({ auth: AUTH, normalized: { messages: body.messages } })).normalized;
      assert.deepEqual(messages.slice(0, previous.length), previous);
      messages.forEach((m, i) => m.role === "user" && assert.equal(m.content, body.messages[i].content));
      compressed = messages.filter((m) => m.role === "tool" && m.content.length < 400).length;
      previous = messages;
    }
    assert.ok(compressed > 20);
  });
});

describe("Anthropic cache breakpoints", () => {
  const tools = [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }];
  const system = { role: "system", content: "rules" };
  const user = { role: "user", content: "q" };
  const reply = { role: "assistant", content: "a" };
  const build = (messages, extra = {}) => buildAnthropicBody({ normalized: { messages, ...extra } }, "claude-opus-5-5");

  it("caches a conversation, only the instructions on an agent's first call, and nothing on a one-off", () => {
    const followUp = build([system, user, reply, user]);
    assert.deepEqual(followUp.cache_control, MARK);
    assert.deepEqual(followUp.system[0].cache_control, MARK);
    const first = build([system, user], { tools });
    assert.equal(first.cache_control, undefined);
    assert.deepEqual(first.system[0].cache_control, MARK);
    const oneOff = build([system, user]);
    assert.equal(oneOff.cache_control, undefined);
    assert.equal(oneOff.system, "rules");
  });

  it("uses the caller's own breakpoints and adds none", () => {
    const part = { type: "text", text: "doc", cache_control: { type: "ephemeral", ttl: "1h" } };
    const b = build([system, { role: "user", content: [part, { type: "text", text: "q" }] }, reply, { role: "tool", tool_call_id: "t", content: [part] }]);
    assert.equal(b.cache_control, undefined);
    assert.equal(b.system, "rules");
    assert.deepEqual(b.messages[0].content, [{ type: "text", text: "doc", cache_control: MARK }, { type: "text", text: "q" }]);
    assert.deepEqual(b.messages[2].content[0].cache_control, MARK);
    assert.deepEqual(build([{ role: "system", content: [part] }, user]).system, [{ type: "text", text: "doc", cache_control: MARK }]);
  });

  it("does not send Anthropic's cache_control to OpenAI, nor OpenAI's cache key to others", () => {
    const ctx = { normalized: { messages: [{ role: "user", content: [{ type: "text", text: "x", cache_control: MARK }] }], params: { prompt_cache_key: "s1" } } };
    const openai = buildOpenAIBody(ctx, "gpt-6.2-sol", "openai");
    assert.deepEqual(openai.messages[0].content, [{ type: "text", text: "x" }]);
    assert.equal(openai.prompt_cache_key, "s1");
    assert.equal(buildOpenAIBody(ctx, "grok-4.7", "xai").prompt_cache_key, undefined);
    assert.deepEqual(buildOpenAIBody(ctx, "m", "openrouter").messages[0].content[0].cache_control, MARK);
  });
});

describe("billing cached tokens", () => {
  const catalog = defaultCatalog();

  it("prices reads, writes and the long-context tier at the provider's rates", () => {
    const usage = { input_tokens: 100_000, cached_input_tokens: 90_000, cache_write_tokens: 8_000, output_tokens: 1_000 };
    // 2k x $4 + 90k x $0.20 + 8k x $5 + 1k x $20, per million
    assert.equal(priceUsage(catalog.get("claude-opus-5-5"), usage), 0.086);
    // Above 100K tokens Haiku bills everything, cache included, at the long rate.
    assert.equal(priceUsage(catalog.get("claude-haiku-5-5"), { input_tokens: 200_000, cached_input_tokens: 200_000 }), 0.01);
    assert.equal(priceUsage({ input_usd_per_mtok: 1 }, usage), 0.1, "no cache rate: plain input");
  });

  it("every built-in model of a provider that charges for cache writes has both rates", () => {
    for (const m of catalog.models) {
      assert.ok(m.cached_input_usd_per_mtok < m.input_usd_per_mtok, m.id);
      assert.equal(m.cache_write_usd_per_mtok, m.input_usd_per_mtok * 1.25, m.id);
      if (m.long_context_threshold_tokens) {
        assert.ok(m.long_cached_input_usd_per_mtok < m.long_input_usd_per_mtok, m.id);
        assert.equal(m.long_cache_write_usd_per_mtok, m.long_input_usd_per_mtok * 1.25, m.id);
      }
    }
  });

  it("reads each provider's cache counters", () => {
    assert.deepEqual(anthropicUsage({ input_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 10, output_tokens: 2 }), {
      input_tokens: 105, output_tokens: 2, cached_input_tokens: 90, cache_write_tokens: 10,
    });
    assert.deepEqual(openaiUsage({ prompt_tokens: 105, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 90, cache_write_tokens: 10 } }), {
      input_tokens: 105, output_tokens: 2, cached_input_tokens: 90, cache_write_tokens: 10,
    });
    assert.equal(openaiUsage({ prompt_tokens: 9, prompt_cache_hit_tokens: 8 }).cached_input_tokens, 8, "DeepSeek");
  });

  it("holds enough for a prompt that is all cache writes, and streams the cache counts back", async () => {
    let held;
    const usage = { input_tokens: 1000, output_tokens: 10, cached_input_tokens: 900, cache_write_tokens: 100 };
    const gw = createWiredGateway({
      enableLedger: true,
      billing: { hold: async (_org, usd) => { held = usd; return { id: "h", amount_usd: usd }; }, settle: async (_id, usd) => ({ charged_usd: usd }), release: async () => {} },
      provider: async (ctx) => { ctx.provider_result = { provider: "anthropic", output: { content: "ok" }, usage }; return ctx; },
    });
    const ctx = await gw.handleChatCompletions(
      { model: "claude-opus-5-5", max_tokens: 10, stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "x".repeat(4000) }] },
      AUTH
    );
    assert.equal(held, 0.0052, "1k tokens at the $5 write rate + 10 output tokens");
    assert.equal(ctx.actual_usd, 0.00088);
    let out = "";
    await writeOpenAiSse({ setHeader() {}, write: (s) => { out += s; }, end() {} }, ctx);
    assert.match(out, /"prompt_tokens_details":\{"cached_tokens":900,"cache_write_tokens":100\}/);
  });
});

describe("compression policy", () => {
  it("keeps the operator's compression settings", () => {
    const p = normalizePolicy({ compress_system: "true", compress_min_chars: 500 });
    assert.equal(p.compress_system, true);
    assert.equal(p.compress_min_chars, 500);
    assert.equal(normalizePolicy({}).compress_system, false);
  });
});

describe("pricing edge cases", () => {
  const { computeCost } = require("../../packages/control-plane/request-obs");
  const { maxPriceUsd } = require("../../packages/control-plane");
  const catalog = defaultCatalog();
  const cost = (usage, tokensSaved, tokensSavedNew = tokensSaved) =>
    computeCost({ catalog, requested: "claude-opus-5-5", routed: "claude-opus-5-5", usage, tokensSaved, tokensSavedNew });

  it("keeps the caller's breakpoint where it was inside the instructions", () => {
    const content = [
      { type: "text", text: "stable", cache_control: MARK },
      { type: "text", text: "today is Friday" },
    ];
    const { system } = buildAnthropicBody({ normalized: { messages: [{ role: "system", content }, { role: "user", content: "q" }] } }, "claude-opus-5-5");
    assert.deepEqual(system, content);
  });

  it("does not move a mark from the middle of a tool result to its end", () => {
    const build = (marks) => {
      const content = marks.map((on, i) => ({ type: "text", text: `part ${i}`, ...(on ? { cache_control: MARK } : {}) }));
      const messages = [
        { role: "user", content: "q" },
        { role: "assistant", content: null, tool_calls: [{ id: "t", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "t", content },
      ];
      return buildAnthropicBody({ normalized: { messages } }, "claude-opus-5-5");
    };
    const middle = build([true, false]);
    assert.equal(middle.messages.at(-1).content[0].cache_control, undefined);
    assert.deepEqual(middle.cache_control, MARK, "the gateway caches the conversation instead");
    const last = build([false, true]);
    assert.deepEqual(last.messages.at(-1).content[0].cache_control, MARK);
    assert.equal(last.cache_control, undefined);
  });

  it("prices saved text as plain input unless all of the new text was cached", () => {
    assert.equal(cost({ input_tokens: 5000, cache_write_tokens: 1000, output_tokens: 10 }, 10000).saved_compression_usd, 0.04);
    assert.equal(cost({ input_tokens: 5000, cache_write_tokens: 4000, output_tokens: 10 }, 10000).saved_compression_usd, 0.04);
    assert.equal(cost({ input_tokens: 5000, cache_write_tokens: 4990, output_tokens: 10 }, 10000).saved_compression_usd, 0.05);
  });

  it("prices saved text as a cache read when the whole prompt was one", () => {
    assert.equal(cost({ input_tokens: 5000, cached_input_tokens: 4998, output_tokens: 10 }, 10000).saved_compression_usd, 0.002);
  });

  it("maxPriceUsd covers a catalog whose cache-write rate is below its input rate", () => {
    const model = { input_usd_per_mtok: 2, cache_write_usd_per_mtok: 1, output_usd_per_mtok: 0 };
    assert.equal(maxPriceUsd(model, 1000, 0), 0.002);
  });
});
