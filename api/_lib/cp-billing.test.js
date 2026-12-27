"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { patchView } = require("./cp-billing.fixture");
const { createCreditBilling } = require("./cp-billing");

// Existing gateway tests run as a live Pro account with the fee off (SC_CP_FEE_PCT=0);
// the paywall, fee and bonus rules have their own tests below.
function fakeAccount(claims, { pro = true, env = { SC_CP_FEE_PCT: "0" } } = {}) {
  const proClaims = pro ? { sc_pro: "active", sc_pro_end: Math.floor(Date.now() / 1000) + 86400 * 20 } : {};
  const state = { claims: { ...proClaims, ...claims } };
  return {
    state,
    deps: {
      env,
      claimsLedger: () => true,
      getClaims: async () => ({ ...state.claims }),
      patchRecord: async (_uid, mutator) => {
        state.claims = patchView(state.claims, mutator);
        return state.claims;
      },
    },
  };
}

describe("gateway Pro paywall", () => {
  it("rejects non-Pro accounts even with credits", async () => {
    const { deps } = fakeAccount({ sc_credit_balance_usd: 10 }, { pro: false });
    const b = createCreditBilling(deps);
    await assert.rejects(b.hold("u1", 0.01), (e) => e.code === "pro_required" && e.status === 402);
  });

  it("accepts a trialing account with credits", async () => {
    const { deps } = fakeAccount(
      { sc_credit_balance_usd: 10, sc_pro: "trialing", sc_pro_end: Math.floor(Date.now() / 1000) + 3600 },
      { pro: false }
    );
    const h = await createCreditBilling(deps).hold("u1", 0.01);
    assert.ok(h.id);
  });

  it("rejects an expired trial", async () => {
    const { deps } = fakeAccount(
      { sc_credit_balance_usd: 10, sc_pro: "trialing", sc_pro_end: Math.floor(Date.now() / 1000) - 3 * 86400 },
      { pro: false }
    );
    await assert.rejects(createCreditBilling(deps).hold("u1", 0.01), (e) => e.code === "pro_required");
  });

  it("comped accounts and SC_CP_REQUIRE_PRO=0 skip the paywall", async () => {
    const comped = fakeAccount({ sc_credit_balance_usd: 10, sc_comped: true }, { pro: false });
    assert.ok((await createCreditBilling(comped.deps).hold("u1", 0.01)).id);
    const off = fakeAccount({ sc_credit_balance_usd: 10 }, { pro: false });
    off.deps.env = { SC_CP_REQUIRE_PRO: "0" };
    assert.ok((await createCreditBilling(off.deps).hold("u1", 0.01)).id);
  });
});

describe("gateway credit billing", () => {
  it("rejects accounts with no prepaid credit (free keys cannot spend on models)", async () => {
    const { deps } = fakeAccount({ sc_plan: "free" });
    const b = createCreditBilling(deps);
    await assert.rejects(b.hold("u1", 0.01), (e) => e.code === "credits_required" && e.status === 402);
  });

  it("holds, settles the actual cost, and tracks today's spend", async () => {
    const acct = fakeAccount({ sc_credit_balance_usd: 10 });
    const b = createCreditBilling(acct.deps);
    const h = await b.hold("u1", 0.5);
    assert.equal(h.amount_usd, 0.5);
    const r = await b.settle(h.id, 0.2);
    assert.equal(r.charged_usd, 0.2);
    assert.equal(acct.state.claims.sc_credit_balance_usd, 9.8);
    assert.equal(acct.state.claims.sc_cp_day.u, 0.2);
    // settling twice never double-charges
    assert.equal((await b.settle(h.id, 0.2)).charged_usd, 0);
  });

  it("concurrent holds cannot spend the same dollars twice", async () => {
    const acct = fakeAccount({ sc_credit_balance_usd: 1 });
    const b = createCreditBilling(acct.deps);
    const a = await b.hold("u1", 0.8);
    const c = await b.hold("u1", 0.8);
    assert.equal(a.amount_usd, 0.8);
    assert.equal(c.amount_usd, 0.2);
    await assert.rejects(b.hold("u1", 0.1), (e) => e.code === "credits_required");
    await b.release(a.id);
    assert.equal((await b.hold("u1", 0.1)).amount_usd, 0.1);
  });

  it("never drives the balance negative", async () => {
    const acct = fakeAccount({ sc_credit_balance_usd: 0.05 });
    const b = createCreditBilling(acct.deps);
    const h = await b.hold("u1", 0.05);
    const r = await b.settle(h.id, 3);
    assert.equal(r.charged_usd, 0.05);
    assert.equal(acct.state.claims.sc_credit_balance_usd, 0);
  });

  it("enforces the daily cap per account", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const acct = fakeAccount({
      sc_credit_balance_usd: 100,
      sc_cp_daily_cap_usd: 5,
      sc_cp_day: { d: today, u: 5 },
    });
    const b = createCreditBilling(acct.deps);
    await assert.rejects(b.hold("u1", 0.1), (e) => e.code === "daily_cap_reached" && e.status === 402);
  });

  it("refuses to run when the Firestore ledger is the source of truth", async () => {
    const acct = fakeAccount({ sc_credit_balance_usd: 10 });
    const b = createCreditBilling({ ...acct.deps, claimsLedger: () => false });
    await assert.rejects(b.hold("u1", 0.1), (e) => e.code === "billing_unavailable" && e.status === 503);
  });

  it("an unsettled hold stops reserving balance after its TTL, but a late settle still charges", async () => {
    const acct = fakeAccount({ sc_credit_balance_usd: 1 });
    let t = 1_000_000;
    const b = createCreditBilling({ ...acct.deps, env: { SC_CP_FEE_PCT: "0", SC_CP_HOLD_TTL_MS: "1000" }, now: () => t });
    const stuck = await b.hold("u1", 1);
    await assert.rejects(b.hold("u1", 0.1), (e) => e.code === "credits_required");
    t += 1001;
    assert.equal(b.outstanding("u1"), 0);
    assert.equal((await b.hold("u1", 0.1)).amount_usd, 0.1);
    assert.equal((await b.settle(stuck.id, 0.3)).charged_usd, 0.3);
    t += 5000;
    await b.hold("u1", 0.1); // sweeps holds older than 4x TTL
    assert.equal(b._holds.size, 1);
  });
});

