"use strict";

/**
 * Money and abuse tests against the real HTTP server on the gateway surface, with stub OpenAI
 * and Anthropic upstreams and an in-memory account store. Each one failed before its fix.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { patchView } = require("../../api/_lib/cp-billing.fixture");
const http = require("node:http");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");
const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));
const until = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
};
const sse = (res, ...events) => {
  if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of events) res.write(`data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`);
};
const delta = (content, extra = {}) => ({ choices: [{ index: 0, delta: { content }, ...extra }] });
const sendJson = (res, body, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const answer = (usage, content = "ok") => ({ choices: [{ message: { content }, finish_reason: "stop" }], usage });

const accounts = new Map();
const upstreamCalls = [];
let reply;
let billing;
let servers = [];
let base;
let n = 0;

/** A funded Pro account; its uid is also its API key's suffix. */
function account(balance = 100) {
  const uid = `u${++n}`;
  accounts.set(uid, { sc_pro: "active", sc_credit_balance_usd: balance });
  return { uid, spent: () => Math.round((balance - accounts.get(uid).sc_credit_balance_usd) * 1e6) / 1e6 };
}

async function chat(acct, body, { headers = {}, signal } = {}) {
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", authorization: `Bearer sc_live_${acct.uid}`, ...headers },
    body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }], ...body }),
  });
  const text = await r.text();
  return { status: r.status, text, json: text.startsWith("{") ? JSON.parse(text) : null };
}

before(async () => {
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      upstreamCalls.push(body);
      reply(body, res, req);
    });
  });
  const port = await listen(upstream);
  Object.assign(process.env, {
    SC_API_SURFACE: "gateway", SC_CP_GATEWAY: "1", SC_CP_LEDGER: "1", SC_CP_TRACE: "1", SC_CP_ROUTE: "1",
    SUPERCOMPRESS_USE_FIRESTORE: "0", SC_NEURAL_KEEP: "0", SC_CP_BILLING: "credits", SC_CP_UPSTREAM_TIMEOUT_MS: "2000",
    OPENAI_API_KEY: "sk-test", OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    ANTHROPIC_API_KEY: "sk-test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
  });
  const ks = path.join(ROOT, "api/_lib/firebase-key-store.js");
  require.cache[ks] = {
    id: ks, filename: ks, loaded: true,
    exports: {
      authenticateKey: async (t) => (accounts.has(t.slice(8)) ? { ownerUid: t.slice(8), keyId: `k_${t.slice(8)}` } : null),
    },
  };
  const cp = require(path.join(ROOT, "api/_lib/cp-billing"));
  billing = cp.createCreditBilling({
    env: { SC_CP_FEE_PCT: "10", SC_CP_DAILY_CAP_USD: "1000" },
    claimsLedger: () => true,
    getClaims: async (uid) => ({ ...accounts.get(uid) }),
    patchRecord: async (uid, mutate) => {
      accounts.set(uid, patchView(accounts.get(uid), mutate));
      return accounts.get(uid);
    },
  });
  cp.processCreditBilling = () => billing;
  const server = require(path.join(ROOT, "services/api/server")).createServer();
  // One client address for the whole file must not meet the per-address limit.
  server.prependListener("request", (req) => (req.headers["x-forwarded-for"] = `10.0.0.${n}`));
  base = `http://127.0.0.1:${await listen(server)}`;
  servers = [upstream, server];
});

after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

test("a 200 that carries an error is a failed call, not an empty answer at the worst-case price", async () => {
  for (const [model, body] of [
    ["gpt-6-astra", { error: { message: "backend overloaded", code: 502 } }],
    ["claude-opus-5-5", { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }],
  ]) {
    const a = account();
    reply = (_b, res) => sendJson(res, body);
    const r = await chat(a, { model });
    assert.equal(a.spent(), 0, model);
    assert.equal(r.status, 502, r.text);
    assert.equal(billing.outstanding(a.uid), 0);
  }
});

test("an empty answer with no usage is charged for the prompt, not for max_tokens of output", async () => {
  const a = account();
  reply = (_b, res) => {
    sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, "[DONE]");
    res.end();
  };
  assert.equal((await chat(a, { model: "gpt-6-astra", stream: true })).status, 200);
  await until(() => a.spent() > 0, 2000);
  assert.ok(a.spent() > 0, "the prompt is charged");
  assert.ok(a.spent() < 0.001, `charged $${a.spent()}`);
});

