// Shared signed BOLs: a company that isn't on the load (e.g. Diamond Animal Health, the plant Bimeda bought) gets
// its own view-only login to look up signed BOLs on another company's loads. The company whose loads they are
// (the owner, e.g. Callahan) writes the rules. The rules for when a viewer company can see a document:
//   1. Only SIGNED BOLs / PODs. Nothing unsigned, no lumper receipts or other paperwork, no rates.
//   2. Only on the owner's loads that match the rule: its customer, the pickup (city or shipper name),
//      the delivery (city or receiver name), and only documents signed on or after the rule's start date.
//      Each part left blank matches everything, but a rule needs a customer, a pickup or a delivery.
//   3. Only while the rule is on. Turning it off or removing it cuts off access right away.
// A viewer company (orgs.kind = 'viewer') has no loads, drivers or billing of its own: its logins only see the
// "Signed BOLs" page. One viewer company can have rules from more than one owner.
const express = require('express');
const crypto = require('crypto');
const { db } = require('./db');
const { requireAuth, createUser } = require('./auth');
const { sendMail, loginInviteMail } = require('./mailer');

// A full disk (12/22/26) must not keep HaulProof from starting: the table is then made at the next start.
try {
db.exec(`CREATE TABLE IF NOT EXISTS doc_shares (
  id            TEXT PRIMARY KEY,
  ownerOrgId    TEXT NOT NULL,     -- whose loads (the company that wrote the rule)
  viewerOrgId   TEXT NOT NULL,     -- who may look the signed BOLs up
  customerId    TEXT,              -- the owner's customers.id, when the customer is on its list
  customerName  TEXT,              -- customer on the load (matched by name when customerId doesn't match)
  pickupMatch   TEXT,              -- text in the pickup city or shipper name, e.g. "Des Moines"
  deliveryMatch TEXT,              -- text in the delivery city or receiver name
  fromDate      INTEGER,           -- only documents signed on or after this (ms); NULL = all
  active        INTEGER NOT NULL DEFAULT 1,
  note          TEXT,
  createdBy     TEXT,
  createdAt     INTEGER NOT NULL
)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_docshares_viewer ON doc_shares(viewerOrgId)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_docshares_owner ON doc_shares(ownerOrgId)`);
} catch (e) { console.error('shared BOLs table', e.message); }
try { db.exec(`ALTER TABLE orgs ADD COLUMN viewerOfOrgId TEXT`); } catch (e) {}   // the owner that set up this viewer company

const router = express.Router();
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const DOC_TYPES = ['BOL', 'POD'];
const clean = v => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, 120);
const low = v => clean(v).toLowerCase();

