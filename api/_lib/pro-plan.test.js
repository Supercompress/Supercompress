"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const pro = require("./pro-plan");
const { freeAllowance, FREE_TOKENS_PER_MONTH } = require("./stripe");
const { planUsageBurn } = require("./billing-ledger");

const NOW = Date.parse("2026-11-30T12:00:00Z");
const unix = (ms) => Math.floor(ms / 1000);
const future = unix(Date.now()) + 5 * 86400;

describe("sale window", () => {
  it("runs from midnight PT Nov 29 to midnight PT Dec 6", () => {
    assert.equal(pro.saleState(Date.parse("2026-11-29T07:59:59Z"), {}).active, false);
    assert.equal(pro.saleState(Date.parse("2026-11-29T07:59:59Z"), {}).upcoming, true);
    assert.equal(pro.saleState(Date.parse("2026-11-29T08:00:00Z"), {}).active, true);
    assert.equal(pro.saleState(Date.parse("2026-12-06T07:59:59Z"), {}).active, true);
    assert.equal(pro.saleState(Date.parse("2026-12-06T08:00:00Z"), {}).active, false);
  });

  it("is 60% off: $4/month for 3 months", () => {
    const s = pro.saleState(NOW, {});
    assert.equal(s.percent_off, 60);
    assert.equal(s.months, 3);
    assert.equal(s.price_usd, 4);
  });

  it("SC_PRO_SALE=0 ends it immediately", () => {
    assert.equal(pro.saleState(NOW, { SC_PRO_SALE: "0" }).active, false);
  });
});

describe("paywall cohort", () => {
  const owner = (created, claims = {}) => ({ uid: "u", metadata: { creationTime: created }, customClaims: claims });

  it("flags accounts created after the paywall start, never older ones", () => {
    assert.equal(pro.isPaywallCohortUser(owner("Sun, 29 Nov 2026 08:00:01 GMT"), {}), true);
    assert.equal(pro.isPaywallCohortUser(owner("Sat, 28 Nov 2026 20:00:00 GMT"), {}), false);
  });

  it("never flags comped accounts or when SC_PAYWALL=0", () => {
    assert.equal(pro.isPaywallCohortUser(owner("Mon, 30 Nov 2026 00:00:00 GMT", { sc_comped: true }), {}), false);
    assert.equal(pro.isPaywallCohortUser(owner("Mon, 30 Nov 2026 00:00:00 GMT"), { SC_PAYWALL: "0" }), false);
  });

  it("applyPaywallCohort stamps the claim in memory", () => {
    const o = owner("Mon, 30 Nov 2026 00:00:00 GMT");
    pro.applyPaywallCohort(o, { persist: false, source: {} });
    assert.equal(o.customClaims.sc_paywall, 1);
    const old = owner("Mon, 02 Nov 2026 00:00:00 GMT");
    pro.applyPaywallCohort(old, { persist: false, source: {} });
    assert.equal(old.customClaims.sc_paywall, undefined);
  });

  it("applyPaywallCohort handles real UserRecords, whose claims are read-only", () => {
    const { UserRecord } = require("firebase-admin/auth");
    const record = new UserRecord({
      localId: "u1",
      email: "new@example.com",
      createdAt: String(Date.parse("Mon, 30 Nov 2026 00:00:00 GMT")),
      customAttributes: JSON.stringify({ sc_key_ids: ["sck_1"] }),
    });
    const stamped = pro.applyPaywallCohort(record, { persist: false, source: {} });
    assert.equal(stamped.customClaims.sc_paywall, 1);
    assert.deepEqual(stamped.customClaims.sc_key_ids, ["sck_1"]);
    assert.equal(stamped.uid, "u1");
    assert.equal(stamped.email, "new@example.com");
  });
});

describe("allowance", () => {
  it("grandfathered free accounts keep 1M", () => {
    assert.equal(freeAllowance({}), FREE_TOKENS_PER_MONTH);
    assert.equal(freeAllowance({ sc_plan: "free" }), 1_000_000);
  });

  it("post-paywall accounts without Pro get nothing", () => {
    assert.equal(freeAllowance({ sc_paywall: 1 }), 0);
  });

  it("trial gets 25M, paid Pro gets 100M", () => {
    assert.equal(freeAllowance({ sc_paywall: 1, sc_pro: "trialing", sc_pro_end: future }), 25_000_000);
    assert.equal(freeAllowance({ sc_pro: "active", sc_pro_end: future }), 100_000_000);
  });

  it("canceled or long-expired Pro falls back to the account's normal allowance", () => {
    assert.equal(freeAllowance({ sc_paywall: 1, sc_pro: "canceled" }), 0);
    assert.equal(freeAllowance({ sc_pro: "canceled" }), 1_000_000);
    assert.equal(freeAllowance({ sc_pro: "active", sc_pro_end: unix(Date.now()) - 10 * 86400 }), 1_000_000);
  });
});