describe("gateway fee", () => {
  it("defaults to 10%: list $1.00 holds and charges $1.10, routing sees $1.00", async () => {
    const acct = fakeAccount({ sc_credit_balance_usd: 10 }, { env: {} });
    const b = createCreditBilling(acct.deps);
    const h = await b.hold("u1", 1);
    assert.equal(h.amount_usd, 1);
    assert.equal(h.charged_max_usd, 1.1);
    assert.equal(b.outstanding("u1"), 1.1);
    const s = await b.settle(h.id, 0.5);
    assert.equal(s.charged_usd, 0.55);
    assert.equal(acct.state.claims.sc_credit_balance_usd, 9.45);
    assert.equal(acct.state.claims.sc_cp_day.u, 0.55);
  });

  it("a short balance caps the hold in list terms", async () => {
    const acct = fakeAccount({ sc_credit_balance_usd: 1.1 }, { env: {} });
    const h = await createCreditBilling(acct.deps).hold("u1", 5);
    assert.equal(h.charged_max_usd, 1.1);
    assert.equal(h.amount_usd, 1);
  });

  it("SC_CP_FEE_PCT overrides the rate; bad values fall back to the default", () => {
    const { gatewayFeeRate } = require("./cp-billing");
    assert.equal(gatewayFeeRate({ SC_CP_FEE_PCT: "0" }), 0);
    assert.equal(gatewayFeeRate({ SC_CP_FEE_PCT: "15" }), 0.15);
    assert.equal(gatewayFeeRate({ SC_CP_FEE_PCT: "-3" }), 0.1);
    assert.equal(gatewayFeeRate({ SC_CP_FEE_PCT: "abc" }), 0.1);
    assert.equal(gatewayFeeRate({}), 0.1);
  });
});

describe("new-customer bonus is compression-only", () => {
  it("gateway can spend only the balance above the bonus", async () => {
    const acct = fakeAccount({ sc_credit_balance_usd: 150, sc_first_pay_bonus_usd: 50 });
    const b = createCreditBilling(acct.deps);
    const h = await b.hold("u1", 1000);
    assert.equal(h.amount_usd, 25); // daily cap binds first
    const { gatewaySpendableUsd } = require("./cp-billing");
    assert.equal(gatewaySpendableUsd({ sc_credit_balance_usd: 150, sc_first_pay_bonus_usd: 50 }), 100);
    assert.equal(gatewaySpendableUsd({ sc_credit_balance_usd: 30, sc_first_pay_bonus_usd: 50 }), 0);
    assert.equal(gatewaySpendableUsd({ sc_credit_balance_usd: 30 }), 30);
  });

  it("a bonus-only balance gets 402 credits_required naming the bonus", async () => {
    const acct = fakeAccount({ sc_credit_balance_usd: 40, sc_first_pay_bonus_usd: 50 });
    await assert.rejects(
      createCreditBilling(acct.deps).hold("u1", 0.01),
      (e) => e.code === "credits_required" && e.status === 402 && /bonus/.test(e.message)
    );
  });
});