function parseStops(l) { try { const s = JSON.parse(l.stopInfo || 'null'); return s && Array.isArray(s.stops) ? s.stops : []; } catch (e) { return []; } }
// Text for the pickup side / delivery side of a load: its city plus every stop of that type (name, city, address).
function sideText(l, type) {
  const stops = parseStops(l).filter(s => (s.type || '') === type);
  return [type === 'pickup' ? l.origin : l.destination, type === 'delivery' ? l.consignee : '']
    .concat(stops.map(s => [s.name, s.city, s.state, s.addr].filter(Boolean).join(' '))).filter(Boolean).join(' | ').toLowerCase();
}
function customerMatches(rule, l) {
  if (!rule.customerId && !rule.customerName) return true;
  if (rule.customerId && l.customerId && l.customerId === rule.customerId) return true;
  return !!rule.customerName && low(l.customer) === low(rule.customerName);
}
// Does this rule let its viewer see this signed document on this load?
function ruleMatches(rule, l, pod) {
  if (!rule || !rule.active || !l || !pod) return false;
  if (!['signed', 'emailed'].includes(pod.status) || !DOC_TYPES.includes(pod.docType || 'BOL')) return false;
  if ((l.orgId || null) !== rule.ownerOrgId && (l.brokerId || null) !== rule.ownerOrgId) return false;
  if (!customerMatches(rule, l)) return false;
  if (rule.pickupMatch && sideText(l, 'pickup').indexOf(low(rule.pickupMatch)) < 0) return false;
  if (rule.deliveryMatch && sideText(l, 'delivery').indexOf(low(rule.deliveryMatch)) < 0) return false;
  if (rule.fromDate && Number(pod.signedAt || pod.uploadedAt || 0) < Number(rule.fromDate)) return false;
  return true;
}
function activeRulesFor(viewerOrgId) {
  if (!viewerOrgId) return [];
  try { return db.prepare(`SELECT * FROM doc_shares WHERE viewerOrgId = ? AND active = 1`).all(viewerOrgId); }
  catch (e) { console.error('shared BOLs', e.message); return []; }
}
// pods.canAccess: may this company open this document because a rule shares it?
function viewerCanSee(viewerOrgId, pod) {
  if (!viewerOrgId || !pod || !pod.loadId) return false;
  const rules = activeRulesFor(viewerOrgId); if (!rules.length) return false;
  const l = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(pod.loadId);
  return rules.some(r => ruleMatches(r, l, pod));
}
// The signed documents shared with a viewer company, newest first.
function sharedDocs(viewerOrgId, q, limit = 200) {
  const rules = activeRulesFor(viewerOrgId); if (!rules.length) return [];
  const owners = Array.from(new Set(rules.map(r => r.ownerOrgId)));
  const ph = owners.map(() => '?').join(',');
  const rows = db.prepare(`SELECT p.id, p.loadId, p.poNumber, p.loadNumber, p.stopNumber, p.docType, p.filename, p.status, p.signedAt, p.uploadedAt, p.receiverName,
      l.orgId AS lOrg, l.brokerId AS lBroker, l.customer, l.customerId, l.origin, l.destination, l.consignee, l.stopInfo, l.pickupPo, l.deliveryPo, o.name AS ownerName
    FROM pods p JOIN loads l ON l.id = p.loadId LEFT JOIN orgs o ON o.id = l.orgId
    WHERE p.status IN ('signed','emailed') AND COALESCE(p.docType,'BOL') IN ('BOL','POD') AND (l.orgId IN (${ph}) OR l.brokerId IN (${ph}))
    ORDER BY COALESCE(p.signedAt, p.uploadedAt) DESC LIMIT 5000`).all(...owners, ...owners);
  const needle = low(q);
  const out = [];
  for (const r of rows) {
    const l = { orgId: r.lOrg, brokerId: r.lBroker, customer: r.customer, customerId: r.customerId, origin: r.origin, destination: r.destination, consignee: r.consignee, stopInfo: r.stopInfo };
    if (!rules.some(rule => ruleMatches(rule, l, r))) continue;
    if (needle && ![r.poNumber, r.loadNumber, r.customer, r.origin, r.destination, r.consignee, r.pickupPo, r.deliveryPo, r.filename].some(v => low(v).indexOf(needle) >= 0)) continue;
    out.push({ id: r.id, poNumber: r.poNumber, loadNumber: r.loadNumber, stop: r.stopNumber || 1, docType: r.docType || 'BOL', filename: r.filename,
      customer: r.customer || null, pickup: r.origin || null, delivery: r.destination || r.consignee || null, pickupPo: r.pickupPo || null,
      sharedBy: r.ownerName || null, signedAt: r.signedAt || r.uploadedAt || null, fileUrl: '/api/pods/' + r.id + '/file' });
    if (out.length >= limit) break;
  }
  return out;
}

// ---- who may manage the rules: the owner company's admins (or the master admin, for any company) ----
function ownerOrg(req) {
  if (req.user.role === 'superadmin') return clean(req.query.orgId || (req.body && req.body.orgId)) || req.user.orgId || null;
  return req.user.orgId || null;
}
function canManage(req) { return req.user.role === 'superadmin' || req.user.role === 'admin'; }
function isViewerOrg(o) { return !!o && (o.kind === 'viewer' || /"viewer"/.test(o.roles || '')); }