test("usage that leaves out one side is filled in from what was sent and received", async () => {
  const a = account();
  const long = "word ".repeat(4000); // about 5,000 tokens
  reply = (_b, res) => sendJson(res, answer({ prompt_tokens: 5000, completion_tokens: 0 }, long));
  await chat(a, { model: "gpt-6-astra" });
  // 5,000 in at $10/M + 5,000 out at $50/M + 10%
  assert.ok(a.spent() > 0.3, `charged $${a.spent()}`);

  const b = account();
  reply = (_b, res) => sendJson(res, answer({ completion_tokens: 10 }));
  await chat(b, { model: "gpt-6-astra", messages: [{ role: "user", content: long }] });
  assert.ok(b.spent() > 0.05, `charged $${b.spent()}`);
});

test("reasoning tokens a provider counts only in total_tokens are charged as output", async () => {
  const a = account();
  // The shape xAI and Google's OpenAI endpoint use: 100 + 10 is 110, and 890 were thoughts.
  reply = (_b, res) => sendJson(res, answer({ prompt_tokens: 100, completion_tokens: 10, total_tokens: 1000 }));
  const r = await chat(a, { model: "gpt-6-astra" });
  assert.equal(r.json.usage.completion_tokens, 900);
  assert.equal(a.spent(), 0.0506); // (100 x $10 + 900 x $50) / 1M + 10%
});

test("null counts in Anthropic's last usage event do not erase the first event's", async () => {
  const a = account();
  reply = (_b, res) => {
    sse(
      res,
      { type: "message_start", message: { usage: { input_tokens: 10_000, cache_read_input_tokens: 0, output_tokens: 1 } } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: null, cache_read_input_tokens: null, output_tokens: 5 } },
      { type: "message_stop" }
    );
    res.end();
  };
  await chat(a, { model: "claude-opus-5-5", stream: true });
  await until(() => a.spent() > 0);
  assert.equal(a.spent(), 0.04411);
});

test("a charge never exceeds the hold, and the part we absorb is logged", async (t) => {
  const a = account();
  const errors = [];
  t.mock.method(console, "error", (...x) => errors.push(x.join(" ")));
  let held;
  reply = (_b, res) => {
    held = billing.outstanding(a.uid);
    sendJson(res, answer({ prompt_tokens: 500_000, completion_tokens: 10 }));
  };
  await chat(a, { model: "gpt-6-astra", max_tokens: 10 });
  assert.ok(a.spent() <= held, `held $${held}, charged $${a.spent()}`);
  assert.ok(errors.some((l) => /capped at hold/.test(l) && /req_/.test(l)), errors.join("\n"));
});

test("holds cover text that is dense in tokens, schemas and large images", async () => {
  const cases = {
    chinese: { messages: [{ role: "user", content: "汉".repeat(100_000) }] },
    digits: { messages: [{ role: "user", content: "7 1,".repeat(25_000) }] },
    schema: { response_format: { type: "json_schema", json_schema: { name: "x", schema: { description: "word ".repeat(80_000) } } } },
    images: { messages: [{ role: "user", content: Array.from({ length: 20 }, () => ({ type: "image_url", image_url: { url: "https://example.com/a.png" } })) }] },
    // 260K tokens by our count can be 280K by theirs, where the whole prompt costs double.
    longContext: { messages: [{ role: "user", content: "word ".repeat(208_000) }] },
  };
  const tokens = { chinese: 100_000, digits: 50_000, schema: 100_000, images: 95_000, longContext: 280_000 };
  for (const [name, body] of Object.entries(cases)) {
    const a = account();
    reply = (_b, res) => sendJson(res, answer({ prompt_tokens: tokens[name], completion_tokens: 1 }));
    const r = await chat(a, { model: "gpt-6-astra", max_tokens: 1, ...body });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    const list = (tokens[name] * (tokens[name] > 272_000 ? 20 : 10)) / 1e6;
    assert.ok(a.spent() >= list, `${name}: provider cost $${list}, charged $${a.spent()}`);
  }
});

