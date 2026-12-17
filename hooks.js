// Instant updates for a connected app (HaulProofFMS): the moment something happens on a load (driver checks in, picks up,
// a BOL is signed, the driver changes…) HaulProof sends the app a short nudge, "load X changed". The nudge carries no load
// data: the app then reads the load with its own connection, as it already does on its 5-minute check (which stays as the
// backup when a nudge is missed). Signed with the app's secret (X-HaulProof-Signature: sha256=<hex HMAC of the body>).
//
// The app registers itself with PUT /api/hooks {url, secret} using its connection (an admin's login); it's per company.
const crypto = require('crypto');
const express = require('express');
const { db } = require('./db');

db.exec(`CREATE TABLE IF NOT EXISTS push_hooks (
  id TEXT PRIMARY KEY, orgId TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL, createdBy TEXT, createdAt INTEGER NOT NULL,
  lastOkAt INTEGER, lastError TEXT, lastErrorAt INTEGER, UNIQUE (orgId, url));`);

const okUrl = u => /^https:\/\/[^\s/]+\.[^\s/]+(\/\S*)?$/i.test(u)
  || (process.env.HOOKS_ALLOW_LOCAL === '1' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(u));   // tests only

// Nudges are gathered for a moment, so a burst of steps on one load (check in, pickup, BOL photo) is one nudge.
const DELAY_MS = Number(process.env.HOOK_DELAY_MS || 1500);
const pending = new Map();   // hookId|loadId -> timer

function send(hook, loadId, poNumber, types) {
  const body = JSON.stringify({ event: 'load.changed', loadId, poNumber: poNumber || null, types: [...types], at: Date.now() });
  const sig = 'sha256=' + crypto.createHmac('sha256', hook.secret).update(body).digest('hex');
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 8000);
  return fetch(hook.url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-HaulProof-Signature': sig, 'User-Agent': 'HaulProof-hooks' }, body, signal: ctl.signal })
    .then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      db.prepare('UPDATE push_hooks SET lastOkAt = ? WHERE id = ?').run(Date.now(), hook.id);
    })
    .catch(e => { try { db.prepare('UPDATE push_hooks SET lastError = ?, lastErrorAt = ? WHERE id = ?').run(String(e.message || e).slice(0, 200), Date.now(), hook.id); } catch (x) {} })
    .finally(() => clearTimeout(t));
}

// Called from logEvent for every history line. Never throws, never slows the action that logged it.
function loadChanged({ orgId, loadId, poNumber, type }) {
  try {
    if (!loadId) return;
    const l = db.prepare('SELECT orgId, carrierId, poNumber FROM loads WHERE id = ?').get(loadId) || {};
    const orgs = [...new Set([orgId, l.orgId, l.carrierId].filter(Boolean))];
    if (!orgs.length) return;
    const hooks = db.prepare(`SELECT * FROM push_hooks WHERE orgId IN (${orgs.map(() => '?').join(',')})`).all(...orgs);
    for (const h of hooks) {
      const key = h.id + '|' + loadId, cur = pending.get(key);
      if (cur) { cur.types.add(type); continue; }
      const p = { types: new Set([type]) };
      p.timer = setTimeout(() => { pending.delete(key); send(h, loadId, poNumber || l.poNumber, p.types); }, DELAY_MS);
      if (p.timer.unref) p.timer.unref();
      pending.set(key, p);
    }
  } catch (e) { /* best effort */ }
}

const router = express.Router();
const { requireAuth } = require('./auth');
const canSet = req => req.user && req.user.orgId && ['admin', 'superadmin'].includes(req.user.role);
// The connected app's own registration (one per company and address; a new secret replaces the old one)
router.put('/', requireAuth, express.json(), (req, res) => {
  if (!canSet(req)) return res.status(403).json({ error: 'An admin connection is needed to turn on instant updates' });
  const url = String((req.body || {}).url || '').trim(), secret = String((req.body || {}).secret || '');
  if (!okUrl(url)) return res.status(400).json({ error: 'The address must start with https://' });
  if (secret.length < 24) return res.status(400).json({ error: 'secret must be at least 24 characters' });
  db.prepare(`INSERT INTO push_hooks (id, orgId, url, secret, createdBy, createdAt) VALUES (?,?,?,?,?,?)
    ON CONFLICT(orgId, url) DO UPDATE SET secret = excluded.secret, createdBy = excluded.createdBy, createdAt = excluded.createdAt, lastError = NULL, lastErrorAt = NULL`)
    .run(crypto.randomUUID(), req.user.orgId, url, secret, req.user.email || null, Date.now());
  res.json({ ok: true, url });
});
router.delete('/', requireAuth, express.json(), (req, res) => {
  if (!canSet(req)) return res.status(403).json({ error: 'Admins only' });
  const url = String((req.body || {}).url || req.query.url || '').trim();
  const n = db.prepare('DELETE FROM push_hooks WHERE orgId = ? AND url = ?').run(req.user.orgId, url).changes;
  res.json({ ok: true, removed: n });
});
router.get('/', requireAuth, (req, res) => {
  if (!canSet(req)) return res.status(403).json({ error: 'Admins only' });
  res.json({ hooks: db.prepare('SELECT url, createdBy, createdAt, lastOkAt, lastError, lastErrorAt FROM push_hooks WHERE orgId = ?').all(req.user.orgId) });
});

module.exports = { loadChanged, router, _pending: pending };
