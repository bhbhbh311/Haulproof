// Loads: create, search, assign a carrier, assign a driver/truck/trailer, and read history. Org-scoped.
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { db, DATA_DIR } = require('./db');
const { requireAuth, requireCap } = require('./auth');
const { logEvent } = require('./events');
const stoptimes = require('./stoptimes');
const { brokerApproved } = require('./brokers');
const { customerIdsForRep } = require('./customers');
const { stashDoc, stashLoad } = require('./trash');
const notify = require('./notify');
const notes = require('./notes');
const loadinfo = require('./loadinfo');

const router = express.Router();
function myOrg(req) { return req.user.role === 'superadmin' ? ((req.query.orgId || (req.body && req.body.orgId) || '').trim() || null) : (req.user.orgId || null); }
function actorOf(req) { return req.user.email || req.user.name || 'admin'; }
// A document's signing location ("lat,lng" or {lat,lng} JSON) as {lat,lng}, or null.
function gpsPoint(s) {
  if (!s) return null;
  try { const j = JSON.parse(s); if (j && typeof j.lat === 'number' && typeof j.lng === 'number') return { lat: j.lat, lng: j.lng }; } catch (e) {}
  const m = String(s).match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
  return m ? { lat: Number(m[1]), lng: Number(m[2]) } : null;
}
// Stable per-user id for personal preferences (archived loads). JWT carries the user id as `sub`.
function userId(req) { return req.user.sub || req.user.id || req.user.email || ''; }
function isCarrier(req) { return req.user.orgKind === 'carrier'; }
function isBroker(req) { return req.user.orgKind === 'broker'; }
// A load the caller's org OWNS (super sees any). A carrier owns loads it created for itself.
function ownedLoad(req, id) {
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(id);
  if (!load) return null;
  if (req.user.role === 'superadmin') return load;
  return (load.orgId || null) === (req.user.orgId || null) ? load : null;
}
// A load the caller can VIEW/act on: the owning org, super, OR the assigned carrier.
function accessibleLoad(req, id) {
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(id);
  if (!load) return null;
  if (req.user.role === 'superadmin') return load;
  if (isCarrier(req)) return ((load.carrierId || null) === (req.user.orgId || null) || (load.orgId || null) === (req.user.orgId || null)) ? load : null;
  if (isBroker(req)) return ((load.brokerId || null) === (req.user.orgId || null) || (load.orgId || null) === (req.user.orgId || null)) ? load : null;
  return (load.orgId || null) === (req.user.orgId || null) ? load : null;
}
// Should this viewer have the carrier hidden? A CUSTOMER who handed a load to a broker does not see which carrier
// the broker then assigned — that's the broker's business; the customer only ever sees the party they themselves
// assigned (the broker). The broker, the carrier, and master admin all see everything.
function hideCarrierFrom(req, l) {
  if (!l || !l.brokerId) return false;
  if (!req || !req.user || req.user.role === 'superadmin') return false;
  const my = req.user.orgId || null;
  const isBroker = (l.brokerId || null) === my, isCarrier = (l.carrierId || null) === my, isOwner = (l.orgId || null) === my;
  return isOwner && !isBroker && !isCarrier;
}
// The CARRIER hauling someone else's load sees the company that dispatched it (the broker, else the load's owner,
// e.g. Callahan) as the customer, not the shipper's customer: the carrier's dispatchers work for that company, and
// the pickup and delivery names on the load are all a driver needs. The owner, the broker and master admin still
// see the real customer. Returns the name to show, or null when this viewer sees the real customer.
const orgNameQ = db.prepare(`SELECT name FROM orgs WHERE id = ?`);
function carrierSeesAsCustomer(req, l) {
  if (!l || !req || !req.user || req.user.role === 'superadmin') return null;
  const my = req.user.orgId || null;
  if (!my || (l.carrierId || null) !== my || (l.orgId || null) === my || (l.brokerId || null) === my) return null;
  const by = l.brokerId || l.orgId;
  return (by && (orgNameQ.get(by) || {}).name) || l.brokerName || null;
}
// Serialize a load for a given viewer (drops the carrier for a customer who handed the load to a broker).
// Call notes are the writing company's own (notes.js): a viewer sees only their company's newest note.
function loadOut(l, req) {
  if (!l) return l;
  let o = l;
  if ((l.carrierId || l.carrierName) && hideCarrierFrom(req, l)) {
    o = Object.assign({}, l, { carrierId: null, carrierName: null });
  }
  const asCust = carrierSeesAsCustomer(req, l);
  if (asCust) o = Object.assign(o === l ? { ...l } : o, { customer: asCust, customerName: asCust, customerId: null });
  const nv = l.lastNote ? notes.visibleNote(l, notes.viewerOrg(req)) : { lastNote: null, lastNoteAt: null, lastNoteBy: null, noteCount: 0 };
  return Object.assign(o === l ? { ...l } : o, nv, { lastNoteOrg: undefined, stopInfo: undefined, loadInfo: loadinfo.parse(l.stopInfo), samsaraState: undefined, samsaraPos: loadinfo.parse(l.samsaraPos), openIssue: openIssueFor(l.id), driverPhone: driverPhoneFor(l.assignedDriverId) });
}
// The assigned driver's cell, shown beside their name on the load and in the loads list ("417-555-1234").
let _drvPhoneStmt = null;
function driverPhoneFor(driverId) {
  if (!driverId) return null;
  try {
    _drvPhoneStmt = _drvPhoneStmt || db.prepare(`SELECT phone FROM drivers WHERE id = ?`);
    const r = _drvPhoneStmt.get(driverId); const raw = (r && r.phone) || null;
    const n = String(raw || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
    return n.length === 10 ? n.replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3') : raw;
  } catch (e) { return null; }
}
// The newest unresolved driver "Report an issue" on a load (breakdown, accident…), for the red flag in the list.
let _openIssueStmt = null;
function openIssueFor(loadId) {
  if (!loadId) return null;
  try {
    _openIssueStmt = _openIssueStmt || db.prepare(`SELECT id, kind, note, driverName, createdAt FROM load_issues WHERE loadId = ? AND resolvedAt IS NULL ORDER BY createdAt DESC LIMIT 1`);
    return _openIssueStmt.get(loadId) || null;
  } catch (e) { return null; }
}

// How the driver delivers a load: 'paper' = status taps + a photo of the signed paper BOL (the customer hasn't approved
// ePOD yet); 'epod' = the BOL is signed on the phone. Anything else = not set (the app works as it always has).
const POD_MODES = { paper: 'Paper BOL: the driver sends a photo of the signed BOL', epod: 'ePOD: the BOL is signed on the phone' };
const podModeIn = v => (v === 'paper' || v === 'epod') ? v : null;
const stopsIn = v => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? Math.min(n, 20) : null; };
// Does this company allow Paper BOL loads? Off = ePOD is required: every load is ePOD, whatever asked otherwise.
const paperAllowed = orgId => { try { return require('./uiflags').resolveUiFlags(orgId).allowPaperBol !== false; } catch (e) { return true; } };
const podModeFor = (orgId, v) => paperAllowed(orgId) ? podModeIn(v) : 'epod';
// What a new load starts as when nobody chose: the customer's own setting, else the company's (Settings › How drivers deliver)
function defaultPodMode(orgId, customerId) {
  if (!paperAllowed(orgId)) return 'epod';
  try {
    const c = customerId ? db.prepare(`SELECT podMode FROM customers WHERE id = ?`).get(customerId) : null;
    if (c && podModeIn(c.podMode)) return c.podMode;
    const o = orgId ? db.prepare(`SELECT defaultPodMode FROM orgs WHERE id = ?`).get(orgId) : null;
    return (o && podModeIn(o.defaultPodMode)) || null;
  } catch (e) { return null; }
}

// Delivery date (the receiver's date, no time): YYYY-MM-DD. Shown beside the pickup appointment in the loads list.
try { db.exec('ALTER TABLE loads ADD COLUMN deliveryDate TEXT'); } catch (e) {}
// Truck tracking link (e.g. a Samsara Live Share link) pasted in by dispatch or the carrier. Shown on the load to
// everyone on it and put in the signed-POD email. Only https links; "" clears.
try { db.exec('ALTER TABLE loads ADD COLUMN trackingUrl TEXT'); } catch (e) {}
class TrackingError extends Error {}
function trackingIn(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  let u; try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : 'https://' + s); } catch (e) { throw new TrackingError('That isn’t a web link. Paste the whole tracking link (it starts with https://).'); }
  if (u.protocol !== 'https:') throw new TrackingError('The tracking link has to start with https://');
  if (!/\./.test(u.hostname)) throw new TrackingError('That isn’t a web link. Paste the whole tracking link (it starts with https://).');
  const out = u.toString();
  if (out.length > 1000) throw new TrackingError('That link is too long');
  return out;
}
const trackingSite = url => { try { const h = new URL(url).hostname.replace(/^www\./, ''); return /samsara\.com$/i.test(h) ? 'Samsara' : h; } catch (e) { return ''; } };

// "2026-12-02", "12/2", "12/2/2026" or "12/02/26" -> "2026-12-02"; "" / "none" clears; anything else is ignored (undefined)
function dateIn(v) {
  if (v === undefined) return undefined;
  const s = String(v == null ? '' : v).trim();
  if (!s || /^none$/i.test(s)) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  let y, mo, d;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/))) {
    mo = +m[1]; d = +m[2];
    if (m[3]) y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    else { const now = new Date(); y = now.getFullYear(); if (mo < now.getMonth() + 1 - 6) y++; }   // no year: this year, or next if that's long past
  } else return undefined;
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return undefined;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// A company that calls its second number "PO #" (Callahan: main number = "Load #", the load # itself) uses it for the
// pickup's PO #, so the two are one number: setting either sets both. Only the one that changed is copied, so an
// auto-save that re-sends both untouched values changes nothing. `load` is the current load (null when creating).
function pickupPoIsSecondNumber(orgId, load, b) {
  try { if (require('./loadfields').labels(orgId).loadNumber !== 'PO #') return; } catch (e) { return; }
  const v = x => String(x == null ? '' : x).trim() || null;
  const lChanged = b.loadNumber !== undefined && v(b.loadNumber) !== v(load && load.loadNumber);
  const pChanged = b.pickupPo !== undefined && v(b.pickupPo) !== v(load && load.pickupPo);
  // A "second number" that's just the load # again (125541, or 125463 on PO 125463-0) is not a pickup PO
  const po = v(b.poNumber !== undefined ? b.poNumber : load && load.poNumber) || '';
  const isLoadNo = x => !!x && (x === po || po.startsWith(x + '-'));
  if (pChanged && !lChanged) b.loadNumber = v(b.pickupPo) || '';
  else if (lChanged && !pChanged && !isLoadNo(v(b.loadNumber))) b.pickupPo = v(b.loadNumber) || '';
}

