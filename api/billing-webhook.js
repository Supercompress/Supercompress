/**
 * POST /api/billing-webhook
 * Stripe webhook handler — credit top-ups, checkout.completed, subscription.updated/deleted.
 *
 * No CORS (server-to-server). Raw body is capped before buffering.
 */
const {
  getStripe,
  getPlanByPriceId,
} = require("./_lib/stripe");
const {
  applyCreditTopUp,
  persistSubscription,
} = require("./_lib/credit-topup");

const pro = require("./_lib/pro-plan");

module.exports.config = { api: { bodyParser: false } };

/** Pro subscriptions only touch sc_pro* claims, never sc_plan / wallet / legacy meters. */
async function applyProSubscription(stripe, sub, eventType) {
  // Customer chose auto-renew off at checkout: apply it exactly once.
  if (
    sub.metadata?.auto_renew === "0" &&
    !sub.cancel_at_period_end &&
    (sub.status === "trialing" || sub.status === "active")
  ) {
    sub = await stripe.subscriptions.update(sub.id, {
      cancel_at_period_end: true,
      metadata: { ...sub.metadata, auto_renew: "off_applied" },
    });
  }
  let userId = sub.metadata?.user_id;
  if (!userId) {
    const customer = await stripe.customers.retrieve(sub.customer);
    userId = customer?.metadata?.user_id;
  }
  if (!userId) return;
  const patch = pro.proClaimsFromSubscription(
    eventType === "customer.subscription.deleted" ? { ...sub, status: "canceled" } : sub
  );
  const { initFirebaseAdmin } = require("./_lib/auth");
  if (!initFirebaseAdmin()) throw new Error("Firebase admin not configured");
  const { patchUserClaims } = require("./_lib/billing-ledger");
  await patchUserClaims(userId, (live) => ({
    ...live,
    ...patch,
    sc_customer_id: live.sc_customer_id || sub.customer || null,
  }));
  if (eventType === "customer.subscription.trial_will_end") {
    await sendTrialEndingReminder(userId, sub).catch((err) =>
      console.warn("trial reminder skipped:", err.message || err)
    );
  }
}

async function sendTrialEndingReminder(userId, sub) {
  if (sub.cancel_at_period_end || sub.status !== "trialing") return;
  const admin = require("firebase-admin");
  const user = await admin.auth().getUser(userId);
  if (!user.email) return;
  const { sendTrialEndingEmail } = require("./_lib/mail");
  await sendTrialEndingEmail({
    email: user.email,
    firstName: String(user.displayName || "").split(/\s+/)[0] || "",
    trialEnd: sub.trial_end,
    amountCents: sub.items?.data?.[0]?.price?.unit_amount,
    discountPercent: sub.discount?.coupon?.percent_off || sub.discounts?.[0]?.coupon?.percent_off || 0,
    idempotencyKey: `trial-ending-${sub.id}`,
  });
}

