"use strict";

/**
 * Control-plane gateway billing: model spend is paid from the account's SuperCompress
 * prepaid credit balance (the same balance /v1/compress burns), not from a separate wallet.
 *
 *   hold(uid, usd)    — before the provider call; fails 402 when the account has no credit
 *                       or has reached its daily cap. Holds are tracked in-process so
 *                       concurrent requests cannot spend the same dollars twice.
 *   settle(id, usd)   — after the response; adds min(actual, hold, remaining balance) to the
 *                       account's gateway spend record (gateway-spend.js). The gateway never
 *                       writes the account's own claims, which hold its credit.
 *   release(id)       — on any failure before settle; nothing is charged.
 *
 * Callers pass provider list prices. The account pays list price plus the gateway fee
 * (SC_CP_FEE_PCT, default 10%); hold() returns the list-price headroom so routing caps stay
 * in list terms, and settle() returns what was actually charged (fee included).
 * SC_CP_FEE_MODE=savings_cap caps each call's fee at what compression saved on it (at the
 * routed model's input list price), so a call never costs more than sending it direct.
 * The new-customer bonus (sc_first_pay_bonus_usd) is compression-only: gateway spend can
 * use the balance above it, never the bonus itself, because model calls cost us real money.
 *
 * Production billing runs on Auth custom claims (Firestore off). When the Firestore ledger
 * is the source of truth this bridge refuses to run rather than desync two balances.
 * Single-machine assumption: holds live in this process (the gateway runs one machine).
 */

const crypto = require("crypto");
const gatewaySpend = require("./gateway-spend");

const DEFAULT_DAILY_CAP_USD = 25;
const DEFAULT_FEE_PCT = 10;
/** Unconfirmed charges an account may have before new calls wait: their tags share the claims' 1,000 bytes. */
const MAX_UNCONFIRMED = 5;
const MIN_HOLD_USD = 0.000001;
const BILLING_URL = "https://www.supercompress.dev/dashboard#billing";

function roundUsd(n) {
  return Math.round((Number(n) || 0) * 1e6) / 1e6;
}