// A carrier entering a load FOR a broker/customer that has it on its approved carriers (Show Me entering a Callahan
// load): the companies it may do that for. Only active brokers/customers whose approved list includes this carrier.
function createForOrgs(carrierOrgId) {
  if (!carrierOrgId) return [];
  return db.prepare(`SELECT o.id, o.name, o.kind, o.mcNumber, o.dotNumber FROM broker_carriers bc JOIN orgs o ON o.id = bc.brokerId
     WHERE bc.carrierId = ? AND o.active = 1 AND o.kind IN ('broker','customer') ORDER BY o.name`).all(carrierOrgId);
}
router.get('/create-for', requireAuth, (req, res) => {
  if (!isCarrier(req)) return res.json({ companies: [] });
  res.json({ companies: createForOrgs(req.user.orgId).map(o => ({ id: o.id, name: o.name, kind: o.kind, mcNumber: o.mcNumber || null, dotNumber: o.dotNumber || null })) });
});
// The same load # written with or without the "-0" a company like Callahan puts on its main number (125890 / 125890-0).
// Only for companies whose second number is the "PO #" (their main number is the load #, so "-0" is their convention).
function samePoVariants(orgId, po) {
  po = String(po || '').trim();
  if (!po) return [];
  let dashZero = false; try { dashZero = require('./loadfields').labels(orgId).loadNumber === 'PO #'; } catch (e) {}
  if (!dashZero) return [po];
  if (/^\d+$/.test(po)) return [po, po + '-0'];
  const m = po.match(/^(\d+)-0$/); if (m) return [po, m[1]];
  return [po];
}

