# Black Friday · 1B tokens sale + Pro trial paywall

Branch `feat/bf-trial-paywall` (worktree `~/Downloads/sc-bf-sale`). The control plane is **not** part of this launch (its flags stay off); the Pro gate in `cp-billing.js` only matters once it launches.

## What ships

| | |
|---|---|
| **Pro** | $10/month, 100M compressed tokens included, overage from prepaid credits at $0.10 / 1M |
| **Trial** | 7 days, card required, 25M tokens during the trial, auto-renew on by default, one trial per account |
| **Sale** | 60% off the first 3 months ($4/mo). Starts Sun Nov 29, 12:00am PT; ends Sun Dec 6, 12:00am PT (end of Sat Dec 5) |
| **Paywall** | Accounts created on or after the sale start get no free allowance and must start the trial (or buy credits). Older accounts keep 1M/month. Nobody is told the free tier changed |
| **Gateway** | Control-plane model calls need Pro (trial counts) on top of credits: `402 pro_required` |

Cancel is easy everywhere: the dashboard Pro card has **Cancel trial / Cancel Pro** and **Turn auto-renew on**, the plain `cancel`/`reactivate` billing actions route to Pro, and the Stripe portal still works. A trial canceled before it ends is never charged. Onboarding has an **Auto-renew** checkbox (on by default). Unticking it sets `cancel_at_period_end` once, via the webhook.

## Code map

- `api/_lib/pro-plan.js`: config, sale window, cohort, Pro claims (`sc_pro`, `sc_pro_end`, `sc_pro_sub`, `sc_pro_cancel`, `sc_trial_used`, `sc_paywall`), Stripe price and coupon find-or-create
- `api/_lib/stripe.js` `freeAllowance()`: Pro 100M (trial 25M), paywall cohort 0, otherwise 1M
- `api/billing.js`: `start_pro_trial`, `sync_pro`, `cancel_pro`, `reactivate_pro`; GET adds `pro`, `pro_offer`, `trial_required`
- `api/billing-webhook.js`: Pro subscription events only touch `sc_pro*` claims (never `sc_plan` or wallets); `trial_will_end` sends the reminder email
- `api/_lib/cp-billing.js`: gateway Pro gate
- `web/assets/js/dashboard-onboarding.js`: last step is the trial paywall; prepaid credits are a secondary option
- `web/assets/js/dashboard-api.js`: Pro card in Billing
- `web/assets/js/site-chrome.js`: sale bar (date-gated, dismissible)
- `web/index.html`: pricing lines and FAQ schema now say trial and Pro (H1 and title untouched)
- `scripts/send-bf-sale-email.js` + `api/_lib/bf-sale-mail.js`: the email blast

## Kill switches (env on the API)

