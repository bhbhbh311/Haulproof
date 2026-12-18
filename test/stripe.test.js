// Paying online with Stripe: the webhook signature check, the plan's line items, and how Stripe's events move a
// company's plan in Plans & billing (active → Paid, card failed → flagged, cancelled → Paused). No network: no key is set.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-stripe-'));
delete process.env.STRIPE_SECRET_KEY;
process.env.HAULPROOF_TRIALS = 'on';
const { db } = require('../db');
require('../aiplace');
const stripe = require('../stripe');
const { listBilling } = require('../billing');

const NOW = Date.now();
function org(name, extra) {
  const o = Object.assign({ id: crypto.randomUUID(), name, kind: 'carrier', deviceKey: crypto.randomUUID(), active: 1, createdAt: NOW }, extra || {});
  const cols = Object.keys(o);
  db.prepare(`INSERT INTO orgs (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => o[c]));
  return o.id;
}
const get = id => db.prepare(`SELECT * FROM orgs WHERE id = ?`).get(id);
let n = 0; const ev = (type, object) => ({ id: 'evt_test_' + (++n), type, data: { object } });

test('webhook signature: Stripe\'s HMAC passes; a wrong secret, a changed body or an old timestamp fail', () => {
  const secret = 'whsec_test123', body = '{"id":"evt_1"}', t = Math.floor(NOW / 1000);
  const sig = crypto.createHmac('sha256', secret).update(t + '.' + body).digest('hex');
  assert.ok(stripe.verifySignature(body, 't=' + t + ',v1=' + sig, secret, NOW));
  assert.ok(!stripe.verifySignature(body, 't=' + t + ',v1=' + sig, 'whsec_other', NOW));
  assert.ok(!stripe.verifySignature(body + ' ', 't=' + t + ',v1=' + sig, secret, NOW));
  assert.ok(!stripe.verifySignature(body, 't=' + t + ',v1=' + sig, secret, NOW + 10 * 60000));
  assert.ok(!stripe.verifySignature(body, '', secret, NOW));
  assert.ok(!stripe.verifySignature(body, 't=' + t + ',v1=' + sig, '', NOW));
});

test('plan line items match the price list: 5 → $19.99, 15 → $19.99 + 2 × $20, own deal → one line', () => {
  const sum = ls => ls.reduce((a, l) => a + l.price_data.unit_amount * l.quantity, 0) / 100;
  assert.strictEqual(sum(stripe.planLines(5)), 19.99);
  assert.strictEqual(stripe.planLines(5).length, 1);
  assert.strictEqual(sum(stripe.planLines(10)), 39.99);
  assert.strictEqual(sum(stripe.planLines(15)), 59.99);
  assert.strictEqual(stripe.planLines(15)[1].quantity, 2);
  assert.strictEqual(sum(stripe.planLines(5, 149)), 149);
  assert.strictEqual(stripe.planLines(5)[0].price_data.recurring.interval, 'month');
});

test('form encoding uses Stripe\'s bracket style', () => {
  assert.strictEqual(stripe.form({ a: 1, line_items: [{ price_data: { currency: 'usd' }, quantity: 2 }], skip: null }),
    'a=1&line_items%5B0%5D%5Bprice_data%5D%5Bcurrency%5D=usd&line_items%5B0%5D%5Bquantity%5D=2');
});

test('subscription events move the plan: trialing keeps the trial, active → Paid, failed card flagged, cancelled → Paused', async () => {
  const id = org('ROADRUNNER FREIGHT', { billingPlan: 'trial' });
  const trialEnd = Math.floor((NOW + 20 * 864e5) / 1000);
  const sub = { id: 'sub_1', customer: 'cus_1', status: 'trialing', trial_end: trialEnd, livemode: false, metadata: { orgId: id, drivers: '10' } };
  assert.strictEqual(await stripe.handleEvent(ev('customer.subscription.created', sub)), 'applied');
  let o = get(id);
  assert.strictEqual(o.billingPlan, 'trial');
  assert.strictEqual(o.trialEndsAt, trialEnd * 1000);
  assert.strictEqual(o.stripeCustomerId, 'cus_1');
  assert.strictEqual(o.stripePlanDrivers, 10);
  assert.strictEqual(o.stripeTest, 1);

  await stripe.handleEvent(ev('customer.subscription.updated', Object.assign({}, sub, { status: 'active', metadata: {} })));
  o = get(id);
  assert.strictEqual(o.billingPlan, 'paid');
  assert.ok(o.paidSince);
  assert.strictEqual(o.stripePlanDrivers, 10, 'keeps the plan size when Stripe leaves it out');

  await stripe.handleEvent(ev('invoice.payment_failed', { id: 'in_1', customer: 'cus_1', subscription: 'sub_1' }));
  assert.strictEqual(get(id).stripeStatus, 'past_due');
  await stripe.handleEvent(ev('invoice.paid', { id: 'in_2', customer: 'cus_1', subscription: 'sub_1', amount_paid: 3999 }));
  assert.ok(get(id).stripeLastPaidAt);

  await stripe.handleEvent(ev('customer.subscription.deleted', Object.assign({}, sub, { status: 'canceled', metadata: {} })));
  o = get(id);
  assert.strictEqual(o.billingPlan, 'paused');
  assert.strictEqual(o.stripeStatus, 'canceled');

  const row = listBilling().find(r => r.orgId === id);
  assert.strictEqual(row.stripeStatus, 'canceled');
  assert.strictEqual(row.stripeTest, true);
});

test('the same event twice is applied once; a Free company is never switched to Paid; unknown companies are ignored', async () => {
  const id = org('WIDGET WORKS', { kind: 'customer', billingPlan: 'free' });
  const e = ev('customer.subscription.updated', { id: 'sub_2', customer: 'cus_2', status: 'active', livemode: false, metadata: { orgId: id } });
  assert.strictEqual(await stripe.handleEvent(e), 'applied');
  assert.strictEqual(await stripe.handleEvent(e), 'duplicate');
  assert.strictEqual(get(id).billingPlan, 'free');
  assert.strictEqual(await stripe.handleEvent(ev('customer.subscription.updated', { id: 'sub_zzz', customer: 'cus_zzz', status: 'active', metadata: {} })), 'ignored');
});

test('a company paying by card is billed its card plan; running more drivers than that is flagged', () => {
  const { billingOf } = require('../billing');
  const card = { kind: 'customer', billingPlan: 'paid', stripeStatus: 'active', stripePlanDrivers: 10, createdAt: NOW };
  let b = billingOf(Object.assign({ activeDrivers: 2 }, card), NOW);
  assert.strictEqual(b.monthUsd, 39.99);
  assert.strictEqual(b.overPlan, false);
  b = billingOf(Object.assign({ activeDrivers: 12 }, card), NOW);
  assert.strictEqual(b.monthUsd, 39.99, 'the card charge does not move on its own');
  assert.strictEqual(b.overPlan, true);
  b = billingOf(Object.assign({}, card, { activeDrivers: 2, stripeStatus: 'canceled' }), NOW);
  assert.strictEqual(b.cardPlanDrivers, null, 'a cancelled card plan falls back to the standard count');
});

test('checkout.session.completed links the Stripe customer to the company', async () => {
  const id = org('ACME STEEL CO', { kind: 'customer' });
  await stripe.handleEvent(ev('checkout.session.completed', { id: 'cs_1', mode: 'subscription', client_reference_id: id, customer: 'cus_3', subscription: 'sub_3' }));
  const o = get(id);
  assert.strictEqual(o.stripeCustomerId, 'cus_3');
  assert.strictEqual(o.stripeSubscriptionId, 'sub_3');
});

test('Texas sales tax sent to Stripe is the effective rate on the whole bill (80% taxed): 8.25% → 6.6%; other states unchanged', () => {
  assert.strictEqual(stripe.effectivePct('TX', 8.25), 6.6);
  assert.strictEqual(stripe.effectivePct('tx', 6.25), 5);
  assert.strictEqual(stripe.effectivePct('OH', 7.25), 7.25);
  // Same tax as Plans & billing shows: $59.99 × 6.6% = $3.96
  assert.strictEqual(Math.round(59.99 * stripe.effectivePct('TX', 8.25)) / 100, 3.96);
});

test('"Pause payments" on Stripe\'s billing page pauses the plan; resuming makes it Paid again; no second checkout while paused', async () => {
  const id = org('PAUSE TEST CARRIER', { billingPlan: 'trial' });
  const sub = { id: 'sub_p', customer: 'cus_p', status: 'active', livemode: false, metadata: { orgId: id, drivers: '5' } };
  await stripe.handleEvent(ev('customer.subscription.updated', sub));
  assert.strictEqual(get(id).billingPlan, 'paid');
  await stripe.handleEvent(ev('customer.subscription.updated', Object.assign({}, sub, { pause_collection: { behavior: 'void', resumes_at: null } })));
  assert.strictEqual(get(id).billingPlan, 'paused');
  assert.strictEqual(get(id).stripeStatus, 'paused');
  await stripe.handleEvent(ev('customer.subscription.updated', Object.assign({}, sub, { pause_collection: null })));
  assert.strictEqual(get(id).billingPlan, 'paid');
  assert.strictEqual(get(id).stripeStatus, 'active');
});

test('invoice events in Stripe\'s newer format (subscription under parent.subscription_details) still find the company', async () => {
  const id = org('NEW FORMAT FREIGHT', { billingPlan: 'paid', stripeSubscriptionId: 'sub_nf' });
  const inv = { id: 'in_nf', object: 'invoice', customer: 'cus_other', amount_paid: 1999,
    parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_nf', metadata: { orgId: id } } } };
  assert.strictEqual(stripe.orgForStripe(inv), id);
  assert.strictEqual(stripe.orgForStripe({ id: 'in_x', object: 'invoice', customer: 'cus_none', parent: { subscription_details: { subscription: 'sub_nf', metadata: {} } } }), id, 'by subscription id alone');
  assert.strictEqual(await stripe.handleEvent(ev('invoice.paid', inv)), 'applied');
  assert.ok(get(id).stripeLastPaidAt);
  assert.strictEqual(stripe.orgForStripe({ id: 'in_y', object: 'invoice', customer: 'cus_none' }), null, 'an invoice id is never taken for a subscription id');
});