// Create/name a load (PO# is the primary identifier, unique per customer).
router.post('/', requireAuth, (req, res) => {
  let orgId = myOrg(req);
  // A carrier entering the load for a broker that approved it: the load is created in the BROKER's account, exactly as
  // if the broker made it, with this carrier already on it. Then the broker's own rules, numbers and lists apply.
  const forId = String((req.body || {}).forOrgId || '').trim();
  let forOrg = null;
  if (forId && !(req.user.role === 'superadmin')) {
    if (!isCarrier(req)) return res.status(403).json({ error: 'Only a carrier can enter a load for a broker' });
    forOrg = createForOrgs(req.user.orgId).find(o => o.id === forId) || null;
    if (!forOrg) { const o = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(forId);
      return res.status(403).json({ error: (o ? o.name : 'That company') + ' hasn’t added your company to its approved carriers in HaulProof, so you can’t enter loads for it. Ask them to add you.' }); }
    orgId = forOrg.id;
    const b = req.body;
    if (b.poNumber) {
      const vs = samePoVariants(orgId, b.poNumber);
      const ex = db.prepare(`SELECT * FROM loads WHERE orgId = ? AND poNumber IN (${vs.map(() => '?').join(',')})`).get(orgId, ...vs);
      if (ex) {
        if ((ex.carrierId || null) === req.user.orgId) return res.json({ load: loadOut(ex, req), existed: true });
        return res.status(409).json({ error: forOrg.name + ' already has load ' + ex.poNumber + ' in HaulProof. Ask them to put your company on it.' });
      }
      // A bare 125890 for a company that numbers its loads 125890-0: use their form, so their own system matches it later.
      if (vs.length === 2 && /^\d+$/.test(String(b.poNumber).trim())) b.poNumber = vs[1];
    }
  }
  if (req.body) pickupPoIsSecondNumber(orgId, null, req.body);
  const { loadNumber, poNumber, customer, consignee, origin, destination } = req.body || {};
  const instructions = String((req.body || {}).instructions || '').trim().slice(0, 4000) || null;
  const asked = podModeIn((req.body || {}).podMode), chosen = asked ? podModeFor(orgId, asked) : null;
  const podMode = chosen || defaultPodMode(orgId, null), podModeAuto = chosen ? 0 : (podMode ? 1 : 0);
  const paperStops = podMode === 'paper' ? (stopsIn((req.body || {}).deliveryStops) || 1) : null;
  if (!poNumber && !loadNumber) return res.status(400).json({ error: 'Provide a PO number or a load number' });
  if (poNumber) {
    const vs = samePoVariants(orgId, poNumber);
    const existing = db.prepare(`SELECT * FROM loads WHERE orgId IS ? AND poNumber = ?`).get(orgId, poNumber)
      || (vs.length > 1 ? db.prepare(`SELECT * FROM loads WHERE orgId IS ? AND poNumber = ?`).get(orgId, vs[1]) : null);
    if (existing) {
      if (chosen && chosen !== existing.podMode) db.prepare(`UPDATE loads SET podMode = ?, paperStops = ?, podModeAuto = 0 WHERE id = ?`).run(chosen, paperStops, existing.id);
      try { require('./checkon').applyPickup(existing, req.body || {}, actorOf(req)); } catch (e) {}   // a resend can fill in the pickup time
      if (req.body.loadInfo && !existing.stopInfo) loadinfo.save(existing.id, { ...req.body.loadInfo, source: req.body.loadInfo.source || 'booking', by: actorOf(req) });
      return res.json({ load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(existing.id), req), existed: true });
    }
  }
  const id = crypto.randomUUID();
  // A carrier creating its own load IS the carrier — default it to their company (they can change it later).
  let carrierId = null, carrierName = null;
  if (isCarrier(req) && req.user.orgId && (forOrg || orgId === req.user.orgId)) { carrierId = req.user.orgId; const o = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(carrierId); carrierName = o ? o.name : null; }
  // Entered for a broker: link the customer to the broker's own customer list when the name matches one there.
  let customerId = null;
  if (forOrg && customer) { const c = db.prepare(`SELECT id, name FROM customers WHERE ownerOrgId = ? AND TRIM(name) = TRIM(?) COLLATE NOCASE`).get(forOrg.id, customer); if (c) customerId = c.id; }
  db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, customer, customerId, consignee, origin, destination, carrierId, carrierName, instructions, podMode, paperStops, podModeAuto, status, createdBy, createdAt)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, ?, ?, ?)`)
    .run(id, orgId, loadNumber || null, poNumber || null, customer || null, customerId, consignee || null, origin || null, destination || null, carrierId, carrierName, instructions, podMode, paperStops, podModeAuto, forOrg ? 'assigned' : 'open', req.user.email, Date.now());
  { const b = req.body || {}, cut = v => String(v || '').trim().replace(/\s+/g, ' ').slice(0, 80) || null;
    if (b.pickupPo || b.deliveryPo) db.prepare(`UPDATE loads SET pickupPo = ?, deliveryPo = ? WHERE id = ?`).run(cut(b.pickupPo), cut(b.deliveryPo), id);
    const dd = dateIn(b.deliveryDate); if (dd) db.prepare(`UPDATE loads SET deliveryDate = ? WHERE id = ?`).run(dd, id);
    if (b.loadInfo) loadinfo.save(id, { ...b.loadInfo, source: b.loadInfo.source || 'booking', by: actorOf(req) }); }
  let load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(id);
  logEvent({ orgId, loadId: id, poNumber: poNumber || null, type: 'created', detail: 'Load created' + (poNumber ? ' for PO ' + poNumber : '') + (podMode ? ' · ' + POD_MODES[podMode] : '')
    + (forOrg ? ' · entered by the carrier ' + (carrierName || '') + ' for ' + forOrg.name : ''), actor: actorOf(req) });
  if (forOrg) {
    logEvent({ orgId, loadId: id, poNumber: poNumber || null, type: 'carrier_assigned', detail: 'Carrier ' + (carrierName || '') + ' (entered the load themselves)', actor: actorOf(req) });
    try { applyRegularDriver(load, orgId); } catch (e) {}   // the broker's "always this driver" for this carrier
  }
  // Pickup appointment: never blocks creating the load. A time it can't read falls back to just the date.
  const CO = require('./checkon'), pb = req.body || {};
  try { CO.applyPickup(load, pb, actorOf(req)); }
  catch (e) { try { if (pb.pickup) CO.applyPickup(load, { pickup: String(pb.pickup).trim().split(/\s+/)[0] }, actorOf(req)); } catch (e2) {} }
  load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(id);
  res.json({ load: loadOut(load, req), existed: false });
});

// Copy a load: create a NEW load that carries the customer, carrier, broker, driver and equipment from an
// existing one ("same carrier, same driver as last time"), with a fresh PO and NO documents. Owner / super only.
router.post('/:id/duplicate', requireAuth, (req, res) => {
  const src = ownedLoad(req, req.params.id);
  if (!src) return res.status(404).json({ error: 'Load not found' });
  const poNumber = (req.body && req.body.poNumber || '').trim();
  const loadNumber = (req.body && req.body.loadNumber || '').trim();
  if (!poNumber) return res.status(400).json({ error: 'A new PO # is required for the copy.' });
  const orgId = src.orgId || null;
  const clash = db.prepare(`SELECT 1 FROM loads WHERE orgId IS ? AND poNumber = ?`).get(orgId, poNumber);
  if (clash) return res.status(409).json({ error: 'A load with PO ' + poNumber + ' already exists — pick a different PO.' });
  const id = crypto.randomUUID();
  const assigned = !!(src.carrierId || src.brokerId);
  db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, customer, customerId, consignee, origin, destination, carrierId, carrierName, brokerId, brokerName, driverName, truck, trailer, status, createdBy, createdAt)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, orgId, loadNumber || null, poNumber, src.customer || null, src.customerId || null, null, src.origin || null, src.destination || null,
         src.carrierId || null, src.carrierName || null, src.brokerId || null, src.brokerName || null, src.driverName || null, src.truck || null, src.trailer || null,
         assigned ? 'assigned' : 'open', req.user.email, Date.now());
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(id);
  logEvent({ orgId, loadId: id, poNumber, type: 'created',
    detail: 'Copied from PO ' + (src.poNumber || src.loadNumber || 'a previous load') + (src.carrierName ? ' · carrier ' + src.carrierName : '') + (src.driverName ? ' · driver ' + src.driverName : ''),
    actor: actorOf(req) });
  res.json({ load: loadOut(load, req) });
});

// Search loads. Customers see their own; a carrier sees loads assigned to it.
router.get('/', requireAuth, (req, res) => {
  const { q, po, load } = req.query;
  const where = [], args = [];
  // Carriers see loads they OWN (self-service) plus loads assigned to them.
  if (isCarrier(req)) { where.push(`(orgId IS ? OR carrierId = ?)`); args.push(req.user.orgId || null, req.user.orgId || ''); }
  // Brokers see loads a customer handed to them.
  else if (isBroker(req)) { where.push(`(orgId IS ? OR brokerId = ?)`); args.push(req.user.orgId || null, req.user.orgId || ''); }
  else { where.push(`orgId IS ?`); args.push(myOrg(req)); }
  // A sales rep's DEFAULT list shows only loads for the customers they're assigned to (so they aren't
  // buried in other reps' work). They can still find anything by searching (q/po/load) — the filter only
  // applies to the plain, unsearched list.
  if (req.user.role === 'sales' && !q && !po && !load) {
    const mine = customerIdsForRep(req.user.sub || req.user.id);
    if (mine.length) { where.push(`customerId IN (${mine.map(() => '?').join(',')})`); args.push(...mine); }
    else { where.push('1 = 0'); }   // no customers assigned yet → empty default list (search still works)
  }
  if (po) { where.push(`poNumber LIKE ?`); args.push(`%${po}%`); }
  if (load) { where.push(`loadNumber LIKE ?`); args.push(`%${load}%`); }
  // One driver's loads (the Drivers page "Loads" button): what's assigned to that exact driver record, not every
  // "Keith" on every carrier. Still limited to loads this account can see.
  const driverId = String(req.query.driverId || '').trim();
  if (driverId) { where.push(`assignedDriverId = ?`); args.push(driverId); }
  // One box finds a load by PO #, load #, customer, consignee, carrier, driver, origin/destination, truck or trailer
  if (q) {
    const cols = ['poNumber', 'loadNumber', 'customer', 'consignee', 'carrierName', 'driverName', 'origin', 'destination', 'truck', 'trailer'];
    where.push('(' + cols.map(c => `${c} LIKE ?`).join(' OR ') + ` OR customerId IN (SELECT id FROM customers WHERE name LIKE ?))`);
    args.push(...cols.map(() => `%${q}%`), `%${q}%`);
  }
  // Per-user archiving: each user can hide loads from their own list. The default list drops archived loads;
  // `?archived=1` shows ONLY the archived ones (the "Show archived" cleanup view). A search still looks across
  // everything (archived rows come back flagged so they can be found) so nothing is ever truly lost.
  const uid = userId(req);
  const archIds = uid ? db.prepare(`SELECT loadId FROM load_archives WHERE userId = ?`).all(uid).map(r => r.loadId) : [];
  const archSet = new Set(archIds);
  const archivedOnly = req.query.archived === '1' || req.query.archived === 'true';
  const searching = !!(q || po || load || driverId);
  if (archivedOnly) {
    if (archIds.length) { where.push(`id IN (${archIds.map(() => '?').join(',')})`); args.push(...archIds); }
    else { where.push('1 = 0'); }   // nothing archived yet → empty archived view
  } else if (!searching && archIds.length) {
    where.push(`id NOT IN (${archIds.map(() => '?').join(',')})`); args.push(...archIds);
  }
  // Sort by most-recent ACTIVITY (newest first): the later of the load's creation and its latest document
  // upload. So a fresh driver upload floats its load to the top even when the load record itself is older.
  const rows = db.prepare(`SELECT * FROM loads WHERE ${where.join(' AND ')}
     ORDER BY max(loads.createdAt, COALESCE((SELECT MAX(uploadedAt) FROM pods WHERE pods.loadId = loads.id), 0)) DESC
     LIMIT 200`).all(...args);
  // Attach ONLY the latest history event to each load (the list shows the current step;
  // the full timeline lives in the load's detail view).
  const lastEv = db.prepare(`SELECT type, detail, actor, createdAt, actorOrg FROM load_events WHERE loadId = ? AND type != 'dispatcher' ORDER BY createdAt DESC LIMIT 1`);
  const vOrg = notes.viewerOrg(req);
  // Carrier/broker viewers also see which CUSTOMER each load came from (customers never see this — they
  // only ever see their own loads).
  const viewerIsCB = isCarrier(req) || isBroker(req);
  const orgName = db.prepare(`SELECT name FROM orgs WHERE id = ?`);
  // A load is "complete" when it has at least one document and EVERY document is signed/emailed. Such loads
  // drop off the default Loads list (still findable via search) so only loads needing action remain.
  const podStat = db.prepare(`SELECT COUNT(*) AS total,
     SUM(CASE WHEN status IN ('signed','emailed') THEN 1 ELSE 0 END) AS done,
     SUM(CASE WHEN status = 'awaiting_build' THEN 1 ELSE 0 END) AS awaiting,
     SUM(CASE WHEN status = 'prepared' THEN 1 ELSE 0 END) AS prepared,
     SUM(CASE WHEN emailStatus IN ('failed','partial') THEN 1 ELSE 0 END) AS mailfail,
     MAX(CASE WHEN status IN ('signed','emailed') THEN signedAt END) AS lastSigned
     FROM pods WHERE loadId = ? AND status NOT IN ('parked','not_used') AND NOT (redoOf IS NOT NULL AND (status IN ('prepared','awaiting_build') OR COALESCE(pickPending, 0) = 1))`);
  // Redos ("Send to driver again"): copies out with the driver, and stops whose two signed copies wait for a pick.
  const redoStat = db.prepare(`SELECT SUM(CASE WHEN pickPending = 1 AND redoOf IS NOT NULL THEN 1 ELSE 0 END) AS pickpend,
     SUM(CASE WHEN redoOf IS NOT NULL AND status IN ('prepared','awaiting_build') THEN 1 ELSE 0 END) AS redoout
     FROM pods WHERE loadId = ?`);
  // Where the driver is right now: the latest check-in at a stop that hasn't been checked out of yet (the driver's
  // "Arrived" tap). Drives "At pickup" / "At delivery" in the list instead of a flat "Assigned".
  let atStopQ = null;
  try { atStopQ = db.prepare(`SELECT kind, stopNumber, inAt FROM stop_times WHERE loadId = ? AND inAt IS NOT NULL AND outAt IS NULL ORDER BY inAt DESC LIMIT 1`); } catch (e) {}
  const lastOutQ = (() => { try { return db.prepare(`SELECT kind, stopNumber, outAt FROM stop_times WHERE loadId = ? AND outAt IS NOT NULL ORDER BY outAt DESC LIMIT 1`); } catch (e) { return null; } })();
  const dispOf = dispatcherMap(req.user.orgId, rows.map(l => l.id));
  const out = rows.map(l => {
    // Scrub the carrier out of the list row's last-event too, so a "Carrier assigned (X)" event doesn't leak
    // the broker's carrier to the customer.
    let le = lastEv.get(l.id) || null;
    if (le && !notes.eventVisible(le, l, vOrg)) le = null;   // another company's call note
    if (le) delete le.actorOrg;
    if (le && hideCarrierFrom(req, l)) {
      const cn = (l.carrierName || '').toLowerCase();
      if (le.type === 'carrier_assigned' || (cn && (le.detail || '').toLowerCase().includes(cn))) le = null;
    }
    const o = { ...loadOut(l, req), lastEvent: le };
    const ps = podStat.get(l.id); o.complete = !!(ps && ps.total > 0 && Number(ps.done) === Number(ps.total));
    // Actionable document state (drives a clear status pill instead of a vague "Updated"):
    o.needsSetup = !!(ps && Number(ps.awaiting) > 0);   // a driver uploaded a doc for dispatch to set up
    o.readyToSign = !!(ps && Number(ps.prepared) > 0);  // dispatch released it — waiting on the driver's signature
    // Per-stop signing progress so the list can show "1 of 2 signed" and a "✓ Completed" state.
    o.stopsTotal = ps ? Number(ps.total || 0) : 0;      // documents/stops filed on this load
    o.stopsDone = ps ? Number(ps.done || 0) : 0;        // how many are signed/emailed
    // A paper-BOL load needs a signed-BOL photo from every delivery stop: with 1 of 2 photos in it is
    // "1 of 2 stops signed", not "Completed" (125568: the second drop has no document until the driver sends it).
    if (l.podMode === 'paper' && o.stopsTotal > 0 && Number(l.paperStops || 1) > o.stopsTotal) {
      o.stopsTotal = Number(l.paperStops);
      o.complete = false;
    }
    o.emailFailed = ps ? Number(ps.mailfail || 0) : 0;  // signed copies whose email didn't go out (dashboard + Resend)
    o.lastSignedAt = ps && ps.lastSigned ? Number(ps.lastSigned) : null;
    const rs = redoStat.get(l.id) || {};
    o.pickPending = Number(rs.pickpend || 0);   // stops with two signed copies waiting for dispatch to keep one
    o.redoOut = Number(rs.redoout || 0);        // stops sent to the driver again, not signed yet
    if (o.pickPending) o.complete = false;
    try { const a = atStopQ && atStopQ.get(l.id); o.atStop = a ? { kind: a.kind, stop: a.stopNumber || null, inAt: a.inAt } : null; } catch (e) { o.atStop = null; }
    try { const b = lastOutQ && lastOutQ.get(l.id); o.lastOut = b ? { kind: b.kind, stop: b.stopNumber || null, outAt: b.outAt } : null; } catch (e) { o.lastOut = null; }
    if (viewerIsCB && (l.orgId || null) !== (req.user.orgId || null) && !carrierSeesAsCustomer(req, l)) o.customerName = (orgName.get(l.orgId) || {}).name || null;
    o.archived = archSet.has(l.id);   // this user has hidden this load from their own list
    const d = dispOf.get(l.id); o.myDispatcherId = d ? d.userId : null; o.myDispatcherName = d ? d.name : null;
    return o;
  });
  res.json({ count: out.length, results: out, viewerKind: req.user.orgKind || null, archivedCount: archIds.length });
});

// One load plus its documents.
router.get('/:id', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  // Self-heal a drifted PO: a document's PO must match its load. The dedupe-rename rule could suffix a document's
  // PO (SCR017BOL -> SCR017BOL-4) while it attached to this load by load #, leaving the driver app showing a
  // different PO than dispatch. Bring any out-of-step documents back in line with the load's PO.
  try { if (load.poNumber) db.prepare(`UPDATE pods SET poNumber = ? WHERE loadId = ? AND poNumber IS NOT ?`).run(load.poNumber, load.id, load.poNumber); } catch (e) {}
  const pods = db.prepare(`SELECT id, orgId, poNumber, loadNumber, docType, filename, consignee, stopNumber, missingSteps, receiverId, receiverName, salesRepUserId, signedAt, uploadedAt, status, dupWarn, assignedDriverId, rejectedPage, rejectReason, parkedReason, parkedAt, redoOf, pickPending, notUsedAt, notUsedBy, (originalFile IS NOT NULL) AS hasOriginal, (photoOrigFile IS NOT NULL) AS hasPhotoOrig, (photoFullFile IS NOT NULL) AS hasFullPhoto, photoUsingOrig, assignedDriverName, driver, recipients, emailStatus, emailError, emailFailedTo, emailNextRetryAt, gps, gpsSource, gpsAcc FROM pods WHERE loadId = ? ORDER BY (stopNumber IS NULL), stopNumber ASC, uploadedAt ASC`).all(load.id)
    .map(p => ({ ...p, gps: gpsPoint(p.gps), fileUrl: `/api/pods/${p.id}/file` }));
  const uid = userId(req);
  const archived = uid ? !!db.prepare(`SELECT 1 FROM load_archives WHERE userId = ? AND loadId = ?`).get(uid, load.id) : false;
  // Authority warnings on the assigned carrier/broker (added by an admin override, not yet active on FMCSA).
  const warnOf = (id) => { if (!id) return null; const o = db.prepare(`SELECT authWarning FROM orgs WHERE id = ?`).get(id); return o ? o.authWarning || null : null; };
  const lo = loadOut(load, req);
  const disp = dispatcherMap(req.user.orgId, [load.id]).get(load.id) || null;
  res.json({ load: { ...lo, archived, myDispatcherId: disp ? disp.userId : null, myDispatcherName: disp ? disp.name : null, carrierAuthWarning: lo.carrierId ? warnOf(lo.carrierId) : null, brokerAuthWarning: warnOf(load.brokerId) }, pods, stopTimes: stoptimes.listFor(load.id), loadFields: require('./loadfields').valuesFor(load),
    // another company's load: their names for its fields, with the standard name after ("BOL # (PO #)")
    ownerLabels: (load.orgId && load.orgId !== req.user.orgId) ? require('./loadfields').shared(load.orgId) : null,
    stepAnswers: require('./steps').answersFor(load.id).map(a => ({ name: a.name || '(removed step)', when: a.whenAt, stopNumber: a.stopNumber, value: a.value, at: a.at })),
    driverInfo: loadDriverInfo(req, load),
    issues: issuesFor(load.id) });
});

// Driver-reported issues on a load (newest first), with a map link when the phone sent a location.
function issuesFor(loadId) {
  try {
    return db.prepare(`SELECT id, kind, note, driverName, gpsLat, gpsLng, createdAt, resolvedAt, resolvedBy FROM load_issues WHERE loadId = ? ORDER BY createdAt DESC`).all(loadId)
      .map(i => ({ id: i.id, kind: i.kind, note: i.note, driverName: i.driverName, createdAt: i.createdAt, resolvedAt: i.resolvedAt, resolvedBy: i.resolvedBy,
        map: (typeof i.gpsLat === 'number' && typeof i.gpsLng === 'number') ? ('https://maps.google.com/?q=' + i.gpsLat.toFixed(5) + ',' + i.gpsLng.toFixed(5)) : null }));
  } catch (e) { return []; }
}
// Office marks a driver's issue handled — the red banner goes away (it stays in the load's history).
router.post('/:id/issues/:issueId/resolve', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const i = db.prepare(`SELECT * FROM load_issues WHERE id = ? AND loadId = ?`).get(req.params.issueId, load.id);
  if (!i) return res.status(404).json({ error: 'Issue not found' });
  if (!i.resolvedAt) {
    const who = actorOf(req);
    db.prepare(`UPDATE load_issues SET resolvedAt = ?, resolvedBy = ? WHERE id = ?`).run(Date.now(), who, i.id);
    logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'driver_issue_resolved',
      detail: 'Driver issue marked resolved (' + i.kind + (i.note ? ': ' + String(i.note).slice(0, 80) : '') + ')', actor: who });
  }
  res.json({ ok: true, issues: issuesFor(load.id) });
});

// The assigned driver, for the load screen: when they last tapped their HaulProof link, and — for someone who may
// manage that driver (their own company's, or a broker allowed to manage the carrier's roster) — the link and where
// "Text link" posts. The link itself is a driver credential, so other viewers only get the opened times.
function loadDriverInfo(req, load) {
  if (!load.assignedDriverId) return null;
  try {
    const d = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(load.assignedDriverId);
    if (!d) return null;
    const out = { id: d.id, name: d.name, hasPin: !!d.pinHash, linkOpenedAt: d.linkOpenedAt || null, linkLastOpenedAt: d.linkLastOpenedAt || null };
    const manager = req.user && (['admin', 'superadmin', 'dispatcher'].includes(req.user.role)
      || (typeof require('./auth').userHasCap === 'function' && require('./auth').userHasCap(req, 'manage_drivers')));
    if (!manager || d.active === 0) return out;
    let textUrl = null;
    if (d.orgId && d.orgId === req.user.orgId) textUrl = '/api/drivers/' + encodeURIComponent(d.id) + '/text-link';
    else if (d.orgId && d.orgId === load.carrierId && require('./drivers').brokerMayManageCarrier(req, load.carrierId).ok)
      textUrl = '/api/drivers/for-carrier/' + encodeURIComponent(load.carrierId) + '/' + encodeURIComponent(d.id) + '/text-link';
    if (!textUrl) return out;
    let lastText = null; try { lastText = require('./twilio').lastTextFor(d.id); } catch (e) {}
    return Object.assign(out, { phone: d.phone || '', link: require('./driverlink').driverLink(req, d), textUrl, noText: !!d.noText, noTextNote: d.noTextNote || null, lastText });
  } catch (e) { return null; }
}

// Serve one of a load's pickup proof-photos (dispatcher/portal view). Auth'd like the load itself.
router.get('/:loadId/pickup-photo/:photoId', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.loadId);
  if (!load) return res.status(404).end();
  const pid = req.params.photoId;
  if (!/^[a-f0-9-]{36}$/i.test(pid)) return res.status(404).end();
  let photos = []; try { photos = load.pickedUpPhotos ? JSON.parse(load.pickedUpPhotos) : []; } catch (e) {}
  if (!photos.some(p => p && p.id === pid)) return res.status(404).end();
  // ?orig=1: the photo as the driver took it, when it was cleaned up (see pickupclean.js)
  const orig = path.join(DATA_DIR, 'pickup-photos', pid + '.orig.jpg');
  const fp = req.query.orig && fs.existsSync(orig) ? orig : path.join(DATA_DIR, 'pickup-photos', pid + '.jpg');
  if (!fs.existsSync(fp)) return res.status(404).end();
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  fs.createReadStream(fp).pipe(res);
});

// Dispatch says a pickup photo is (bol: true) or isn't (bol: false) the BOL signed at pickup. Marking it cleans it up.
router.post('/:loadId/pickup-photo/:photoId/kind', requireAuth, express.json(), async (req, res) => {
  const load = accessibleLoad(req, req.params.loadId);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const bol = !!(req.body && req.body.bol);
  const p = await require('./pickupclean').setKind(load.id, req.params.photoId, bol);
  if (!p) return res.status(404).json({ error: 'Photo not found' });
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'picked_up',
    detail: bol ? 'Pickup photo marked as the BOL signed at pickup' : 'Pickup photo marked as a photo (not the BOL)', actor: actorOf(req) });
  res.json({ ok: true, photo: p });
});

// Serve one of a load's delivery proof-photos (dispatcher/portal view). Auth'd like the load itself.
router.get('/:loadId/delivery-photo/:photoId', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.loadId);
  if (!load) return res.status(404).end();
  const pid = req.params.photoId;
  if (!/^[a-f0-9-]{36}$/i.test(pid)) return res.status(404).end();
  let photos = []; try { photos = load.deliveredPhotos ? JSON.parse(load.deliveredPhotos) : []; } catch (e) {}
  if (!photos.some(p => p && p.id === pid)) return res.status(404).end();
  const fp = path.join(DATA_DIR, 'delivery-photos', pid + '.jpg');
  if (!fs.existsSync(fp)) return res.status(404).end();
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  fs.createReadStream(fp).pipe(res);
});

// Dispatch correction: reset a recorded pickup (e.g. a driver tapped "Pickup complete" by mistake). Clears the
// time / GPS / photos (and deletes the photo files) and logs it. Anyone who can manage the load may do it.
router.post('/:id/clear-pickup', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  try {
    const photos = load.pickedUpPhotos ? JSON.parse(load.pickedUpPhotos) : [];
    (photos || []).forEach(p => { if (p && /^[a-f0-9-]{36}$/i.test(p.id)) { try { fs.unlinkSync(path.join(DATA_DIR, 'pickup-photos', p.id + '.jpg')); } catch (e) {} } });
    require('./pickupclean').removeFiles(photos);
  } catch (e) {}
  // Clear time/GPS/photos. Fall back to just time/GPS if the pickedUpPhotos column isn't present yet (e.g. db.js
  // not deployed in the same push), so a reset never fails for a schema-version mismatch.
  try { db.prepare(`UPDATE loads SET pickedUpAt = NULL, pickedUpGps = NULL, pickedUpPhotos = NULL WHERE id = ?`).run(load.id); }
  catch (e) { try { db.prepare(`UPDATE loads SET pickedUpAt = NULL, pickedUpGps = NULL WHERE id = ?`).run(load.id); } catch (e2) {} }
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'pickup_cleared', detail: 'Pickup reset by dispatch', actor: actorOf(req) });
  stoptimes.clearAutoOut(load, 'pickup', 0, 'pickup');   // the automatic check-out came from that pickup — undo it too
  const updated = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id);
  res.json({ ok: true, load: loadOut(updated, req) });
});

// Dispatch correction: reset "On my way" (a test run, or tapped by mistake). The driver can tap it again.
router.post('/:id/clear-en-route', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  db.prepare(`UPDATE loads SET enRouteAt = NULL, enRouteGps = NULL WHERE id = ?`).run(load.id);
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'en_route_cleared', detail: '"On my way" reset by dispatch', actor: actorOf(req) });
  res.json({ ok: true, load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), req) });
});

// Reset the whole load back to "not started" (a driver's test run): clears On my way, pickup (time/GPS/photos),
// delivery photos, in/out times, driver step answers and the "completed" mark. Every signed document goes to the
// recovery bin (restorable); an ePOD stop gets a fresh unsigned copy of its clean original so the driver can sign
// it again. The driver's unsigned stops and dispatch's setup are left alone. Logged in the load history.
function resetLoad(load, actor) {
  const now = Date.now(), done = { signedRemoved: 0, reissued: 0 };
  const unlinkPhotos = (json, dir) => { try { (JSON.parse(json || '[]') || []).forEach(p => { if (p && /^[a-f0-9-]{36}$/i.test(p.id)) { try { fs.unlinkSync(path.join(DATA_DIR, dir, p.id + '.jpg')); } catch (e) {} try { fs.unlinkSync(path.join(DATA_DIR, dir, p.id + '.orig.jpg')); } catch (e) {} } }); } catch (e) {} };
  unlinkPhotos(load.pickedUpPhotos, 'pickup-photos'); unlinkPhotos(load.deliveredPhotos, 'delivery-photos');
  for (const col of ['enRouteAt', 'enRouteGps', 'pickedUpAt', 'pickedUpGps', 'pickedUpPhotos', 'deliveredPhotos', 'completeNotifiedAt', 'checkOnStage']) {
    try { db.prepare(`UPDATE loads SET ${col} = NULL WHERE id = ?`).run(load.id); } catch (e) {}   // a column not on this db yet is skipped
  }
  try { db.prepare(`DELETE FROM stop_times WHERE loadId = ?`).run(load.id); } catch (e) {}
  try { db.prepare(`DELETE FROM step_answers WHERE loadId = ?`).run(load.id); } catch (e) {}
  const pods = db.prepare(`SELECT * FROM pods WHERE loadId = ? AND (status IN ('signed','emailed') OR (redoOf IS NOT NULL AND status IN ('prepared','awaiting_build')))`).all(load.id);
  for (const p of pods) {
    // a "sign again" copy still out with the driver goes too — its signed original is being reset anyway
    if (p.redoOf && p.status !== 'signed' && p.status !== 'emailed') { try { stashDoc(p, 'doc', actor); } catch (e) {} db.prepare(`DELETE FROM pods WHERE id = ?`).run(p.id); continue; }
    if (p.originalFile && fs.existsSync(p.originalFile)) {   // ePOD: put the clean, unsigned stop back for the driver
      let fields = '[]'; try { const f = JSON.parse(p.originalFields || '[]'); if (Array.isArray(f) && f.length) fields = JSON.stringify(f); } catch (e) {}
      const id = crypto.randomUUID(), fp = path.join(DATA_DIR, 'pods', id + '.pdf');
      fs.copyFileSync(p.originalFile, fp);
      const drvId = p.signedByDriverId || p.assignedDriverId || load.assignedDriverId || null;
      const drv = drvId ? db.prepare(`SELECT id, name FROM drivers WHERE id = ?`).get(drvId) : null;
      db.prepare(`INSERT INTO pods (id, orgId, loadId, loadNumber, poNumber, consignee, receiverId, receiverName, stopNumber, salesRepUserId, docType, filename, filepath, sizeBytes, fields, recipients, status, assignedDriverId, assignedDriverName, uploadedAt)
        VALUES (@id,@orgId,@loadId,@loadNumber,@poNumber,@consignee,@receiverId,@receiverName,@stopNumber,@salesRepUserId,@docType,@filename,@filepath,@sizeBytes,@fields,'[]',@status,@assignedDriverId,@assignedDriverName,@uploadedAt)`)
        .run({ id, orgId: p.orgId || null, loadId: load.id, loadNumber: p.loadNumber || null, poNumber: p.poNumber || null, consignee: p.consignee || null,
          receiverId: p.receiverId || null, receiverName: p.receiverName || null, stopNumber: p.stopNumber || null, salesRepUserId: p.salesRepUserId || null,
          docType: p.docType || 'BOL', filename: String(p.filename || 'document').replace(/^Signed\s+/i, ''), filepath: fp, sizeBytes: fs.statSync(fp).size, fields,
          status: fields !== '[]' ? 'prepared' : 'awaiting_build', assignedDriverId: drv ? drv.id : null, assignedDriverName: drv ? drv.name : null, uploadedAt: now });
      done.reissued++;
    }
    try { stashDoc(p, 'doc', actor); } catch (e) { console.error('reset stashDoc', e.message); }
    db.prepare(`DELETE FROM pods WHERE id = ?`).run(p.id);
    done.signedRemoved++;
  }
  // a POD photo the driver later retook (set aside as not used) goes to the recovery bin with the rest
  for (const p of db.prepare("SELECT * FROM pods WHERE loadId = ? AND status = 'not_used' AND paperSigned = 1").all(load.id)) {
    try { stashDoc(p, 'doc', actor); } catch (e) {} db.prepare('DELETE FROM pods WHERE id = ?').run(p.id);
  }
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'load_reset', actor,
    detail: 'Load reset by dispatch (test run): On my way, pickup, in/out times and photos cleared'
      + (done.signedRemoved ? '; ' + done.signedRemoved + ' signed document' + (done.signedRemoved === 1 ? '' : 's') + ' moved to the recovery bin' : '')
      + (done.reissued ? '; ' + done.reissued + ' stop' + (done.reissued === 1 ? '' : 's') + ' back with the driver to sign' : '') });
  return done;
}
router.post('/:id/reset', requireAuth, requireCap('delete_loadsdocs'), (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  try {
    const r = resetLoad(load, actorOf(req));
    res.json({ ok: true, ...r, load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), req) });
  } catch (e) { console.error('reset load', e.message); res.status(500).json({ error: 'Could not reset the load' }); }
});

// Dispatch correction of a stop's in/out time: { kind: 'pickup' | 'delivery', stopNumber, inAt, outAt } where each
// time is epoch ms, null to clear, or omitted to leave as is. Anyone who can manage the load may do it; it's logged.
router.put('/:id/stop-times', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const b = req.body || {};
  try {
    stoptimes.dispatchSet({ load, kind: b.kind, stopNumber: b.stopNumber, inAt: b.inAt, outAt: b.outAt, actor: actorOf(req) });
    res.json({ ok: true, stopTimes: stoptimes.listFor(load.id) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Load info for the driver (stops with address / phone / hours / PU #s, equipment, instructions): set or replace it
// ({ loadInfo }, or { loadInfo: null } to clear), or have Claude read it from the rate con (raw PDF or photo body).
router.put('/:id/load-info', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const b = req.body || {};
  const info = b.loadInfo ? loadinfo.save(load.id, { ...b.loadInfo, source: b.loadInfo.source || 'typed', by: actorOf(req) }) : loadinfo.save(load.id, null);
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'updated', detail: info ? 'Load info for the driver updated' : 'Load info for the driver removed', actor: actorOf(req) });
  res.json({ ok: true, loadInfo: info });
});
router.post('/:id/read-ratecon', requireAuth, express.raw({ type: ['application/pdf', 'image/*'], limit: '20mb' }), async (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Send the rate con as a PDF or a photo' });
  const AI = require('./aiplace');
  const acc = AI.aiAccess(load.orgId || req.user.orgId);
  if (!acc.ok) return res.status(acc.reason === 'not_configured' ? 503 : 402).json({ error: acc.message });
  try {
    const mime = String(req.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    const { info, resp } = await loadinfo.readRatecon(req.body, mime);
    AI.logUsage(req, null, 'ratecon', resp);
    const saved = loadinfo.save(load.id, { ...info, source: 'rate con', by: actorOf(req) });
    if (!saved) return res.status(422).json({ error: 'No stops found on that document. Is it the rate con?' });
    const n = saved.stops.length;
    logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'updated', detail: `Load info read from the rate con (${n} stop${n === 1 ? '' : 's'}) for the driver`, actor: actorOf(req) });
    res.json({ ok: true, loadInfo: saved });
  } catch (e) {
    console.error('read-ratecon', e.message);
    res.status(e.status || (e.notConfigured ? 503 : 502)).json({ error: e.status ? e.message : 'Couldn’t read the rate con right now. Try again.' });
  }
});

// Archive / un-archive a load for the CURRENT user only (a personal view filter — never a delete).
// Body { archived: true } hides it from this user's Loads list; { archived: false } brings it back.
router.put('/:id/archive', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);   // must be a load this user can actually see
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const uid = userId(req);
  if (!uid) return res.status(400).json({ error: 'No user' });
  const on = req.body && (req.body.archived === true || req.body.archived === 'true' || req.body.archived === 1);
  if (on) {
    db.prepare(`INSERT OR IGNORE INTO load_archives (userId, loadId, createdAt) VALUES (?,?,?)`).run(uid, load.id, Date.now());
  } else {
    db.prepare(`DELETE FROM load_archives WHERE userId = ? AND loadId = ?`).run(uid, load.id);
  }
  res.json({ ok: true, archived: !!on });
});

// The dispatcher each company put on its loads: Map loadId -> { userId, name } for ONE company (the viewer's), so a
// carrier only ever sees its own people and a broker its own. Super-admin with no company sees none.
function dispatcherMap(orgId, loadIds) {
  const m = new Map();
  if (!orgId || !loadIds || !loadIds.length) return m;
  for (let i = 0; i < loadIds.length; i += 400) {
    const chunk = loadIds.slice(i, i + 400);
    db.prepare(`SELECT ld.loadId, ld.userId, u.name, u.email FROM load_dispatchers ld JOIN users u ON u.id = ld.userId
                WHERE ld.orgId = ? AND ld.loadId IN (${chunk.map(() => '?').join(',')})`).all(orgId, ...chunk)
      .forEach(r => m.set(r.loadId, { userId: r.userId, name: r.name || r.email }));
  }
  return m;
}
// Put one of MY company's team logins on a load as its dispatcher (or clear it with userId ""). Anyone who can see the
// load can set it for their own company: a carrier's dispatchers split the broker's loads between themselves.
router.put('/:id/dispatcher', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const orgId = req.user.orgId || null;
  if (!orgId) return res.status(400).json({ error: 'Open a company first: the dispatcher is one of that company’s team logins.' });
  const uid = String((req.body && req.body.userId) || '').trim();
  const before = dispatcherMap(orgId, [load.id]).get(load.id) || null;
  const org = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(orgId) || {};
  if (!uid) {
    db.prepare(`DELETE FROM load_dispatchers WHERE loadId = ? AND orgId = ?`).run(load.id, orgId);
    if (before) logEvent({ orgId: load.orgId || orgId, loadId: load.id, poNumber: load.poNumber || null, type: 'dispatcher', detail: (org.name || 'Your company') + ' dispatcher removed (was ' + before.name + ')', actor: actorOf(req) });
    return res.json({ ok: true, myDispatcherId: null, myDispatcherName: null });
  }
  const u = db.prepare(`SELECT id, name, email FROM users WHERE id = ? AND orgId = ? AND role != 'superadmin'`).get(uid, orgId);
  if (!u) return res.status(400).json({ error: 'Pick someone from your own team logins.' });
  db.prepare(`INSERT INTO load_dispatchers (loadId, orgId, userId, setBy, setAt) VALUES (?,?,?,?,?)
              ON CONFLICT(loadId, orgId) DO UPDATE SET userId = excluded.userId, setBy = excluded.setBy, setAt = excluded.setAt`)
    .run(load.id, orgId, u.id, actorOf(req), Date.now());
  const name = u.name || u.email;
  if (!before || before.userId !== u.id) logEvent({ orgId: load.orgId || orgId, loadId: load.id, poNumber: load.poNumber || null, type: 'dispatcher', detail: (org.name || 'Your company') + ' dispatcher: ' + name, actor: actorOf(req) });
  res.json({ ok: true, myDispatcherId: u.id, myDispatcherName: name });
});

// Who gets update emails for THIS load (chosen from the customer's own team logins).
router.get('/:id/subscribers', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const rows = db.prepare(`SELECT userId FROM load_subscribers WHERE loadId = ?`).all(load.id);
  res.json({ userIds: rows.map(r => r.userId) });
});
router.put('/:id/subscribers', requireAuth, (req, res) => {
  const load = ownedLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const ids = Array.isArray(req.body && req.body.userIds) ? req.body.userIds : [];
  const valid = ids.filter(uid => db.prepare(`SELECT 1 FROM users WHERE id = ? AND orgId IS ?`).get(uid, load.orgId || null));
  db.transaction(() => {
    db.prepare(`DELETE FROM load_subscribers WHERE loadId = ?`).run(load.id);
    const ins = db.prepare(`INSERT OR IGNORE INTO load_subscribers (loadId, userId, createdAt) VALUES (?,?,?)`);
    valid.forEach(uid => ins.run(load.id, uid, Date.now()));
  })();
  res.json({ ok: true, userIds: valid });
});

// Edit a load's basic fields (owning customer or super). Changing the PO # cascades to its documents.
// The company's own load fields on this load (Release #, Trailer #…). Only the load's owner fills them in.
router.put('/:id/fields', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  if (!(req.user.role === 'superadmin' || (load.orgId || null) === (req.user.orgId || null))) return res.status(403).json({ error: 'Only the load’s company can change its fields' });
  const LF = require('./loadfields');
  try { const fields = LF.setValues(load, (req.body && req.body.values) || {}, req.user.name || req.user.email || 'dispatch', req.get('x-hp-via') || 'screen'); res.json({ fields, missing: fields.filter(f => f.required && !f.value).map(f => f.name) }); }
  catch (e) { if (e instanceof LF.FieldError) return res.status(e.status).json({ error: e.message }); throw e; }
});
// Truck tracking link: the load's company, its broker or its carrier can set it (the carrier often has the truck's link)
router.put('/:id/tracking', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  let url;
  try { url = trackingIn((req.body || {}).trackingUrl); }
  catch (e) { if (e instanceof TrackingError) return res.status(400).json({ error: e.message }); throw e; }
  if (url !== (load.trackingUrl || null)) {
    db.prepare(`UPDATE loads SET trackingUrl = ? WHERE id = ?`).run(url, load.id);
    const via = req.get('x-hp-via') === 'connector' ? ' (AI connector)' : '';
    logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'updated', detail: (url ? (load.trackingUrl ? 'Truck tracking link changed' : 'Truck tracking link added') + (trackingSite(url) ? ' (' + trackingSite(url) + ')' : '') : 'Truck tracking link removed') + via, actor: actorOf(req) });
  }
  res.json({ load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), req) });
});
router.put('/:id', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  // A broker/carrier can OPEN a brokered/assigned load, but the customer's fields (PO, load #, customer) are
  // not theirs to edit — return the load unchanged so their auto-save doesn't fail with "Load not found".
  if (!(req.user.role === 'superadmin' || (load.orgId || null) === (req.user.orgId || null))) {
    return res.json({ load: loadOut(load, req) });
  }
  const b = req.body || {};
  pickupPoIsSecondNumber(load.orgId, load, b);
  const loadNumber = (b.loadNumber !== undefined) ? ((b.loadNumber || '').trim() || null) : load.loadNumber;
  const consignee = (b.consignee !== undefined) ? ((b.consignee || '').trim() || null) : load.consignee;
  let poNumber = load.poNumber;
  if (b.poNumber !== undefined) {
    const newPo = (b.poNumber || '').trim();
    if (!newPo) return res.status(400).json({ error: 'PO # cannot be empty' });
    if (newPo !== load.poNumber) {
      const clash = db.prepare(`SELECT id FROM loads WHERE orgId IS ? AND poNumber = ? AND id != ?`).get(load.orgId || null, newPo, load.id);
      if (clash) return res.status(409).json({ error: 'Another load already uses PO ' + newPo });
      poNumber = newPo;
    }
  }
  // Reassign the load to a different CUSTOMER (Master Admin only). Moves the load and its documents.
  let orgIdNew = load.orgId;
  if (req.user.role === 'superadmin' && b.customerOrgId !== undefined) {
    const newOrg = (b.customerOrgId || '').trim() || null;
    if (newOrg && newOrg !== load.orgId) {
      const org = db.prepare(`SELECT id FROM orgs WHERE id = ? AND kind = 'customer'`).get(newOrg);
      if (!org) return res.status(400).json({ error: 'That customer was not found' });
      const clash2 = db.prepare(`SELECT id FROM loads WHERE orgId IS ? AND poNumber = ? AND id != ?`).get(newOrg, poNumber, load.id);
      if (clash2) return res.status(409).json({ error: 'That customer already has a load with PO ' + poNumber });
      orgIdNew = newOrg;
    }
  }
  // Customer, chosen from the load owner's OWN customer list. A carrier/broker can set/change it on a
  // load THEY created (own); a customer whose load was assigned out can't have its customer changed by
  // the carrier. (Super may set it too.) We snapshot the customer's name onto the load so the existing
  // lists/search keep working, and store customerId so the entry stays linked to the picker list.
  let customerId = load.customerId;
  let customerText = load.customer;
  const canSetCustomer = (req.user.role === 'superadmin' || ((isCarrier(req) || isBroker(req)) && (load.orgId || null) === (req.user.orgId || null)));
  if (b.customerId !== undefined && canSetCustomer) {
    const cid = (b.customerId || '').trim() || null;
    if (!cid) { customerId = null; customerText = null; }
    else {
      const cust = db.prepare(`SELECT * FROM customers WHERE id = ? AND ownerOrgId IS ?`).get(cid, load.orgId || null);
      if (!cust) return res.status(400).json({ error: 'That customer is not in your list' });
      customerId = cust.id; customerText = cust.name;
    }
  } else if (b.customer !== undefined && canSetCustomer) {
    // Back-compat: a plain free-text name still works, and clears any linked list entry.
    customerText = (b.customer || '').trim() || null;
    customerId = null;
  }
  // Did anything actually change? Auto-save re-sends the same values on every pause, so only WRITE + LOG when a
  // field really differs — otherwise the history fills with identical "Load details updated" lines.
  const changed = (loadNumber !== load.loadNumber) || (consignee !== load.consignee) || (poNumber !== load.poNumber)
    || (orgIdNew !== load.orgId) || ((customerId || null) !== (load.customerId || null)) || ((customerText || null) !== (load.customer || null));
  if (changed) {
    db.prepare(`UPDATE loads SET loadNumber = ?, consignee = ?, poNumber = ?, orgId = ?, customer = ?, customerId = ? WHERE id = ?`).run(loadNumber, consignee, poNumber, orgIdNew, customerText, customerId, load.id);
    if (poNumber !== load.poNumber || orgIdNew !== load.orgId) db.prepare(`UPDATE pods SET poNumber = ?, orgId = ? WHERE loadId = ?`).run(poNumber, orgIdNew, load.id);
    logEvent({ orgId: orgIdNew, loadId: load.id, poNumber, type: 'updated', detail: 'Load details updated' + (orgIdNew !== load.orgId ? ' (customer reassigned)' : ''), actor: actorOf(req) });
  }
  // Pickup / delivery: city + state ("Osceola, AR") and the shipper's / receiver's own PO # for each, if they have one
  const stopChanges = [];
  for (const [k, label] of [['origin', 'Pickup city'], ['destination', 'Delivery city'], ['pickupPo', 'Pickup PO #'], ['deliveryPo', 'Delivery PO #']]) {
    if (b[k] === undefined) continue;
    const v = String(b[k] || '').trim().replace(/\s+/g, ' ').slice(0, 80) || null;
    if (v !== (load[k] || null)) { db.prepare(`UPDATE loads SET ${k} = ? WHERE id = ?`).run(v, load.id); stopChanges.push(`${label}: ${v || '(blank)'}`); }
  }
  { const dd = dateIn(b.deliveryDate);
    if (dd !== undefined && dd !== (load.deliveryDate || null)) { db.prepare(`UPDATE loads SET deliveryDate = ? WHERE id = ?`).run(dd, load.id); stopChanges.push(`Delivery date: ${dd ? dd.slice(5).replace('-', '/') : '(blank)'}`); } }
  if (stopChanges.length) logEvent({ orgId: orgIdNew, loadId: load.id, poNumber, type: 'updated', detail: stopChanges.join('; '), actor: actorOf(req) });
  // Paper BOL vs ePOD: saved on its own too. Chosen by hand it stays put; otherwise it follows the customer's default.
  if (b.podMode !== undefined) {
    const pm = podModeFor(orgIdNew, b.podMode), ps = pm === 'paper' ? (stopsIn(b.deliveryStops) || load.paperStops || 1) : null;
    if (pm !== (load.podMode || null) || ps !== (load.paperStops || null)) {
      db.prepare(`UPDATE loads SET podMode = ?, paperStops = ?, podModeAuto = 0 WHERE id = ?`).run(pm, ps, load.id);
      logEvent({ orgId: orgIdNew, loadId: load.id, poNumber, type: 'updated', detail: pm ? 'Delivery set to ' + POD_MODES[pm] : 'Delivery type cleared', actor: actorOf(req) });
    } else db.prepare(`UPDATE loads SET podModeAuto = 0 WHERE id = ?`).run(load.id);
  } else if ((customerId || null) !== (load.customerId || null) && (load.podModeAuto || !load.podMode)) {
    const pm = defaultPodMode(orgIdNew, customerId), ps = pm === 'paper' ? (load.paperStops || 1) : null;
    if (pm !== (load.podMode || null)) {
      db.prepare(`UPDATE loads SET podMode = ?, paperStops = ?, podModeAuto = 1 WHERE id = ?`).run(pm, ps, load.id);
      logEvent({ orgId: orgIdNew, loadId: load.id, poNumber, type: 'updated', detail: pm ? 'Delivery set to ' + POD_MODES[pm] + " (this customer's setting)" : 'Delivery type cleared (this customer has none set)', actor: actorOf(req) });
    }
  }
  // Special instructions for the driver: saved on their own (no other field has to change)
  if (b.instructions !== undefined) {
    const ins = String(b.instructions || '').trim().slice(0, 4000) || null;
    if (ins !== (load.instructions || null)) {
      db.prepare(`UPDATE loads SET instructions = ? WHERE id = ?`).run(ins, load.id);
      logEvent({ orgId: orgIdNew, loadId: load.id, poNumber, type: 'updated', detail: ins ? 'Special instructions for the driver updated' : 'Special instructions removed', actor: actorOf(req) });
    }
  }
  // Pickup appointment (Central time): drives the check-on list
  try { require('./checkon').applyPickup(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), b, actorOf(req)); }
  catch (e) { if (e.status === 400) return res.status(400).json({ error: e.message }); throw e; }
  res.json({ load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), req) });
});

// Delete a load and all its documents. Owner (or super) only. Irreversible — the app confirms twice first.
router.delete('/:id', requireAuth, requireCap('delete_loadsdocs'), (req, res) => {
  const load = ownedLoad(req, req.params.id);
  if (!load) {
    // Distinguish "doesn't exist" from "exists but a DIFFERENT company owns it". A carrier/broker can see a
    // load assigned to them (so it shows in their list and opens), but only the OWNING org (or a master admin)
    // may delete it. Returning a plain "Load not found" here made that look like a bug — say who owns it instead.
    const any = db.prepare(`SELECT l.id, l.orgId, o.name AS ownerName FROM loads l LEFT JOIN orgs o ON o.id = l.orgId WHERE l.id = ?`).get(req.params.id);
    if (any) {
      const who = any.ownerName ? ('“' + any.ownerName + '”') : 'another company';
      return res.status(403).json({ error: 'This load belongs to ' + who + ' — your company is only the assigned carrier, so it can’t be deleted from your account. It has to be removed by ' + who + ' (or a master admin).' });
    }
    return res.status(404).json({ error: 'Load not found' });
  }
  try {
    const pods = db.prepare(`SELECT * FROM pods WHERE loadId = ?`).all(load.id);
    // Leave a notice for any driver who was waiting on a doc on this load (uploaded or assigned, not yet done).
    pods.forEach(p => {
      try {
        const drvId = p.signedByDriverId || p.assignedDriverId || null;
        if (drvId && (p.status === 'awaiting_build' || p.status === 'prepared')) {
          db.prepare(`INSERT INTO driver_notices (id, driverId, orgId, kind, poNumber, loadNumber, message, actorName, actorEmail, seen, createdAt)
            VALUES (?,?,?,?,?,?,?,?,?,0,?)`).run(
            crypto.randomUUID(), drvId, p.orgId || null, 'removed', p.poNumber || null, p.loadNumber || null,
            'The load' + (p.poNumber ? ' for PO ' + p.poNumber : '') + ' was deleted by dispatch.',
            (req.user && req.user.name) || null, (req.user && req.user.email) || null, Date.now());
        }
      } catch (e) {}
    });
    // Recoverable delete: snapshot the load and each of its documents into the recovery bin, then remove the
    // live rows but KEEP the PDF files on disk so an admin can restore the whole load exactly. Subscribers are
    // left in place so a restore brings back who was watching the load; they're cleaned up on permanent purge.
    try { stashLoad(load, pods.length, actorOf(req)); pods.forEach(p => { try { stashDoc(p, 'load', actorOf(req)); } catch (e) {} }); }
    catch (e) { console.error('stash on load delete', e.message); }
    db.prepare(`DELETE FROM pods WHERE loadId = ?`).run(load.id);
    db.prepare(`DELETE FROM loads WHERE id = ?`).run(load.id);
    logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'deleted', detail: 'Load and its ' + pods.length + ' document(s) deleted (recoverable)', actor: actorOf(req) });
    res.json({ ok: true, deletedPods: pods.length });
  } catch (e) { console.error('delete load', e); res.status(500).json({ error: 'Could not delete this load' }); }
});

// Hand a load to a broker. Only the owning customer (or super) does this.
router.post('/:id/assign-broker', requireAuth, async (req, res) => {
  const load = ownedLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const brokerId = (req.body && req.body.brokerId || '').trim();
  const broker = db.prepare(`SELECT * FROM orgs WHERE id = ? AND kind='broker'`).get(brokerId);
  if (!broker) return res.status(400).json({ error: 'Pick a broker from the list' });
  const gate = await require('./carriers').assignGate(req, broker, 'broker', !!(req.body && req.body.override));
  if (!gate.ok) return res.status(gate.status).json(gate.body);
  // A load is handled by a broker OR a direct carrier, not both — handing it to a broker clears any direct carrier.
  db.prepare(`UPDATE loads SET brokerId = ?, brokerName = ?, carrierId = NULL, carrierName = NULL, status = 'assigned' WHERE id = ?`).run(broker.id, broker.name, load.id);
  const tag = broker.fmcsaVerified ? 'FMCSA-verified' : 'admin override — not FMCSA verified';
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'broker_assigned',
    detail: 'Handed to broker ' + broker.name + (broker.mcNumber ? ' (MC ' + broker.mcNumber + ')' : '') + ' — ' + tag, actor: actorOf(req) });
  res.json({ load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), req) });
});

// Assign a carrier to a load. The owning customer, super, OR the broker the load was handed to.
// A broker may only assign carriers on its approved roster.
router.post('/:id/assign-carrier', requireAuth, async (req, res) => {
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const carrierId = (req.body && req.body.carrierId || '').trim();
  const carrier = db.prepare(`SELECT * FROM orgs WHERE id = ? AND kind='carrier'`).get(carrierId);
  if (!carrier) return res.status(400).json({ error: 'Pick a carrier from the list' });
  const isOwner = req.user.role === 'superadmin' || (load.orgId || null) === (req.user.orgId || null);
  const isAssignedBroker = isBroker(req) && (load.brokerId || null) === (req.user.orgId || null);
  if (!isOwner && !isAssignedBroker) return res.status(404).json({ error: 'Load not found' });
  if (isAssignedBroker && !brokerApproved(req.user.orgId, carrier.id)) return res.status(403).json({ error: 'Approve this carrier before assigning it a load' });
  const gate = await require('./carriers').assignGate(req, carrier, 'carrier', !!(req.body && req.body.override));
  if (!gate.ok) return res.status(gate.status).json(gate.body);
  // A load has a direct carrier OR a broker, not both. When the OWNER assigns a carrier directly, clear any broker.
  // When the ASSIGNED BROKER assigns a carrier, that carrier sits UNDER the broker, so the broker stays.
  if (isAssignedBroker) db.prepare(`UPDATE loads SET carrierId = ?, carrierName = ?, status = 'assigned' WHERE id = ?`).run(carrier.id, carrier.name, load.id);
  else db.prepare(`UPDATE loads SET carrierId = ?, carrierName = ?, brokerId = NULL, brokerName = NULL, status = 'assigned' WHERE id = ?`).run(carrier.id, carrier.name, load.id);
  // Switching carriers: a driver who belongs to some other carrier (the old one) comes off with it.
  const dropped = dropCarrierDriver(load, load.carrierId && load.carrierId !== carrier.id ? load.carrierId : null, carrier.id);
  const tag = carrier.fmcsaVerified ? 'FMCSA-verified' : 'admin override — not FMCSA verified';
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'carrier_assigned',
    detail: (isAssignedBroker ? 'Broker assigned ' : 'Assigned to ') + carrier.name + (carrier.mcNumber ? ' (MC ' + carrier.mcNumber + ')' : '') + ' — ' + tag
      + (dropped ? '; driver ' + dropped + ' (other carrier) taken off' : ''), actor: actorOf(req) });
  // One-driver carrier: if the company saved an "always this driver" for it and the load has no driver, put them on.
  applyRegularDriver(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), isAssignedBroker ? req.user.orgId : load.orgId);
  res.json({ load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), req) });
});

// Unassign the carrier from a load. Only the owner (the customer who created it) or super — a broker the load
// was handed to can ADD a carrier/driver but not tear down what the customer set up; removing is the owner's call.
router.post('/:id/unassign-carrier', requireAuth, (req, res) => {
  const load = ownedLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const newStatus = (!load.brokerId && load.status === 'assigned') ? 'open' : load.status;
  db.prepare(`UPDATE loads SET carrierId = NULL, carrierName = NULL, status = ? WHERE id = ?`).run(newStatus, load.id);
  const dropped = load.carrierId ? dropCarrierDriver(load, load.carrierId) : null;
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'carrier_assigned',
    detail: 'Carrier unassigned' + (load.carrierName ? ' (' + load.carrierName + ')' : '') + (dropped ? '; driver ' + dropped + ' taken off too' : ''), actor: actorOf(req) });
  res.json({ load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), req) });
});
// A carrier that's taken off a load (it cancelled) takes its driver with it: the load's driver, truck and trailer are
// cleared and its unsigned documents leave that driver's phone, so the load is clean for the next carrier. Signed
// documents keep who signed them. A driver from the load owner's own company is left alone. Returns the name dropped.
// keepCarrierId: the carrier the load now has (assign-carrier) — its own drivers stay. Any OTHER company's driver
// goes, so a driver left over from an earlier carrier (load moved J5 -> D&J -> unassigned) doesn't stick around.
function dropCarrierDriver(load, carrierId, keepCarrierId) {
  // A planned delivery driver from a company that's no longer on the load goes too.
  if (load.deliveryDriverId) {
    const dd = db.prepare(`SELECT orgId FROM drivers WHERE id = ?`).get(load.deliveryDriverId);
    const ddOrg = String((dd && dd.orgId) || '');
    if (ddOrg !== String(load.orgId || '') && ddOrg !== String(keepCarrierId || ''))
      db.prepare(`UPDATE loads SET deliveryDriverId = NULL, deliveryDriverName = NULL, deliveryTruck = NULL, deliveryTrailer = NULL WHERE id = ?`).run(load.id);
  }
  const drv = load.assignedDriverId ? db.prepare(`SELECT id, name, orgId FROM drivers WHERE id = ?`).get(load.assignedDriverId) : null;
  let drop;
  if (drv) {
    const org = String(drv.orgId || '');
    drop = org !== String(load.orgId || '') && org !== String(keepCarrierId || '');
  } else drop = !!load.driverName && !keepCarrierId;   // free-typed name: only when the carrier comes off
  if (!drop) return null;
  db.prepare(`UPDATE loads SET driverName = NULL, truck = NULL, trailer = NULL, assignedDriverId = NULL WHERE id = ?`).run(load.id);
  const ids = new Set(carrierId ? db.prepare(`SELECT id FROM drivers WHERE orgId = ?`).all(carrierId).map(d => d.id) : []);
  if (drv) ids.add(drv.id);
  if (ids.size) db.prepare(`UPDATE pods SET assignedDriverId = NULL, assignedDriverName = NULL
     WHERE loadId = ? AND status IN ('received','prepared','awaiting_build') AND assignedDriverId IN (${[...ids].map(() => '?').join(',')})`).run(load.id, ...ids);
  return (drv && drv.name) || load.driverName || 'the driver';
}
// Unassign the broker from a load (owner or super). Also clears any carrier the broker had put on it.
router.post('/:id/unassign-broker', requireAuth, (req, res) => {
  const load = ownedLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const newStatus = load.status === 'assigned' ? 'open' : load.status;
  db.prepare(`UPDATE loads SET brokerId = NULL, brokerName = NULL, carrierId = NULL, carrierName = NULL, status = ? WHERE id = ?`).run(newStatus, load.id);
  const dropped = load.carrierId ? dropCarrierDriver(load, load.carrierId) : null;
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'broker_assigned',
    detail: 'Broker unassigned' + (load.brokerName ? ' (' + load.brokerName + ')' : '') + (dropped ? '; driver ' + dropped + ' taken off too' : ''), actor: actorOf(req) });
  res.json({ load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), req) });
});

// Take the driver off a load (wrong driver, or an old load still showing on their phone): clears the driver, truck and
// trailer, and its unsigned documents leave that driver's phone. Signed documents keep who signed them. Anyone who can
// set the driver can remove it.
router.post('/:id/remove-driver', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  if (!load.driverName && !load.assignedDriverId) return res.status(400).json({ error: 'No driver is on this load' });
  const name = load.driverName || 'the driver';
  db.prepare(`UPDATE loads SET driverName = NULL, truck = NULL, trailer = NULL, assignedDriverId = NULL WHERE id = ?`).run(load.id);
  if (load.assignedDriverId) db.prepare(`UPDATE pods SET assignedDriverId = NULL, assignedDriverName = NULL
     WHERE loadId = ? AND status IN ('received','prepared','awaiting_build') AND assignedDriverId = ?`).run(load.id, load.assignedDriverId);
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'driver_assigned',
    detail: 'Driver ' + name + ' taken off this load', actor: actorOf(req) });
  res.json({ load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), req) });
});

// Stamp the driver onto every not-yet-signed doc on the load — including ones still 'awaiting_build'
// (handed up from a driver, not yet marked ready). Without 'awaiting_build' here, a load assigned before
// it's marked ready never routes to the driver's phone (their app only shows docs stamped to them).
function routeDocsToDriver(loadId, drv) {
  try { db.prepare(`UPDATE pods SET assignedDriverId = ?, assignedDriverName = ? WHERE loadId = ? AND status IN ('received','prepared','awaiting_build')`).run(drv.id, drv.name, loadId); } catch (e) {}
  // Any docs already set up ('prepared') just got routed to this driver → email them "ready to sign" (best-effort, once each).
  try { db.prepare(`SELECT id FROM pods WHERE loadId = ? AND status = 'prepared' AND assignedDriverId = ?`).all(loadId, drv.id).forEach(p => notify.notifyDriverReady(p.id)); } catch (e) {}
}
// The driver a company always uses for a one-driver carrier (carrier_regular_drivers), if still an active driver of it.
function regularDriverFor(ownerOrgId, carrierId) {
  if (!ownerOrgId || !carrierId) return null;
  const r = db.prepare(`SELECT driverId FROM carrier_regular_drivers WHERE ownerOrgId = ? AND carrierId = ?`).get(ownerOrgId, carrierId);
  if (!r) return null;
  return db.prepare(`SELECT * FROM drivers WHERE id = ? AND orgId = ? AND active = 1`).get(r.driverId, carrierId) || null;
}
// Put the company's regular driver for this load's carrier on it — only when the load has no driver yet, so a driver
// someone chose is never replaced. Truck/trailer come from that driver's most recent load. Returns the driver or null.
function applyRegularDriver(load, ownerOrgId) {
  if (!load || !load.carrierId || load.assignedDriverId || load.driverName) return null;
  const drv = regularDriverFor(ownerOrgId, load.carrierId);
  if (!drv) return null;
  const last = db.prepare(`SELECT truck, trailer FROM loads WHERE assignedDriverId = ? AND id != ? AND (truck IS NOT NULL OR trailer IS NOT NULL)
    ORDER BY createdAt DESC LIMIT 1`).get(drv.id, load.id) || {};
  db.prepare(`UPDATE loads SET driverName = ?, truck = ?, trailer = ?, assignedDriverId = ? WHERE id = ?`).run(drv.name, last.truck || null, last.trailer || null, drv.id, load.id);
  routeDocsToDriver(load.id, drv);
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'driver_assigned',
    detail: 'Driver ' + drv.name + (last.truck ? ' · Truck ' + last.truck : '') + (last.trailer ? ' · Trailer ' + last.trailer : '')
      + ' (always this driver for ' + (load.carrierName || 'this carrier') + ')', actor: 'HaulProof' });
  return drv;
}

// Record the driver + truck + trailer on a load. The assigned carrier, the owning customer, or super.
router.post('/:id/assign-driver', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  // If every stop on this load is already signed/emailed, the load is complete — the driver can't be changed.
  // (A partially-complete load can still be reassigned: only its unsigned stops get restamped below.)
  try {
    const st = db.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN status IN ('signed','emailed') THEN 1 ELSE 0 END) AS done FROM pods WHERE loadId = ? AND status NOT IN ('parked','not_used') AND NOT (redoOf IS NOT NULL AND (status IN ('prepared','awaiting_build') OR COALESCE(pickPending, 0) = 1))`).get(load.id);
    if (st && Number(st.total) > 0 && Number(st.done) === Number(st.total)) return res.status(409).json({ error: 'Every stop on this load is already signed and completed — the driver can no longer be changed.' });
  } catch (e) {}
  let driverName = (req.body && req.body.driverName || '').trim();
  const truck = (req.body && req.body.truck || '').trim();
  const trailer = (req.body && req.body.trailer || '').trim();
  // Optional: pick a registered driver (of the caller's org). We then route the load's prepared docs to
  // that driver's phone (their "Your loads") by stamping assignedDriverId on them.
  const driverId = (req.body && req.body.driverId || '').trim() || null;
  if (driverId) {
    // The driver must belong to an org connected to this load — its owner (customer), its assigned carrier,
    // or its broker. A carrier's driver hauls the customer's load, so their orgs legitimately differ.
    // accessibleLoad already confirmed the caller may act on this load.
    const drv = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(driverId);
    const allowedOrgs = new Set([load.orgId, load.carrierId, load.brokerId].filter(Boolean).map(String));
    if (!drv || !allowedOrgs.has(String(drv.orgId || ''))) return res.status(400).json({ error: 'That driver is not on this load’s account or its assigned carrier/broker' });
    driverName = drv.name || driverName;
    routeDocsToDriver(load.id, drv);
  }
  if (!driverName) return res.status(400).json({ error: "Choose or enter the driver's name" });
  db.prepare(`UPDATE loads SET driverName = ?, truck = ?, trailer = ?, assignedDriverId = ? WHERE id = ?`).run(driverName, truck || null, trailer || null, driverId, load.id);
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'driver_assigned',
    detail: 'Driver ' + driverName + (truck ? ' · Truck ' + truck : '') + (trailer ? ' · Trailer ' + trailer : ''), actor: actorOf(req) });
  res.json({ load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), req) });
});