- `SC_PAYWALL=0`: new accounts get 1M free again
- `SC_PRO_SALE=0`: sale off now (the coupon's `redeem_by` also stops it at the end date)
- `SC_CP_REQUIRE_PRO=0`: gateway accepts credits without Pro
- `SC_PRO_SALE_START`, `SC_PRO_SALE_END`, `SC_PAYWALL_START`: move the windows
- `STRIPE_PRICE_SC_PRO`: pin an existing price instead of find-or-create by lookup key `sc_pro_monthly_v1`

## Launch checklist (needs the go-ahead)

1. **Stripe (live)**: add `customer.subscription.trial_will_end` to the webhook endpoint's events (created/updated/deleted and checkout.session.completed are already there). In the Billing portal settings, check that "cancel subscription" is enabled.
2. **Test mode first**: run `start_pro_trial` with a test key, complete Checkout with `4242…`, confirm `sc_pro=trialing`, cancel, reactivate, and confirm the price `sc_pro_monthly_v1` and coupon `SC_BF1B_60_3MO` were created.
3. **Deploy the API** (Fly `supercompress-api` + Vercel functions) from a clean checkout of this branch merged to main.
4. **Deploy the site** (`web/`). The sale bar and copy only appear inside the window.
5. **Email**: `node scripts/send-bf-sale-email.js` (dry run), then `--preview you@…`, then `SC_BF_EMAIL_ENABLED=1 … --send`. Send `launch` Sun Nov 29 ~9am PT and `--stage midweek` Wed Dec 2 ~9am PT.

## Promo videos (3)

Facts used: 1,049,641,838 tokens processed, 528M saved, 603 signups (`/api/stats`, 2026-11-28); 64.1% less context and 24/24 evidence kept on the coding-agent benchmark (live landing page). Offer: Pro 60% off for 3 months ($4/mo, normally $10), 100M tokens/month, 7-day free trial, cancel anytime, ends Sat Dec 5 11:59pm PT. Don't mention the free tier or the gateway.

### 1 · "One billion" (announcement, post Sun Nov 29, ~40s)

**[Black screen. A counter ticks up fast and lands on 1,000,000,000]**
One billion tokens.

**[Face cam]**
That's how much SuperCompress has processed. Over a billion tokens, from more than six hundred developers, in a few months.

**[Screen: a long failing-test log, then the same log collapsed to the error lines]**
Every one of those was something a coding agent had to read: build logs, test output, stack traces. SuperCompress keeps the error and the failing test and drops the rest. More than half a billion tokens never had to reach a model.

**[Face cam, lean in]**
So we're celebrating. Through Saturday, SuperCompress Pro is sixty percent off. Four dollars a month for your first three months.

**[Price card: ~~$10~~ $4/mo · 7-day free trial]**
And you pay nothing today. Start a seven-day free trial and cancel anytime.

**[End card: supercompress.dev · "60% off Pro · ends Sat Dec 5"]**
A billion tokens in. Let's do the next billion together. Link's below.

### 2 · "Watch the context shrink" (demo, post Tue Dec 1, ~45s)

**[Screen recording: Claude Code or Cursor running a test suite that fails, output scrolling]**
This is what your coding agent sees when a test run fails. Thousands of lines. Most of it is noise.

**[Same run with SuperCompress on: short output, error and failing test highlighted]**
Same run with SuperCompress. The error, the failing test, the line it points at. That's what your agent actually needed.

**[Face cam]**
On our coding-agent benchmark that's sixty-four percent less context, and the evidence the agent needed was kept in twenty-four out of twenty-four cases. Less noise means your agent stays sharp longer and your bill goes down.

**[Screen: `npx supercompress-proxy setup`, one command]**
Setup is one command. It works with Claude Code, Cursor, Codex, MCP or your own app.

**[Price card: ~~$10~~ $4/mo for 3 months · 7-day free trial]**
For Black Friday, Pro is sixty percent off: four dollars a month for three months, a hundred million tokens a month, and a seven-day free trial. Ends Saturday.

**[End card: supercompress.dev]**

### 3 · "The math" (last push, post Thu Dec 3 or Fri Dec 4, ~30s)

**[Face cam, direct, no music intro]**
Quick math. Your agent reads a ton of logs it doesn't need, and you pay for every token of it.

**[Text on screen: 100M tokens / month · $4]**
SuperCompress Pro compresses a hundred million tokens a month, and this week it's four dollars a month for your first three months.

**[Face cam]**
That's sixty percent off, and it starts with a seven-day free trial, so you pay nothing today. If it doesn't pay for itself, cancel in two clicks.

**[Text on screen: "Ends Saturday 11:59pm PT"]**
After Saturday it's back to ten dollars. Link's below.

**[End card: supercompress.dev · "60% off Pro · ends Sat Dec 5"]**

## Email

Plain-text founder note, matching every other SuperCompress email (lands in Primary). The source of truth is `api/_lib/bf-sale-mail.js`.

Subject A/B/C, bucketed per address: **We just hit 1 billion tokens** · **1,000,000,000 tokens (and 60% off)** · **A billion tokens later, a thank-you**

Wednesday Dec 2 (`--stage midweek`, skips anyone who already started a trial), subject A/B: **60% off Pro ends Saturday** · **What 100M tokens a month looks like**