function dayKey(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

function billingErr(code, message, status) {
  const err = new Error(message || code);
  err.code = code;
  err.status = status;
  return err;
}

// Unset (null or "") is not zero: Number() would turn it into a cap of $0.
const capOf = (raw) => (raw == null || raw === "" || !(Number(raw) >= 0) ? null : Number(raw));

/** The cap we allow: an operator's per-account override, else the deployment default. */
function maxDailyCapUsd(claims, env = process.env) {
  return capOf(claims?.sc_cp_daily_cap_usd) ?? capOf(env.SC_CP_DAILY_CAP_USD) ?? DEFAULT_DAILY_CAP_USD;
}

/** The cap in force. An account can set its own lower one (sc_cp_cap), never a higher one. */
function dailyCapUsd(claims, env = process.env) {
  return Math.min(capOf(claims?.sc_cp_cap) ?? Infinity, maxDailyCapUsd(claims, env));
}

/** Gateway fee as a fraction (0.10 = 10%). SC_CP_FEE_PCT=0 turns it off; capped at 100%. */
function gatewayFeeRate(env = process.env) {
  const raw = env.SC_CP_FEE_PCT;
  const pct = raw == null || raw === "" ? DEFAULT_FEE_PCT : Number(raw);
  if (!Number.isFinite(pct) || pct < 0) return DEFAULT_FEE_PCT / 100;
  return Math.min(pct, 100) / 100;
}

/** "flat" (default): fee on every call. "savings_cap": fee never above that call's savings. */
function gatewayFeeMode(env = process.env) {
  return String(env.SC_CP_FEE_MODE || "").trim().toLowerCase() === "savings_cap" ? "savings_cap" : "flat";
}

/** Balance the gateway may spend: everything above the unspent compression-only bonus. */
function gatewaySpendableUsd(claims) {
  const balance = Number(claims?.sc_credit_balance_usd) || 0;
  const bonus = Math.max(0, Number(claims?.sc_first_pay_bonus_usd) || 0);
  return roundUsd(Math.max(0, balance - Math.min(bonus, Math.max(0, balance))));
}

function daySpendUsd(claims, today = dayKey()) {
  const row = claims?.sc_cp_day;
  return row && row.d === today ? Number(row.u) || 0 : 0;
}

/**
 * @param {object} [deps]
 * @param {(uid: string) => Promise<object>} [deps.getClaims] — the account's claims with the
 *   spendable balance, plus the gateway record's fields
 * @param {(uid: string, mutator: (record: object) => object) => Promise<object>} [deps.patchRecord]
 *   — changes the gateway record, never the account's claims
 * @param {() => boolean} [deps.claimsLedger] — true when claims are the billing source of truth
 * @param {object} [deps.env]
 */
function createCreditBilling(deps = {}) {
  const env = deps.env || process.env;
  const getClaims =
    deps.getClaims ||
    (async (uid) => {
      const { claims, record } = await gatewaySpend.readAccount(uid);
      return {
        ...gatewaySpend.applyGatewaySpend(claims, record),
        sc_cp_spent_usd: gatewaySpend.spentUsd(record),
        sc_cp_day: record.sc_cp_day,
        sc_cp_cap: record.sc_cp_cap,
      };
    });
  const patchRecord = deps.patchRecord || gatewaySpend.patchGatewayRecord;
  const claimsLedger =
    deps.claimsLedger || (() => require("./firebase-off").skipFirestore());

  const holds = new Map();
  /** Charges landed per account, to spot one that lands while claims are being read. */
  const settledUsd = new Map();
  /** Each account's newest charge here. Its tag stays in the claims until the next one. */
  const newest = new Map();
  /** Settles waiting to be retried: hold id → run now. */
  const waiting = new Map();
  /** Retries that have started and not finished. */
  const running = new Set();
  const feeRate = gatewayFeeRate(env);
  const feeMode = gatewayFeeMode(env);
  const withFee = (listUsd) => roundUsd((Number(listUsd) || 0) * (1 + feeRate));
  function chargeFor(listUsd, savedUsd) {
    const list = Math.max(0, Number(listUsd) || 0);
    let fee = list * feeRate;
    if (feeMode === "savings_cap") fee = Math.min(fee, Math.max(0, Number(savedUsd) || 0));
    return roundUsd(list + fee);
  }
  /** No account left to charge, or a write that did land (claims_patch_unverified). */
  const hopeless = (err) => ["auth/user-not-found", "claims_patch_unverified"].includes(err?.code);
  const retryDelaysMs = deps.retryDelaysMs || [5_000, 30_000, 120_000];
  const now = deps.now || Date.now;
  // A hold a crashed or abandoned request never settled stops reserving balance after this
  // long, and is dropped after four times as long (a late settle inside that window still charges).
  const holdTtlMs = Number(env.SC_CP_HOLD_TTL_MS) > 0 ? Number(env.SC_CP_HOLD_TTL_MS) : 30 * 60_000;

  // 48 random bits in 8 characters: two charges never share one, and many fit in the 1,000-byte claims.
  const tagOf = (id) => Buffer.from(String(id).slice(-12), "hex").toString("base64url");

  function sweep() {
    const cutoff = now() - holdTtlMs * 4;
    for (const [id, h] of holds) if (h.at < cutoff) holds.delete(id);
  }

  function outstanding(uid) {
    const live = now() - holdTtlMs;
    let sum = 0;
    for (const h of holds.values()) if (h.uid === uid && h.at >= live) sum += h.amount_usd;
    return sum;
  }

  async function hold(uid, amountUsd) {
    if (!uid) throw billingErr("auth_required", "auth_required", 401);
    sweep();
    if (!claimsLedger()) {
      throw billingErr("billing_unavailable", "Gateway billing needs the claims ledger", 503);
    }
    let unconfirmed = 0;
    for (const id of waiting.keys()) if (holds.get(id)?.uid === uid) unconfirmed++;
    if (unconfirmed >= MAX_UNCONFIRMED) {
      throw billingErr("billing_unavailable", "Earlier charges are still being confirmed", 503);
    }
    let claims;
    // A settle can land while the claims are being read, and the balance read may be from
    // before or after it. Read again; if settles keep landing, count what was charged
    // meanwhile as still pending, which can only refuse too early, never overspend.
    let settledBefore;
    try {
      for (let i = 0; i < 3; i++) {
        settledBefore = settledUsd.get(uid) || 0;
        claims = await getClaims(uid);
        if ((settledUsd.get(uid) || 0) === settledBefore) break;
      }
    } catch (err) {
      throw billingErr("billing_unavailable", "Billing unavailable", 503);
    }
    // Hard paywall: the gateway is a Pro feature (a 7-day free trial counts).
    // Model spend itself is paid from prepaid credits at list price plus the gateway fee.
    if (String(env.SC_CP_REQUIRE_PRO || "1") !== "0" && !claims.sc_comped) {
      const { isProActive } = require("./pro-plan");
      if (!isProActive(claims)) {
        throw billingErr(
          "pro_required",
          `The SuperCompress gateway is part of Pro. Start your 7-day free trial: ${BILLING_URL}`,
          402
        );
      }
    }
    const pending = outstanding(uid) + (settledUsd.get(uid) || 0) - settledBefore;
    const available = roundUsd(gatewaySpendableUsd(claims) - pending);
    if (available <= MIN_HOLD_USD) {
      const bonusOnly = (Number(claims.sc_credit_balance_usd) || 0) - pending > MIN_HOLD_USD;
      throw billingErr(
        "credits_required",
        bonusOnly
          ? `Your remaining balance is new-customer bonus credit, which covers compression only. Model calls need purchased credits: ${BILLING_URL}`
          : `Model calls through the gateway are paid from prepaid credits. Add credits: ${BILLING_URL}`,
        402
      );
    }
    const capLeft = roundUsd(dailyCapUsd(claims, env) - daySpendUsd(claims) - pending);
    if (capLeft <= MIN_HOLD_USD) {
      throw billingErr("daily_cap_reached", "Daily gateway spend cap reached for this account", 402);
    }
    // Holds reserve the charged amount (list + fee); the caller gets list-price headroom back.
    const wanted = Math.max(withFee(amountUsd), MIN_HOLD_USD);
    const amount = roundUsd(Math.min(wanted, available, capLeft));
    const id = `hold_${crypto.randomBytes(8).toString("hex")}`;
    holds.set(id, { uid, amount_usd: amount, at: now() });
    // Uncapped holds hand back the exact list amount asked for, so fee rounding never
    // looks like a partial hold to the caller.
    const listUsd =
      amount >= wanted ? roundUsd(Math.max(Number(amountUsd) || 0, MIN_HOLD_USD)) : roundUsd(amount / (1 + feeRate));
    return { id, amount_usd: listUsd, charged_max_usd: amount };
  }

  async function settle(id, actualUsd, meta = {}) {
    const h = holds.get(id);
    if (!h || h.settling) return { charged_usd: 0, already: true };
    const cost = chargeFor(actualUsd, meta?.saved_list_usd);
    // The hold is the most the caller agreed to (balance, daily cap): we absorb anything above it.
    const want = Math.min(cost, h.amount_usd);
    if (want < cost) console.error("[cp] charge capped at hold", meta?.request_id || id, `usd=${cost}`, `held=${want}`);
    if (!(want > 0)) {
      holds.delete(id);
      return { charged_usd: 0 };
    }
    // The hold stays until the charge lands, so the same dollars cannot be held again meanwhile.
    h.settling = true;
    h.request_id = meta?.request_id;
    try {
      return { charged_usd: await charge(id, h, want) };
    } catch (err) {
      // A conflict, throttle or network error passes: keep the hold and try again later. charge()
      // is safe to repeat, so a write that landed before the error is not charged twice.
      if (!hopeless(err)) retryLater(id, h, want, meta);
      else holds.delete(id);
      throw err;
    }
  }

  function retryLater(id, h, want, meta, attempt = 0) {
    if (attempt >= retryDelaysMs.length) {
      holds.delete(id);
      console.error("[cp] settle abandoned", meta?.request_id || id, `usd=${want}`);
      return;
    }
    const run = () => {
      clearTimeout(timer);
      waiting.delete(id);
      const p = retry().finally(() => running.delete(p));
      running.add(p);
      return p;
    };
    const retry = async () => {
      try {
        const usd = await charge(id, h, want);
        // The money moved: a ledger that cannot be written must not look like a failed charge.
        try {
          await meta?.on_recovered?.(usd);
        } catch (err) {
          console.error("[cp] recovered charge not recorded", meta?.request_id || id, `usd=${usd}`, err?.message);
        }
        console.log("[cp] settle recovered", meta?.request_id || id, `usd=${usd}`);
      } catch (err) {
        if (!hopeless(err)) return retryLater(id, h, want, meta, attempt + 1);
        holds.delete(id);
        console.error("[cp] settle abandoned", meta?.request_id || id, `usd=${want}`, err?.code || err?.message);
      }
    };
    const timer = setTimeout(run, retryDelaysMs[attempt]);
    if (typeof timer.unref === "function") timer.unref();
    waiting.set(id, run);
  }

  /** Run every waiting retry now; called on shutdown so a deploy does not drop charges. */
  async function drain() {
    for (let i = 0; i <= retryDelaysMs.length && (waiting.size || running.size); i++) {
      for (const run of [...waiting.values()]) run();
      await Promise.all(running);
    }
  }

  /**
   * Add to the account's gateway spend; returns what was actually charged. Safe to
   * repeat: the charge's tag is written with the day's spend (sc_cp_day.t), and a charge whose
   * tag is already there is not applied again. A tag is kept until its hold is gone, which is
   * when the charge is confirmed or given up, so later charges cannot push it out.
   */
  async function charge(id, h, want) {
    const tag = tagOf(id);
    let charged = 0;
    const today = dayKey();
    let last;
    let lost = false;
    const view = await getClaims(h.uid);
    const credit = (Number(view.sc_credit_balance_usd) || 0) + gatewaySpend.spentUsd(view);
    await patchRecord(h.uid, (live) => {
      const tags = Array.isArray(live.sc_cp_day?.t) ? live.sc_cp_day.t : [];
      if (tags.includes(tag)) {
        charged = h.charged_usd;
        return live;
      }
      // Claims have no conditional writes: a second gateway process could write back a copy it
      // read before our last charge, which undoes it. So could deleting the record.
      last = newest.get(h.uid);
      lost = Boolean(last) && !tags.includes(last.tag);
      const spent = gatewaySpend.spentUsd(live);
      const open = new Set([...holds.keys()].map(tagOf));
      h.charged_usd = charged = roundUsd(Math.min(want, Math.max(0, credit - spent)));
      h.short_usd = roundUsd(want - charged);
      return {
        ...live,
        sc_cp_spent_usd: roundUsd(spent + charged),
        sc_cp_day: { d: today, u: roundUsd(daySpendUsd(live, today) + charged), t: [...tags.filter((t) => open.has(t)), tag] },
      };
    });
    holds.delete(id);
    if (lost) console.error("[cp] charge overwritten", last.request_id, `usd=${last.usd}`);
    newest.set(h.uid, { tag, usd: charged, request_id: h.request_id || id });
    // Another process spent the balance after the hold was placed (compression on the API app).
    if (h.short_usd > 0) console.error("[cp] charge short", h.request_id || id, `usd=${want}`, `charged=${charged}`);
    settledUsd.set(h.uid, (settledUsd.get(h.uid) || 0) + charged);
    return charged;
  }

  async function release(id) {
    // A hold being settled is owed money: only the settle may drop it.
    if (!holds.get(id)?.settling) holds.delete(id);
  }

  return { hold, settle, release, drain, outstanding, claims: getClaims, patchRecord, _holds: holds };
}

let _billing = null;
function processCreditBilling() {
  if (!_billing) _billing = createCreditBilling();
  return _billing;
}

module.exports = {
  createCreditBilling,
  processCreditBilling,
  dailyCapUsd,
  maxDailyCapUsd,
  daySpendUsd,
  gatewayFeeRate,
  gatewayFeeMode,
  gatewaySpendableUsd,
  DEFAULT_DAILY_CAP_USD,
  DEFAULT_FEE_PCT,
};
