// Paying for HaulProof online with Stripe: a company admin picks a plan (5, 10, 15 … drivers) in Settings → Your plan,
// pays on Stripe's own checkout page, and manages the card or cancels on Stripe's billing page. Stripe tells us what
// happened (the webhook below) and the company's plan in Plans & billing follows: active → Paid, cancelled → Paused.
//
// Turned on by two settings on the server (Render → Environment), never in code:
//   STRIPE_SECRET_KEY      sk_test_… while testing (fake cards, no money moves), sk_live_… once the bank account is on
//   STRIPE_WEBHOOK_SECRET  whsec_… from Stripe → Developers → Webhooks, endpoint <site>/api/stripe/webhook
// Without the key the plan card says online payment isn't set up yet, and nothing else changes.
// Calls Stripe's REST API with fetch (no Stripe package needed).
const express = require('express');
const crypto = require('crypto');
const { requireAuth } = require('./auth');
const { db } = require('./db');
const billing = require('./billing');
const salestax = require('./salestax');

const API = 'https://api.stripe.com/v1/';
const key = () => (process.env.STRIPE_SECRET_KEY || '').trim();
const configured = () => !!key();
const testMode = () => /^(sk|rk)_test_/.test(key());
// Publishable key (pk_…, not secret): with it, Stripe's card form opens inside HaulProof instead of on Stripe's site.
const publishableKey = () => { const k = (process.env.STRIPE_PUBLISHABLE_KEY || '').trim(); return /^pk_(test|live)_/.test(k) && (/^pk_test_/.test(k) === testMode()) ? k : ''; };
const DAY = 864e5;

db.exec(`CREATE TABLE IF NOT EXISTS stripe_events (id TEXT PRIMARY KEY, type TEXT, receivedAt INTEGER)`);
db.exec(`CREATE TABLE IF NOT EXISTS stripe_tax_rates (k TEXT PRIMARY KEY, id TEXT NOT NULL)`);

