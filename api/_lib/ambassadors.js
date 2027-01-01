"use strict";

/**
 * Ambassador program: a monthly compression allowance plus 30% of each referred
 * customer's first 12 monthly Pro payments.
 *
 * Durable without Firestore:
 *   amb_<code>         Firebase Auth stub user (no email, cannot sign in). Its uid reserves the
 *                      code; claim sc_amb_rec holds the application, status and payout total.
 *   ambv_<code>        another stub, holding daily visitor counts (ambassador-audience.js).
 *   sc_amb             on the ambassador's own account: { c: code, m: millions of tokens a month }.
 *                      m is only present while the ambassador is active (stripe.js freeAllowance).
 *   sc_ref             on a referred account (onboarding.js saveRef), copied to the Pro
 *                      subscription's metadata at checkout (billing.js).
 *   sc_ref_b           on a referred account: when its bigger free tier ends (stripe.js freeAllowance).
 *
 * Earnings are always derived from Stripe (paid Pro invoices minus refunds), never stored, so a
 * replayed or dropped webhook cannot change them. Only the amount already paid out is recorded.
 *
 * Prepaid credits earn nothing: once the hosted gateway opens they buy provider tokens, where we keep
 * a ~10% fee, so a 30% cut would cost more than the sale brings in.
 */

const COMMISSION_PCT = 30;
const MAX_PAYMENTS = 12; // commission covers each customer's first 12 monthly Pro payments
const HOLD_DAYS = 30; // refund window before a commission can be paid out
const PAYOUTS_KEPT = 12; // in the record's history; the total is kept forever
const MAX_CREDITS_M = 100_000; // 100B tokens/month: a typo guard, not a policy
const STUB_PREFIX = "amb_";
const SITE = "https://www.supercompress.dev";

function fail(status, detail) {
  return Object.assign(new Error(detail), { status });
}

const auth = () => require("firebase-admin").auth();
const patchClaims = (uid, mutator) => require("./billing-ledger").patchUserClaims(uid, mutator);
const ignoreDeleted = (err) => {
  if (err.code !== "auth/user-not-found") throw err; // the person deleted their account
};
const nowSec = () => Math.floor(Date.now() / 1000);
const stubUid = (code) => STUB_PREFIX + code;

/** Trim to a byte budget: claims cap at 1000 bytes and the text can be any script. */
function clipBytes(raw, max) {
  let s = String(raw || "").replace(/\s+/g, " ").trim().slice(0, max);
  while (Buffer.byteLength(JSON.stringify(s)) - 2 > max) s = s.slice(0, -1);
  return s.replace(/[\uD800-\uDBFF]$/, "");
}

function normalizeCode(raw) {
  const code = require("./onboarding").normalizeRef(raw);
  return code && code.length >= 3 ? code : null;
}

function normalizePayoutEmail(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return s.length <= 100 && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(s) ? s : null;
}

function normalizeUrl(raw) {
  const s = String(raw || "").trim();
  try {
    const url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    if (!/^https?:$/.test(url.protocol) || !url.hostname.includes(".")) return null;
    return url.href.length <= 160 ? url.href : null;
  } catch {
    return null;
  }
}

/** Monthly tokens granted to an active ambassador, from their account claims. */
function ambassadorTokens(claims = {}) {
  const m = Number(claims.sc_amb?.m);
  return Number.isFinite(m) && m > 0 ? Math.min(m, MAX_CREDITS_M) * 1_000_000 : 0;
}

async function loadRecord(code) {
  try {
    return (await auth().getUser(stubUid(code))).customClaims?.sc_amb_rec || null;
  } catch (err) {
    if (err.code === "auth/user-not-found") return null;
    throw err;
  }
}

async function isActive(rawCode) {
  const code = normalizeCode(rawCode);
  return Boolean(code) && (await loadRecord(code))?.s === "active";
}

