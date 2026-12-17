// Paying inside HaulProof: Stripe's card form embedded on the plan card (needs the publishable key), cards only,
// and "Change card" (setup mode) making the new card the one the plan charges. Stripe itself is faked: no network.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-stripe-emb-'));
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
process.env.PORTAL_URL = 'https://hp.example';
const express = require('express');
const jwt = require('jsonwebtoken');
const { db } = require('../db');
require('../aiplace');
const stripe = require('../stripe');

// Fake Stripe: records every call, answers what the code needs.
const calls = [];
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  url = String(url);
  if (!url.startsWith('https://api.stripe.com/')) return realFetch(url, opts);
  const p = url.replace('https://api.stripe.com/v1/', ''), body = decodeURIComponent((opts && opts.body) || '');
  calls.push({ method: opts.method, path: p, body });
  let j = {};
  if (p === 'checkout/sessions') j = { id: 'cs_1', url: 'https://checkout.stripe.com/x', client_secret: 'cs_1_secret' };
  else if (p.startsWith('setup_intents/')) j = { id: 'seti_1', payment_method: 'pm_new' };
  else if (p.startsWith('invoices?')) j = { data: [{ id: 'in_open' }] };
  else j = { id: 'ok' };
  return { ok: true, status: 200, json: async () => j };
};

const NOW = Date.now();
function org(name, extra) {
  const o = Object.assign({ id: crypto.randomUUID(), name, kind: 'customer', deviceKey: crypto.randomUUID(), active: 1, createdAt: NOW }, extra || {});
  const cols = Object.keys(o);
  db.prepare(`INSERT INTO orgs (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => o[c]));
  return o.id;
}
function admin(orgId) {
  const id = crypto.randomUUID(), email = id.slice(0, 8) + '@example.com';
  db.prepare(`INSERT INTO users (id,orgId,email,name,role,passHash,createdAt) VALUES (?,?,?,?,?,?,?)`).run(id, orgId, email, 'Admin', 'admin', 'x', NOW);
  return jwt.sign({ sub: id, email, role: 'admin', name: 'Admin', orgId, orgKind: 'customer' }, process.env.JWT_SECRET || 'dev-secret-change-me');
}
let base;
test.before(async () => {
  const app = express(); app.use('/api/stripe', stripe.router);
  await new Promise(ok => { const srv = app.listen(0, () => { base = 'http://127.0.0.1:' + srv.address().port; srv.unref(); ok(); }); });
});
const post = async (tok, p, body) => { const r = await realFetch(base + p, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }); return { status: r.status, j: await r.json() }; };

test('publishable key is used only when it matches the secret key\'s mode', () => {
  delete process.env.STRIPE_PUBLISHABLE_KEY; assert.strictEqual(stripe.publishableKey(), '');
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_live_abc'; assert.strictEqual(stripe.publishableKey(), '', 'live key with a test secret key is ignored');
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_abc'; assert.strictEqual(stripe.publishableKey(), 'pk_test_abc');
});

test('without the publishable key: Stripe\'s own checkout page, cards only', async () => {
  delete process.env.STRIPE_PUBLISHABLE_KEY; calls.length = 0;
  const tok = admin(org('WIDGET WORKS'));
  const r = await post(tok, '/api/stripe/checkout', { drivers: 5, embedded: true });
  assert.strictEqual(r.status, 200); assert.ok(r.j.url);
  const c = calls.find(x => x.path === 'checkout/sessions');
  assert.match(c.body, /payment_method_types\[0\]=card/);
  assert.match(c.body, /success_url=/); assert.doesNotMatch(c.body, /ui_mode/);
});

test('with the publishable key: the card form opens inside HaulProof (embedded), cards only, returns to the app', async () => {
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_abc'; calls.length = 0;
  const tok = admin(org('ACME STEEL CO'));
  const r = await post(tok, '/api/stripe/checkout', { drivers: 10, embedded: true });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.j, { clientSecret: 'cs_1_secret', publishableKey: 'pk_test_abc' });
  const c = calls.find(x => x.path === 'checkout/sessions');
  assert.match(c.body, /ui_mode=embedded/); assert.match(c.body, /return_url=https:\/\/hp.example\/app\?billing=done/);
  assert.match(c.body, /payment_method_types\[0\]=card/); assert.doesNotMatch(c.body, /success_url|cancel_url/);
});

test('Change card: embedded setup form; when Stripe says done, the new card is used by the plan and an unpaid bill is retried', async () => {
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_abc'; calls.length = 0;
  const id = org('ROADRUNNER FREIGHT', { stripeCustomerId: 'cus_9', stripeSubscriptionId: 'sub_9', stripeStatus: 'past_due' });
  const tok = admin(id);
  const r = await post(tok, '/api/stripe/card');
  assert.strictEqual(r.status, 200); assert.strictEqual(r.j.clientSecret, 'cs_1_secret');
  const c = calls.find(x => x.path === 'checkout/sessions');
  assert.match(c.body, /mode=setup/); assert.match(c.body, /customer=cus_9/); assert.match(c.body, /ui_mode=embedded/);

  calls.length = 0;
  const res = await stripe.handleEvent({ id: 'evt_card_1', type: 'checkout.session.completed', data: { object: { id: 'cs_s', mode: 'setup', client_reference_id: id, setup_intent: 'seti_1', metadata: { orgId: id } } } });
  assert.strictEqual(res, 'applied');
  assert.ok(calls.find(x => x.path === 'customers/cus_9' && /invoice_settings\[default_payment_method\]=pm_new/.test(x.body)), 'customer default card');
  assert.ok(calls.find(x => x.path === 'subscriptions/sub_9' && /default_payment_method=pm_new/.test(x.body)), 'plan uses the new card');
  assert.ok(calls.find(x => x.path === 'invoices/in_open/pay'), 'unpaid bill retried');
});

test('Change card needs a plan and the company admin', async () => {
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_abc';
  const r = await post(admin(org('NO PLAN YET')), '/api/stripe/card');
  assert.strictEqual(r.status, 400);
});