// Stripe takes form fields with brackets: line_items[0][price_data][currency]=usd
function form(obj, prefix, out) {
  out = out || [];
  Object.keys(obj).forEach(k => {
    const v = obj[k], name = prefix ? prefix + '[' + k + ']' : k;
    if (v === undefined || v === null) return;
    if (typeof v === 'object') form(v, name, out);
    else out.push(encodeURIComponent(name) + '=' + encodeURIComponent(String(v)));
  });
  return out.join('&');
}
async function stripe(method, path, params) {
  const url = API + path + (method === 'GET' && params ? '?' + form(params) : '');
  const r = await fetch(url, { method, headers: { Authorization: 'Bearer ' + key(), 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Version': '2024-06-20' },
    body: method === 'GET' ? undefined : form(params || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error((j.error && j.error.message) || ('Stripe error ' + r.status)); e.status = r.status; throw e; }
  return j;
}

// What a plan for this many drivers is made of: $19.99 for the first 5, $20 for each 5 more (same as Plans & billing).
function planLines(drivers, customPriceUsd) {
  const month = { interval: 'month' };
  if (customPriceUsd != null) return [{ price_data: { currency: 'usd', unit_amount: Math.round(customPriceUsd * 100), recurring: month, product_data: { name: 'HaulProof monthly plan' } }, quantity: 1 }];
  const d = billing.DEFAULTS, blocks = Math.max(1, Math.ceil((Number(drivers) || 0) / d.tierDrivers));
  const lines = [{ price_data: { currency: 'usd', unit_amount: Math.round(d.tierUsd * 100), recurring: month, product_data: { name: 'HaulProof — up to ' + d.tierDrivers + ' drivers' } }, quantity: 1 }];
  if (blocks > 1) lines.push({ price_data: { currency: 'usd', unit_amount: Math.round(d.stepUsd * 100), recurring: month, product_data: { name: 'HaulProof — ' + d.tierDrivers + ' more drivers' } }, quantity: blocks - 1 });
  return lines;
}
function effectivePct(state, ratePct) { return Math.round(Number(ratePct) * (salestax.info(state).share || 1) * 10000) / 10000; }
// A Stripe tax rate for this company's sales tax (made once per state + rate), or null when no tax applies.
async function taxRateFor(o, amountUsd) {
  const t = salestax.taxOn(o, amountUsd);
  if (!t.taxUsd) return null;
  // Stripe's rate is what is actually charged on the whole bill, so a state that taxes only part of it (Texas: 80%)
  // gets the effective rate (8.25% × 0.8 = 6.6%), matching the tax shown in Plans & billing.
  const st = String(o.state).toUpperCase(), pct = effectivePct(o.state, t.taxRatePct), k = (testMode() ? 'test:' : 'live:') + st + ':' + pct;
  const have = db.prepare(`SELECT id FROM stripe_tax_rates WHERE k = ?`).get(k);
  if (have) return have.id;
  const r = await stripe('POST', 'tax_rates', { display_name: 'Sales tax', jurisdiction: st, country: 'US', state: st, percentage: pct, inclusive: 'false' });
  db.prepare(`INSERT OR REPLACE INTO stripe_tax_rates (k, id) VALUES (?, ?)`).run(k, r.id);
  return r.id;
}

const LIVE = ['trialing', 'active', 'past_due', 'unpaid', 'incomplete', 'paused'];   // a paused plan still exists: no second checkout
function orgOf(id) { return db.prepare(`SELECT * FROM orgs WHERE id = ?`).get(id); }
// Apply a Stripe subscription to the company: active → Paid, trialing → card on file (trial keeps running), ended → Paused.
function applySubscription(orgId, sub) {
  const o = orgOf(orgId); if (!o) return false;
  // "Pause payments" on Stripe's billing page keeps the subscription active but stops charging (pause_collection):
  // HaulProof treats that the same as a paused plan. Resuming brings it back to active → Paid.
  const status = (sub.status === 'active' && sub.pause_collection) ? 'paused' : sub.status, drivers = Number(sub.metadata && sub.metadata.drivers) || o.stripePlanDrivers || null;
  db.prepare(`UPDATE orgs SET stripeSubscriptionId = ?, stripeCustomerId = COALESCE(?, stripeCustomerId), stripeStatus = ?, stripePlanDrivers = ?, stripeTest = ? WHERE id = ?`)
    .run(sub.id, typeof sub.customer === 'string' ? sub.customer : (sub.customer && sub.customer.id) || null, status, drivers, sub.livemode ? 0 : 1, orgId);
  if (status === 'active' && o.billingPlan !== 'free') db.prepare(`UPDATE orgs SET billingPlan = 'paid', paidSince = COALESCE(paidSince, ?) WHERE id = ?`).run(Date.now(), orgId);
  if (status === 'trialing' && sub.trial_end && (!o.billingPlan || o.billingPlan === 'trial')) db.prepare(`UPDATE orgs SET billingPlan = 'trial', trialEndsAt = ? WHERE id = ?`).run(sub.trial_end * 1000, orgId);
  if ((status === 'canceled' || status === 'incomplete_expired' || status === 'paused') && o.billingPlan === 'paid') db.prepare(`UPDATE orgs SET billingPlan = 'paused' WHERE id = ?`).run(orgId);
  return true;
}
function orgForStripe(obj) {
  // Newer Stripe API versions put an invoice's subscription and its metadata under parent.subscription_details.
  const sd = (obj.parent && obj.parent.subscription_details) || {};
  const meta = Object.assign({}, sd.metadata || {}, obj.metadata || {});
  const sub = typeof obj.subscription === 'string' ? obj.subscription : (typeof sd.subscription === 'string' ? sd.subscription : (obj.object === 'subscription' || !obj.object ? obj.id : null)), cust = typeof obj.customer === 'string' ? obj.customer : null;
  if (meta.orgId && orgOf(meta.orgId)) return meta.orgId;
  const r = db.prepare(`SELECT id FROM orgs WHERE stripeSubscriptionId = ? OR (? IS NOT NULL AND stripeCustomerId = ?)`).get(sub || '', cust, cust);
  return r ? r.id : null;
}

// Stripe signs each webhook: header "t=<time>,v1=<hmac>", HMAC-SHA256 of "<t>.<raw body>" with the endpoint secret.
function verifySignature(raw, header, secret, now) {
  if (!secret || !header) return false;
  const parts = {}; String(header).split(',').forEach(p => { const i = p.indexOf('='); if (i > 0) (parts[p.slice(0, i)] = parts[p.slice(0, i)] || []).push(p.slice(i + 1)); });
  const t = Number((parts.t || [])[0]);
  if (!t || Math.abs((now || Date.now()) / 1000 - t) > 300) return false;
  const want = crypto.createHmac('sha256', secret).update(t + '.' + raw).digest('hex');
  return (parts.v1 || []).some(s => s.length === want.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(want)));
}
async function handleEvent(ev) {
  if (db.prepare(`SELECT 1 FROM stripe_events WHERE id = ?`).get(ev.id)) return 'duplicate';
  const obj = (ev.data && ev.data.object) || {};
  let orgId = null;
  if (ev.type === 'checkout.session.completed' && obj.mode === 'subscription') {
    orgId = obj.client_reference_id || (obj.metadata && obj.metadata.orgId);
    if (orgId && orgOf(orgId)) {
      db.prepare(`UPDATE orgs SET stripeCustomerId = ?, stripeSubscriptionId = ? WHERE id = ?`).run(obj.customer || null, obj.subscription || null, orgId);
      if (obj.subscription && configured()) applySubscription(orgId, await stripe('GET', 'subscriptions/' + obj.subscription));
    }
  } else if (ev.type === 'checkout.session.completed' && obj.mode === 'setup') {
    orgId = obj.client_reference_id || (obj.metadata && obj.metadata.orgId);
    if (orgId && orgOf(orgId)) await useNewCard(orgId, obj); else orgId = null;
  } else if (/^customer\.subscription\.(created|updated|deleted)$/.test(ev.type)) {
    orgId = orgForStripe(obj);
    if (orgId) applySubscription(orgId, obj);
  } else if (ev.type === 'invoice.paid') {
    orgId = orgForStripe(obj);
    if (orgId && obj.amount_paid > 0) db.prepare(`UPDATE orgs SET stripeLastPaidAt = ? WHERE id = ?`).run(Date.now(), orgId);
  } else if (ev.type === 'invoice.payment_failed') {
    orgId = orgForStripe(obj);
    if (orgId) db.prepare(`UPDATE orgs SET stripeStatus = 'past_due' WHERE id = ?`).run(orgId);
  }
  db.prepare(`INSERT OR IGNORE INTO stripe_events (id, type, receivedAt) VALUES (?,?,?)`).run(ev.id, ev.type, Date.now());
  return orgId ? 'applied' : 'ignored';
}

const router = express.Router();
const isCompanyAdmin = u => u && u.role === 'admin' && !!u.orgId;
function origin(req) { return (process.env.PORTAL_URL || '').replace(/\/+$/, '') || ((req.headers['x-forwarded-proto'] || req.protocol) + '://' + req.get('host')); }
function billedThrough(o) {
  if (!o.parentId || o.billToParent === 0) return null;
  const p = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(o.parentId);
  return p ? p.name : null;
}

// The company's plan card: what they pay, their trial, and whether a card is on file.
router.get('/mine', requireAuth, (req, res) => {
  const o = req.user.orgId ? orgOf(req.user.orgId) : null;
  if (!o || ['customer', 'carrier', 'broker'].indexOf(o.kind) < 0 || req.user.role === 'superadmin') return res.json({ applies: false });
  const row = billing.listBilling().find(r => r.orgId === o.id) || {};
  const d = billing.DEFAULTS;
  res.json({ applies: true, configured: configured(), testMode: testMode(), publishableKey: publishableKey() || null, canManage: isCompanyAdmin(req.user),
    plan: row.plan || 'trial', trialEndsAt: row.trialEndsAt || null, trialDaysLeft: row.trialDaysLeft, activeDrivers: row.activeDrivers || 0,
    monthUsd: row.monthUsd || 0, taxUsd: row.taxUsd || 0, customPriceUsd: row.customPrice ? row.customPriceUsd : null, standardPriceUsd: row.standardPriceUsd,
    sponsoredLoads: row.sponsoredLoads || 0, billedThrough: billedThrough(o), overPlan: !!row.overPlan,
    stripeStatus: o.stripeStatus || null, planDrivers: o.stripePlanDrivers || null, hasCustomer: !!o.stripeCustomerId, lastPaidAt: o.stripeLastPaidAt || null,
    tiers: [1, 2, 3, 4, 5, 6].map(b => ({ drivers: b * d.tierDrivers, priceUsd: billing.tierPrice(b * d.tierDrivers).priceUsd })) });
});

// Start paying: a Stripe checkout page for the plan they picked. Any free-trial days left are kept (first charge when it ends).
router.post('/checkout', requireAuth, express.json(), async (req, res) => {
  if (!configured()) return res.status(400).json({ error: 'Online payment isn\'t set up yet. Contact HaulProof to pay by invoice.' });
  if (!isCompanyAdmin(req.user)) return res.status(403).json({ error: 'Only your company\'s admin can set up payment' });
  const o = orgOf(req.user.orgId);
  if (!o) return res.status(404).json({ error: 'Company not found' });
  const through = billedThrough(o);
  if (through) return res.status(400).json({ error: 'Your company is billed through ' + through + '.' });
  if (o.stripeSubscriptionId && LIVE.indexOf(o.stripeStatus) >= 0) return res.status(409).json({ error: 'Your company already has a plan. Use Manage billing to change it.' });
  const drivers = Math.max(billing.DEFAULTS.tierDrivers, Math.min(500, Math.round(Number((req.body || {}).drivers) || 0)));
  const custom = o.priceUsd != null ? Number(o.priceUsd) : null;
  const lines = planLines(drivers, custom);
  const amount = lines.reduce((a, l) => a + l.price_data.unit_amount * l.quantity, 0) / 100;
  try {
    const rate = await taxRateFor(o, amount);
    if (rate) lines.forEach(l => { l.tax_rates = [rate]; });
    // Free-trial days left carry over (Stripe needs the first charge at least 2 days out). Sponsored carriers get the 30 days.
    const row = billing.listBilling().find(r => r.orgId === o.id) || {};
    let trialEnd = row.plan === 'trial' && row.trialEndsAt ? row.trialEndsAt : (row.plan === 'sponsored' ? Date.now() + billing.DEFAULTS.trialDays * DAY : null);
    if (trialEnd && trialEnd < Date.now() + 2.1 * DAY) trialEnd = null;
    // Cards only (Apple Pay and Google Pay still show: they pay with a card). Embedded = the form opens inside HaulProof.
    const embedded = !!publishableKey() && !!(req.body || {}).embedded;
    const params = { mode: 'subscription', client_reference_id: o.id, line_items: lines, allow_promotion_codes: 'true', payment_method_types: ['card'],
      metadata: { orgId: o.id }, subscription_data: { metadata: { orgId: o.id, drivers: custom != null ? '' : String(drivers) } } };
    if (embedded) { params.ui_mode = 'embedded'; params.return_url = origin(req) + '/app?billing=done'; }
    else { params.success_url = origin(req) + '/app?billing=done'; params.cancel_url = origin(req) + '/app?billing=cancel'; }
    if (trialEnd) params.subscription_data.trial_end = Math.floor(trialEnd / 1000);
    if (o.stripeCustomerId) params.customer = o.stripeCustomerId; else params.customer_email = req.user.email || undefined;
    const s = await stripe('POST', 'checkout/sessions', params);
    db.prepare(`UPDATE orgs SET stripePlanDrivers = ? WHERE id = ?`).run(custom != null ? null : drivers, o.id);
    res.json(embedded ? { clientSecret: s.client_secret, publishableKey: publishableKey() } : { url: s.url });
  } catch (e) { console.error('[stripe] checkout', e.message); res.status(400).json({ error: 'Stripe: ' + e.message }); }
});

// Change the card inside HaulProof: Stripe's card form (setup mode, nothing is charged) embedded on the plan card.
// When Stripe says it's done (webhook), the new card becomes the one the plan charges, and an unpaid bill is retried.
router.post('/card', requireAuth, async (req, res) => {
  if (!configured() || !publishableKey()) return res.status(400).json({ error: 'Use Manage billing to change your card' });
  if (!isCompanyAdmin(req.user)) return res.status(403).json({ error: 'Only your company\'s admin can change the card' });
  const o = orgOf(req.user.orgId);
  if (!o || !o.stripeCustomerId) return res.status(400).json({ error: 'No payment set up yet' });
  try {
    const s = await stripe('POST', 'checkout/sessions', { mode: 'setup', ui_mode: 'embedded', customer: o.stripeCustomerId, currency: 'usd', payment_method_types: ['card'],
      client_reference_id: o.id, metadata: { orgId: o.id, purpose: 'change_card' }, setup_intent_data: { metadata: { orgId: o.id } }, return_url: origin(req) + '/app?billing=card' });
    res.json({ clientSecret: s.client_secret, publishableKey: publishableKey() });
  } catch (e) { console.error('[stripe] card', e.message); res.status(400).json({ error: 'Stripe: ' + e.message }); }
});
async function useNewCard(orgId, session) {
  const o = orgOf(orgId); if (!o || !configured() || !session.setup_intent) return;
  const si = await stripe('GET', 'setup_intents/' + session.setup_intent);
  const pm = typeof si.payment_method === 'string' ? si.payment_method : si.payment_method && si.payment_method.id;
  if (!pm || !o.stripeCustomerId) return;
  await stripe('POST', 'customers/' + o.stripeCustomerId, { invoice_settings: { default_payment_method: pm } });
  if (o.stripeSubscriptionId && LIVE.indexOf(o.stripeStatus) >= 0) await stripe('POST', 'subscriptions/' + o.stripeSubscriptionId, { default_payment_method: pm });
  // A bill that failed on the old card is tried again on the new one.
  const open = await stripe('GET', 'invoices', { customer: o.stripeCustomerId, status: 'open', limit: 5 });
  for (const inv of (open.data || [])) { try { await stripe('POST', 'invoices/' + inv.id + '/pay', {}); } catch (e) { console.error('[stripe] retry bill', inv.id, e.message); } }
}

// Change the card, see past bills or cancel: Stripe's own billing page.
router.post('/portal', requireAuth, async (req, res) => {
  if (!configured()) return res.status(400).json({ error: 'Online payment isn\'t set up yet' });
  if (!isCompanyAdmin(req.user)) return res.status(403).json({ error: 'Only your company\'s admin can manage billing' });
  const o = orgOf(req.user.orgId);
  if (!o || !o.stripeCustomerId) return res.status(400).json({ error: 'No payment set up yet' });
  try { const s = await stripe('POST', 'billing_portal/sessions', { customer: o.stripeCustomerId, return_url: origin(req) + '/app' }); res.json({ url: s.url }); }
  catch (e) { console.error('[stripe] portal', e.message); res.status(400).json({ error: 'Stripe: ' + e.message }); }
});

// Stripe → HaulProof. Needs the raw body for the signature, so server.js skips its JSON parser on this path.
router.post('/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  if (!verifySignature(raw, req.get('stripe-signature'), (process.env.STRIPE_WEBHOOK_SECRET || '').trim())) return res.status(400).json({ error: 'Bad signature' });
  let ev; try { ev = JSON.parse(raw); } catch (e) { return res.status(400).json({ error: 'Bad JSON' }); }
  try { const r = await handleEvent(ev); res.json({ received: true, result: r }); }
  catch (e) { console.error('[stripe] webhook', ev.type, e.message); res.status(500).json({ error: 'Could not apply' }); }   // Stripe retries
});

module.exports = { router, verifySignature, handleEvent, applySubscription, planLines, form, configured, testMode, publishableKey, effectivePct, orgForStripe };
