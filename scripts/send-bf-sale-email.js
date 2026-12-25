#!/usr/bin/env node
"use strict";

/**
 * Black Friday · 1B tokens sale email.
 *
 *   node scripts/send-bf-sale-email.js                       # dry run: counts + 3 sample emails
 *   node scripts/send-bf-sale-email.js --stage midweek        # dry run of Wednesday's email
 *   node scripts/send-bf-sale-email.js --preview you@x.com    # send ONE copy to yourself
 *   SC_BF_EMAIL_ENABLED=1 node scripts/send-bf-sale-email.js --send [--cap 200]
 *
 * Safety:
 *   - dry run unless --send AND SC_BF_EMAIL_ENABLED=1
 *   - requires the reconciled suppression manifest (same as conversion mail) + unsubscribe signing key
 *   - skips: disabled, test/noreply addresses, sc_unsub, suppressed hashes, hard-blocked recipients,
 *     comped accounts, anyone with Pro active (and, for midweek, anyone who already started a trial)
 *   - a local sent ledger (SC_BF_EMAIL_STATE, default ~/.local/share/sc-bf-sale/sent-<stage>.json)
 *     makes reruns resume instead of double-sending; Resend idempotency keys cover a crash mid-send
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
}

const STAGE = String(arg("stage", "launch"));
const SEND = process.argv.includes("--send");
const PREVIEW_TO = arg("preview");
const CAP = Math.max(1, Math.min(2000, Number(arg("cap", 1000)) || 1000));
const DELAY_MS = Math.max(0, Number(arg("delay-ms", 600)) || 600);

const SKIP_EMAIL_RE = /noreply|no-reply|@example\.com$|\.example$|sc\.test\.|@test\.|\+test@/i;
const SERVICE_UID_RE = /^(sck_|sc_lnk_|sc_at_|sc_ac_|sc_aff_|sc_fnl_)/;

function statePath() {
  const dir = process.env.SC_BF_EMAIL_STATE_DIR || path.join(os.homedir(), ".local/share/sc-bf-sale");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `sent-${STAGE}.json`);
}

function loadSent() {
  try {
    return new Set(JSON.parse(fs.readFileSync(statePath(), "utf8")));
  } catch {
    return new Set();
  }
}

function saveSent(set) {
  const p = statePath();
  fs.writeFileSync(`${p}.tmp`, JSON.stringify([...set]));
  fs.renameSync(`${p}.tmp`, p);
}

function firstName(user) {
  const n = String(user.displayName || "").trim().split(/\s+/)[0] || "";
  return /^[A-Za-zÀ-ÿ'-]{2,20}$/.test(n) ? n[0].toUpperCase() + n.slice(1) : "";
}

function skipReason(user, { suppressed, sent, isHardBlocked, pro }) {
  if (!user || user.disabled) return "disabled";
  if (SERVICE_UID_RE.test(user.uid || "")) return "service_account";
  const email = String(user.email || "").trim().toLowerCase();
  if (!email.includes("@") || SKIP_EMAIL_RE.test(email)) return "no_email";
  const claims = user.customClaims || {};
  if (claims.sc_unsub) return "unsubscribed";
  if (suppressed.has(crypto.createHash("sha256").update(email).digest("hex"))) return "suppressed";
  if (isHardBlocked({ email, first_name: user.displayName || "" })) return "blocked";
  if (claims.sc_comped) return "comped";
  if (pro.isProActive(claims)) return "already_pro";
  if (STAGE === "midweek" && (claims.sc_trial_used || claims.sc_pro_sub)) return "already_trialed";
  if (sent.has(user.uid)) return "already_sent";
  return null;
}

async function main() {
  const { bfSaleCopy, variantFor } = require("../api/_lib/bf-sale-mail");
  const { sendViaResend } = require("../api/_lib/mail");
  const pro = require("../api/_lib/pro-plan");

  if (!["launch", "midweek"].includes(STAGE)) throw new Error("--stage must be launch or midweek");

  if (PREVIEW_TO) {
    if (!process.env.RESEND_API_KEY) throw new Error("RESEND_API_KEY missing");
    const out = [];
    const n = require("../api/_lib/bf-sale-mail").SUBJECTS[STAGE].length;
    for (let v = 0; v < n; v++) {
      const copy = bfSaleCopy({ stage: STAGE, variant: v, firstName: "Arjun", email: String(PREVIEW_TO) });
      const r = await sendViaResend({ to: copy.to, subject: `[preview ${v + 1}/${n}] ${copy.subject}`, text: copy.text });
      out.push({ subject: copy.subject, ok: r.ok, error: r.error || null });
    }
    console.log(JSON.stringify({ preview: PREVIEW_TO, stage: STAGE, results: out }, null, 2));
    return;
  }

  const { initFirebaseAdmin } = require("../api/_lib/auth");
  if (!initFirebaseAdmin()) throw new Error("firebase_admin_unavailable");
  const admin = require("firebase-admin");
  const { isHardBlockedRecipient, unsubUrlFor, unsubApiUrlFor } = require("../api/_lib/weekly");
  if (!process.env.WELCOME_DRAIN_SECRET?.trim()) throw new Error("unsubscribe_signing_key_missing");
  const suppressed = require("../api/_lib/mail-suppressions").reconciledMailSuppressions();

  const live = SEND && process.env.SC_BF_EMAIL_ENABLED === "1";
  if (SEND && !live) throw new Error("refusing to send: set SC_BF_EMAIL_ENABLED=1 as well as --send");
  if (live && !process.env.RESEND_API_KEY?.trim()) throw new Error("RESEND_API_KEY missing");

  const sent = loadSent();
  const result = { stage: STAGE, dry_run: !live, scanned: 0, eligible: 0, sent: 0, failed: 0, skipped: {}, by_variant: {} };
  const samples = [];
  let pageToken;
  outer: do {
    const page = await admin.auth().listUsers(1000, pageToken);
    for (const user of page.users) {
      result.scanned += 1;
      const why = skipReason(user, { suppressed, sent, isHardBlocked: isHardBlockedRecipient, pro });
      if (why) {
        result.skipped[why] = (result.skipped[why] || 0) + 1;
        continue;
      }
      result.eligible += 1;
      const email = String(user.email).trim().toLowerCase();
      const variant = variantFor(email, STAGE);
      result.by_variant[variant] = (result.by_variant[variant] || 0) + 1;
      const copy = bfSaleCopy({ stage: STAGE, variant, firstName: firstName(user), email });
      if (!live) {
        if (samples.length < 3) samples.push({ to: email.replace(/^(.).*(@.*)$/, "$1***$2"), subject: copy.subject, text: copy.text });
        continue;
      }
      if (result.sent >= CAP) break outer;
      const receipt = await sendViaResend({
        to: email,
        subject: copy.subject,
        text: copy.text,
        unsubUrl: unsubUrlFor(email),
        listUnsubscribeUrl: unsubApiUrlFor(email),
        idempotencyKey: `bf1b-${STAGE}-${crypto.createHash("sha256").update(user.uid).digest("hex").slice(0, 32)}`,
      });
      if (!receipt?.ok) {
        result.failed += 1;
        console.error(JSON.stringify({ failed: email.replace(/^(.).*(@.*)$/, "$1***$2"), error: receipt?.error }));
        if (result.failed >= 5) break outer; // stop on a pattern of failures; rerun resumes
        continue;
      }
      result.sent += 1;
      sent.add(user.uid);
      saveSent(sent);
      if (DELAY_MS) await new Promise((r) => setTimeout(r, DELAY_MS));
    }
    pageToken = page.pageToken;
  } while (pageToken);

  console.log(JSON.stringify(result, null, 2));
  if (!live) {
    for (const s of samples) {
      console.log(`\n──── sample to ${s.to}\nSubject: ${s.subject}\n\n${s.text}`);
    }
  }
  if (result.failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(JSON.stringify({ job: "bf-sale-email", error: err.message || String(err) }));
  process.exitCode = 1;
});