describe("savings-capped fee (SC_CP_FEE_MODE=savings_cap)", () => {
  const env = { SC_CP_FEE_MODE: "savings_cap" };
  it("charges the full 10% when compression saved more than that", async () => {
    const acct = fakeAccount({ sc_credit_balance_usd: 10 }, { env });
    const b = createCreditBilling(acct.deps);
    const h = await b.hold("u1", 1);
    assert.equal((await b.settle(h.id, 1, { saved_list_usd: 0.4 })).charged_usd, 1.1);
  });

  it("caps the fee at the savings, so the call never costs more than going direct", async () => {
    const acct = fakeAccount({ sc_credit_balance_usd: 10 }, { env });
    const b = createCreditBilling(acct.deps);
    const h = await b.hold("u1", 1);
    assert.equal((await b.settle(h.id, 1, { saved_list_usd: 0.03 })).charged_usd, 1.03);
  });

  it("charges list price only when nothing was compressed", async () => {
    const acct = fakeAccount({ sc_credit_balance_usd: 10 }, { env });
    const b = createCreditBilling(acct.deps);
    const h = await b.hold("u1", 1);
    assert.equal((await b.settle(h.id, 1)).charged_usd, 1);
  });

  it("flat is the default and ignores savings", async () => {
    const { gatewayFeeMode } = require("./cp-billing");
    assert.equal(gatewayFeeMode({}), "flat");
    assert.equal(gatewayFeeMode({ SC_CP_FEE_MODE: "bogus" }), "flat");
    assert.equal(gatewayFeeMode({ SC_CP_FEE_MODE: "SAVINGS_CAP" }), "savings_cap");
    const acct = fakeAccount({ sc_credit_balance_usd: 10 }, { env: {} });
    const b = createCreditBilling(acct.deps);
    const h = await b.hold("u1", 1);
    assert.equal((await b.settle(h.id, 1, { saved_list_usd: 0 })).charged_usd, 1.1);
  });
});

it("a charge is never more than its hold, and a shortfall is logged", async (t) => {
  const errors = [];
  t.mock.method(console, "error", (...x) => errors.push(x.join(" ")));
  const acct = fakeAccount({ sc_credit_balance_usd: 10 }, { env: {} });
  const b = createCreditBilling(acct.deps);
  const h = await b.hold("u1", 1);
  assert.equal((await b.settle(h.id, 5, { request_id: "req_a" })).charged_usd, h.charged_max_usd);
  assert.match(errors.at(-1), /charge capped at hold req_a usd=5.5 held=1.1/);

  const h2 = await b.hold("u1", 1);
  acct.state.claims.sc_credit_balance_usd = 0.4; // compression spent the rest meanwhile
  assert.equal((await b.settle(h2.id, 1, { request_id: "req_b" })).charged_usd, 0.4);
  assert.match(errors.at(-1), /charge short req_b usd=1.1 charged=0.4/);
});

it("a charge that fails on a network or server error is retried, not dropped", async () => {
  for (const code of ["app/network-error", "auth/internal-error", undefined]) {
    const acct = fakeAccount({ sc_credit_balance_usd: 10 });
    const write = acct.deps.patchRecord;
    let fails = 1;
    acct.deps.patchRecord = async (...a) => {
      if (fails-- > 0) throw Object.assign(new Error("socket hang up"), { code });
      return write(...a);
    };
    const b = createCreditBilling({ ...acct.deps, retryDelaysMs: [60_000] });
    const h = await b.hold("u1", 1);
    await assert.rejects(b.settle(h.id, 1));
    assert.equal(b.outstanding("u1"), 1, "the hold stays until the charge lands");
    await b.drain();
    assert.equal(acct.state.claims.sc_credit_balance_usd, 9, String(code));
  }
});

it("a charge for a deleted account is given up", async (t) => {
  t.mock.method(console, "error", () => {});
  const acct = fakeAccount({ sc_credit_balance_usd: 10 });
  acct.deps.patchRecord = async () => { throw Object.assign(new Error("gone"), { code: "auth/user-not-found" }); };
  const b = createCreditBilling(acct.deps);
  const h = await b.hold("u1", 1);
  await assert.rejects(b.settle(h.id, 1));
  assert.equal(b.outstanding("u1"), 0);
});

it("a charge another process wrote over is logged at the account's next charge", async (t) => {
  const errors = [];
  t.mock.method(console, "error", (...x) => errors.push(x.join(" ")));
  const acct = fakeAccount({ sc_credit_balance_usd: 10 });
  const b = createCreditBilling(acct.deps);
  const spend = async (request_id) => b.settle((await b.hold("u1", 1)).id, 1, { request_id });
  await spend("req_1");
  await spend("req_2");
  const stale = { ...acct.state.claims };
  await spend("req_3");
  acct.state.claims = { ...stale, sc_usage: { requests: 1 } }; // the API app read before, wrote after
  assert.deepEqual(errors, []);
  await spend("req_4");
  await spend("req_5");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /charge overwritten req_3 usd=1/);
});