function publicRecord(code, rec) {
  return {
    code,
    link: `${SITE}/c/${code}`,
    status: rec.s,
    credits_m: rec.s === "active" ? Number(rec.m) || 0 : 0,
    payouts: (rec.h || []).map(([at, cents]) => ({ at, cents })).reverse(),
    payout_email: rec.y || "",
    url: rec.w || "",
    applied_at: rec.t ? new Date(rec.t * 1000).toISOString() : null,
  };
}

async function apply(owner, body = {}) {
  const code = normalizeCode(body.code);
  if (!code) throw fail(400, "Pick a code of 3 to 40 letters, numbers, dashes or underscores.");
  const url = normalizeUrl(body.url);
  if (!url) throw fail(400, "Add a link to your channel, site or profile.");
  const payout = normalizePayoutEmail(body.payout_email);
  if (!payout) throw fail(400, "Add a valid PayPal email for payouts.");
  const pitch = clipBytes(body.pitch, 320);
  if (!pitch) throw fail(400, "Tell us how you'll share SuperCompress.");

  const existing = owner.customClaims?.sc_amb?.c;
  if (existing) throw fail(409, `You already applied with the code "${existing}".`);

  try {
    await auth().createUser({ uid: stubUid(code), displayName: `Ambassador ${code}` });
  } catch (err) {
    // Exists: either taken, or left half-written by an earlier attempt. The patch below decides.
    if (err.code !== "auth/uid-already-exists") throw err;
  }
  let taken = false;
  await patchClaims(stubUid(code), (live) => {
    const rec = live.sc_amb_rec;
    taken = Boolean(rec && rec.u !== owner.uid);
    if (taken || (rec && rec.s !== "declined")) return live;
    return {
      ...live,
      sc_amb_rec: { u: owner.uid, s: "pending", t: nowSec(), w: url, p: pitch, y: payout, paid: 0 },
    };
  });
  if (taken) throw fail(409, "That code is taken. Try another one.");
  let other = null;
  await patchClaims(owner.uid, (live) => {
    other = live.sc_amb?.c && live.sc_amb.c !== code ? live.sc_amb.c : null;
    return { ...live, sc_amb: live.sc_amb?.c ? live.sc_amb : { c: code } };
  });
  if (other) {
    // Two applications raced and the other one won.
    await retire(code);
    throw fail(409, `You already applied with the code "${other}".`);
  }
  return publicRecord(code, await loadRecord(code));
}

/**
 * Close an application but keep the code reserved for the person who used it. Accounts they
 * referred still carry it in sc_ref, so a new owner would be paid for someone else's customers.
 */
const retire = (code) =>
  patchClaims(stubUid(code), (live) => ({ ...live, sc_amb_rec: { ...live.sc_amb_rec, s: "declined" } }));

async function setPayoutEmail(owner, raw) {
  const code = owner.customClaims?.sc_amb?.c;
  if (!code) throw fail(404, "No ambassador account found.");
  const payout = normalizePayoutEmail(raw);
  if (!payout) throw fail(400, "Add a valid PayPal email for payouts.");
  await patchClaims(stubUid(code), (live) => ({ ...live, sc_amb_rec: { ...live.sc_amb_rec, y: payout } }));
  return publicRecord(code, await loadRecord(code));
}

async function requireRecord(rawCode) {
  const code = normalizeCode(rawCode);
  const rec = code ? await loadRecord(code) : null;
  if (!rec) throw fail(404, "Ambassador not found.");
  return { code, rec };
}

/** Approve, resume, or change the monthly credits of an ambassador. */
async function activate(rawCode, rawCredits) {
  const credits = Number(rawCredits);
  if (rawCredits == null || rawCredits === "" || !Number.isInteger(credits) || credits < 0 || credits > MAX_CREDITS_M) {
    throw fail(400, `Monthly credits must be a whole number of millions, 0 to ${MAX_CREDITS_M}.`);
  }
  const { code, rec } = await requireRecord(rawCode);
  if (rec.s === "declined") throw fail(409, "This application was declined. They can apply again.");
  await patchClaims(stubUid(code), (live) => {
    const { e, ...prev } = live.sc_amb_rec;
    const next = { ...prev, s: "active", m: credits };
    if (e) {
      // Payments made while paused stay unpaid after resuming.
      next.g = [...(prev.g || []), [e, nowSec()]];
      delete next.p; // the pitch is no longer needed, and claims cap at 1000 bytes
    }
    return { ...live, sc_amb_rec: next };
  });
  await patchClaims(rec.u, (live) => ({ ...live, sc_amb: { c: code, m: credits } }));
  return { ...publicRecord(code, await loadRecord(code)), uid: rec.u, newly_approved: rec.s === "pending" };
}

