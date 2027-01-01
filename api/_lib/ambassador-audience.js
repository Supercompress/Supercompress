"use strict";

/**
 * Who an ambassador's link brought in: new visitors and signups, as daily counts only.
 *
 * Visitors: affiliate-track.js pings once per browser, the first time it opens a creator link.
 * Counts are buffered here and written every 30 seconds to ambv_<code>, a stub Auth user like
 * amb_<code> (ambassadors.js), so a payout record never competes with them for 1000 bytes.
 * Nothing about the visitor is stored. IPs are only held in memory, hashed, to cap repeats.
 *
 * Signups: counted from sc_ref on real accounts, so they can't drift or be inflated by a ping.
 */
const crypto = require("crypto");

const SOURCES = ["youtube", "x", "linkedin", "instagram", "tiktok", "newsletter", "blog", "podcast", "github", "talk"];
const KEEP_DAYS = 30;
const FLUSH_MS = 30_000;
const ACTIVE_MS = 5 * 60_000;
const SCAN_MS = 10 * 60_000;
const PER_IP_PER_DAY = 5; // an office shares an IP; a script hitting refresh shouldn't count
const BOT = /bot|crawl|spider|slurp|preview|headless|facebookexternalhit|curl|python|wget/i;

const auth = () => require("firebase-admin").auth();
const today = (ms = Date.now()) => Math.floor(ms / 86_400_000);
const visitUid = (code) => `ambv_${code}`;
const isoDay = (n) => new Date(n * 86_400_000).toISOString().slice(0, 10);

const buffer = new Map(); // code -> { n, s: { source: n } }
const active = new Map(); // code -> { at, ok }
let seen = new Map(); // hash -> count, for seenDay only
let seenDay = 0;
let timer = null;

async function knownActive(code) {
  const hit = active.get(code);
  if (hit && Date.now() - hit.at < ACTIVE_MS) return hit.ok;
  const ok = await require("./ambassadors").isActive(code);
  if (active.size > 5000) active.clear();
  active.set(code, { at: Date.now(), ok });
  return ok;
}

/** Count one new visitor. Returns whether it counted. */
async function recordVisit({ ref, source, ip = "", agent = "" }) {
  const code = require("./ambassadors").normalizeCode(ref);
  if (!code || BOT.test(agent)) return false;
  if (!(await knownActive(code))) return false;
  if (seenDay !== today() || seen.size > 50_000) { seen = new Map(); seenDay = today(); }
  const key = crypto.createHash("sha256").update(`${ip}|${code}`).digest("base64url").slice(0, 16);
  const times = seen.get(key) || 0;
  if (times >= PER_IP_PER_DAY) return false;
  seen.set(key, times + 1);

  const row = buffer.get(code) || { n: 0, s: {} };
  row.n += 1;
  if (SOURCES.includes(source)) row.s[source] = (row.s[source] || 0) + 1;
  buffer.set(code, row);
  if (!timer) {
    timer = setTimeout(() => flush(), FLUSH_MS);
    timer.unref?.();
  }
  return true;
}

/** Write buffered counts. Also called on shutdown, so a deploy doesn't lose the last 30 seconds. */
async function flush() {
  clearTimeout(timer);
  timer = null;
  const rows = [...buffer];
  buffer.clear();
  for (const [code, row] of rows) {
    try {
      await auth().createUser({ uid: visitUid(code) }).catch((err) => {
        if (err.code !== "auth/uid-already-exists") throw err;
      });
      await require("./billing-ledger").patchUserClaims(visitUid(code), (live) => {
        const v = live.sc_amb_v || { t: 0, d: {}, s: {} };
        const day = today();
        const d = Object.fromEntries(Object.entries(v.d).filter(([k]) => Number(k) > day - KEEP_DAYS));
        d[day] = (d[day] || 0) + row.n;
        const s = { ...v.s };
        for (const [k, n] of Object.entries(row.s)) s[k] = (s[k] || 0) + n;
        return { ...live, sc_amb_v: { t: v.t + row.n, d, s } };
      });
    } catch (err) {
      console.warn("ambassador visits not saved:", code, err.message || err);
    }
  }
}

async function visits(code) {
  let v = { t: 0, d: {}, s: {} };
  try {
    v = (await auth().getUser(visitUid(code))).customClaims?.sc_amb_v || v;
  } catch (err) {
    if (err.code !== "auth/user-not-found") throw err;
  }
  const waiting = buffer.get(code);
  const end = today();
  const n = (day) => (v.d[day] || 0) + (day === end ? waiting?.n || 0 : 0);
  const sources = { ...v.s };
  for (const [k, c] of Object.entries(waiting?.s || {})) sources[k] = (sources[k] || 0) + c;
  return {
    total: v.t + (waiting?.n || 0),
    days: Array.from({ length: KEEP_DAYS }, (_, i) => end - KEEP_DAYS + 1 + i).map((day) => ({ day: isoDay(day), n: n(day) })),
    sources: Object.entries(sources).map(([name, count]) => ({ name, n: count })).sort((a, b) => b.n - a.n),
  };
}

// ponytail: one pass over every account, shared by all ambassadors for 10 minutes. Move to a
// counter written at signup if the account list grows past tens of thousands.
let scan = null;
async function allSignups() {
  if (scan && Date.now() - scan.at < SCAN_MS) return scan.byCode;
  const at = Date.now();
  const byCode = (async () => {
    const map = new Map();
    let pageToken;
    do {
      const page = await auth().listUsers(1000, pageToken);
      for (const u of page.users) {
        const code = u.customClaims?.sc_ref;
        if (!code) continue;
        const made = Date.parse(u.metadata?.creationTime || "") || 0;
        map.set(code, [...(map.get(code) || []), { uid: u.uid, day: today(made) }]);
      }
      pageToken = page.pageToken;
    } while (pageToken);
    return map;
  })();
  scan = { at, byCode };
  byCode.catch(() => { scan = null; });
  return byCode;
}

async function signups(code, ownerUid) {
  const rows = ((await allSignups()).get(code) || []).filter((r) => r.uid !== ownerUid);
  const end = today();
  return {
    total: rows.length,
    days: Array.from({ length: KEEP_DAYS }, (_, i) => end - KEEP_DAYS + 1 + i)
      .map((day) => ({ day: isoDay(day), n: rows.filter((r) => r.day === day).length })),
  };
}

const resetForTests = () => { buffer.clear(); active.clear(); seen.clear(); scan = null; };

module.exports = { SOURCES, recordVisit, flush, visits, signups, resetForTests };
