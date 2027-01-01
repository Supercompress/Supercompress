"use strict";

/**
 * SuperCompress Pro: monthly subscription with a 7-day free trial, plus the
 * Black Friday / 1B-tokens sale (60% off the first 3 months).
 *
 * Pro state lives in its own claims so it never changes sc_plan, wallets or legacy meters:
 *   sc_pro      "trialing" | "active" | "past_due" | "canceled"
 *   sc_pro_end  unix seconds: end of the current trial or paid period
 *   sc_pro_sub  Stripe subscription id
 *   sc_pro_cancel  1 when auto-renew is off (cancel at period end)
 *   sc_trial_used  1 once a trial has started (one trial per account)
 *   sc_paywall  1 for accounts created after the paywall started (no free allowance)
 *
 * Kill switches (env):
 *   SC_PAYWALL=0     new accounts keep the 1M/month free allowance
 *   SC_PRO_SALE=0    end the sale immediately (Stripe coupon redeem_by also enforces the end)
 *   SC_CP_REQUIRE_PRO=0  gateway accepts credits without Pro
 */

const DAY_SECONDS = 86400;

const PRO = Object.freeze({
  id: "sc_pro",
  name: "Pro",
  price_usd: 10,
  price_cents: 1000,
  included_tokens: 100_000_000,
  trial_days: 7,
  trial_tokens: 25_000_000,
  lookup_key: "sc_pro_monthly_v1",
  product_name: "SuperCompress Pro",
});

// Midnight PT (PST, UTC-8) Sun Nov 29 2026 → midnight PT Sun Dec 6 2026 (end of Sat Dec 5).
const SALE_DEFAULTS = Object.freeze({
  id: "bf1b",
  coupon_id: "SC_BF1B_60_3MO",
  percent_off: 60,
  months: 3,
  starts_at: "2026-11-29T08:00:00Z",
  ends_at: "2026-12-06T08:00:00Z",
  name: "Black Friday · 1B tokens: 60% off Pro for 3 months",
  title: "Black Friday",
});

// Midnight PT Wed Jan 6 2027 → midnight PT Wed Jan 13 2027 (end of Tue Jan 12).
const NEW_YEAR_SALE = Object.freeze({
  id: "ny50",
  coupon_id: "SC_NY50_3MO",
  percent_off: 50,
  months: 3,
  starts_at: "2027-01-06T08:00:00Z",
  ends_at: "2027-01-13T08:00:00Z",
  name: "New Year: 50% off Pro for 3 months",
  title: "New Year",
});

// Oldest first. The live sale is the one whose window holds now, else the next upcoming,
// else the most recent. SC_PRO_SALE_START/END override the chosen sale's window.
const SALES = Object.freeze([SALE_DEFAULTS, NEW_YEAR_SALE]);

function pickSale(t) {
  const live = SALES.find((s) => t >= Date.parse(s.starts_at) && t < Date.parse(s.ends_at));
  if (live) return live;
  const next = SALES.find((s) => t < Date.parse(s.starts_at));
  return next || SALES[SALES.length - 1];
}

function env(name, fallback, source = process.env) {
  const v = source[name];
  return v != null && String(v).trim() ? String(v).trim() : fallback;
}

function nowMs(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === "number") return now;
  return Date.now();
}

function saleConfig(source = process.env, now) {
  const base = pickSale(nowMs(now));
  return {
    ...base,
    starts_at: env("SC_PRO_SALE_START", base.starts_at, source),
    ends_at: env("SC_PRO_SALE_END", base.ends_at, source),
    enabled: env("SC_PRO_SALE", "1", source) !== "0",
  };
}

/** The sale as the site and Checkout should see it right now. */
function saleState(now, source = process.env) {
  const t = nowMs(now);
  const cfg = saleConfig(source, t);
  const start = Date.parse(cfg.starts_at);
  const end = Date.parse(cfg.ends_at);
  const active = cfg.enabled && Number.isFinite(start) && Number.isFinite(end) && t >= start && t < end;
  const salePrice = Math.round(PRO.price_usd * (100 - cfg.percent_off)) / 100;
  return {
    id: cfg.id,
    active,
    upcoming: cfg.enabled && Number.isFinite(start) && t < start,
    percent_off: cfg.percent_off,
    months: cfg.months,
    price_usd: salePrice,
    regular_price_usd: PRO.price_usd,
    starts_at: cfg.starts_at,
    ends_at: cfg.ends_at,
    coupon_id: cfg.coupon_id,
    title: cfg.title,
    label: `${cfg.percent_off}% off Pro for ${cfg.months} months`,
  };
}