/** Stop credits and new commission. Commission earned before now stays payable. */
async function pause(rawCode) {
  const { code, rec } = await requireRecord(rawCode);
  if (rec.s !== "active") throw fail(409, "Only an active ambassador can be paused.");
  // Credits go first: if the second write fails they still show as active, so pausing again works.
  await patchClaims(rec.u, (live) => ({ ...live, sc_amb: { c: code } })).catch(ignoreDeleted);
  await patchClaims(stubUid(code), (live) => ({
    ...live,
    sc_amb_rec: { ...live.sc_amb_rec, s: "paused", e: live.sc_amb_rec.e || nowSec() },
  }));
  return publicRecord(code, await loadRecord(code));
}

/** Turn down a pending application. The person can apply again, with the same code or another. */
async function decline(rawCode) {
  const { code, rec } = await requireRecord(rawCode);
  if (rec.s !== "pending") throw fail(409, "Only a pending application can be declined.");
  await patchClaims(rec.u, (live) => {
    const { sc_amb, ...rest } = live;
    return sc_amb?.c === code ? rest : live;
  }).catch(ignoreDeleted);
  await retire(code);
  return { code, status: "declined" };
}

const idOf = (ref) => (ref && typeof ref === "object" ? ref.id : ref) || null;

async function collect(list) {
  const out = [];
  for await (const item of list) out.push(item);
  return out;
}

/** Commission on one paid invoice, or null when nothing was collected for it. */
function invoiceCommission(invoice, chargeByIntent) {
  let collected = 0;
  let kept = 0;
  let paidAt = 0;
  for (const p of invoice.payments?.data || []) {
    if (p.status !== "paid") continue;
    const charge = chargeByIntent.get(idOf(p.payment?.payment_intent));
    if (!charge || charge.status !== "succeeded") continue;
    collected += charge.amount_captured;
    kept += charge.disputed ? 0 : charge.amount_captured - charge.amount_refunded;
    paidAt = Math.max(paidAt, charge.created);
  }
  if (!collected) return null;
  const base = Math.min(invoice.amount_paid, invoice.total_excluding_tax ?? invoice.amount_paid);
  // Ratio, not the charge amount: the charge can be in the customer's local currency.
  return { paidAt, cents: Math.floor((base * (kept / collected) * COMMISSION_PCT) / 100 + 1e-6) };
}

