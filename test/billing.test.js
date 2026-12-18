// Plans & billing: the standard price ($19.99 for 5 drivers who ran the company's own loads, +$20 per 5 more), the 30-day trial,
// and carriers riding free on loads a broker or shipper gives them ("Sponsored"). Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-billing-'));
process.env.HAULPROOF_TRIALS = 'on';   // these tests check the trials; 'Free for now' is tested at the end
const { db } = require('../db');
require('../aiplace');   // makes the ai_usage table the bill reads
const { billingOf, tierPrice, listBilling, summary } = require('../billing');

const DAY = 864e5, NOW = Date.now();
const id = () => crypto.randomUUID();
function org(name, kind, extra) {
  const o = Object.assign({ id: id(), name, kind, deviceKey: id(), active: 1, createdAt: NOW - 3 * DAY }, extra || {});
  const cols = Object.keys(o);
  db.prepare(`INSERT INTO orgs (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => o[c]));
  return o.id;
}
function load(orgId, carrierId, driverName, createdAt) {
  db.prepare(`INSERT INTO loads (id, orgId, carrierId, driverName, poNumber, createdAt) VALUES (?,?,?,?,?,?)`)
    .run(id(), orgId, carrierId || null, driverName || null, 'PO-' + Math.random().toString(36).slice(2, 8), createdAt || NOW);
}
const row = (rows, orgId) => rows.find(r => r.orgId === orgId);

test('standard price: $19.99 for up to 5 drivers, then $20 per 5 more (10 → $39.99, 15 → $59.99)', () => {
  assert.deepStrictEqual(tierPrice(0), { priceUsd: 19.99, includedDrivers: 5 });
  assert.deepStrictEqual(tierPrice(5), { priceUsd: 19.99, includedDrivers: 5 });
  assert.deepStrictEqual(tierPrice(6), { priceUsd: 39.99, includedDrivers: 10 });
  assert.strictEqual(tierPrice(15).priceUsd, 59.99);
  assert.strictEqual(tierPrice(25).priceUsd, 99.99);
});

test('a paid company is billed on drivers who ran its own loads, not its whole list', () => {
  const b = billingOf({ kind: 'customer', billingPlan: 'paid', drivers: 40, activeDrivers: 7, createdAt: NOW - 90 * DAY }, NOW);
  assert.strictEqual(b.monthUsd, 39.99);
  assert.strictEqual(b.drivers, 7);
  assert.strictEqual(b.rosterDrivers, 40);
  assert.strictEqual(b.customPrice, false);
});

test('a price typed on a company keeps its own deal (price + extra drivers on its list)', () => {
  const b = billingOf({ kind: 'customer', billingPlan: 'paid', priceUsd: 50, includedDrivers: 10, extraDriverUsd: 3, drivers: 12, activeDrivers: 2 }, NOW);
  assert.strictEqual(b.monthUsd, 56);
  assert.strictEqual(b.customPrice, true);
});

test('new companies get 30 days; companies from before the change keep 60', () => {
  const fresh = billingOf({ kind: 'customer', createdAt: new Date(2026, 11, 20).getTime() }, new Date(2026, 11, 21).getTime());
  assert.strictEqual(fresh.trialDaysLeft, 29);
  const older = billingOf({ kind: 'customer', createdAt: new Date(2026, 11, 1).getTime() }, new Date(2026, 11, 2).getTime());
  assert.strictEqual(older.trialDaysLeft, 59);
});

test('a carrier with only broker/shipper loads is Sponsored and owes nothing', () => {
  const b = billingOf({ kind: 'carrier', billingPlan: 'trial', trialEndsAt: NOW - 10 * DAY, activeDrivers: 0 }, NOW);
  assert.strictEqual(b.plan, 'sponsored');
  assert.strictEqual(b.monthUsd, 0);
  assert.strictEqual(b.trialDaysLeft, null);
});

test('a carrier\'s trial runs 30 days from its first own load, even past an older trial date', () => {
  const first = NOW - 5 * DAY;
  const b = billingOf({ kind: 'carrier', billingPlan: 'trial', trialEndsAt: NOW - 10 * DAY, firstOwnLoadAt: first }, NOW);
  assert.strictEqual(b.plan, 'trial');
  assert.strictEqual(b.trialEndsAt, first + 30 * DAY);
  assert.strictEqual(b.trialDaysLeft, 25);
  // Set to Paid by the master admin: billed on its own loads' drivers only.
  const paid = billingOf({ kind: 'carrier', billingPlan: 'paid', firstOwnLoadAt: first, activeDrivers: 3 }, NOW);
  assert.strictEqual(paid.monthUsd, 19.99);
});

test('listBilling: broker loads never count toward the carrier; its own loads do', () => {
  const broker = org('ACME BROKERAGE', 'broker');
  const sponsored = org('WIDGET HAULERS', 'carrier', { billingPlan: 'trial' });
  const selfRun = org('ROADRUNNER FREIGHT', 'carrier', { billingPlan: 'paid' });
  for (let i = 0; i < 8; i++) load(broker, sponsored, 'Driver ' + i);
  load(broker, selfRun, 'Sam');
  ['Ann', 'Bob', 'ann ', 'Cy', 'Dee', 'Eve', 'Flo'].forEach(n => load(selfRun, null, n));   // "ann " is Ann again
  load(selfRun, null, 'Old Guy', new Date(new Date().getFullYear(), new Date().getMonth() - 1, 15).getTime());   // last month

  const rows = listBilling();
  const s = row(rows, sponsored), r = row(rows, selfRun);
  assert.strictEqual(s.plan, 'sponsored');
  assert.strictEqual(s.sponsoredLoads, 8);
  assert.strictEqual(s.monthUsd, 0);
  assert.strictEqual(r.activeDrivers, 6);
  assert.strictEqual(r.monthUsd, 39.99);
  assert.strictEqual(r.sponsoredLoads, 1);
  assert.strictEqual(summary(rows).sponsored >= 1, true);
});

// ---- Sales tax ----
const salestax = require('../salestax');

test('sales tax: only in a taxable state we are registered in, with a rate, and not exempt', () => {
  process.env.HAULPROOF_TAX_STATES = 'TX, OH';
  try {
    assert.strictEqual(salestax.taxOn({ state: 'MO', taxRatePct: 8 }, 100).reason, 'Not taxable in MO');
    assert.strictEqual(salestax.taxOn({ state: 'PA', taxRatePct: 6 }, 100).reason, 'Not registered in PA');
    assert.strictEqual(salestax.taxOn({ state: 'OH', taxRatePct: null }, 100).reason, 'No tax rate set');
    assert.strictEqual(salestax.taxOn({ state: 'OH', taxRatePct: 7.25, taxExempt: 1 }, 100).taxUsd, 0);
    assert.strictEqual(salestax.taxOn({ state: 'oh', taxRatePct: 7.25 }, 100).taxUsd, 7.25);
    // Texas taxes 80% of a data-processing charge: 8.25% of $80 = $6.60.
    assert.strictEqual(salestax.taxOn({ state: 'TX', taxRatePct: 8.25 }, 100).taxUsd, 6.6);
  } finally { delete process.env.HAULPROOF_TAX_STATES; }
});

test('sales tax: nexus watch warns as a taxable state nears $100,000 a year', () => {
  const rows = [
    ...Array.from({ length: 20 }, (_, i) => ({ orgId: 'tx' + i, plan: 'paid', state: 'TX', monthUsd: 399.99 })),   // ~$96k/yr
    { orgId: 'mo', plan: 'paid', state: 'MO', monthUsd: 19.99 },
    { orgId: 'kid', plan: 'paid', state: 'TX', monthUsd: 50, billedToId: 'tx0' },   // counted on its parent's bill
    { orgId: 'trial', plan: 'trial', state: 'TX', monthUsd: 0 },
  ];
  const w = salestax.nexusWatch(rows), tx = w.find(x => x.state === 'TX'), mo = w.find(x => x.state === 'MO');
  assert.strictEqual(tx.companies, 20);
  assert.strictEqual(tx.warn, true);
  assert.strictEqual(tx.nexusPct, 120);   // 20 companies × 12 months = 240 sales ≥ 200
  assert.strictEqual(mo.warn, false);      // Missouri doesn't tax SaaS
});

test('sales tax lands on the bill and the invoice total', () => {
  process.env.HAULPROOF_TAX_STATES = 'OH';
  try {
    const oh = org('BUCKEYE CARTAGE', 'customer', { billingPlan: 'paid', state: 'OH', taxRatePct: 7.5 });
    load(oh, null, 'Ann'); load(oh, null, 'Bob');
    const r = row(listBilling(), oh);
    assert.strictEqual(r.monthUsd, 19.99);
    assert.strictEqual(r.taxUsd, 1.5);
    assert.strictEqual(r.totalUsd, 21.49);
  } finally { delete process.env.HAULPROOF_TAX_STATES; }
});

test('free for now (trials off): trial companies and sponsored carriers are Free with no trial clock; Paid stays Paid', () => {
  const { OPTIONS } = require('../billing');
  OPTIONS.freeForNow = true;
  try {
    const ended = billingOf({ kind: 'customer', billingPlan: 'trial', trialEndsAt: NOW - 5 * DAY, activeDrivers: 4 }, NOW);
    assert.strictEqual(ended.plan, 'free');
    assert.strictEqual(ended.trialDaysLeft, null);
    assert.strictEqual(ended.monthUsd, 0);
    assert.strictEqual(billingOf({ kind: 'customer', createdAt: NOW }, NOW).plan, 'free');
    assert.strictEqual(billingOf({ kind: 'carrier', billingPlan: 'trial' }, NOW).plan, 'free');
    assert.strictEqual(billingOf({ kind: 'customer', billingPlan: 'paid', activeDrivers: 2 }, NOW).plan, 'paid');
    const s = summary();
    assert.strictEqual(s.onTrial, 0);
    assert.strictEqual(s.endingSoon.length + s.ended.length, 0);
  } finally { OPTIONS.freeForNow = false; }
});