function paywallStartMs(source = process.env) {
  return Date.parse(env("SC_PAYWALL_START", SALE_DEFAULTS.starts_at, source));
}

function paywallEnabled(source = process.env) {
  return env("SC_PAYWALL", "1", source) !== "0";
}

/** True when this Firebase user record belongs to the post-paywall signup cohort. */
function isPaywallCohortUser(owner, source = process.env) {
  if (!owner || !paywallEnabled(source)) return false;
  const claims = owner.customClaims || {};
  if (claims.sc_comped) return false;
  if (claims.sc_paywall === 1 || claims.sc_paywall === true) return true;
  const created = Date.parse(owner.metadata?.creationTime || "");
  const start = paywallStartMs(source);
  return Number.isFinite(created) && Number.isFinite(start) && created >= start;
}

/**
 * firebase-admin defines customClaims as read-only once an account has any claims,
 * so assigning to it throws. Return a copy of the record with the new claims then.
 */
function withClaims(owner, customClaims) {
  const own = Object.getOwnPropertyDescriptors(owner);
  if (!own.customClaims || own.customClaims.writable) {
    owner.customClaims = customClaims;
    return owner;
  }
  own.customClaims = { value: customClaims, writable: true, enumerable: true, configurable: true };
  return Object.create(Object.getPrototypeOf(owner), own);
}

/**
 * Mark a post-paywall account in memory (and persist the claim best-effort) so every
 * claims-only allowance check sees it. Existing accounts are never touched.
 * Always use the returned owner: it may be a copy.
 */
function applyPaywallCohort(owner, { persist = true, source = process.env } = {}) {
  // The gateway must not write account claims (billing-ledger.js); the API app stamps them.
  if (process.env.SC_API_SURFACE === "gateway") persist = false;
  if (!owner || !isPaywallCohortUser(owner, source)) return owner;
  const claims = owner.customClaims || {};
  if (claims.sc_paywall === 1) return owner;
  owner = withClaims(owner, { ...claims, sc_paywall: 1 });
  if (persist && owner.uid) {
    try {
      const { patchUserClaims } = require("./billing-ledger");
      Promise.resolve(
        patchUserClaims(owner.uid, (live) => (live.sc_paywall === 1 ? live : { ...live, sc_paywall: 1 }))
      ).catch((err) => console.warn("paywall cohort stamp skipped:", err.message || err));
    } catch (err) {
      console.warn("paywall cohort stamp skipped:", err.message || err);
    }
  }
  return owner;
}

const PRO_LIVE_STATUSES = new Set(["trialing", "active", "past_due"]);
// A renewal webhook can land after the period boundary; past_due gets Stripe's retry window.
const GRACE_SECONDS = { trialing: DAY_SECONDS, active: 2 * DAY_SECONDS, past_due: 3 * DAY_SECONDS };

/** "trialing" | "active" | "past_due" when Pro is in force, else null. */
function proStatus(claims = {}, now) {
  const status = claims.sc_pro;
  if (!PRO_LIVE_STATUSES.has(status)) return null;
  const end = Number(claims.sc_pro_end || 0);
  if (!end) return status;
  const t = Math.floor(nowMs(now) / 1000);
  return t < end + (GRACE_SECONDS[status] || 0) ? status : null;
}

function isProActive(claims = {}, now) {
  return proStatus(claims, now) !== null;
}

/** Monthly tokens included with Pro (trial gets the smaller trial allowance). */
function proIncludedTokens(claims = {}, now) {
  const status = proStatus(claims, now);
  if (!status) return null;
  return status === "trialing" ? PRO.trial_tokens : PRO.included_tokens;
}

/** Post-paywall account with no Pro, no prepaid wallet and no comp → must start a trial. */
function requiresProTrial(claims = {}, now, source = process.env) {
  if (!paywallEnabled(source)) return false;
  if (claims.sc_comped) return false;
  if (!(claims.sc_paywall === 1 || claims.sc_paywall === true)) return false;
  if (isProActive(claims, now)) return false;
  return true;
}

function trialEligible(claims = {}) {
  return !(claims.sc_trial_used === 1 || claims.sc_trial_used === true || claims.sc_pro_sub);
}

function isProSubscription(sub) {
  if (!sub) return false;
  if (sub.metadata?.plan_id === PRO.id) return true;
  const price = sub.items?.data?.[0]?.price;
  return Boolean(price && (price.lookup_key === PRO.lookup_key || price.metadata?.plan_id === PRO.id));
}