/** Live earnings for a code, from Stripe. */
async function earnings(stripe, code, rec, now = nowSec()) {
  const proPlan = require("./pro-plan");
  const found = await collect(
    stripe.subscriptions.search({ query: `metadata['sc_ref']:'${code}'`, limit: 100 })
  );
  const subs = found.filter((s) => proPlan.isProSubscription(s) && s.metadata?.user_id !== rec.u);
  const out = { trialing: 0, paying: 0, customers_paid: 0, earned_cents: 0, pending_cents: 0 };
  const paidCustomers = new Set();
  const people = new Map(); // by our user id, so cancelling and coming back doesn't restart the 12
  const chargesByCustomer = new Map();
  // ponytail: two Stripe calls per referred customer, in series. Batch this once an ambassador
  // brings in hundreds of customers.
  for (const sub of subs) {
    if (sub.status === "trialing") out.trialing += 1;
    if (sub.status === "active") out.paying += 1;
    const person = sub.metadata?.user_id || idOf(sub.customer);
    const who = people.get(person) || { since: sub.created || 0, status: "ended", hits: [] };
    people.set(person, who);
    who.since = Math.min(who.since, sub.created || 0);
    if (sub.status === "active") who.status = "paying";
    else if (who.status !== "paying" && sub.status === "trialing") who.status = "trial";
    else if (who.status === "ended" && sub.status === "past_due") who.status = "late";
    const invoices = await collect(
      stripe.invoices.list({ subscription: sub.id, status: "paid", limit: 100, expand: ["data.payments"] })
    );
    if (!invoices.some((i) => i.amount_paid > 0)) continue;
    const customer = idOf(sub.customer);
    if (!chargesByCustomer.has(customer)) {
      const charges = await collect(stripe.charges.list({ customer, limit: 100 }));
      chargesByCustomer.set(customer, new Map(charges.map((c) => [idOf(c.payment_intent), c])));
    }
    for (const invoice of invoices) {
      if (!(invoice.amount_paid > 0)) continue;
      const hit = invoiceCommission(invoice, chargesByCustomer.get(customer));
      if (hit) who.hits.push(hit);
    }
  }
  const payments = [];
  const customers = [];
  for (const [person, { since, status, hits }] of people) {
    let cents = 0;
    hits.sort((a, b) => a.paidAt - b.paidAt);
    for (const hit of hits.slice(0, MAX_PAYMENTS)) {
      if (rec.e && hit.paidAt > rec.e) continue;
      if ((rec.g || []).some(([from, to]) => hit.paidAt > from && hit.paidAt <= to)) continue;
      if (!(hit.cents > 0)) continue;
      paidCustomers.add(person);
      out.earned_cents += hit.cents;
      cents += hit.cents;
      const readyAt = hit.paidAt + HOLD_DAYS * 86400;
      if (readyAt > now) out.pending_cents += hit.cents;
      payments.push({ paid_at: hit.paidAt, ready_at: readyAt, cents: hit.cents });
    }
    customers.push({ since, status, payments: Math.min(hits.length, MAX_PAYMENTS), cents });
  }
  // Newest first, with nothing that identifies the customer.
  out.payments = payments.sort((a, b) => b.paid_at - a.paid_at).slice(0, 500);
  out.customers = customers.sort((a, b) => b.since - a.since).slice(0, 200);
  out.customers_paid = paidCustomers.size;
  out.paid_out_cents = Number(rec.paid) || 0;
  // A refund after a payout makes this negative; it carries over against the next commissions.
  out.balance_cents = out.earned_cents - out.pending_cents - out.paid_out_cents;
  out.payable_cents = Math.max(0, out.balance_cents);
  return out;
}

/** The active ambassador a Pro subscription should pay, as { uid, code }, or null. */
async function ownerOfSale(sub) {
  const code = normalizeCode(sub.metadata?.sc_ref);
  const rec = code ? await loadRecord(code) : null;
  return rec?.s === "active" && rec.u !== sub.metadata?.user_id ? { uid: rec.u, code } : null;
}

/** Email the ambassador when a customer they referred pays for the first time. */
async function notifyFirstSale(stripe, invoice) {
  const subId = idOf(invoice.parent?.subscription_details?.subscription || invoice.subscription);
  if (!subId || !(invoice.amount_paid > 0)) return null;
  const sub = await stripe.subscriptions.retrieve(subId);
  if (!require("./pro-plan").isProSubscription(sub)) return null;
  const owner = await ownerOfSale(sub);
  if (!owner) return null;
  const paid = await collect(stripe.invoices.list({ subscription: subId, status: "paid", limit: 100 }));
  if (paid.filter((i) => i.amount_paid > 0).length > 1) return null;
  const { email } = await auth().getUser(owner.uid);
  if (!email) return null;
  const base = Math.min(invoice.amount_paid, invoice.total_excluding_tax ?? invoice.amount_paid);
  const share = `$${(Math.floor((base * COMMISSION_PCT) / 100) / 100).toFixed(2)}`;
  return require("./mail").sendViaResend({
    to: email,
    subject: `You earned ${share} from a new customer`,
    text: `Hey,

Someone signed up through your link and just paid for Pro. ${share} of that is yours.

It's ready to pay out after the ${HOLD_DAYS}-day refund window. You keep earning ${COMMISSION_PCT}% of their first ${MAX_PAYMENTS} monthly payments.

See it here: ${SITE}/ambassadors/dashboard

Thank you for sharing it.

Arjun`,
    idempotencyKey: `ambassador-first-sale-${invoice.id}`,
  });
}