test("hanging up on a non-streaming call does not make it free", async () => {
  const a = account();
  const gone = new AbortController();
  let upstreamAborted = false;
  reply = (_b, res) => {
    res.on("close", () => (upstreamAborted ||= !res.writableEnded));
    gone.abort();
    setTimeout(() => sendJson(res, answer({ prompt_tokens: 10_000, completion_tokens: 1000 })), 150);
  };
  await assert.rejects(chat(a, { model: "gpt-6-astra" }, { signal: gone.signal }));
  assert.ok(await until(() => a.spent() > 0, 1000), "nothing charged");
  assert.equal(a.spent(), 0.165);
  assert.equal(upstreamAborted, false);
});

test("hanging up on a stream before its first byte still pays for the prompt", async () => {
  const a = account();
  const gone = new AbortController();
  reply = (_b, res) => {
    gone.abort();
    setTimeout(() => sse(res, delta("a")), 150);
  };
  const messages = [{ role: "user", content: "word ".repeat(8000) }];
  await assert.rejects(chat(a, { model: "gpt-6-astra", stream: true, messages }, { signal: gone.signal }));
  assert.ok(await until(() => a.spent() > 0.1, 1000), `charged $${a.spent()}`);
});

test("a client that left is not retried on a fallback model", async () => {
  const a = account();
  const gone = new AbortController();
  upstreamCalls.length = 0;
  reply = (_b, res) => {
    gone.abort();
    setTimeout(() => sendJson(res, { error: { message: "busy" } }, 503), 100);
  };
  await assert.rejects(chat(a, { model: "auto" }, { signal: gone.signal }));
  assert.ok(await until(() => billing.outstanding(a.uid) === 0 && upstreamCalls.length));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(upstreamCalls.length, 1);
  assert.equal(a.spent(), 0);
});

test("a stream cut off by our time limit is charged for the text it delivered", async () => {
  const a = account();
  reply = (_b, res) => sse(res, delta("word ".repeat(4000))); // then silence
  const r = await chat(a, { model: "gpt-6-astra", stream: true });
  assert.match(r.text, /upstream_timeout/);
  await until(() => a.spent() > 0, 500);
  // about 5,000 output tokens at $50/M + 10%
  assert.ok(a.spent() > 0.27 && a.spent() < 0.28, `charged $${a.spent()}`);
});

test("Idempotency-Key header: a retry replays the answer and is charged once", async () => {
  const a = account();
  reply = (_b, res) => sendJson(res, answer({ prompt_tokens: 10_000, completion_tokens: 0 }));
  const headers = { "idempotency-key": "job-1" };
  await chat(a, { model: "gpt-6-astra" }, { headers });
  const once = a.spent();
  assert.ok(once > 0);
  const again = await chat(a, { model: "gpt-6-astra" }, { headers });
  assert.equal(again.json.choices[0].message.content, "ok");
  assert.equal(a.spent(), once);
});

test("labels the ledger keeps for every call must be short", async () => {
  const a = account(0); // no credit needed to try this
  const big = "x".repeat(100_000);
  for (const body of [
    { model: big },
    { metadata: { agent_id: big } },
    { metadata: { project_id: big } },
    { metadata: { agent_id: { big } } },
    { metadata: { idempotency_key: big } },
    { idempotency_key: big },
  ]) {
    const r = await chat(a, body);
    assert.equal(r.status, 400, Object.keys(body)[0]);
    assert.ok(r.text.length < 1000);
  }
});

test("server-side tools the provider bills apart from tokens are refused", async () => {
  const a = account();
  reply = (_b, res) => sendJson(res, answer({ prompt_tokens: 10, completion_tokens: 1 }));
  const r = await chat(a, { tools: [{ type: "browser_search" }] });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.error.code, "unsupported_parameter");
  const ok = await chat(a, { tools: [{ type: "function", function: { name: "f", parameters: {} } }] });
  assert.equal(ok.status, 200, ok.text);
});

test("a body is read only for a valid key, and one that explodes when parsed is refused", async () => {
  const send = (key, body) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer sc_live_${key}` },
      body,
    });
  // Not JSON: reading it would answer 400.
  assert.equal((await send("nobody", "{not json")).status, 401);
  const a = account();
  assert.equal((await send(a.uid, "{not json")).status, 400);
  const bomb = `{"model":"x","messages":[${"[],".repeat(300_000)}[]]}`;
  assert.equal((await send(a.uid, bomb)).status, 413);
  // The same characters inside a prompt are fine.
  reply = (_b, res) => sendJson(res, answer({ prompt_tokens: 10, completion_tokens: 1 }));
  const quoted = await chat(a, { messages: [{ role: "user", content: `"\\${"[],".repeat(300_000)}` }] });
  assert.equal(quoted.status, 200, quoted.text.slice(0, 200));
});