describe("usage burn", () => {
  const ledger = { tokens_in: 0, tokens_out: 0, tokens_saved: 0, requests: 0, credit_balance_micros: 0 };

  it("post-paywall account without Pro is paywalled with reason trial_required", () => {
    assert.throws(
      () => planUsageBurn(ledger, { tokensIn: 10, tokensOut: 5, tokensSaved: 5, claims: { sc_paywall: 1 } }),
      (e) => e.status === 402 && e.code === "free_quota_exhausted" && e.payload.reason === "trial_required"
    );
  });

  it("trialing account compresses", () => {
    const out = planUsageBurn(ledger, {
      tokensIn: 1000,
      tokensOut: 100,
      tokensSaved: 900,
      claims: { sc_paywall: 1, sc_pro: "trialing", sc_pro_end: future },
    });
    assert.equal(out.ledger.tokens_in, 1000);
  });

  it("Pro over its included tokens without credits gets pro_included_used", () => {
    assert.throws(
      () =>
        planUsageBurn(
          { ...ledger, tokens_in: 100_000_000 },
          { tokensIn: 10, tokensOut: 1, tokensSaved: 9, claims: { sc_pro: "active", sc_pro_end: future } }
        ),
      (e) => e.payload.reason === "pro_included_used"
    );
  });

  it("grandfathered free account behaves as before", () => {
    const out = planUsageBurn(ledger, { tokensIn: 500, tokensOut: 50, tokensSaved: 450, claims: {} });
    assert.equal(out.ledger.tokens_in, 500);
  });
});

describe("subscription → claims", () => {
  it("maps a trialing subscription and marks the trial used", () => {
    const p = pro.proClaimsFromSubscription({ id: "sub_1", status: "trialing", trial_start: 1, trial_end: 2000, current_period_end: 2000 });
    assert.deepEqual(p, { sc_pro: "trialing", sc_pro_end: 2000, sc_pro_sub: "sub_1", sc_pro_cancel: 0, sc_trial_used: 1 });
  });

  it("maps canceled/incomplete to canceled and clears the sub id", () => {
    const p = pro.proClaimsFromSubscription({ id: "sub_1", status: "incomplete_expired", current_period_end: 5 });
    assert.equal(p.sc_pro, "canceled");
    assert.equal(p.sc_pro_sub, null);
  });

  it("recognises Pro subscriptions by metadata or price", () => {
    assert.equal(pro.isProSubscription({ metadata: { plan_id: "sc_pro" } }), true);
    assert.equal(pro.isProSubscription({ items: { data: [{ price: { lookup_key: pro.PRO.lookup_key } }] } }), true);
    assert.equal(pro.isProSubscription({ metadata: {}, items: { data: [{ price: { id: "price_payg" } }] } }), false);
  });

  it("one trial per account", () => {
    assert.equal(pro.trialEligible({}), true);
    assert.equal(pro.trialEligible({ sc_trial_used: 1 }), false);
  });
});

it("New Year sale: 50% off for 3 months, Jan 6 to end of Jan 12 PT", () => {
  const before = pro.saleState(Date.parse("2027-01-05T12:00:00Z"), {});
  assert.equal(before.active, false);
  assert.equal(before.upcoming, true);
  assert.equal(before.id, "ny50");
  const during = pro.saleState(Date.parse("2027-01-09T12:00:00Z"), {});
  assert.equal(during.active, true);
  assert.equal(during.percent_off, 50);
  assert.equal(during.months, 3);
  assert.equal(during.price_usd, 5);
  assert.equal(during.coupon_id, "SC_NY50_3MO");
  assert.equal(during.title, "New Year");
  const after = pro.saleState(Date.parse("2027-01-13T08:00:00Z"), {});
  assert.equal(after.active, false);
  assert.equal(after.upcoming, false);
});

it("Black Friday window still resolves to the Black Friday sale", () => {
  const s = pro.saleState(Date.parse("2026-12-01T12:00:00Z"), {});
  assert.equal(s.active, true);
  assert.equal(s.id, "bf1b");
  assert.equal(s.percent_off, 60);
});