/** Record a payout already sent by hand. paid_before guards against a double click. */
async function recordPayout(stripe, rawCode, amountCents, paidBeforeCents) {
  const { code, rec } = await requireRecord(rawCode);
  const amount = Number(amountCents);
  if (!Number.isInteger(amount) || amount <= 0) throw fail(400, "Payout must be a positive amount in cents.");
  if (rec.s === "pending" || rec.s === "declined") throw fail(409, "Approve this ambassador first.");
  const { payable_cents } = await earnings(stripe, code, rec);
  if (amount > payable_cents) throw fail(409, `Only $${(payable_cents / 100).toFixed(2)} is payable right now.`);
  let stale = false;
  await patchClaims(stubUid(code), (live) => {
    const r = live.sc_amb_rec;
    stale = (Number(r.paid) || 0) !== Number(paidBeforeCents);
    if (stale) return live;
    const { p, ...kept } = r; // the pitch makes room for the history under the 1000 byte cap
    const h = [...(r.h || []), [nowSec(), amount]].slice(-PAYOUTS_KEPT);
    return { ...live, sc_amb_rec: { ...kept, h, paid: (Number(r.paid) || 0) + amount, pt: nowSec() } };
  });
  if (stale) throw fail(409, "This payout was already recorded. Refresh the page.");
  return { code, uid: rec.u, amount_cents: amount, paid_out_cents: (Number(rec.paid) || 0) + amount };
}

/** Every application and ambassador, with signup counts per code. Founder only. */
async function listAll(stripe) {
  const records = [];
  const people = new Map();
  const signups = new Map();
  let pageToken;
  do {
    const page = await auth().listUsers(1000, pageToken);
    for (const u of page.users) {
      const claims = u.customClaims || {};
      if (u.uid.startsWith(STUB_PREFIX) && claims.sc_amb_rec) {
        if (claims.sc_amb_rec.s === "declined") continue;
        records.push({ code: u.uid.slice(STUB_PREFIX.length), rec: claims.sc_amb_rec });
        continue;
      }
      if (claims.sc_amb?.c) people.set(u.uid, { name: u.displayName || "", email: u.email || "" });
      if (claims.sc_ref) signups.set(claims.sc_ref, (signups.get(claims.sc_ref) || 0) + 1);
    }
    pageToken = page.pageToken;
  } while (pageToken);

  const rows = [];
  for (const { code, rec } of records) {
    let stats = null;
    if (rec.s !== "pending") {
      stats = await earnings(stripe, code, rec).catch((err) => {
        console.warn("ambassador earnings failed:", code, err.message || err);
        return null;
      });
    }
    rows.push({
      ...publicRecord(code, rec),
      ...(people.get(rec.u) || { name: "", email: "" }),
      credits_m: Number(rec.m) || 0,
      pitch: rec.p || "",
      signups: signups.get(code) || 0,
      paid_out_cents: Number(rec.paid) || 0,
      last_payout_at: rec.pt ? new Date(rec.pt * 1000).toISOString() : null,
      stats,
    });
  }
  const order = { pending: 0, active: 1, paused: 2 };
  return rows.sort((a, b) => order[a.status] - order[b.status] || String(b.applied_at).localeCompare(a.applied_at));
}

module.exports = {
  COMMISSION_PCT,
  HOLD_DAYS,
  MAX_PAYMENTS,
  ambassadorTokens,
  normalizeCode,
  normalizeUrl,
  clipBytes,
  loadRecord,
  isActive,
  publicRecord,
  apply,
  setPayoutEmail,
  activate,
  pause,
  decline,
  earnings,
  notifyFirstSale,
  recordPayout,
  listAll,
};
