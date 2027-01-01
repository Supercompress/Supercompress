/**
 * Ambassador program API. Every call needs a Firebase sign-in, except ?code.
 *
 * GET  /api/ambassadors?code=maya    { active }: does this link earn someone a commission?
 * GET  /api/ambassadors              the signed-in person's application, link and earnings
 * GET  /api/ambassadors?view=admin   every ambassador (founder)
 * POST { action: "apply", code, url, pitch, payout_email }
 * POST { action: "payout_email", payout_email }
 * POST { action: "activate", code, credits_m }   approve, resume or change credits (founder)
 * POST { action: "pause" | "decline", code }     (founder)
 * POST { action: "record_payout", code, amount_cents, paid_before_cents }   (founder)
 */
const { json, readBody, checkRateLimit, clientIp } = require("./_lib/http");
const { verifyUser, initFirebaseAdmin } = require("./_lib/auth");
const { isFounderUser, FOUNDER_EMAILS } = require("./_lib/founder");
const amb = require("./_lib/ambassadors");

const EARNINGS_CACHE_MS = 5 * 60 * 1000;
const earningsCache = new Map();

async function myView(owner) {
  const terms = { commission_pct: amb.COMMISSION_PCT, hold_days: amb.HOLD_DAYS, max_payments: amb.MAX_PAYMENTS };
  const code = owner.customClaims?.sc_amb?.c;
  const rec = code ? await amb.loadRecord(code) : null;
  if (!rec) return { ambassador: null, terms };
  const ambassador = amb.publicRecord(code, rec);
  if (rec.s === "pending") return { ambassador, terms };

  let hit = earningsCache.get(code);
  if (!hit || Date.now() - hit.at > EARNINGS_CACHE_MS) {
    try {
      const stats = await amb.earnings(require("./_lib/stripe").getStripe(), code, rec);
      hit = { at: Date.now(), stats };
      if (earningsCache.size > 500) earningsCache.clear();
      earningsCache.set(code, hit);
    } catch (err) {
      console.warn("ambassador earnings failed:", code, err.message || err);
      hit = { stats: null };
    }
  }
  return { ambassador, terms, stats: hit.stats };
}

/** Mail is best effort: a failed send never fails the action behind it. */
async function notify(to, subject, text, idempotencyKey) {
  try {
    const sent = await require("./_lib/mail").sendViaResend({ to, subject, text, idempotencyKey });
    if (!sent.ok) console.warn("ambassador mail not sent:", sent.error);
  } catch (err) {
    console.warn("ambassador mail not sent:", err.message || err);
  }
}

async function founderAction(action, body) {
  const stripe = () => require("./_lib/stripe").getStripe();
  if (action === "pause") return amb.pause(body.code);
  if (action === "decline") return amb.decline(body.code);
  if (action === "record_payout") {
    return amb.recordPayout(stripe(), body.code, body.amount_cents, body.paid_before_cents);
  }
  const { uid, newly_approved, ...result } = await amb.activate(body.code, body.credits_m);
  if (newly_approved) {
    const person = await require("firebase-admin").auth().getUser(uid).catch(() => null);
    if (person?.email) {
      const credits = result.credits_m
        ? `You also get ${result.credits_m}M compressed tokens a month on your account, on us.\n\n`
        : "";
      await notify(
        person.email,
        "You're a SuperCompress ambassador",
        `Hey,

You're in. Your link is ${result.link}

You earn ${amb.COMMISSION_PCT}% of every Pro payment from people who sign up through it, for their first ${amb.MAX_PAYMENTS} months of Pro. We'll email you when you get a new customer.

${credits}Your earnings and payout details are here: https://www.supercompress.dev/ambassadors

One rule: whenever you share it, say you get paid. You can paste this next to the link:
"I earn a commission if you sign up through this."
In a video, say it out loud and show it on screen. More examples: https://www.supercompress.dev/disclose-affiliate-links

Questions? Just reply.

Arjun`,
        `ambassador-approved-${result.code}-${uid}`
      );
    }
  }
  return result;
}

const FOUNDER_ACTIONS = new Set(["activate", "pause", "decline", "record_payout"]);

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") return json(res, 204, {});
  if (req.method !== "GET" && req.method !== "POST") {
    return json(res, 405, { detail: "Method not allowed", allow: "GET, POST" });
  }
  try {
    if (req.method === "GET" && req.query?.code) {
      if (!checkRateLimit(`ambassador-code:${clientIp(req)}`, 30).allowed) {
        return json(res, 429, { detail: "Too many requests. Try again in a minute." });
      }
      if (!initFirebaseAdmin()) return json(res, 200, { active: false });
      const code = amb.normalizeCode(String(req.query.code));
      const rec = code ? await amb.loadRecord(code) : null;
      return json(res, 200, { active: rec?.s === "active" });
    }
    const user = await verifyUser(req);
    if (!checkRateLimit(`ambassadors:${user.uid}`, 60).allowed) {
      return json(res, 429, { detail: "Too many requests. Try again in a minute." });
    }
    if (!initFirebaseAdmin()) return json(res, 503, { detail: "Accounts are unavailable. Try again soon." });

    const body = req.method === "POST" ? readBody(req) || {} : {};
    const founderOnly = req.method === "GET" ? req.query?.view === "admin" : FOUNDER_ACTIONS.has(body.action);
    if (founderOnly && !isFounderUser(user)) return json(res, 403, { detail: "Founder access only." });

    if (req.method === "GET" && founderOnly) {
      return json(res, 200, { ambassadors: await amb.listAll(require("./_lib/stripe").getStripe()) });
    }
    if (founderOnly) {
      const result = await founderAction(body.action, body);
      earningsCache.delete(result.code);
      return json(res, 200, { ok: true, ...result });
    }

    const owner = await require("firebase-admin").auth().getUser(user.uid);
    if (req.method === "GET") return json(res, 200, await myView(owner));
    if (body.action === "apply") {
      const ambassador = await amb.apply(owner, body);
      for (const to of FOUNDER_EMAILS) {
        await notify(
          to,
          `Ambassador application: ${ambassador.code}`,
          `${owner.email || owner.uid} applied with the code ${ambassador.code}.

${ambassador.url}

Review it in founder admin: https://internal.supercompress.dev`,
          `ambassador-applied-${ambassador.code}-${owner.uid}`
        );
      }
      return json(res, 200, { ok: true, ambassador });
    }
    if (body.action === "payout_email") {
      return json(res, 200, { ok: true, ambassador: await amb.setPayoutEmail(owner, body.payout_email) });
    }
    return json(res, 400, { detail: "Unknown action." });
  } catch (err) {
    const status = Number(err.status) || 500;
    if (status >= 500) console.error("ambassadors:", err.message || err);
    return json(res, status, { detail: status >= 500 ? "Something went wrong. Try again." : err.message });
  }
};