test("a retry with the same Idempotency-Key: running, succeeded, failed, and hung up", async () => {
  const headers = { "idempotency-key": "k" };
  const usage = { prompt_tokens: 10_000, completion_tokens: 0 };
  const good = (_b, res) => sendJson(res, answer(usage));
  const count = async (a, body, opts) => {
    upstreamCalls.length = 0;
    return { ...(await chat(a, body, { headers, ...opts })), calls: upstreamCalls.length };
  };

  for (const stream of [false, true]) {
    const body = { model: "gpt-6-astra", stream };
    const streamed = (_b, res) => {
      sse(res, delta("ok"), { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }, "[DONE]");
      res.end();
    };
    const succeed = stream ? streamed : good;

    // (a) still running: 409 that says when to come back. (b) succeeded: the same answer, free.
    const a = account();
    let release;
    reply = (b, res) => (release = () => succeed(b, res));
    const first = chat(a, body, { headers });
    assert.ok(await until(() => release));
    const during = await count(a, body);
    assert.equal(during.status, 409, during.text);
    assert.equal(during.json.error.code, "idempotency_key_in_progress");
    assert.equal(during.calls, 0);
    release();
    assert.equal((await first).status, 200);
    assert.ok(await until(() => a.spent() > 0));
    const once = a.spent();
    const replay = await count(a, body);
    assert.deepEqual([replay.status, replay.calls, a.spent()], [200, 0, once]);
    assert.match(replay.text, /"content":"ok"/);

    // (c) failed at the provider, or was refused: the retry is a fresh call.
    const c = account();
    for (const status of [500, 400]) {
      reply = (_b, res) => sendJson(res, { error: { message: "no" } }, status);
      assert.ok((await count(c, body)).status >= 400);
    }
    reply = succeed;
    const fresh = await count(c, body);
    assert.deepEqual([fresh.status, fresh.calls], [200, 1]);
    const poor = account(0);
    assert.equal((await count(poor, body)).status, 402);
    accounts.get(poor.uid).sc_credit_balance_usd = 100;
    assert.equal((await count(poor, body)).status, 200);

    // (c) our own time limit: a fresh call too.
    const slow = account();
    reply = () => {};
    const late = await count(slow, body);
    assert.equal(late.status, 504, late.text);
    reply = succeed;
    assert.deepEqual([(await count(slow, body)).status, upstreamCalls.length], [200, 1]);
  }

  // (c) the client gave up on a plain call: it finishes, and the retry gets that answer.
  const gone = account();
  const quit = new AbortController();
  reply = (b, res) => {
    quit.abort();
    setTimeout(() => good(b, res), 100);
  };
  await assert.rejects(chat(gone, { model: "gpt-6-astra" }, { headers, signal: quit.signal }));
  assert.ok(await until(() => gone.spent() > 0));
  const spent = gone.spent();
  const kept = await count(gone, { model: "gpt-6-astra" });
  assert.deepEqual([kept.status, kept.calls, gone.spent()], [200, 0, spent]);

  // (c) the client gave up on a stream: that stops it, so the retry is a fresh call.
  const cut = account();
  const quit2 = new AbortController();
  reply = (_b, res) => {
    sse(res, delta("ok"));
    setTimeout(() => quit2.abort(), 50);
  };
  await assert.rejects(chat(cut, { stream: true }, { headers, signal: quit2.signal }));
  assert.ok(await until(() => billing.outstanding(cut.uid) === 0));
  reply = (_b, res) => {
    sse(res, delta("again"), { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }, "[DONE]");
    res.end();
  };
  const again = await count(cut, { stream: true });
  assert.deepEqual([again.status, again.calls], [200, 1]);
  assert.match(again.text, /again/);
});

test("409 for a running key says how long to wait", async () => {
  const a = account();
  const headers = { "idempotency-key": "w" };
  let release;
  reply = (_b, res) => (release = () => sendJson(res, answer({ prompt_tokens: 1, completion_tokens: 1 })));
  const first = chat(a, {}, { headers });
  assert.ok(await until(() => release));
  const r = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer sc_live_${a.uid}`, ...headers },
    body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(r.status, 409);
  assert.equal(r.headers.get("retry-after"), "5");
  release();
  await first;
});