// Relay loads — one driver picks up, another delivers.
// Dispatch names the delivery driver ahead of time; the load stays on the pickup driver's phone until they tap
// "Pickup complete", then handOff() moves it to the delivery driver: assignedDriverId/driverName/truck/trailer become
// the delivery driver's, the open documents go to their phone, and the pickup driver is kept in pickupDriver*. The
// pickup time, GPS, photos and in/out times stay on the load (they were never tied to the driver record).
function handOff(load, actor) {
  if (!load || !load.deliveryDriverId) return null;
  const to = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(load.deliveryDriverId);
  if (!to) { db.prepare(`UPDATE loads SET deliveryDriverId = NULL, deliveryDriverName = NULL, deliveryTruck = NULL, deliveryTrailer = NULL WHERE id = ?`).run(load.id); return null; }
  const fromId = load.assignedDriverId || null, fromName = load.driverName || null;
  const at = Date.now();
  db.transaction(() => {
    db.prepare(`UPDATE loads SET pickupDriverId = ?, pickupDriverName = ?, pickupTruck = ?,
        assignedDriverId = ?, driverName = ?, truck = ?, trailer = ?,
        deliveryDriverId = NULL, deliveryDriverName = NULL, deliveryTruck = NULL, deliveryTrailer = NULL, handedOffAt = ? WHERE id = ?`)
      .run(fromId, fromName, load.truck || null, to.id, to.name, load.deliveryTruck || null, load.deliveryTrailer || load.trailer || null, at, load.id);
    db.prepare(`UPDATE pods SET assignedDriverId = ?, assignedDriverName = ? WHERE loadId = ? AND status IN ('received','prepared','awaiting_build','needs_reupload')`).run(to.id, to.name, load.id);
    try {
      db.prepare(`INSERT INTO driver_notices (id, driverId, orgId, kind, poNumber, loadNumber, message, actorName, actorEmail, seen, createdAt) VALUES (?,?,?,?,?,?,?,?,?,0,?)`)
        .run(crypto.randomUUID(), to.id, to.orgId || null, 'handoff', load.poNumber || null, load.loadNumber || null,
          (load.poNumber ? 'PO ' + load.poNumber : 'A load') + ' is yours to deliver' + (fromName ? ' — ' + fromName + ' picked it up.' : '.'), actor || null, null, at);
    } catch (e) {}
  })();
  try { db.prepare(`SELECT id FROM pods WHERE loadId = ? AND status = 'prepared' AND assignedDriverId = ?`).all(load.id, to.id).forEach(p => notify.notifyDriverReady(p.id)); } catch (e) {}
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'driver_assigned',
    detail: 'Handed off for delivery: ' + (fromName || 'pickup driver') + ' → ' + to.name + (load.deliveryTruck ? ' · Truck ' + load.deliveryTruck : '') + ' (pickup info stays with ' + (fromName || 'the pickup driver') + ')', actor: actor || 'HaulProof' });
  return to.name;
}
// Set (driverId) or clear (driverId "") the driver who delivers after someone else picks up. If the load is already
// picked up, it's handed off right away; "now: true" hands it off even before pickup is tapped (the pickup driver forgot).
router.post('/:id/delivery-driver', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const b = req.body || {};
  const driverId = String(b.driverId || '').trim() || null;
  if (!driverId) {
    if (!load.deliveryDriverId) return res.status(400).json({ error: 'No delivery driver is set' });
    db.prepare(`UPDATE loads SET deliveryDriverId = NULL, deliveryDriverName = NULL, deliveryTruck = NULL, deliveryTrailer = NULL WHERE id = ?`).run(load.id);
    logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'driver_assigned', detail: 'Delivery driver ' + (load.deliveryDriverName || '') + ' taken off — one driver does the whole load', actor: actorOf(req) });
    return res.json({ load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), req) });
  }
  const drv = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(driverId);
  const allowedOrgs = new Set([load.orgId, load.carrierId, load.brokerId].filter(Boolean).map(String));
  if (!drv || !allowedOrgs.has(String(drv.orgId || ''))) return res.status(400).json({ error: 'That driver is not on this load’s account or its assigned carrier/broker' });
  if (!load.assignedDriverId) return res.status(400).json({ error: 'Put the pickup driver on the load first' });
  if (drv.id === load.assignedDriverId) return res.status(400).json({ error: drv.name + ' is already the driver on this load' });
  const truck = String(b.truck || '').trim() || null, trailer = String(b.trailer || '').trim() || null;
  db.prepare(`UPDATE loads SET deliveryDriverId = ?, deliveryDriverName = ?, deliveryTruck = ?, deliveryTrailer = ? WHERE id = ?`).run(drv.id, drv.name, truck, trailer, load.id);
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'driver_assigned',
    detail: 'Delivery driver ' + drv.name + (truck ? ' · Truck ' + truck : '') + (trailer ? ' · Trailer ' + trailer : '') + ' — takes over from ' + (load.driverName || 'the pickup driver') + ' after pickup', actor: actorOf(req) });
  const fresh = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id);
  if (fresh.pickedUpAt || b.now) handOff(fresh, actorOf(req));
  res.json({ load: loadOut(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), req) });
});

// The recorded history of a load / PO#.
router.get('/:id/history', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  // Another company's call notes on this load are theirs: left out of this viewer's history (notes.js)
  const vOrg = notes.viewerOrg(req);
  let events = db.prepare(`SELECT type, detail, actor, createdAt, actorOrg FROM load_events WHERE loadId = ? ORDER BY createdAt ASC`).all(load.id)
    .filter(e => notes.eventVisible(e, load, vOrg)).map(({ actorOrg, ...e }) => e);
  // Customer who handed off to a broker shouldn't see the carrier the broker picked — drop carrier-assignment
  // events (and anything naming the carrier) from their history view.
  if (hideCarrierFrom(req, load)) {
    const cn = (load.carrierName || '').toLowerCase();
    events = events.filter(e => e.type !== 'carrier_assigned' && !(cn && (e.detail || '').toLowerCase().includes(cn)));
  }
  res.json({ load: loadOut(load, req), events });
});

module.exports = router;

module.exports.defaultPodMode = defaultPodMode;
module.exports.paperAllowed = paperAllowed;
module.exports.trackingIn = trackingIn;
module.exports.trackingSite = trackingSite;
module.exports.handOff = handOff;
