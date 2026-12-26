"use strict";

/**
 * For tests that keep one claims object per account: the view createCreditBilling reads
 * (spendable balance plus the gateway record's fields). Applies a record change to that view.
 */
const RECORD_FIELDS = ["sc_cp_spent_usd", "sc_cp_day", "sc_cp_cap"];

function patchView(view, mutator) {
  const record = {};
  for (const k of RECORD_FIELDS) if (view?.[k] !== undefined) record[k] = view[k];
  const next = mutator({ ...record });
  const out = { ...view };
  for (const k of RECORD_FIELDS) delete out[k];
  const charged = (next.sc_cp_spent_usd || 0) - (record.sc_cp_spent_usd || 0);
  if (charged) out.sc_credit_balance_usd = Math.round((out.sc_credit_balance_usd - charged) * 1e6) / 1e6;
  return Object.assign(out, next);
}

module.exports = { patchView };