/** Claims patch for a Pro subscription event. Never touches sc_plan / wallet claims. */
function proClaimsFromSubscription(sub) {
  const status = String(sub?.status || "");
  const mapped =
    status === "trialing" || status === "active" || status === "past_due"
      ? status
      : "canceled";
  const end = Number(sub?.trial_end && status === "trialing" ? sub.trial_end : 0)
    || Number(sub?.current_period_end || sub?.items?.data?.[0]?.current_period_end || 0)
    || null;
  const patch = {
    sc_pro: mapped,
    sc_pro_end: end,
    sc_pro_sub: mapped === "canceled" ? null : sub?.id || null,
    sc_pro_cancel: sub?.cancel_at_period_end ? 1 : 0,
  };
  if (sub?.trial_start || status === "trialing") patch.sc_trial_used = 1;
  return patch;
}

let cachedPriceId = null;

/** Pro monthly price id: env override, else find-or-create by lookup_key. */
async function ensureProPrice(stripe, source = process.env) {
  const fromEnv = env("STRIPE_PRICE_SC_PRO", "", source);
  if (fromEnv) return fromEnv;
  if (cachedPriceId) return cachedPriceId;
  const found = await stripe.prices.list({ lookup_keys: [PRO.lookup_key], active: true, limit: 1 });
  if (found.data[0]) {
    cachedPriceId = found.data[0].id;
    return cachedPriceId;
  }
  const product = await stripe.products.create({
    name: PRO.product_name,
    description: "Hosted context compression for coding agents. 100M tokens a month included.",
    metadata: { plan_id: PRO.id },
  });
  const price = await stripe.prices.create({
    product: product.id,
    currency: "usd",
    unit_amount: PRO.price_cents,
    recurring: { interval: "month" },
    lookup_key: PRO.lookup_key,
    transfer_lookup_key: true,
    metadata: { plan_id: PRO.id },
  });
  cachedPriceId = price.id;
  return cachedPriceId;
}

/** Sale coupon (60% off, 3 months). Stripe's redeem_by stops redemptions at the sale end. */
async function ensureSaleCoupon(stripe, sale) {
  try {
    const existing = await stripe.coupons.retrieve(sale.coupon_id);
    if (existing && existing.valid) return existing.id;
    return null;
  } catch (err) {
    if (err?.statusCode !== 404 && err?.code !== "resource_missing") throw err;
  }
  const coupon = await stripe.coupons.create({
    id: sale.coupon_id,
    name: `${sale.title || "Sale"} · ${sale.percent_off}% off Pro`,
    percent_off: sale.percent_off,
    duration: "repeating",
    duration_in_months: sale.months,
    redeem_by: Math.floor(Date.parse(sale.ends_at) / 1000),
    metadata: { sale_id: sale.id, plan_id: PRO.id },
  });
  return coupon.id;
}

/** Public offer block for GET /api/billing and the site. */
function proOffer(claims = {}, now, source = process.env) {
  const sale = saleState(now, source);
  return {
    plan_id: PRO.id,
    name: PRO.name,
    price_usd: PRO.price_usd,
    included_tokens: PRO.included_tokens,
    trial_days: PRO.trial_days,
    trial_tokens: PRO.trial_tokens,
    trial_eligible: trialEligible(claims),
    auto_renew_default: true,
    sale: sale.active || sale.upcoming ? sale : null,
  };
}

function proSummary(claims = {}, now) {
  const status = proStatus(claims, now);
  return {
    status: status || (claims.sc_pro === "canceled" ? "canceled" : "none"),
    active: Boolean(status),
    trialing: status === "trialing",
    period_end: claims.sc_pro_end ? new Date(Number(claims.sc_pro_end) * 1000).toISOString() : null,
    included_tokens: proIncludedTokens(claims, now),
    cancel_at_period_end: claims.sc_pro_cancel === 1,
    subscription_id: claims.sc_pro_sub || null,
  };
}

module.exports = {
  PRO,
  SALE_DEFAULTS,
  saleConfig,
  saleState,
  paywallEnabled,
  paywallStartMs,
  isPaywallCohortUser,
  applyPaywallCohort,
  proStatus,
  isProActive,
  proIncludedTokens,
  requiresProTrial,
  trialEligible,
  isProSubscription,
  proClaimsFromSubscription,
  ensureProPrice,
  ensureSaleCoupon,
  proOffer,
  proSummary,
  _resetPriceCache: () => {
    cachedPriceId = null;
  },
};
