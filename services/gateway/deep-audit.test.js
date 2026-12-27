"use strict";

/** Regression tests for the 2026-12-24 control-plane audit. Each names the failure it pins. */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { patchView } = require("../../api/_lib/cp-billing.fixture");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createWiredGateway } = require("./wire");
const { writeOpenAiSse } = require("./http");
const { iterateSseData } = require("./providers/sse");
const { upstreamHttpError } = require("./providers/upstream");
const { buildAnthropicBody } = require("./providers/anthropic");
const { createCompressFn } = require("./compress");
const { createCreditBilling, dailyCapUsd } = require("../../api/_lib/cp-billing");
const { httpStatusFor } = require("../../packages/control-plane/request-obs");
const { createServer } = require("../api/server");
const { sumDaySpendUsd } = require("../../packages/control-plane/spend");
const { resolveRoute } = require("../api/routes");
const { createDurableLedgerStore } = require("../../packages/control-plane/durable");
const { createPostgresLedgerStore } = require("../../packages/control-plane/pg-ledger");

const AUTH = { org_id: "o", key_id: "k" };
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const body = (extra = {}) => ({ model: "gpt-6.1-sol", messages: [{ role: "user", content: "hello" }], ...extra });
const ok = (content = "hi", usage = { prompt_tokens: 1000, completion_tokens: 100 }) =>
  new Response(JSON.stringify({ model: "m", choices: [{ message: { content }, finish_reason: "stop" }], usage }));
const fail = (status, message = "x", code) =>
  new Response(JSON.stringify({ error: { message, code } }), { status });
