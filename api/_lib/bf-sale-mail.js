"use strict";

/**
 * Black Friday · 1B tokens sale email (founder note, plain text like every other
 * SuperCompress email so it lands in Primary, not Promotions).
 *
 *   stage "launch"  — sale opens (send Sun Nov 29, ~9am PT)
 *   stage "midweek" — halfway nudge (send Wed Dec 2, ~9am PT); skips anyone who started a trial
 *
 * Figures come from /api/stats on 2026-11-28: 1,049,641,838 tokens processed,
 * 528,149,338 saved, 603 signups. Re-check before sending if a lot of time passes.
 */

const SITE = "https://www.supercompress.dev";

const SUBJECTS = {
  launch: [
    "We just hit 1 billion tokens",
    "1,000,000,000 tokens (and 60% off)",
    "A billion tokens later, a thank-you",
  ],
  midweek: [
    "60% off Pro ends Saturday",
    "What 100M tokens a month looks like",
  ],
};

function ctaUrl(stage, variant) {
  const params = new URLSearchParams({
    utm_source: "email",
    utm_medium: "email",
    utm_campaign: "bf1b",
    utm_content: `${stage}_${variant}`,
  });
  return `${SITE}/dashboard?${params.toString()}#billing`;
}

function launchText({ firstName, link }) {
  const hi = firstName ? `Hey ${firstName},` : "Hey,";
  return `${hi}

SuperCompress just passed 1,000,000,000 tokens.

That's a billion tokens of build logs, test output, stack traces and giant files that coding agents didn't have to wade through. More than half a billion of them never reached a model at all. We got here because 600+ developers plugged SuperCompress into Claude Code, Cursor and their own stacks. Thank you.

To celebrate, we're running our biggest deal ever, Black Friday through Saturday:

SuperCompress Pro is 60% off for 3 months. $4/month instead of $10.

Pro gets you:
- 100M compressed tokens every month
- Claude Code, Cursor, Codex, MCP and your own apps
- Keeps errors and failing tests, drops the noise

You don't pay anything today. Start with a 7-day free trial:
${link}

After the trial it renews at $4/month. If it isn't earning its spot, cancel in Billing before then and you won't be charged.

The deal ends Saturday, December 5 at 11:59pm PT.

Here's to the next billion.

Arjun
Founder, SuperCompress

P.S. If anything about SuperCompress bugs you, hit reply. I read every email.`;
}

function midweekText({ firstName, link }) {
  const hi = firstName ? `Hey ${firstName},` : "Hey,";
  return `${hi}

Quick follow-up on the 1-billion-tokens sale: SuperCompress Pro is 60% off until Saturday night, and then it's gone.

In case you haven't tried it yet, here's what Pro does for a coding agent. When a build fails or a test run spews thousands of lines, SuperCompress hands your agent the lines that matter: the error, the failing test, the line it points at. On our coding-agent benchmark that's 64.1% less context, with the evidence the agent needed kept in 24 of 24 cases. Your agent stays sharp further into the session.

Pro gives you 100M of those compressed tokens every month, in Claude Code, Cursor, Codex, MCP or your own apps.

The deal:
- $4/month for your first 3 months (normally $10)
- 7-day free trial, so you pay nothing today
- Cancel anytime in Billing, and you won't be charged if you cancel during the trial

Start the trial:
${link}

The sale ends Saturday, December 5 at 11:59pm PT.

Arjun

P.S. Already tried SuperCompress and something didn't click? Reply and tell me. I'd rather fix it than sell you on it.`;
}

/**
 * @param {{ stage?: "launch"|"midweek", variant?: number, firstName?: string, email: string }} opts
 */
function bfSaleCopy({ stage = "launch", variant = 0, firstName = "", email }) {
  const subjects = SUBJECTS[stage];
  if (!subjects) throw new Error(`unknown stage ${stage}`);
  const v = Math.abs(Number(variant) || 0) % subjects.length;
  const link = ctaUrl(stage, v);
  const text = stage === "midweek" ? midweekText({ firstName, link }) : launchText({ firstName, link });
  return { to: email, subject: subjects[v], text, variant: v, link };
}

/** Stable A/B bucket per address so retries never switch subject lines. */
function variantFor(email, stage = "launch") {
  const crypto = require("node:crypto");
  const n = SUBJECTS[stage]?.length || 1;
  const h = crypto.createHash("sha256").update(`bf1b:${stage}:${String(email).toLowerCase()}`).digest();
  return h[0] % n;
}

module.exports = { SUBJECTS, bfSaleCopy, variantFor, ctaUrl };
