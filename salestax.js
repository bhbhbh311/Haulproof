// Sales tax on HaulProof subscriptions (software as a service sold to businesses).
//
// HaulProof only charges tax in a state once it is REGISTERED to collect there (env HAULPROOF_TAX_STATES, e.g. "TX,OH").
// It must register when it has nexus: its home state (Missouri, which does not tax SaaS) or, elsewhere, once its sales
// into that state pass the state's economic-nexus line (most states: $100,000 a year; some also count 200 sales).
// Plans & billing shows a "nexus watch" so we see that coming. Rates differ by city, so the rate for each company is
// typed on it in Plans & billing (or comes from Stripe Tax once that is turned on).
//
// The list below is how each state treats hosted software sold to a BUSINESS, as of 12/2026 (TaxJar and TaxesLedger
// 2026 SaaS guides). It is a starting point, not tax advice: confirm a state with the accountant before registering.
const SAAS_TAX = {
  AL: { taxable: true },
  AZ: { taxable: true, note: 'Transaction privilege tax; city rates stack' },
  CT: { taxable: true, note: '1% for business use (not the 6.35% general rate)', suggestRatePct: 1 },
  DC: { taxable: true },
  HI: { taxable: true, note: 'General excise tax on the seller, usually passed on' },
  IA: { taxable: false, note: 'Exempt for a business using it in its business (keep their exemption certificate)' },
  KY: { taxable: true },
  LA: { taxable: true, note: 'Digital products since 2025; parish rates stack' },
  MD: { taxable: true, note: '3% for business (enterprise) use', suggestRatePct: 3 },
  MA: { taxable: true },
  NM: { taxable: true, note: 'Gross receipts tax on the seller, usually passed on' },
  NY: { taxable: true, note: 'State plus local rates' },
  OH: { taxable: true, note: 'Taxable for business use (personal use is exempt)' },
  PA: { taxable: true },
  RI: { taxable: true },
  SC: { taxable: true },
  SD: { taxable: true },
  TN: { taxable: true },
  TX: { taxable: true, share: 0.8, note: 'Data processing: only 80% of the charge is taxed' },
  UT: { taxable: true },
  WA: { taxable: true, note: 'Digital automated service; local rates stack' },
  WV: { taxable: true },
  // Sources disagree: check before registering.
  VT: { taxable: true, unsure: true, note: 'Sources disagree: confirm with Vermont' },
  // Not taxable at the state level for hosted software, but watch these:
  CA: { taxable: false, note: 'Not taxed in 2026; reported to become taxable 1/1/2027' },
  CO: { taxable: false, note: 'State exempt until 2027; Denver and other home-rule cities tax it' },
  IL: { taxable: false, note: 'State exempt; Chicago charges its lease tax on cloud software' },
  MO: { taxable: false, note: 'Home state: SaaS is not taxable (12 CSR 10-109.050)' },
};
const NEXUS_SALES_USD = 100000, NEXUS_SALES_COUNT = 200;

function info(state) {
  const st = String(state || '').trim().toUpperCase();
  return { state: st || null, ...(SAAS_TAX[st] || { taxable: false }) };
}
function registeredStates() {
  return String(process.env.HAULPROOF_TAX_STATES || '').toUpperCase().split(/[^A-Z]+/).filter(Boolean);
}
// Tax on one company's bill. o: { state, taxExempt, taxRatePct }. Returns { taxUsd, taxRatePct, taxable, collecting, reason }.
function taxOn(o, amountUsd) {
  const t = info(o.state), rate = o.taxRatePct != null ? Number(o.taxRatePct) : null;
  const collecting = !!t.state && registeredStates().indexOf(t.state) >= 0;
  let reason = null;
  if (!t.state) reason = 'No state on file';
  else if (!t.taxable) reason = 'Not taxable in ' + t.state;
  else if (!collecting) reason = 'Not registered in ' + t.state;
  else if (o.taxExempt) reason = 'Tax exempt';
  else if (!(rate > 0)) reason = 'No tax rate set';
  const taxUsd = reason ? 0 : Math.round((Number(amountUsd) || 0) * (t.share || 1) * rate) / 100;
  return { taxUsd, taxRatePct: rate, taxable: !!t.taxable, collecting, reason, note: t.note || null, suggestRatePct: t.suggestRatePct || null, unsure: !!t.unsure };
}
// Yearly sales by state from this month's bills (monthly × 12) — an early warning, not a filing number.
function nexusWatch(rows) {
  const by = {};
  rows.filter(r => r.plan === 'paid' && !r.billedToId && r.state).forEach(r => {
    const st = String(r.state).toUpperCase(), b = by[st] || (by[st] = { state: st, companies: 0, monthlyUsd: 0 });
    b.companies++; b.monthlyUsd += (r.groupUsd != null ? r.groupUsd : r.monthUsd) || 0;
  });
  const reg = registeredStates();
  return Object.values(by).map(b => {
    const t = info(b.state), yearUsd = Math.round(b.monthlyUsd * 12 * 100) / 100, yearSales = b.companies * 12;
    const pct = Math.max(yearUsd / NEXUS_SALES_USD, yearSales / NEXUS_SALES_COUNT);
    return { ...b, yearUsd, yearSales, taxable: !!t.taxable, note: t.note || null, registered: reg.indexOf(b.state) >= 0,
      nexusPct: Math.round(pct * 100), warn: !!t.taxable && reg.indexOf(b.state) < 0 && pct >= 0.5 };
  }).sort((a, b) => b.nexusPct - a.nexusPct);
}

module.exports = { SAAS_TAX, NEXUS_SALES_USD, NEXUS_SALES_COUNT, info, registeredStates, taxOn, nexusWatch };