const sse = (events, sep = "\n\n") =>
  new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}${sep}`).join(""));
const delta = (d, finish_reason = null) => ({ choices: [{ index: 0, delta: d, finish_reason }] });

function setup(fetchImpl, { patch, retryDelaysMs, ...options } = {}) {
  const state = { claims: { sc_credit_balance_usd: 5, sc_pro: "active" } };
  const billing = createCreditBilling({
    env: {},
    retryDelaysMs,
    claimsLedger: () => true,
    getClaims: async () => state.claims,
    patchRecord: patch ? (uid, m) => patch(state, m) : async (_uid, m) => (state.claims = patchView(state.claims, m)),
  });
  const gw = createWiredGateway({
    billing,
    openaiApiKey: "k",
    fetchImpl,
    allowStubFallback: false,
    enableLedger: true,
    enableRouting: true,
    compress: async (ctx) => ctx,
    deferStreamFinalize: true,
    ...options,
  });
  return { gw, billing, state, held: () => billing.outstanding("o") };
}

function fakeRes() {
  const res = { out: "", setHeader() {}, write: (s) => (res.out += s), end: (s) => { res.out += s || ""; res.writableEnded = true; } };
  return res;
}

async function stream(gw, req) {
  const ctx = await gw.handleChatCompletions(req, AUTH);
  const res = fakeRes();
  await writeOpenAiSse(res, ctx);
  await gw.finalizeDeferred(ctx);
  return { ctx, out: res.out };
}

describe("idempotency", () => {
  it("a retry after a provider failure runs again and leaves no hold behind", async () => {
    let calls = 0;
    const s = setup(async () => (++calls === 1 ? fail(503) : ok()));
    const first = await s.gw.handleChatCompletions(body({ idempotency_key: "a" }), AUTH);
    const second = await s.gw.handleChatCompletions(body({ idempotency_key: "a" }), AUTH);
    assert.equal(first.error.status, 503);
    assert.equal(second.openai.choices[0].message.content, "hi");
    assert.equal(s.held(), 0);
  });

  it("a duplicate of a running request gets 409 and does not break or unbill the original", async () => {
    const s = setup(async () => { await tick(40); return ok(); });
    const original = s.gw.handleChatCompletions(body({ idempotency_key: "a" }), AUTH);
    await tick(10);
    const dup = await s.gw.handleChatCompletions(body({ idempotency_key: "a" }), AUTH);
    assert.equal(dup.error.code, "idempotency_key_in_progress");
    assert.equal((await original).aborted, false);
    assert.ok(s.state.claims.sc_credit_balance_usd < 5, "the original is charged");
    assert.equal(s.held(), 0);
  });

  it("two requests racing on one key: one runs, one gets 409", async () => {
    let calls = 0;
    const s = setup(async () => { calls++; await tick(20); return ok(); });
    const both = await Promise.all([1, 2].map(() => s.gw.handleChatCompletions(body({ idempotency_key: "a" }), AUTH)));
    assert.equal(calls, 1);
    assert.deepEqual(both.map((c) => c.error?.status || 200).sort(), [200, 409]);
    assert.equal(s.held(), 0);
  });

  it("a rejected request under a running key does not finalize the running row", async () => {
    const s = setup(async () => { await tick(40); return ok(); });
    const original = s.gw.handleChatCompletions(body({ idempotency_key: "a" }), AUTH);
    await tick(10);
    await s.gw.handleChatCompletions(body({ idempotency_key: "a", model: "nope" }), AUTH);
    assert.equal((await original).aborted, false);
  });

  it("a streamed replay returns the saved answer and tool calls", async () => {
    const call = { index: 0, id: "t1", type: "function", function: { name: "f", arguments: "{}" } };
    const s = setup(async () => sse([delta({ content: "ANSWER" }), delta({ tool_calls: [call] }), delta({}, "tool_calls"), "[DONE]"]));
    await stream(s.gw, body({ idempotency_key: "a", stream: true }));
    const { out } = await stream(s.gw, body({ idempotency_key: "a", stream: true }));
    assert.match(out, /ANSWER/);
    assert.match(out, /"id":"t1"/);
    assert.match(out, /"finish_reason":"tool_calls"/);
  });

  it("one key with a different body is refused, not answered with the old response", async () => {
    const s = setup(async () => ok());
    const { model, messages } = body();
    await s.gw.handleChatCompletions({ model, messages, idempotency_key: "a" }, AUTH);
    const reordered = await s.gw.handleChatCompletions({ idempotency_key: "a", messages, model }, AUTH);
    assert.equal(reordered.idempotent_replay, true, "field order is not a different request");
    const other = body({ idempotency_key: "a", messages: [{ role: "user", content: "something else" }] });
    const ctx = await s.gw.handleChatCompletions(other, AUTH);
    assert.equal(ctx.error.code, "idempotency_key_reused");
    assert.equal(httpStatusFor(ctx.error), 422);
  });
});

describe("released keys in the other ledgers", () => {
  it("file ledger: a failed attempt and its retry stay separate after a restart", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sc-ledger-")), "ledger.json");
    const store = createDurableLedgerStore({ path: file });
    store.create({ id: "first", idempotency_key: "a" });
    store.finalize("first", { error_class: "error" });
    store.releaseIdempotency("a");
    store.create({ id: "retry", idempotency_key: "a" });
    store.finalize("retry", { actual_usd: 1 });
    const reopened = createDurableLedgerStore({ path: file });
    assert.equal(reopened.list({}).length, 2);
    assert.equal(reopened.getByIdempotency("a").id, "retry");
    assert.equal(reopened.get("retry").error_class, undefined);
  });

  it("Postgres ledger: the old row gives up the unique key before the retry is saved", async () => {
    const saved = new Map();
    const pool = { async query(sql, args) {
      if (/^\s*INSERT INTO sc_cp_ledger/.test(sql)) {
        const [id, key] = args;
        const updatesKey = /DO UPDATE SET[\s\S]*idempotency_key = EXCLUDED/.test(sql);
        for (const [other, k] of saved) if (key && k === key && other !== id) throw new Error("unique violation");
        if (!saved.has(id) || updatesKey) saved.set(id, key);
      }
      return { rows: [] };
    } };
    const store = createPostgresLedgerStore({ getPool: () => pool });
    store.create({ id: "first", idempotency_key: "a" });
    await store.flush();
    store.releaseIdempotency("a");
    store.create({ id: "retry", idempotency_key: "a" });
    await store.flush();
    assert.deepEqual([...saved], [["first", null], ["retry", "a"]]);
  });

  it("wallet reservations: a retry gets its own reservation and is charged", async () => {
    let calls = 0;
    const s = setup(async () => (++calls === 1 ? fail(503) : ok()), { billing: null, enforceReserve: true, seedBalance: 10 });
    await s.gw.handleChatCompletions(body({ idempotency_key: "a" }), AUTH);
    const retry = await s.gw.handleChatCompletions(body({ idempotency_key: "a" }), AUTH);
    assert.equal(retry.billing_error, undefined);
    assert.ok(retry.actual_usd > 0);
  });
});

describe("billing", () => {
  it("n > 1 is refused instead of billed and dropped", async () => {
    const s = setup(async () => assert.fail("provider must not be called"));
    const ctx = await s.gw.handleChatCompletions(body({ n: 3 }), AUTH);
    assert.equal(ctx.error.status, 400);
  });

  it("a stream without a usage report is priced on what was streamed, not on max_tokens", async () => {
    const s = setup(async () => sse([delta({ content: "hi" }), delta({}, "stop"), "[DONE]"]));
    const { ctx } = await stream(s.gw, body({ stream: true }));
    assert.ok(ctx.actual_usd > 0 && ctx.actual_usd < 0.001, `charged ${ctx.actual_usd}`);
  });

  it("a conflicting balance write is retried; the hold stays until the charge lands", async () => {
    let writes = 0;
    const s = setup(async () => ok(), {
      retryDelaysMs: [20],
      patch: async (state, m) => {
        if (++writes === 1) throw Object.assign(new Error("conflict"), { code: "claims_patch_conflict" });
        state.claims = patchView(state.claims, m);
      },
    });
    await s.gw.handleChatCompletions(body(), AUTH);
    assert.ok(s.held() > 0);
    assert.equal(s.state.claims.sc_credit_balance_usd, 5);
    await tick(60);
    assert.equal(s.held(), 0);
    assert.ok(s.state.claims.sc_credit_balance_usd < 5);
    const row = s.gw.ledger.list({})[0];
    assert.ok(Math.abs(5 - row.actual_usd - s.state.claims.sc_credit_balance_usd) < 1e-9, "row matches the debit");
  });

  it("a debit that landed before the conflict was reported is not charged again", async () => {
    let writes = 0;
    const s = setup(async () => ok(), {
      retryDelaysMs: [10],
      patch: async (state, m) => {
        state.claims = patchView(state.claims, m);
        if (++writes === 1) throw Object.assign(new Error("conflict"), { code: "claims_patch_conflict" });
      },
    });
    await s.gw.handleChatCompletions(body(), AUTH);
    const after = s.state.claims.sc_credit_balance_usd;
    await tick(40);
    assert.equal(writes, 2);
    assert.equal(s.state.claims.sc_credit_balance_usd, after);
    assert.equal(s.gw.ledger.list({})[0].actual_usd, Math.round((5 - after) * 1e6) / 1e6);
  });

  it("later charges do not erase the proof of one still being retried", async () => {
    let failNext = true;
    const s = setup(async () => ok(), {
      retryDelaysMs: [60_000],
      patch: async (state, m) => {
        state.claims = patchView(state.claims, m);
        if (failNext) { failNext = false; throw Object.assign(new Error("conflict"), { code: "claims_patch_conflict" }); }
      },
    });
    for (let i = 0; i < 8; i++) await s.gw.handleChatCompletions(body(), AUTH);
    const before = s.state.claims.sc_credit_balance_usd;
    assert.ok(s.state.claims.sc_cp_day.t.length <= 2, "confirmed tags are dropped");
    await s.billing.drain();
    assert.equal(s.state.claims.sc_credit_balance_usd, before);
  });

  it("an account with too many unconfirmed charges gets 503 until they settle", async () => {
    let failing = true;
    const s = setup(async () => ok(), {
      retryDelaysMs: [60_000],
      patch: async (state, m) => {
        if (failing) throw Object.assign(new Error("conflict"), { code: "claims_patch_conflict" });
        state.claims = patchView(state.claims, m);
      },
    });
    for (let i = 0; i < 5; i++) assert.ok((await s.gw.handleChatCompletions(body(), AUTH)).openai);
    assert.equal((await s.gw.handleChatCompletions(body(), AUTH)).error.status, 503);
    failing = false;
    await s.billing.drain();
    assert.ok((await s.gw.handleChatCompletions(body(), AUTH)).openai);
  });

  it("shutdown waits for a retry that is already writing", async () => {
    let writes = 0;
    const s = setup(async () => ok(), {
      retryDelaysMs: [5],
      patch: async (state, m) => {
        if (++writes === 1) throw Object.assign(new Error("conflict"), { code: "claims_patch_conflict" });
        await tick(50);
        state.claims = patchView(state.claims, m);
      },
    });
    await s.gw.handleChatCompletions(body(), AUTH);
    await tick(20);
    await s.billing.drain();
    assert.ok(s.state.claims.sc_credit_balance_usd < 5);
  });

  it("a charge still being retried counts toward the day's spend", async () => {
    const s = setup(async () => ok(), {
      retryDelaysMs: [60_000],
      patch: async () => { throw Object.assign(new Error("conflict"), { code: "claims_patch_conflict" }); },
    });
    await s.gw.handleChatCompletions(body(), AUTH);
    assert.ok(sumDaySpendUsd(s.gw.ledger.list({}), { org_id: "o" }) > 0);
  });

  it("shutdown finishes waiting charges instead of dropping them", async () => {
    let writes = 0;
    const s = setup(async () => ok(), {
      retryDelaysMs: [60_000],
      patch: async (state, m) => {
        if (++writes === 1) throw Object.assign(new Error("conflict"), { code: "claims_patch_conflict" });
        state.claims = patchView(state.claims, m);
      },
    });
    await s.gw.handleChatCompletions(body(), AUTH);
    await s.billing.drain();
    assert.ok(s.state.claims.sc_credit_balance_usd < 5);
    assert.equal(s.held(), 0);
  });

  it("a hold released while the balance is read does not cause a false 402", async () => {
    let onRead = () => {};
    const billing = createCreditBilling({
      env: {}, claimsLedger: () => true,
      getClaims: async () => { await onRead(); return { sc_credit_balance_usd: 5, sc_pro: "active" }; },
    });
    const first = await billing.hold("o", 100);
    onRead = () => billing.release(first.id);
    assert.ok((await billing.hold("o", 1)).id);
  });

  it("a write that may have landed is never retried", async () => {
    let writes = 0;
    const s = setup(async () => ok(), {
      retryDelaysMs: [5],
      patch: async () => { writes++; throw Object.assign(new Error("?"), { code: "claims_patch_unverified" }); },
    });
    await s.gw.handleChatCompletions(body(), AUTH);
    await tick(30);
    assert.equal(writes, 1);
    assert.equal(s.held(), 0);
  });

  it("an unexpected throw releases the hold and closes the ledger row", async () => {
    const s = setup(async () => ok(), { compress: async () => { throw new Error("boom"); } });
    await assert.rejects(s.gw.handleChatCompletions(body({ idempotency_key: "a" }), AUTH), /boom/);
    assert.equal(s.held(), 0);
    assert.equal(s.gw.ledger.list({})[0].status, "finalized");
  });

  it("an unset daily cap is the default, not $0", () => {
    assert.equal(dailyCapUsd({ sc_cp_daily_cap_usd: null }, { SC_CP_DAILY_CAP_USD: "" }), 25);
    assert.equal(dailyCapUsd({ sc_cp_daily_cap_usd: 0 }, {}), 0);
  });
});

describe("providers", () => {
  it("reads CRLF event streams, including a CRLF split across chunks", async () => {
    const parts = ['data: {"a":1}\r\n\r', '\ndata: {"b":', '2}\r\n\r\ndata: [DONE]\r\n\r\n'];
    const res = new Response(new ReadableStream({
      async start(c) {
        for (const p of parts) { c.enqueue(new TextEncoder().encode(p)); await tick(1); }
        c.close();
      },
    }));
    const seen = [];
    let done = false;
    for await (const d of iterateSseData(res, { onDone: () => (done = true) })) seen.push(d);
    assert.deepEqual(seen, ['{"a":1}', '{"b":2}']);
    assert.equal(done, true);
  });

  it("a stream cut off before its end marker is an error, not a finished answer", async () => {
    const s = setup(async () => sse([delta({ content: "half an ans" })]));
    const { ctx, out } = await stream(s.gw, body({ stream: true }));
    assert.match(out, /upstream_stream_error/);
    assert.doesNotMatch(out, /"finish_reason":"stop"/);
    assert.equal(ctx.aborted, true);
    assert.equal(s.state.claims.sc_credit_balance_usd, 5);
  });

  it("problems with our provider account never reach the customer as their own", () => {
    assert.equal(upstreamHttpError("deepseek", 402, { error: { message: "Insufficient Balance" } }).status, 502);
    assert.equal(upstreamHttpError("google", 400, [{ error: { message: "API key not valid." } }]).status, 502);
    const limited = upstreamHttpError("openai", 429, { error: { message: "limit for organization org-abc123" } });
    assert.equal(limited.status, 429);
    assert.doesNotMatch(limited.message, /org-/);
    assert.equal(upstreamHttpError("openai", 404, { error: { message: "Project proj_abc123 has no access" } }).message, "Project [redacted] has no access");
  });

  it("a model whose provider is down is a 503, not a 422", async () => {
    const s = setup(async () => fail(500));
    for (let i = 0; i < 3; i++) await s.gw.handleChatCompletions(body(), AUTH);
    assert.equal(httpStatusFor((await s.gw.handleChatCompletions(body(), AUTH)).error), 503);
  });

  it("auto: 503 when a usable model is down, even if others are ruled out for other reasons", async () => {
    const models = [
      { id: "small", provider: "openai", max_context_tokens: 10, capabilities: ["chat"], tier: 3 },
      { id: "usable", provider: "openai", max_context_tokens: 1e6, capabilities: ["chat"], tier: 3 },
    ];
    const s = setup(async () => ok(), { catalog: models, health: { usable: "down" } });
    const ctx = await s.gw.handleChatCompletions(body({ model: "auto" }), AUTH);
    assert.equal(httpStatusFor(ctx.error), 503);
  });

  it("Anthropic: drops empty text parts and keeps images in tool results", () => {
    const { messages } = buildAnthropicBody({ normalized: { messages: [
      { role: "user", content: [{ type: "text", text: "" }, { type: "text", text: "q" }] },
      { role: "assistant", content: null, tool_calls: [{ id: "t", function: { name: "shot", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] },
    ] } }, "claude-sonnet-5-5");
    assert.deepEqual(messages[0].content, [{ type: "text", text: "q" }]);
    assert.equal(messages[2].content[0].content[0].type, "image");
  });
});

describe("shared machine", () => {
  it("bounds how much new text one request may compress, and finishes on the next turn", async () => {
    const seen = [];
    const compress = createCompressFn({ localCompress: (t) => { seen.push(t.length); return { compressed_text: "kept" }; } });
    const messages = [{ role: "user", content: "q" }, ...[300_000, 300_001, 50_000].map((n) => ({ role: "tool", content: "x".repeat(n) }))];
    const run = async () => (await compress({ normalized: { messages } })).normalized.messages.slice(1).map((m) => m.content.length);
    assert.deepEqual(await run(), [4, 300_001, 4]);
    assert.deepEqual(await run(), [4, 4, 4]);
    assert.deepEqual(seen, [300_000, 50_000, 300_001], "a block is compressed once");
  });

  it("reads a large body only when the handler asks for it", async () => {
    let sawBody;
    // Flags come from the real router, so dropping them there fails this test.
    const real = resolveRoute("/v1/chat/completions");
    const route = { ...real, handler: async (req, res) => { sawBody = req.headers.authorization ? await req.readJson() : req.body; res.statusCode = 401; res.end(); } };
    const server = createServer(() => route);
    await new Promise((r) => server.listen(0, r));
    try {
      const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
      const res = await fetch(url, { method: "POST", body: JSON.stringify({ messages: ["x"] }), headers: { "content-type": "application/json" } });
      assert.equal(res.status, 401);
      assert.equal(sawBody, undefined);
      await fetch(url, { method: "POST", body: '{"a":1}', headers: { "content-type": "application/json", authorization: "Bearer sc_live_x" } });
      assert.deepEqual(sawBody, { a: 1 });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("audit follow-up", () => {
  const conflict = () => Object.assign(new Error("conflict"), { code: "claims_patch_conflict" });

  it("a bare API key (no Bearer) counts as a key; a caller with none is cut off", async (t) => {
    let seen;
    const server = createServer(() => ({
      lazyBody: true,
      handler: async (req, res) => { seen = await req.readJson(); res.end("{}"); },
    }));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const url = `http://127.0.0.1:${server.address().port}/`;
    const post = (authorization) =>
      fetch(url, { method: "POST", headers: { authorization, "content-type": "application/json" }, body: '{"a":1}' });
    assert.notEqual((await post("sc_live_x")).headers.get("connection"), "close");
    assert.deepEqual(seen, { a: 1 });
    assert.equal((await post("nope")).headers.get("connection"), "close");
  });

  it("shutdown can wait for work a handler does after its response ended", async (t) => {
    let done = false;
    const server = createServer(() => ({
      handler: async (_req, res) => { res.end("{}"); await tick(60); done = true; },
    }));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => { server.closeAllConnections(); server.close(); });
    await fetch(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(done, false);
    await server.settled();
    assert.equal(done, true);
  });

  it("a settle that lands during a fresh balance read is not subtracted twice", async () => {
    let claims = { sc_credit_balance_usd: 5, sc_pro: "active" };
    let onRead = async () => {};
    const billing = createCreditBilling({
      env: { SC_CP_FEE_PCT: "0" },
      claimsLedger: () => true,
      getClaims: async () => { await onRead(); return claims; },
      patchRecord: async (_uid, m) => (claims = patchView(claims, m)),
    });
    const first = await billing.hold("o", 3);
    onRead = async () => { onRead = async () => {}; await billing.settle(first.id, 3); };
    const second = await billing.hold("o", 1.5);
    assert.equal(second.amount_usd, 1.5);
  });

  it("charge tags are long enough not to collide", async () => {
    const s = setup(async () => ok());
    await s.gw.handleChatCompletions(body(), AUTH);
    assert.match(s.state.claims.sc_cp_day.t[0], /^[\w-]{8}$/);
  });

  it("drain waits for a recovered charge to reach the ledger, and a ledger failure keeps it charged", async () => {
    for (const broken of [false, true]) {
      let claims = { sc_credit_balance_usd: 5, sc_pro: "active" };
      let writes = 0;
      let saved = false;
      const billing = createCreditBilling({
        env: {},
        retryDelaysMs: [60_000],
        claimsLedger: () => true,
        getClaims: async () => claims,
        patchRecord: async (_uid, m) => { if (++writes === 1) throw conflict(); claims = patchView(claims, m); },
      });
      const h = await billing.hold("o", 1);
      const on_recovered = async () => { await tick(20); if (broken) throw conflict(); saved = true; };
      await assert.rejects(billing.settle(h.id, 1, { on_recovered }));
      await billing.drain();
      assert.equal(saved, !broken);
      assert.equal(writes, 2);
      assert.ok(claims.sc_credit_balance_usd < 4);
    }
  });

  function slowPool({ rows = [], delays = [] } = {}) {
    const saved = [];
    let n = 0;
    return { saved, async query(sql, args) {
      if (/^\s*INSERT INTO sc_cp_ledger/.test(sql)) {
        await tick(delays[n++] || 0);
        saved.push(args[6]);
      }
      return { rows: /^SELECT \*/.test(sql) ? rows : [] };
    } };
  }

  it("Postgres ledger: an older write cannot land on top of a newer one", async () => {
    const pool = slowPool({ delays: [40] });
    const store = createPostgresLedgerStore({ getPool: () => pool });
    await store.hydrate();
    store.create({ id: "r" });
    await tick(5);
    store.finalize("r", { actual_usd: 1 });
    await store.flush();
    await tick(80);
    assert.deepEqual(pool.saved, ["created", "finalized"]);
  });

  it("Postgres ledger: loading history late does not undo live rows", async () => {
    const at = new Date().toISOString();
    const pool = slowPool({ rows: [{ id: "r", status: "created", created_at: at, updated_at: at }] });
    const store = createPostgresLedgerStore({ getPool: () => pool });
    store.create({ id: "r" });
    store.finalize("r", { actual_usd: 1 });
    await store.hydrate();
    assert.equal(store.get("r").actual_usd, 1);
  });

  it("a recovered charge is saved to the durable ledger", async () => {
    let flushes = 0;
    let writes = 0;
    const s = setup(async () => ok(), {
      retryDelaysMs: [60_000],
      patch: async (state, m) => { if (++writes === 1) throw conflict(); state.claims = patchView(state.claims, m); },
    });
    s.gw.ledger.flush = async () => { flushes++; };
    await s.gw.handleChatCompletions(body(), AUTH);
    const before = flushes;
    await s.billing.drain();
    assert.equal(flushes, before + 1);
  });
});
