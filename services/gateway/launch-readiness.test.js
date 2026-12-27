"use strict";

/**
 * Regression tests for the Control Plane launch blockers (tenant safety, billing, wire
 * compatibility). Each test names the audit finding it pins.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { patchView } = require("../../api/_lib/cp-billing.fixture");
const { createWiredGateway } = require("./wire");
const { createProvider } = require("./providers");
const { createAnthropicProvider, buildAnthropicBody } = require("./providers/anthropic");
const { createOpenAIProvider } = require("./providers/openai");
const { writeOpenAiSse } = require("./http");
const { createCreditBilling } = require("../../api/_lib/cp-billing");

function okProvider(text = "answer") {
  return async (ctx) => {
    ctx.provider_result = {
      model: ctx.model_routed,
      provider: "openai",
      output: { content: text },
      finish_reason: "stop",
      usage: { input_tokens: 1000, output_tokens: 100 },
    };
    return ctx;
  };
}

function jsonRes(status, body) {
  return {
    ok: status < 400,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function sseRes(events) {
  const text = events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
  return {
    ok: true,
    status: 200,
    async text() {
      return text;
    },
  };
}

function fakeBilling(balance, extraClaims = { sc_pro: "active" }, env = {}) {
  const state = { claims: { sc_credit_balance_usd: balance, ...extraClaims } };
  const billing = createCreditBilling({
    env,
    claimsLedger: () => true,
    getClaims: async () => ({ ...state.claims }),
    patchRecord: async (_uid, mutator) => {
      state.claims = patchView(state.claims, mutator);
      return state.claims;
    },
  });
  return { billing, state };
}

const body = (extra = {}) => ({
  model: "gpt-6-luna",
  messages: [{ role: "user", content: "hi" }],
  ...extra,
});

describe("launch blockers", () => {
  it("SEC-3/SEC-8: no stub answers by default; missing provider key is an error", async () => {
    const gw = createWiredGateway({ enableLedger: true, fetchImpl: async () => jsonRes(500, {}) });
    const ctx = await gw.handleChatCompletions(body(), { org_id: "o1", key_id: "k1" });
    assert.equal(ctx.aborted, true);
    assert.notEqual(ctx.openai?.choices?.[0]?.message?.content, "ok");
    // With no key: openai_api_key_missing. With a key in the env: the mocked 500. Never the stub.
    assert.match(String(ctx.error.message), /api_key_missing|openai_http_500|upstream/);
  });

  it("MONEY-9: unknown models are rejected, not billed at a guess", async () => {
    const gw = createWiredGateway({ provider: okProvider() });
    const ctx = await gw.handleChatCompletions(body({ model: "made-up-model" }), { org_id: "o1", key_id: "k1" });
    assert.equal(ctx.aborted, true);
    assert.equal(ctx.error.status, 400);
    assert.equal(ctx.error.code, "model_not_found");
  });

  it("SEC-2: idempotency keys never replay another tenant's completion", async () => {
    let n = 0;
    const gw = createWiredGateway({
      enableLedger: true,
      provider: async (ctx) => okProvider(`answer-${++n}`)(ctx),
    });
    const a = await gw.handleChatCompletions(body({ idempotency_key: "same" }), { org_id: "A", key_id: "ka" });
    const b = await gw.handleChatCompletions(body({ idempotency_key: "same" }), { org_id: "B", key_id: "kb" });
    assert.equal(a.openai.choices[0].message.content, "answer-1");
    assert.equal(b.openai.choices[0].message.content, "answer-2");
    const again = await gw.handleChatCompletions(body({ idempotency_key: "same" }), { org_id: "A", key_id: "ka" });
    assert.equal(again.idempotent_replay, true);
    assert.equal(again.openai.choices[0].message.content, "answer-1");
    assert.equal(n, 2);
  });

  it("the gateway is a Pro feature: credits without Pro get 402 pro_required", async () => {
    const noPro = fakeBilling(10, {});
    const gw = createWiredGateway({ provider: okProvider(), billing: noPro.billing });
    const denied = await gw.handleChatCompletions(body(), { org_id: "nopro", key_id: "k" });
    assert.equal(denied.aborted, true);
    assert.equal(denied.error.status, 402);
    assert.equal(denied.error.code, "pro_required");
    assert.equal(noPro.state.claims.sc_credit_balance_usd, 10, "nothing charged");

    const trial = fakeBilling(10, { sc_pro: "trialing" });
    const ok = await createWiredGateway({ provider: okProvider(), billing: trial.billing }).handleChatCompletions(body(), { org_id: "trial", key_id: "k" });
    assert.equal(ok.aborted, false, "a trial counts as Pro");

    const off = fakeBilling(10, {}, { SC_CP_REQUIRE_PRO: "0" });
    const allowed = await createWiredGateway({ provider: okProvider(), billing: off.billing }).handleChatCompletions(body(), { org_id: "off", key_id: "k" });
    assert.equal(allowed.aborted, false, "SC_CP_REQUIRE_PRO=0 turns the gate off");
  });

  it("SEC-4/MONEY-1: free accounts get 402; paid accounts are charged the actual cost", async () => {
    const free = fakeBilling(0);
    const gwFree = createWiredGateway({ provider: okProvider(), billing: free.billing });
    const denied = await gwFree.handleChatCompletions(body(), { org_id: "free", key_id: "k" });
    assert.equal(denied.aborted, true);
    assert.equal(denied.error.status, 402);
    assert.equal(denied.error.code, "credits_required");

    const paid = fakeBilling(10);
    const gw = createWiredGateway({ provider: okProvider(), billing: paid.billing });
    const ctx = await gw.handleChatCompletions(body(), { org_id: "paid", key_id: "k" });
    assert.equal(ctx.aborted, false);
    // gpt-6-luna: 1000 in × $0.10/M + 100 out × $0.50/M = $0.00015 list, + the 10% gateway fee
    assert.equal(ctx.actual_usd, 0.000165);
    assert.equal(paid.state.claims.sc_credit_balance_usd, 9.999835);
    assert.equal(paid.billing.outstanding("paid"), 0);
  });

  it("SC_CP_FEE_MODE=savings_cap: a call compression did not shrink is charged list price only", async () => {
    const paid = fakeBilling(10, { sc_pro: "active" }, { SC_CP_FEE_MODE: "savings_cap" });
    const gw = createWiredGateway({ provider: okProvider(), billing: paid.billing });
    const ctx = await gw.handleChatCompletions(body(), { org_id: "paid", key_id: "k" });
    assert.equal(ctx.aborted, false);
    assert.equal(ctx.actual_usd, 0.00015, "no savings, so no fee");
    assert.equal(paid.state.claims.sc_credit_balance_usd, 9.99985);
  });

  it("N1: a request without max_tokens is capped at the output the hold covers", async () => {
    const paid = fakeBilling(10);
    let sent;
    const gw = createWiredGateway({
      billing: paid.billing,
      provider: async (ctx) => {
        sent = ctx.normalized.max_tokens;
        return okProvider()(ctx);
      },
    });
    const req = body();
    delete req.max_tokens;
    const ctx = await gw.handleChatCompletions(req, { org_id: "paid", key_id: "k" });
    assert.equal(ctx.aborted, false);
    // gpt-6-luna is a reasoning model: the catalog gives it a 16K default.
    assert.equal(sent, 16_384);

    const claude = body();
    delete claude.max_tokens;
    claude.model = "claude-haiku-5-5";
    await gw.handleChatCompletions(claude, { org_id: "paid", key_id: "k" });
    assert.equal(sent, 4096);
  });

  it("N1: \"auto\" without max_tokens gets the routed model's own default, on every attempt", async () => {
    const paid = fakeBilling(10);
    const sent = [];
    let failFirst = false;
    const gw = createWiredGateway({
      billing: paid.billing,
      enableRouting: true,
      policy: { version: 1, routing: { strategy: "cheapest_fit" } },
      provider: async (ctx) => {
        sent.push([ctx.model_routed, ctx.normalized.max_tokens]);
        if (failFirst) {
          failFirst = false;
          const err = new Error("overloaded");
          err.status = 503;
          throw err;
        }
        return okProvider()(ctx);
      },
    });
    const ask = (content) => {
      const req = body();
      delete req.max_tokens;
      req.model = "auto";
      req.messages = [{ role: "user", content }];
      return gw.handleChatCompletions(req, { org_id: "paid", key_id: "k" });
    };
    // Quick task -> gpt-6-luna, a reasoning model: 16K, not the 4K generic default.
    const easy = await ask("Write the commit message");
    assert.equal(easy.aborted, false);
    assert.deepEqual(sent.at(-1), ["gpt-6-luna", 16_384]);
    // Hard task -> Claude Opus: its own (4K) default.
    await ask("Find why auth only fails on CI");
    assert.deepEqual(sent.at(-1), ["claude-opus-5-5", 4096]);
    // A failed first attempt: the fallback is capped at its own default, not the first model's.
    sent.length = 0;
    failFirst = true;
    const retried = await ask("Write the commit message");
    assert.equal(retried.aborted, false);
    assert.equal(sent.length, 2);
    for (const [model, cap] of sent) {
      const { DEFAULT_CATALOG } = require("../../packages/control-plane/catalog");
      assert.equal(cap, DEFAULT_CATALOG.find((m) => m.id === model).default_output_tokens || 4096, model);
    }
  });

  it("LAUNCH-1: a balance below the request's worst case is 402 credits_required, not 422", async () => {
    const low = fakeBilling(0.01);
    let called = false;
    const gw = createWiredGateway({
      billing: low.billing,
      enableRouting: true,
      provider: async (ctx) => {
        called = true;
        return okProvider()(ctx);
      },
    });
    // gpt-6-astra with its 16K reasoning default is ~$0.83 worst case: far above $0.01.
    const req = body({ model: "gpt-6-astra" });
    delete req.max_tokens;
    const ctx = await gw.handleChatCompletions(req, { org_id: "low", key_id: "k" });
    assert.equal(ctx.aborted, true);
    assert.equal(called, false, "no provider call the balance cannot cover");
    assert.equal(ctx.error.status, 402);
    assert.equal(ctx.error.code, "credits_required");
    assert.match(ctx.error.message, /max_tokens|credits/);
    assert.equal(low.state.claims.sc_credit_balance_usd, 0.01, "nothing charged");
    assert.equal(low.billing.outstanding("low"), 0, "the partial hold is released");

    // The same account can still make a call its balance does cover.
    const small = await gw.handleChatCompletions(body({ max_tokens: 50 }), { org_id: "low", key_id: "k" });
    assert.equal(small.aborted, false);
  });

  it("a partial hold must cover the cache-write price, not just plain input", async () => {
    const { priceUsd, maxPriceUsd, DEFAULT_CATALOG } = require("../../packages/control-plane/catalog");
    const model = DEFAULT_CATALOG.find((m) => m.id === "claude-opus-5-5");
    const messages = [
      { role: "user", content: "q" },
      { role: "assistant", content: "a" },
      { role: "user", content: "word ".repeat(8000) },
    ];
    const run = async (balance) => {
      const f = fakeBilling(balance);
      let calls = 0;
      const gw = createWiredGateway({
        billing: f.billing,
        enableRouting: true,
        provider: async (ctx) => {
          calls++;
          return okProvider()(ctx);
        },
      });
      const ctx = await gw.handleChatCompletions(body({ model: model.id, messages, max_tokens: 10 }), { org_id: "p", key_id: "k" });
      return { ctx, calls };
    };
    const { ctx: full } = await run(100);
    const plain = priceUsd(model, full.input_tokens_sent_est, 10);
    const worst = maxPriceUsd(model, full.input_tokens_sent_est, 10);
    // Between the two prices, with room for the 10% fee.
    const { ctx, calls } = await run(((plain + worst) / 2) * 1.1);
    assert.equal(calls, 0);
    assert.equal(ctx.error.status, 402);
    assert.equal((await run(worst * 1.2)).calls, 1);
  });

  describe("fallbacks and the spend cap", () => {
    const model = (id, input, extra = {}) => ({
      id, provider: "openai", tier: 2, max_context_tokens: 200000,
      input_usd_per_mtok: input, cache_write_usd_per_mtok: input * 1.25, output_usd_per_mtok: 1, ...extra,
    });
    const run = async (catalog, cap, request = {}) => {
      const tried = [];
      const gw = createWiredGateway({
        catalog,
        enableRouting: true,
        enforceReserve: false,
        policy: { max_usd_per_request: cap, routing: { fallbacks: catalog.slice(1).map((m) => m.id), max_retries: 1 } },
        provider: async (ctx) => {
          tried.push(ctx.model_routed);
          if (ctx.model_routed === "first") throw Object.assign(new Error("busy"), { status: 503 });
          return okProvider()(ctx);
        },
      });
      const req = body({ model: "first", messages: [{ role: "user", content: "x".repeat(40000) }], max_tokens: 10, ...request });
      if (req.max_tokens == null) delete req.max_tokens;
      await gw.handleChatCompletions(req, { org_id: "f", key_id: "k" });
      return tried;
    };

    // At 10k tokens "mid" is 0.024 as plain input, which the router accepts, and 0.03 as a cache write.
    it("skips one that may not fit and tries the cheaper one after it", async () => {
      assert.deepEqual(await run([model("first", 2), model("mid", 2.4), model("cheap", 1)], 0.0262), ["first", "cheap"]);
    });

    it("tries a dearer one that fits the request cap when nothing is held", async () => {
      assert.deepEqual(await run([model("first", 2), model("mid", 2.4)], 0.04), ["first", "mid"]);
    });

    it("prices each one with its own default output limit", async () => {
      const catalog = [model("first", 2, { default_output_tokens: 16384 }), model("mid", 2.4, { default_output_tokens: 4096 })];
      assert.deepEqual(await run(catalog, 0.0415, { max_tokens: null }), ["first", "mid"]);
    });

    it("does not reject a tiny request over rounding", async () => {
      const gw = createWiredGateway({ enableRouting: true, enforceReserve: false, provider: okProvider() });
      const ctx = await gw.handleChatCompletions(
        body({ model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }], max_tokens: 1 }),
        { org_id: "t", key_id: "k" }
      );
      assert.equal(ctx.aborted, false, ctx.error?.message);
    });
  });

  it("LAUNCH-2: an upstream failure mid-stream charges nothing (only client cancels pay)", async () => {
    const paid = fakeBilling(5);
    const gw = createWiredGateway({
      billing: paid.billing,
      deferStreamFinalize: true,
      provider: async (ctx) => {
        ctx.provider_result = {
          model: ctx.model_routed,
          provider: "openai",
          output: { content: "" },
          usage: { input_tokens: 0, output_tokens: 0 },
          stream: (async function* () {
            yield { content: "partial " };
            const err = new Error("upstream_stream_error");
            err.code = "upstream_stream_error";
            err.status = 502;
            throw err;
          })(),
        };
        return ctx;
      },
    });
    const ctx = await gw.handleChatCompletions(body({ stream: true }), { org_id: "s", key_id: "k" });
    const chunks = [];
    const res = {
      setHeader() {},
      write: (c) => chunks.push(c),
      end() { this.writableEnded = true; },
    };
    await writeOpenAiSse(res, ctx);
    await gw.finalizeDeferred(ctx);
    assert.match(chunks.join(""), /upstream_stream_error/);
    assert.equal(paid.state.claims.sc_credit_balance_usd, 5);
    assert.equal(paid.billing.outstanding("s"), 0);
  });

  it("LAUNCH-3: stream_options.include_usage ends the stream with an OpenAI usage chunk", async () => {
    const streamOf = (usage) => async (ctx) => {
      ctx.provider_result = {
        model: ctx.model_routed,
        provider: "openai",
        output: { content: "" },
        usage: { input_tokens: 0, output_tokens: 0 },
        stream: (async function* () {
          yield { content: "hello" };
          ctx.provider_result.usage = usage;
        })(),
      };
      return ctx;
    };
    const run = async (extra) => {
      const gw = createWiredGateway({ provider: streamOf({ input_tokens: 12, output_tokens: 3 }) });
      const ctx = await gw.handleChatCompletions(body({ stream: true, ...extra }), { org_id: "u", key_id: "k" });
      const chunks = [];
      await writeOpenAiSse({ setHeader() {}, write: (c) => chunks.push(c), end() { this.writableEnded = true; } }, ctx);
      return chunks
        .join("")
        .split("\n\n")
        .filter((l) => l.startsWith("data: {"))
        .map((l) => JSON.parse(l.slice(6)));
    };
    const withUsage = await run({ stream_options: { include_usage: true } });
    const last = withUsage.at(-1);
    assert.deepEqual(last.choices, []);
    assert.deepEqual(last.usage, { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 });
    assert.equal(withUsage.at(-2).choices[0].finish_reason, "stop");

    const without = await run({});
    assert.ok(without.every((c) => !c.usage), "no usage chunk unless asked");
  });

  it("LAUNCH-3b: an upstream that never reports usage gets usage: null, not measured zeros", async () => {
    const gw = createWiredGateway({
      provider: async (ctx) => {
        ctx.provider_result = {
          model: ctx.model_routed,
          provider: "openai",
          output: { content: "" },
          usage: { input_tokens: 0, output_tokens: 0 },
          usage_reported: false,
          stream: (async function* () {
            yield { content: "hello" };
          })(),
        };
        return ctx;
      },
    });
    const ctx = await gw.handleChatCompletions(
      body({ stream: true, stream_options: { include_usage: true } }),
      { org_id: "u", key_id: "k" }
    );
    const chunks = [];
    await writeOpenAiSse({ setHeader() {}, write: (c) => chunks.push(c), end() { this.writableEnded = true; } }, ctx);
    const last = chunks
      .join("")
      .split("\n\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)))
      .at(-1);
    assert.deepEqual(last.choices, []);
    assert.equal(last.usage, null);
  });

  it("LAUNCH-1b: a short balance does not turn a non-money routing failure into 402", async () => {
    const low = fakeBilling(0.01);
    const gw = createWiredGateway({
      billing: low.billing,
      enableRouting: true,
      provider: okProvider(),
      health: { "gpt-6-astra": "down" },
    });
    // Partial hold (worst case ~$0.83 vs $0.01) AND the named model is down: more credit
    // would not help, so the caller must see the routing error, not "add credits".
    const req = body({ model: "gpt-6-astra" });
    delete req.max_tokens;
    const ctx = await gw.handleChatCompletions(req, { org_id: "low", key_id: "k" });
    assert.equal(ctx.aborted, true);
    assert.notEqual(ctx.error.code, "credits_required", `got ${ctx.error.code}: ${ctx.error.message}`);
    assert.equal(low.billing.outstanding("low"), 0);
  });

  it("MONEY-1: provider failure releases the hold and charges nothing", async () => {
    const paid = fakeBilling(1);
    const gw = createWiredGateway({
      billing: paid.billing,
      provider: async () => {
        const err = new Error("boom");
        err.status = 500;
        throw err;
      },
    });
    const ctx = await gw.handleChatCompletions(body(), { org_id: "o", key_id: "k" });
    assert.equal(ctx.aborted, true);
    assert.equal(paid.state.claims.sc_credit_balance_usd, 1);
    assert.equal(paid.billing.outstanding("o"), 0);
  });

  it("GW-8: a tenant's 4xx does not trip the shared circuit breaker", async () => {
    const gw = createWiredGateway({
      healthFailureThreshold: 2,
      provider: async () => {
        const err = new Error("bad request");
        err.status = 400;
        throw err;
      },
    });
    for (let i = 0; i < 4; i++) await gw.handleChatCompletions(body(), { org_id: "o", key_id: "k" });
    assert.notEqual(gw.healthTracker.healthMap()["gpt-6-luna"], "down");
  });

  it("GW-3: a stream that dies mid-way is finalized as an error, not a success", async () => {
    const paid = fakeBilling(5);
    const gw = createWiredGateway({
      enableLedger: true,
      billing: paid.billing,
      deferStreamFinalize: true,
      provider: async (ctx) => {
        ctx.provider_result = {
          model: ctx.model_routed,
          provider: "openai",
          output: { content: "" },
          usage: { input_tokens: 0, output_tokens: 0 },
          stream: (async function* () {
            yield { content: "par" };
            const err = new Error("upstream_stream_error");
            err.status = 502;
            throw err;
          })(),
        };
        return ctx;
      },
    });
    const ctx = await gw.handleChatCompletions(body({ stream: true }), { org_id: "o", key_id: "k" });
    const chunks = [];
    const res = {
      statusCode: 0,
      setHeader() {},
      write: (s) => chunks.push(String(s)),
      end: (s) => s && chunks.push(String(s)),
    };
    await writeOpenAiSse(res, ctx);
    await gw.finalizeDeferred(ctx);
    const out = chunks.join("");
    assert.match(out, /"role":"assistant"/);
    assert.match(out, /upstream_stream_error/);
    assert.doesNotMatch(out, /"finish_reason":"stop"/);
    assert.equal(ctx.aborted, true);
    assert.equal(gw.ledger.get(ctx.request_id).error_class, "error");
    assert.equal(paid.state.claims.sc_credit_balance_usd, 5);
  });

  it("E2E-3/GP-6: OpenAI params pass through; reasoning models get max_completion_tokens", async () => {
    let sent;
    const provider = createProvider({
      openaiApiKey: "sk",
      fetchImpl: async (_url, init) => {
        sent = JSON.parse(init.body);
        return jsonRes(200, { model: "o3", choices: [{ message: { content: "x" }, finish_reason: "length" }] });
      },
    });
    const gw = createWiredGateway({ provider, catalog: [{ id: "o3", provider: "openai", max_context_tokens: 200000, input_usd_per_mtok: 2, output_usd_per_mtok: 8 }] });
    const ctx = await gw.handleChatCompletions(
      body({ model: "o3", top_p: 0.5, stop: ["\n"], seed: 7, response_format: { type: "json_object" }, max_completion_tokens: 50 }),
      { org_id: "o", key_id: "k" }
    );
    assert.equal(ctx.aborted, false);
    assert.equal(sent.top_p, 0.5);
    assert.deepEqual(sent.stop, ["\n"]);
    assert.equal(sent.seed, 7);
    assert.deepEqual(sent.response_format, { type: "json_object" });
    assert.equal(sent.max_completion_tokens, 50);
    assert.equal(sent.max_tokens, undefined);
    assert.equal(ctx.openai.choices[0].finish_reason, "length");
  });

  it("E2E-4: OpenAI tool calls round-trip (request messages and response tool_calls)", async () => {
    let sent;
    const toolCall = { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"SF"}' } };
    const provider = createProvider({
      openaiApiKey: "sk",
      fetchImpl: async (_url, init) => {
        sent = JSON.parse(init.body);
        return jsonRes(200, {
          choices: [{ message: { role: "assistant", content: null, tool_calls: [toolCall] }, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      },
    });
    const gw = createWiredGateway({ provider });
    const ctx = await gw.handleChatCompletions(
      body({
        tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
        messages: [
          { role: "user", content: "weather?" },
          { role: "assistant", content: null, tool_calls: [toolCall] },
          { role: "tool", tool_call_id: "call_1", content: "sunny" },
          { role: "user", content: "and tomorrow?" },
        ],
      }),
      { org_id: "o", key_id: "k" }
    );
    assert.equal(sent.messages[1].tool_calls[0].id, "call_1");
    assert.equal(sent.messages[2].tool_call_id, "call_1");
    const msg = ctx.openai.choices[0].message;
    assert.equal(msg.content, null);
    assert.deepEqual(msg.tool_calls, [toolCall]);
    assert.equal(ctx.openai.choices[0].finish_reason, "tool_calls");
  });

  it("E2E-4/GP-1/GP-3: Anthropic tool use, developer role, stop_reason and cache usage map to OpenAI", async () => {
    const b = buildAnthropicBody({
      model_routed: "claude-haiku-5-5",
      normalized: {
        temperature: 1.6,
        messages: [
          { role: "developer", content: "be brief" },
          { role: "user", content: "weather?" },
          { role: "assistant", content: null, tool_calls: [{ id: "tu_1", type: "function", function: { name: "w", arguments: '{"c":1}' } }] },
          { role: "tool", tool_call_id: "tu_1", content: "sunny" },
        ],
      },
    });
    assert.deepEqual(b.system, [{ type: "text", text: "be brief", cache_control: { type: "ephemeral" } }]);
    // Haiku 5.5 rejects non-default sampling, so temperature is dropped; older models get it clamped to 1.
    assert.equal(b.temperature, undefined);
    assert.equal(buildAnthropicBody({ model_routed: "claude-sonnet-4-6", normalized: { temperature: 1.6, messages: [{ role: "user", content: "x" }] } }).temperature, 1);
    assert.equal(b.messages[1].content[0].type, "tool_use");
    assert.deepEqual(b.messages[1].content[0].input, { c: 1 });
    assert.equal(b.messages[2].content[0].type, "tool_result");

    const call = createAnthropicProvider({
      apiKey: "ak",
      fetchImpl: async () =>
        jsonRes(200, {
          model: "claude-haiku-5-5",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "tu_2", name: "w", input: { c: 2 } }],
          usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 4 },
        }),
    });
    const ctx = await call({ model_routed: "claude-haiku-5-5", normalized: { messages: [{ role: "user", content: "x" }] } });
    assert.equal(ctx.provider_result.finish_reason, "tool_calls");
    assert.equal(ctx.provider_result.output.tool_calls[0].function.arguments, '{"c":2}');
    assert.equal(ctx.provider_result.usage.input_tokens, 100);
    assert.equal(ctx.provider_result.usage.cached_input_tokens, 90);
  });

  it("E2E-4: streamed OpenAI tool-call deltas reach the client", async () => {
    const call = createOpenAIProvider({
      apiKey: "sk",
      fetchImpl: async () =>
        sseRes([
          { choices: [{ delta: { role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "f", arguments: "" } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] } }] },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          "[DONE]",
        ]),
    });
    const ctx = { model_routed: "gpt-6-luna", normalized: { stream: true, messages: [{ role: "user", content: "x" }] } };
    await call(ctx);
    const pieces = [];
    for await (const p of ctx.provider_result.stream) pieces.push(p);
    assert.ok(pieces.every((p) => p.tool_calls));
    assert.equal(ctx.provider_result.finish_reason, "tool_calls");
    assert.equal(ctx.provider_result.output.tool_calls[0].function.arguments, '{"a":1}');
  });

  it("GW-5: our provider account's 401/quota errors become 502s that do not leak details", async () => {
    const call = createOpenAIProvider({
      apiKey: "sk",
      fetchImpl: async () => jsonRes(429, { error: { code: "insufficient_quota", message: "You exceeded your current quota, org-123" } }),
    });
    await assert.rejects(
      call({ model_routed: "gpt-6-luna", normalized: { messages: [] } }),
      (e) => e.status === 502 && e.code === "upstream_provider_unavailable" && !/org-123/.test(e.message)
    );
  });

  it("GW-10: a hung provider times out instead of holding the request forever", async () => {
    const call = createOpenAIProvider({
      apiKey: "sk",
      timeoutMs: 50,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    // The upstream timer is unref'd (it must not keep a server alive on its own); a live
    // server keeps the loop running, so hold it open here or Node 20 ends the test early.
    const keepAlive = setTimeout(() => {}, 5000);
    try {
      await assert.rejects(
        call({ model_routed: "gpt-6-luna", normalized: { messages: [] } }),
        (e) => e.status === 504 && e.code === "upstream_timeout"
      );
    } finally {
      clearTimeout(keepAlive);
    }
  });

  it("DOC-9: project_id is written to the ledger", async () => {
    const gw = createWiredGateway({ enableLedger: true, provider: okProvider() });
    const ctx = await gw.handleChatCompletions(body({ metadata: { project_id: "proj-7" } }), { org_id: "o", key_id: "k" });
    assert.equal(gw.ledger.get(ctx.request_id).project_id, "proj-7");
  });
});

describe("model names and Anthropic request shape", () => {
  it("accepts a provider-prefixed id for a catalog model of that provider and bills the catalog id", async () => {
    const { DEFAULT_CATALOG, PROVIDER_CATALOG, normalizeCatalog } = require("../../packages/control-plane/catalog");
    const seen = [];
    const gw = createWiredGateway({
      catalog: normalizeCatalog([...DEFAULT_CATALOG, ...PROVIDER_CATALOG]),
      enableRouting: true,
      provider: async (ctx) => {
        seen.push(ctx.model_routed);
        ctx.provider_result = { output: { content: "ok" }, usage: { input_tokens: 1, output_tokens: 1 }, model: ctx.model_routed };
        return ctx;
      },
    });
    const ok = await gw.handleChatCompletions(body({ model: "google/gemini-3.8-flash" }), { org_id: "o", key_id: "k" });
    assert.equal(ok.aborted, false);
    assert.deepEqual(seen, ["gemini-3.8-flash"]);
    // A prefix naming a different provider than the catalog entry is still unknown.
    const bad = await gw.handleChatCompletions(body({ model: "mistral/gemini-3.8-flash" }), { org_id: "o", key_id: "k" });
    assert.equal(bad.error?.code, "model_not_found");
  });

  it("a named model is served as named even with routing on", async () => {
    const seen = [];
    const gw = createWiredGateway({
      enableRouting: true,
      provider: async (ctx) => {
        seen.push(ctx.model_routed);
        ctx.provider_result = { output: { content: "ok" }, usage: { input_tokens: 1, output_tokens: 1 }, model: ctx.model_routed };
        return ctx;
      },
    });
    await gw.handleChatCompletions(body({ model: "claude-opus-5-5" }), { org_id: "o", key_id: "k" });
    assert.deepEqual(seen, ["claude-opus-5-5"]);
  });

  it("a system-only request sends the system text as the user turn, never an empty block", () => {
    const b = buildAnthropicBody({ normalized: { model: "claude-haiku-5-5", messages: [{ role: "system", content: "Say hi" }] } }, "claude-haiku-5-5");
    assert.deepEqual(b.messages, [{ role: "user", content: [{ type: "text", text: "Say hi" }] }]);
    assert.equal(b.system, undefined);
  });

  it("drops sampling params on Claude 4.7+ and keeps them on older models", () => {
    const n = { messages: [{ role: "user", content: "hi" }], temperature: 0.7 };
    assert.equal(buildAnthropicBody({ normalized: { ...n, model: "claude-opus-5-5" } }, "claude-opus-5-5").temperature, undefined);
    assert.equal(buildAnthropicBody({ normalized: { ...n, model: "claude-haiku-4-5" } }, "claude-haiku-4-5").temperature, 0.7);
  });
});
