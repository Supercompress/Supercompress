"use strict";
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { patchView } = require("../_lib/cp-billing.fixture");
const path = require("node:path");

const stub = (rel, exports) => {
  const id = require.resolve(path.join(__dirname, rel));
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
const accounts = { alice: { sc_credit_balance_usd: 12, sc_cp_day: { d: new Date().toISOString().slice(0, 10), u: 3 } }, bob: {} };
stub("../_lib/firebase-key-store", {
  authenticateKey: async (t) => {
    if (t === "sc_live_alice") return { ownerUid: "alice", keyId: "k" };
    throw Object.assign(new Error("bad"), { status: 401 });
  },
});
const auth = require("../_lib/auth");
auth.verifyUser = async (req) => {
  const t = auth.bearerToken(req.headers.authorization);
  if (t === "session-alice") return { uid: "alice" };
  if (t === "session-bob") return { uid: "bob" };
  if (t === "outage") throw Object.assign(new Error("x"), { status: 503 });
  throw Object.assign(new Error("x"), { status: 401 });
};
const billing = require("../_lib/cp-billing");
const store = billing.createCreditBilling({
  claimsLedger: () => true,
  getClaims: async (uid) => accounts[uid],
  patchRecord: async (uid, m) => (accounts[uid] = patchView(accounts[uid], m)),
});
billing.processCreditBilling = () => store;
// The catalog must not depend on what this shell has set.
for (const name of Object.keys(process.env)) if (/^SC_CP_|_API_KEY$/.test(name)) delete process.env[name];
process.env.SC_CP_GATEWAY = "1";
process.env.SC_CP_ROUTE = "1";
const handler = require("./activity");
const { getProcessActivity } = require("../../services/gateway/http");
getProcessActivity().record({ id: "r1", org_id: "alice", key_id: "k", meta: { obs: { routing: { model: "gpt-6-luna" }, provider: { input_tokens: 9 }, cost: { charged_usd: 0.5 } } } });

let ip = 0;
beforeEach(() => ip++);
async function call(fn, { method = "GET", token, url = "/v1/activity", body } = {}) {
  const out = { headers: {} };
  const res = {
    setHeader: (k, v) => (out.headers[k.toLowerCase()] = v),
    status(s) { out.status = s; return this; },
    json(b) { out.body = b; },
  };
  await fn({ method, url, body, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-forwarded-for": `10.0.0.${ip}` } }, res);
  return out;
}

test("a key and a session both read the account's own activity, budget and prices", async () => {
  for (const token of ["sc_live_alice", "session-alice"]) {
    const r = await call(handler, { token });
    assert.equal(r.status, 200);
    assert.equal(r.body.totals.requests, 1);
    assert.equal(r.body.budget.spent_today_usd, 3);
    assert.equal(r.body.budget.spendable_usd, 12);
    assert.equal(r.body.budget.daily_cap_usd, 25);
    assert.equal(r.body.budget.fee_pct, 10);
    assert.ok(r.body.models.some((m) => m.id === "gpt-6-luna" && m.input_usd_per_mtok > 0));
    const luna = r.body.models.find((m) => m.id === "gpt-6-luna");
    assert.ok(luna.cache_write_usd_per_mtok > luna.input_usd_per_mtok);
    assert.equal(luna.long_context.over_tokens, 272_000);
    assert.equal(luna.long_context.input_usd_per_mtok, 2 * luna.input_usd_per_mtok);
    assert.match(r.headers["cache-control"], /no-store/);
  }
  assert.equal((await call(handler, { token: "session-bob" })).body.totals.requests, 0);
});

test("no or bad credentials are 401; a sign-in outage is 503, not a bad session", async () => {
  assert.equal((await call(handler, {})).status, 401);
  assert.equal((await call(handler, { token: "sc_live_nope" })).status, 401);
  assert.equal((await call(handler, { token: "outage" })).status, 503);
});

test("an account can lower its cap and clear it, but not go above ours", async () => {
  const patch = (body, token = "session-alice") => call(handler.limits, { method: "PATCH", url: "/v1/limits", token, body });
  assert.equal((await patch({ daily_cap_usd: 5 })).body.budget.daily_cap_usd, 5);
  assert.equal(accounts.alice.sc_credit_balance_usd, 12, "nothing else changed");
  assert.equal((await patch({ daily_cap_usd: 100 })).body.error.code, "cap_too_high");
  assert.equal(accounts.alice.sc_cp_cap, 5);
  for (const bad of [{}, { daily_cap_usd: "9" }, { daily_cap_usd: -1 }]) assert.equal((await patch(bad)).status, 400);
  assert.equal((await patch({ daily_cap_usd: null })).body.budget.daily_cap_usd, 25);
  assert.equal((await patch({ daily_cap_usd: 1 }, "sc_live_alice")).status, 403, "an agent's key cannot change limits");
});

test("the account's cap stops spending", async () => {
  accounts.capped = { sc_comped: true, sc_credit_balance_usd: 50, sc_cp_cap: 3, sc_cp_day: { d: new Date().toISOString().slice(0, 10), u: 3 } };
  await assert.rejects(store.hold("capped", 0.01), { code: "daily_cap_reached" });
  delete accounts.capped.sc_cp_cap;
  assert.ok((await store.hold("capped", 0.01)).id);
});

test("hidden while the gateway is off", async () => {
  process.env.SC_CP_GATEWAY = "0";
  assert.equal((await call(handler, { token: "session-alice" })).status, 404);
  process.env.SC_CP_GATEWAY = "1";
});
