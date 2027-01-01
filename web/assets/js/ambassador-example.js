/** Made-up numbers for /ambassadors/dashboard?example, so people can look around before applying. */
export function example() {
  const DAY = 86400, now = Math.floor(Date.now() / 1000), HOLD = 30 * DAY;
  // [days since they started, payments made, status]
  const people = [[3, 0, "trial"], [12, 1, "paying"], [19, 1, "paying"], [37, 2, "paying"], [45, 1, "ended"], [58, 2, "paying"], [71, 3, "paying"], [96, 4, "paying"], [103, 2, "ended"], [131, 5, "paying"], [164, 6, "paying"], [190, 7, "paying"]];
  const payments = people.flatMap(([ago, n]) => Array.from({ length: n }, (_, i) => {
    const paid_at = now - (ago - i * 30) * DAY;
    return { paid_at, ready_at: paid_at + HOLD, cents: 300 };
  })).sort((a, b) => b.paid_at - a.paid_at);
  const sum = (list) => list.reduce((t, p) => t + p.cents, 0);
  const earned = sum(payments), pending = sum(payments.filter((p) => p.ready_at > now));
  const payouts = [35, 65, 95].map((ago) => ({ at: now - ago * DAY, ago }));
  // Each payout sends what had cleared by then and hadn't been sent yet.
  let before = 0;
  for (const p of payouts.slice().reverse()) {
    const cleared = sum(payments.filter((x) => x.ready_at <= p.at));
    p.cents = cleared - before;
    before = cleared;
  }
  const sent = payouts.filter((p) => p.cents > 0).map(({ at, cents }) => ({ at, cents })), paid = before;
  const days = (values) => values.map((n, i) => ({ day: new Date((now - (29 - i) * DAY) * 1000).toISOString().slice(0, 10), n }));
  const visits = [4, 6, 3, 5, 9, 7, 4, 3, 21, 34, 18, 11, 9, 7, 6, 8, 5, 4, 7, 12, 27, 16, 10, 8, 6, 7, 9, 5, 8, 6];
  const joins = [0, 1, 0, 0, 1, 0, 0, 0, 2, 3, 1, 1, 0, 1, 0, 0, 1, 0, 0, 1, 2, 2, 0, 1, 0, 0, 1, 0, 1, 0];
  return {
    ambassador: { code: "yourname", link: "https://www.supercompress.dev/c/yourname", status: "active", credits_m: 250, payout_email: "you@example.com", payouts: sent },
    stats: {
      trialing: 1, paying: people.filter((p) => p[2] === "paying").length, customers_paid: people.length - 1,
      earned_cents: earned, pending_cents: pending, paid_out_cents: paid, balance_cents: earned - pending - paid, payable_cents: earned - pending - paid,
      payments, customers: people.map(([ago, n, status]) => ({ since: now - ago * DAY, status, payments: n, cents: n * 300 })),
    },
    visitors: { total: 1184, days: days(visits), sources: [{ name: "youtube", n: 612 }, { name: "x", n: 238 }, { name: "newsletter", n: 147 }] },
    signups: { total: 86, days: days(joins) },
    credits: { used: 41_300_000, allowance: 251_000_000 },
  };
}
