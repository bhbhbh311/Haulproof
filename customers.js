// Each org's PRIVATE customer list — the companies a carrier/broker/customer hauls for. Modeled on the
// receivers list: you pick from your own list or add to it. De-duplicated so the same company isn't
// entered twice. Each customer can carry a list of email contacts who receive its signed documents.
// (Linking an entry to a real customer tenant account is a later, approval-gated step.)
const express = require('express');
const crypto = require('crypto');
const { db } = require('./db');
const { requireAuth, requireCap } = require('./auth');

const router = express.Router();
// The org whose list we're reading/writing. Super-admin may target one via ?orgId=; everyone else is
// pinned to their own org.
function ownerOrg(req) {
  return req.user.role === 'superadmin' ? ((req.query.orgId || (req.body && req.body.orgId) || '').trim() || null) : (req.user.orgId || null);
}
function norm(s) { return String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
// Clean an incoming contacts array into [{name,email,receiveDocs,receivePickup}] — only rows that have an email.
// receiveDocs (signed BOL copy) is on unless turned off; receivePickup ("picked up" email) is off unless turned on.
function cleanContacts(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  arr.forEach(c => {
    if (!c) return;
    const email = String(c.email || '').trim();
    if (!email) return;
    const key = email.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name: String(c.name || '').trim(), email, receiveDocs: c.receiveDocs === false ? false : true, receivePickup: c.receivePickup === true });
  });
  return out;
}
function parseContacts(s) { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
// The team-login ids assigned to this customer as sales reps.
function repsFor(customerId) {
  try { return db.prepare(`SELECT userId FROM customer_reps WHERE customerId = ?`).all(customerId).map(r => r.userId); }
  catch (e) { return []; }
}
// Replace a customer's assigned reps. Only accepts user ids that belong to the customer's owner org.
function setReps(customerId, ownerOrgId, userIds) {
  const ids = Array.isArray(userIds) ? userIds.map(x => String(x || '').trim()).filter(Boolean) : [];
  const valid = ids.filter(uid => db.prepare(`SELECT 1 FROM users WHERE id = ? AND orgId IS ?`).get(uid, ownerOrgId));
  db.transaction(() => {
    db.prepare(`DELETE FROM customer_reps WHERE customerId = ?`).run(customerId);
    const ins = db.prepare(`INSERT OR IGNORE INTO customer_reps (customerId, userId, createdAt) VALUES (?,?,?)`);
    valid.forEach(uid => ins.run(customerId, uid, Date.now()));
  })();
  return valid;
}
function cOut(c) {
  return {
    id: c.id, name: c.name, mcNumber: c.mcNumber, dotNumber: c.dotNumber,
    contactName: c.contactName, contactEmail: c.contactEmail, contactPhone: c.contactPhone,
    address: c.address, note: c.note, linkedOrgId: c.linkedOrgId,
    contacts: parseContacts(c.contacts),
    salesRepUserIds: repsFor(c.id),
  };
}
// Pull the fields we accept off a request body (used by both create and edit).
function fieldsFrom(b) {
  return {
    mcNumber: (b.mcNumber || '').trim() || null,
    dotNumber: (b.dotNumber || '').trim() || null,
    contactName: (b.contactName || '').trim() || null,
    contactEmail: (b.contactEmail || '').trim() || null,
    contactPhone: (b.contactPhone || '').trim() || null,
    address: (b.address || '').trim() || null,
    note: (b.note || '').trim() || null,
    contacts: JSON.stringify(cleanContacts(b.contacts)),
  };
}

// This org's customer list (for the picker + the Customers tab).
router.get('/', requireAuth, (req, res) => {
  const org = ownerOrg(req);
  if (!org) return res.json({ customers: [] });
  const rows = db.prepare(`SELECT * FROM customers WHERE ownerOrgId = ? ORDER BY name COLLATE NOCASE`).all(org);
  res.json({ customers: rows.map(cOut) });
});

// Dedup lookup: near-name matches already in THIS org's list, so we don't create a second "Brown Strauss".
router.get('/match', requireAuth, (req, res) => {
  const org = ownerOrg(req);
  const q = norm(req.query.name);
  if (!org || !q) return res.json({ matches: [] });
  const rows = db.prepare(`SELECT * FROM customers WHERE ownerOrgId = ?`).all(org);
  const matches = rows.filter(r => { const n = norm(r.name); return n === q || n.indexOf(q) >= 0 || q.indexOf(n) >= 0; }).slice(0, 6);
  // Companies with their own HaulProof account (the public registry, not other companies' private lists) that look
  // like this name — so "Brown Str…" suggests Brown Strauss even before it's on this company's list.
  const mine = new Set(rows.map(r => norm(r.name)));
  const known = q.length < 3 ? [] : db.prepare(`SELECT id, name FROM orgs WHERE kind = 'customer' AND active = 1`).all()
    .filter(o => { const n = norm(o.name); return n && !mine.has(n) && (n.indexOf(q) >= 0 || q.indexOf(n) >= 0); }).slice(0, 4)
    .map(o => ({ name: o.name, onHaulProof: true }));
  res.json({ matches: matches.map(cOut), known });
});

// Add a customer to this org's list. Exact-name dedup: if one already exists, return it (existed:true)
// instead of creating a duplicate — unless force is set (the user confirmed it's a different company).
router.post('/', requireAuth, requireCap('manage_customers'), (req, res) => {
  const org = ownerOrg(req);
  if (!org) return res.status(400).json({ error: 'No organization on this login' });
  const b = req.body || {};
  const name = (b.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Customer name is required' });
  const q = norm(name);
  const existing = db.prepare(`SELECT * FROM customers WHERE ownerOrgId = ?`).all(org).find(r => norm(r.name) === q);
  if (existing && !b.force) return res.json({ customer: cOut(existing), existed: true });
  const id = crypto.randomUUID();
  const f = fieldsFrom(b);
  db.prepare(`INSERT INTO customers (id, ownerOrgId, name, mcNumber, dotNumber, contactName, contactEmail, contactPhone, address, contacts, note, createdAt)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, org, name, f.mcNumber, f.dotNumber, f.contactName, f.contactEmail, f.contactPhone, f.address, f.contacts, f.note, Date.now());
  if (b.salesRepUserIds !== undefined) setReps(id, org, b.salesRepUserIds);
  res.status(201).json({ customer: cOut(db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id)), existed: false });
});

// Edit a customer in this org's list — details + the signed-doc contacts.
router.put('/:id', requireAuth, requireCap('manage_customers'), (req, res) => {
  const org = ownerOrg(req);
  if (!org) return res.status(400).json({ error: 'No organization on this login' });
  const row = db.prepare(`SELECT * FROM customers WHERE id = ? AND ownerOrgId = ?`).get(req.params.id, org);
  if (!row) return res.status(404).json({ error: 'Customer not found in your list' });
  const b = req.body || {};
  const name = (b.name !== undefined) ? (b.name || '').trim() : row.name;
  if (!name) return res.status(400).json({ error: 'Customer name is required' });
  // Guard against renaming onto another entry's name.
  if (norm(name) !== norm(row.name)) {
    const clash = db.prepare(`SELECT id FROM customers WHERE ownerOrgId = ? AND id != ?`).all(org, row.id).find(r => norm(r.name) === norm(name));
    if (clash) return res.status(409).json({ error: 'Another customer in your list already uses that name' });
  }
  // Fields left out of the request keep their saved value (a partial edit never wipes the rest).
  let saved = []; try { saved = JSON.parse(row.contacts || '[]'); } catch (e) {}
  const f = fieldsFrom(Object.assign({}, row, { contacts: saved }, ...Object.keys(b).filter(k => b[k] !== undefined).map(k => ({ [k]: b[k] }))));
  db.prepare(`UPDATE customers SET name = ?, mcNumber = ?, dotNumber = ?, contactName = ?, contactEmail = ?, contactPhone = ?, address = ?, contacts = ?, note = ? WHERE id = ?`)
    .run(name, f.mcNumber, f.dotNumber, f.contactName, f.contactEmail, f.contactPhone, f.address, f.contacts, f.note, row.id);
  if (b.salesRepUserIds !== undefined) setReps(row.id, org, b.salesRepUserIds);
  // Keep the snapshot name on any of this org's loads pointing here in sync.
  try { db.prepare(`UPDATE loads SET customer = ? WHERE customerId = ? AND orgId IS ?`).run(name, row.id, org); } catch (e) {}
  res.json({ customer: cOut(db.prepare(`SELECT * FROM customers WHERE id = ?`).get(row.id)) });
});

// Remove a customer from this org's list. The load's snapshot name stays, so past loads still read fine.
router.delete('/:id', requireAuth, requireCap('manage_customers'), (req, res) => {
  const org = ownerOrg(req);
  if (!org) return res.status(400).json({ error: 'No organization on this login' });
  const row = db.prepare(`SELECT * FROM customers WHERE id = ? AND ownerOrgId = ?`).get(req.params.id, org);
  if (!row) return res.status(404).json({ error: 'Customer not found in your list' });
  db.prepare(`DELETE FROM customers WHERE id = ?`).run(row.id);
  // Unlink any of this org's loads that pointed at it (keep the name snapshot on the load).
  try { db.prepare(`UPDATE loads SET customerId = NULL WHERE customerId = ? AND orgId IS ?`).run(row.id, org); } catch (e) {}
  res.json({ ok: true });
});

// ---- Bulk import customers into THIS org's list (e.g. a CSV/JSON export). De-duplicates on the
//      normalized name so re-importing updates the existing entry instead of creating a duplicate. ----
router.post('/import', requireAuth, requireCap('manage_customers'), (req, res) => {
  const org = ownerOrg(req);
  if (!org) return res.status(400).json({ error: 'No organization on this login' });
  const records = Array.isArray(req.body && req.body.records) ? req.body.records : [];
  if (!records.length) return res.status(400).json({ error: 'No records to import' });
  const byNorm = new Map();
  db.prepare(`SELECT id, name FROM customers WHERE ownerOrgId = ?`).all(org).forEach(r => byNorm.set(norm(r.name), r));
  const insert = db.prepare(`INSERT INTO customers (id, ownerOrgId, name, mcNumber, dotNumber, contactName, contactEmail, contactPhone, address, contacts, note, createdAt)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const update = db.prepare(`UPDATE customers SET mcNumber=?, dotNumber=?, contactName=?, contactEmail=?, contactPhone=?, address=?, note=? WHERE id=?`);
  let created = 0, updated = 0, skipped = 0; const errors = [];
  const run = db.transaction((rows) => {
    for (const r of rows) {
      try {
        const name = String(r && r.name || '').trim();
        if (!name) { skipped++; continue; }
        const f = fieldsFrom({ mcNumber: r.mcNumber, dotNumber: r.dotNumber,
          contactName: r.contactName || r.contact, contactEmail: r.contactEmail || r.email,
          contactPhone: r.contactPhone || r.phone, address: r.address, note: r.note, contacts: r.contacts });
        const key = norm(name);
        const existing = byNorm.get(key);
        if (existing) { update.run(f.mcNumber, f.dotNumber, f.contactName, f.contactEmail, f.contactPhone, f.address, f.note, existing.id); updated++; }
        else { const id = crypto.randomUUID(); insert.run(id, org, name, f.mcNumber, f.dotNumber, f.contactName, f.contactEmail, f.contactPhone, f.address, f.contacts, f.note, Date.now()); byNorm.set(key, { id, name }); created++; }
      } catch (e) { if (errors.length < 8) errors.push(String(e && e.message || e)); }
    }
  });
  run(records);
  res.json({ ok: true, total: records.length, created, updated, skipped, errors });
});

// ---- Saved signature layouts for a customer (one per document type). List + delete, so layouts can be
//      managed from the Customers area, not only from a document's signature-setup screen. ----
router.get('/:id/layouts', requireAuth, (req, res) => {
  const org = ownerOrg(req);
  if (!org) return res.json({ layouts: [] });
  const cust = db.prepare(`SELECT id, name FROM customers WHERE id = ? AND ownerOrgId = ?`).get(req.params.id, org);
  if (!cust) return res.status(404).json({ error: 'Customer not found in your list' });
  const rows = db.prepare(`SELECT docType, fields, updatedAt, updatedBy FROM sig_templates WHERE ownerOrgId IS ? AND customerId = ? ORDER BY docType`).all(org, cust.id);
  // Include the field array itself (small) so the signature-setup screen can APPLY a chosen layout, not just
  // list/delete it. Falls back to an empty array if the stored JSON is somehow unparseable.
  const layouts = rows.map(t => { let a = []; try { const p = JSON.parse(t.fields); if (Array.isArray(p)) a = p; } catch (e) {} return { docType: t.docType, count: a.length, fields: a, updatedAt: t.updatedAt, updatedBy: t.updatedBy || null }; });
  res.json({ customer: { id: cust.id, name: cust.name }, layouts });
});
// A document to show a saved layout on, so it can be viewed / edited without a load waiting for setup: this
// customer's most recent document of that type. Opened in prepare.html?layout=1, which saves only the layout.
router.get('/:id/layouts/:docType/sample', requireAuth, (req, res) => {
  const org = ownerOrg(req);
  if (!org) return res.status(400).json({ error: 'No organization on this login' });
  const cust = db.prepare(`SELECT id FROM customers WHERE id = ? AND ownerOrgId = ?`).get(req.params.id, org);
  if (!cust) return res.status(404).json({ error: 'Customer not found in your list' });
  const p = db.prepare(`SELECT p.id FROM pods p JOIN loads l ON l.id = p.loadId
      WHERE l.customerId = ? AND p.orgId IS ? AND COALESCE(NULLIF(p.docType,''),'BOL') = ? AND p.filename IS NOT NULL
      ORDER BY (p.status IN ('signed','emailed')), p.uploadedAt DESC LIMIT 1`).get(cust.id, org, req.params.docType);   // a clean, unsigned copy first
  if (!p) return res.status(404).json({ error: 'There’s no ' + req.params.docType + ' for this customer yet to show the layout on. It opens once one has been uploaded.' });
  res.json({ podId: p.id });
});
router.delete('/:id/layouts/:docType', requireAuth, requireCap('manage_customers'), (req, res) => {
  const org = ownerOrg(req);
  if (!org) return res.status(400).json({ error: 'No organization on this login' });
  const cust = db.prepare(`SELECT id FROM customers WHERE id = ? AND ownerOrgId = ?`).get(req.params.id, org);
  if (!cust) return res.status(404).json({ error: 'Customer not found in your list' });
  db.prepare(`DELETE FROM sig_templates WHERE ownerOrgId IS ? AND customerId = ? AND docType = ?`).run(org, cust.id, req.params.docType);
  res.json({ ok: true });
});

// Used by the signed-doc email flow: the customer's contacts flagged to receive documents.
function customerDocEmails(customerId) {
  if (!customerId) return [];
  try {
    const row = db.prepare(`SELECT contacts FROM customers WHERE id = ?`).get(customerId);
    if (!row) return [];
    return parseContacts(row.contacts).filter(c => c && c.email && c.receiveDocs !== false).map(c => String(c.email).trim()).filter(Boolean);
  } catch (e) { return []; }
}

// Used when the driver records pickup: the customer's contacts who asked for the "picked up" email.
function customerPickupEmails(customerId) {
  if (!customerId) return [];
  try {
    const row = db.prepare(`SELECT contacts FROM customers WHERE id = ?`).get(customerId);
    if (!row) return [];
    return parseContacts(row.contacts).filter(c => c && c.email && c.receivePickup === true).map(c => String(c.email).trim()).filter(Boolean);
  } catch (e) { return []; }
}

// The customer ids a given team login is assigned to (used to scope a sales rep's loads list).
function customerIdsForRep(userId) {
  if (!userId) return [];
  try { return db.prepare(`SELECT customerId FROM customer_reps WHERE userId = ?`).all(userId).map(r => r.customerId); }
  catch (e) { return []; }
}
// The email addresses of a customer's assigned reps (used for stop-complete notifications).
function customerRepEmails(customerId) {
  if (!customerId) return [];
  try {
    return db.prepare(`SELECT u.email FROM customer_reps cr JOIN users u ON u.id = cr.userId
      WHERE cr.customerId = ? AND u.email IS NOT NULL AND TRIM(u.email) != ''`).all(customerId).map(r => r.email);
  } catch (e) { return []; }
}

module.exports = router;
module.exports.customerDocEmails = customerDocEmails;
module.exports.customerPickupEmails = customerPickupEmails;
module.exports.customerIdsForRep = customerIdsForRep;
module.exports.customerRepEmails = customerRepEmails;