function ruleOut(r) {
  const v = db.prepare(`SELECT id, name, active FROM orgs WHERE id = ?`).get(r.viewerOrgId) || {};
  const logins = db.prepare(`SELECT id, email, name, role, lastLoginAt FROM users WHERE orgId = ? ORDER BY createdAt`).all(r.viewerOrgId)
    .map(u => ({ id: u.id, email: u.email, name: u.name || null, lastLoginAt: u.lastLoginAt || null }));
  return { id: r.id, company: v.name || null, companyId: r.viewerOrgId, customer: r.customerName || null, customerId: r.customerId || null,
    pickup: r.pickupMatch || null, delivery: r.deliveryMatch || null, from: r.fromDate ? new Date(r.fromDate).toISOString().slice(0, 10) : null,
    active: !!r.active, note: r.note || null, createdBy: r.createdBy || null, createdAt: r.createdAt, logins,
    documents: r.active ? countMatches(r) : 0 };
}
function countMatches(rule) {
  const rows = db.prepare(`SELECT p.status, p.docType, p.signedAt, p.uploadedAt, l.orgId, l.brokerId, l.customer, l.customerId, l.origin, l.destination, l.consignee, l.stopInfo
    FROM pods p JOIN loads l ON l.id = p.loadId WHERE p.status IN ('signed','emailed') AND (l.orgId = ? OR l.brokerId = ?)`).all(rule.ownerOrgId, rule.ownerOrgId);
  return rows.filter(r => ruleMatches(rule, r, r)).length;
}
// "2026-12-01", "12/1/2026", "12/1" → ms at midnight UTC; '' → null
function dateIn(v) {
  const s = clean(v); if (!s || s === 'none') return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/); if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
  if (m) { let y = m[3] ? +m[3] : new Date().getUTCFullYear(); if (y < 100) y += 2000; return Date.UTC(y, +m[1] - 1, +m[2]); }
  const bad = new Error('Start date "' + s + '" isn’t a date. Use YYYY-MM-DD or MM/DD/YYYY.'); bad.status = 400; throw bad;
}
// The owner's customer: link to its own customer list when the name (or id) is there.
function resolveCustomer(owner, ref) {
  const r = clean(ref); if (!r) return { customerId: null, customerName: null };
  const c = db.prepare(`SELECT id, name FROM customers WHERE ownerOrgId = ? AND (id = ? OR TRIM(name) = TRIM(?) COLLATE NOCASE)`).get(owner, r, r);
  return c ? { customerId: c.id, customerName: c.name } : { customerId: null, customerName: r };
}
// Find the viewer company by id or name, or make it. The owner may only reuse a viewer company it set up itself
// (or that already has one of its rules); the master admin may pick any viewer company.
function findOrMakeViewer(req, owner, ref) {
  const r = clean(ref); if (!r) { const e = new Error('Name the company that will look up the BOLs.'); e.status = 400; throw e; }
  const viewers = db.prepare(`SELECT * FROM orgs WHERE (kind = 'viewer' OR roles LIKE '%"viewer"%') AND (id = ? OR LOWER(TRIM(name)) = LOWER(TRIM(?)))`).all(r, r);
  const mine = viewers.find(o => req.user.role === 'superadmin' || o.viewerOfOrgId === owner
    || db.prepare(`SELECT 1 FROM doc_shares WHERE viewerOrgId = ? AND ownerOrgId = ?`).get(o.id, owner));
  if (mine) return { org: mine, created: false };
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO orgs (id, name, kind, roles, deviceKey, active, viewerOfOrgId, createdAt) VALUES (?,?,?,?,?,1,?,?)`)
    .run(id, r, 'viewer', JSON.stringify(['viewer']), 'dk_' + crypto.randomBytes(24).toString('hex'), owner, Date.now());
  return { org: db.prepare(`SELECT * FROM orgs WHERE id = ?`).get(id), created: true };
}
function originOf(req) { return (process.env.PORTAL_URL || '').replace(/\/+$/, '') || (req.protocol + '://' + req.get('host')); }
// A view-only login on the viewer company, emailed its own link to choose a password.
function addViewerLogin(req, viewer, { email, name }, ownerName) {
  const em = String(email || '').toLowerCase().trim();
  if (!EMAIL_RE.test(em)) return { email: em, error: 'not a valid email' };
  const existing = db.prepare('SELECT id, orgId FROM users WHERE email = ?').get(em);
  if (existing) return { email: em, skipped: true, error: existing.orgId === viewer.id ? 'already has a login here' : 'already has a HaulProof login on another company' };
  const temp = crypto.randomBytes(4).toString('hex');
  const u = createUser({ email: em, name: clean(name), role: 'viewer', password: temp, orgId: viewer.id });
  try { db.prepare('UPDATE users SET mustChangePassword = 1, signedCopies = 0 WHERE id = ?').run(u.id); } catch (e) {}
  const token = crypto.randomBytes(24).toString('hex'), now = Date.now(), expiresAt = now + 7 * 24 * 60 * 60 * 1000;
  db.prepare('DELETE FROM login_links WHERE userId = ?').run(u.id);
  db.prepare('INSERT INTO login_links (token, userId, tempPassword, expiresAt, createdAt) VALUES (?,?,?,?,?)').run(token, u.id, temp, expiresAt, now);
  const link = originOf(req) + '/login-info?t=' + token;
  sendMail({ to: em, subject: 'Your HaulProof login is ready',
    ...loginInviteMail(`${ownerName || 'Your shipping partner'} set you up on HaulProof${name ? ', ' + clean(name) : ''} to look up signed BOLs for ${viewer.name}.`, link) });
  return { email: em, name: clean(name) || null, emailed: true };
}
function logShare(owner, detail, actor) { try { require('./events').logEvent({ orgId: owner, type: 'note', detail, actor }); } catch (e) {} }
function describe(r) {
  return [r.customerName ? 'customer ' + r.customerName : '', r.pickupMatch ? 'pickup "' + r.pickupMatch + '"' : '', r.deliveryMatch ? 'delivery "' + r.deliveryMatch + '"' : '',
    r.fromDate ? 'signed on/after ' + new Date(r.fromDate).toISOString().slice(0, 10) : ''].filter(Boolean).join(', ');
}

// ---- viewer company: its shared signed BOLs ----
router.get('/documents', requireAuth, (req, res) => {
  const org = req.user.role === 'superadmin' ? (clean(req.query.viewerOrgId) || req.user.orgId) : req.user.orgId;
  res.json({ results: sharedDocs(org, req.query.q) });
});

// ---- owner company: its rules ----
router.get('/', requireAuth, (req, res) => {
  if (!canManage(req)) return res.status(403).json({ error: 'Admins only' });
  const owner = ownerOrg(req); if (!owner) return res.json({ shares: [] });
  res.json({ shares: db.prepare(`SELECT * FROM doc_shares WHERE ownerOrgId = ? ORDER BY active DESC, createdAt DESC`).all(owner).map(ruleOut) });
});
router.post('/', requireAuth, (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ error: 'Admins only' });
    const owner = ownerOrg(req); if (!owner) return res.status(400).json({ error: 'Pick the company whose loads are being shared.' });
    const ownerRow = db.prepare(`SELECT id, name FROM orgs WHERE id = ?`).get(owner);
    if (!ownerRow) return res.status(404).json({ error: 'Company not found' });
    const b = req.body || {};
    const cust = resolveCustomer(owner, b.customer);
    const pickupMatch = clean(b.pickup) || null, deliveryMatch = clean(b.delivery) || null;
    if (!cust.customerName && !pickupMatch && !deliveryMatch) return res.status(400).json({ error: 'A rule needs a customer, a pickup or a delivery, so it never shares every load.' });
    const fromDate = dateIn(b.from);
    const { org: viewer, created } = findOrMakeViewer(req, owner, b.company);
    if (viewer.id === owner) return res.status(400).json({ error: 'That is your own company.' });
    if (!isViewerOrg(viewer)) return res.status(400).json({ error: viewer.name + ' is a regular HaulProof company, not a view-only one.' });
    const id = crypto.randomUUID();
    db.prepare(`INSERT INTO doc_shares (id, ownerOrgId, viewerOrgId, customerId, customerName, pickupMatch, deliveryMatch, fromDate, active, note, createdBy, createdAt) VALUES (?,?,?,?,?,?,?,?,1,?,?,?)`)
      .run(id, owner, viewer.id, cust.customerId, cust.customerName, pickupMatch, deliveryMatch, fromDate, clean(b.note) || null, req.user.email, Date.now());
    const rule = db.prepare(`SELECT * FROM doc_shares WHERE id = ?`).get(id);
    logShare(owner, `Signed BOLs shared with ${viewer.name}: ${describe(rule)}`, req.user.email);
    const logins = (Array.isArray(b.logins) ? b.logins : []).slice(0, 25).map(l => addViewerLogin(req, viewer, l || {}, ownerRow.name));
    res.status(201).json({ share: ruleOut(rule), companyCreated: created, logins });
  } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not save the rule' }); }
});
function ownedRule(req, res) {
  if (!canManage(req)) { res.status(403).json({ error: 'Admins only' }); return null; }
  const r = db.prepare(`SELECT * FROM doc_shares WHERE id = ?`).get(req.params.id);
  if (!r || (req.user.role !== 'superadmin' && r.ownerOrgId !== req.user.orgId)) { res.status(404).json({ error: 'Rule not found' }); return null; }
  return r;
}
router.put('/:id', requireAuth, (req, res) => {
  try {
    const r = ownedRule(req, res); if (!r) return;
    const b = req.body || {}, next = Object.assign({}, r);
    if (b.customer !== undefined) Object.assign(next, resolveCustomer(r.ownerOrgId, b.customer));
    if (b.pickup !== undefined) next.pickupMatch = clean(b.pickup) || null;
    if (b.delivery !== undefined) next.deliveryMatch = clean(b.delivery) || null;
    if (b.from !== undefined) next.fromDate = dateIn(b.from);
    if (b.active !== undefined) next.active = b.active ? 1 : 0;
    if (b.note !== undefined) next.note = clean(b.note) || null;
    if (!next.customerName && !next.pickupMatch && !next.deliveryMatch) return res.status(400).json({ error: 'A rule needs a customer, a pickup or a delivery, so it never shares every load.' });
    db.prepare(`UPDATE doc_shares SET customerId = ?, customerName = ?, pickupMatch = ?, deliveryMatch = ?, fromDate = ?, active = ?, note = ? WHERE id = ?`)
      .run(next.customerId || null, next.customerName || null, next.pickupMatch, next.deliveryMatch, next.fromDate || null, next.active, next.note || null, r.id);
    const v = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(r.viewerOrgId) || {};
    logShare(r.ownerOrgId, `Signed-BOL sharing with ${v.name || 'a company'} ${next.active ? 'changed' : 'turned off'}: ${describe(next)}`, req.user.email);
    res.json({ share: ruleOut(db.prepare(`SELECT * FROM doc_shares WHERE id = ?`).get(r.id)) });
  } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not save the rule' }); }
});
router.delete('/:id', requireAuth, (req, res) => {
  const r = ownedRule(req, res); if (!r) return;
  db.prepare(`DELETE FROM doc_shares WHERE id = ?`).run(r.id);
  const v = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(r.viewerOrgId) || {};
  logShare(r.ownerOrgId, `Stopped sharing signed BOLs with ${v.name || 'a company'} (${describe(r)})`, req.user.email);
  res.json({ ok: true, stillShared: activeRulesFor(r.viewerOrgId).length });
});
// Add view-only logins to the rule's company
router.post('/:id/logins', requireAuth, (req, res) => {
  const r = ownedRule(req, res); if (!r) return;
  const viewer = db.prepare(`SELECT * FROM orgs WHERE id = ?`).get(r.viewerOrgId);
  const owner = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(r.ownerOrgId) || {};
  const list = Array.isArray(req.body && req.body.logins) ? req.body.logins : [req.body || {}];
  const logins = list.slice(0, 25).map(l => addViewerLogin(req, viewer, l || {}, owner.name));
  logins.filter(l => l.emailed).forEach(l => logShare(r.ownerOrgId, `Added view-only login ${l.email} for ${viewer.name}`, req.user.email));
  res.status(201).json({ logins, share: ruleOut(r) });
});
// Remove one of the viewer company's logins
router.delete('/:id/logins/:userId', requireAuth, (req, res) => {
  const r = ownedRule(req, res); if (!r) return;
  const u = db.prepare(`SELECT id, email FROM users WHERE id = ? AND orgId = ? AND role = 'viewer'`).get(req.params.userId, r.viewerOrgId);
  if (!u) return res.status(404).json({ error: 'Login not found' });
  db.prepare(`DELETE FROM login_links WHERE userId = ?`).run(u.id);
  db.prepare(`DELETE FROM users WHERE id = ?`).run(u.id);
  logShare(r.ownerOrgId, `Removed view-only login ${u.email}`, req.user.email);
  res.json({ ok: true });
});

module.exports = { router, ruleMatches, viewerCanSee, sharedDocs, isViewerOrg };