/** Stripe events are small; refuse anything larger before concat. */
const MAX_WEBHOOK_BYTES = 1024 * 1024; // 1 MiB

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_WEBHOOK_BYTES) {
        reject(Object.assign(new Error("Webhook body too large"), { status: 413 }));
        try {
          req.destroy();
        } catch (_) {
          /* ignore */
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  // Scanner GETs / missing signature — soft 200 (Vercel Observability error rate).
  if (req.method !== "POST") {
    return res.status(200).json({ ok: false, probe: true, detail: "Method not allowed", allow: "POST" });
  }

  const sig = req.headers["stripe-signature"];
  if (!sig) {
    return res.status(200).json({ ok: false, probe: true, detail: "Missing Stripe-Signature header" });
  }

  const webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || "").trim();
  if (!webhookSecret) {
    return res.status(503).json({ detail: "Webhook secret not configured" });
  }

  try {
    const stripe = getStripe();
    const rawBody = await readRawBody(req);
    const event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);

    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const session = event.data.object;
        const kind = session.metadata?.kind || "";
        if (kind.startsWith("credit_")) {
          await applyCreditTopUp(session);
          break;
        }

        if (kind === "pro_subscription" || session.metadata?.plan_id === pro.PRO.id) {
          if (session.subscription) {
            const sub = await stripe.subscriptions.retrieve(session.subscription);
            await applyProSubscription(stripe, sub, event.type);
          }
          break;
        }

        const userId = session.metadata?.user_id;
        const planId = session.metadata?.plan_id;
        if (userId && planId) {
          const subscriptionId = session.subscription;
          let data = {};
          if (subscriptionId) {
            const sub = await stripe.subscriptions.retrieve(subscriptionId);
            data = {
              stripe_subscription_id: sub.id,
              stripe_customer_id: session.customer,
              plan_id: planId,
              status: sub.status,
              sc_metered: planId === "payg",
              current_period_start: new Date(sub.current_period_start * 1000).toISOString(),
              current_period_end: new Date(sub.current_period_end * 1000).toISOString(),
              updated_at: new Date().toISOString(),
            };
          } else {
            data = {
              stripe_customer_id: session.customer,
              plan_id: planId,
              status: "active",
              sc_metered: planId === "payg",
              updated_at: new Date().toISOString(),
            };
          }
          await persistSubscription(userId, data);
        }
        break;
      }
      case "customer.subscription.trial_will_end": {
        const sub = event.data.object;
        if (pro.isProSubscription(sub)) await applyProSubscription(stripe, sub, event.type);
        break;
      }
      case "customer.subscription.updated":
      case "customer.subscription.created": {
        const sub = event.data.object;
        if (pro.isProSubscription(sub)) {
          await applyProSubscription(stripe, sub, event.type);
          break;
        }
        const priceId = sub.items?.data?.[0]?.price?.id;
        let planId = sub.metadata?.plan_id || getPlanByPriceId(priceId)?.id || "free";
        if (planId === "free" && priceId) {
          const mapped = getPlanByPriceId(priceId);
          if (mapped?.id && mapped.id !== "free") planId = mapped.id;
        }
        if (getPlanByPriceId(priceId)?.id === "payg") planId = "payg";
        const customer = await stripe.customers.retrieve(sub.customer);
        const userId = sub.metadata?.user_id || customer.metadata?.user_id;
        if (userId) {
          await persistSubscription(userId, {
            stripe_customer_id: sub.customer,
            stripe_subscription_id: sub.id,
            plan_id: planId,
            status: sub.status,
            sc_metered: planId === "payg",
            cancel_at_period_end: sub.cancel_at_period_end || false,
            current_period_start: new Date(sub.current_period_start * 1000).toISOString(),
            current_period_end: new Date(sub.current_period_end * 1000).toISOString(),
            updated_at: new Date().toISOString(),
          });
        }
        break;
      }
      case "customer.subscription.deleted": {
        const sub = event.data.object;
        if (pro.isProSubscription(sub)) {
          await applyProSubscription(stripe, sub, event.type);
          break;
        }
        const customer = await stripe.customers.retrieve(sub.customer);
        const userId = sub.metadata?.user_id || customer.metadata?.user_id;
        if (userId) {
          await persistSubscription(userId, {
            stripe_customer_id: sub.customer,
            stripe_subscription_id: sub.id,
            plan_id: "free",
            status: "canceled",
            sc_metered: false,
            updated_at: new Date().toISOString(),
          });
        }
        break;
      }
      case "invoice.paid": {
        await require("./_lib/ambassadors")
          .notifyFirstSale(stripe, event.data.object)
          .catch((err) => console.warn("ambassador sale mail skipped:", err.message || err));
        break;
      }
      case "payment_intent.succeeded": {
        // Auto-recharge credits balance when charged off-session (idempotent via PI id in credited list)
        const pi = event.data.object;
        if (pi.metadata?.kind === "credit_auto_recharge" && pi.metadata?.user_id) {
          if (pi.metadata?.sc_credited === "true") break;
          const fakeSession = {
            id: `pi_${pi.id}`,
            metadata: {
              user_id: pi.metadata.user_id,
              kind: "credit_auto_recharge",
              // credit_usd metadata is informational only — applyCreditTopUp uses amount_total
              credit_usd: pi.metadata.credit_usd,
              auto_recharge: "true",
            },
            payment_status: "paid",
            customer: pi.customer,
            payment_intent: pi.id,
            amount_total: pi.amount,
          };
          await applyCreditTopUp(fakeSession);
        }
        break;
      }
      default:
        break;
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error("Webhook error:", err?.message || err);
    const status = err?.status === 413 ? 413 : undefined;
    const msg = String(err?.message || err || "");
    const isSig =
      /signature|No signatures found|Invalid signature|payload/i.test(msg) ||
      err?.type === "StripeSignatureVerificationError";
    if (status === 413) {
      return res.status(413).json({ detail: "Webhook body too large" });
    }
    // Never echo raw internal errors to an unauthenticated Stripe caller.
    return res.status(isSig ? 400 : 500).json({
      detail: isSig ? "Invalid webhook" : "Webhook processing failed",
    });
  }
};
