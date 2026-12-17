// Samsara: read a carrier's truck GPS so HaulProof fills in arrive / depart times at the pickup and each delivery
// stop, and shows where the truck is with miles to the next stop.
//
// How it works:
//  - The carrier makes a read-only API token in its own Samsara dashboard (Settings › API Tokens, with "Read Vehicles"
//    and "Read Vehicle Statistics") and gives it to the company it hauls for. That company (or the carrier itself)
//    saves it under the carrier: samsara_tokens, keyed by the company that saved it + the carrier, stored encrypted.
//    A token saved by Callahan is used only on loads Callahan owns or brokers, never on another company's loads.
//    Samsara does not charge for API use (it's part of the carrier's own plan), and nothing here costs HaulProof money.
//  - Each load with that carrier gets a Samsara truck: matched automatically from the load's Truck # when exactly one
//    Samsara vehicle has that name / number / plate, or picked by hand on the load.
//  - Every few minutes (tick) HaulProof asks Samsara where those trucks are — one call per token — and compares each
//    truck with the load's stops (load info, turned into map points by the free US Census geocoder, cached).
//      inside ½ mile for a few minutes (or stopped there)  → arrived  (time in = first fix inside)
//      then more than 1 mile away                          → left     (time out = last fix inside)
//    Times go through stoptimes.systemMark, so a driver tap or a dispatch correction is never overwritten.
//    Deliveries are only watched once the pickup has a time in (or the driver marked Pickup complete), so a truck
//    driving past a receiver on its way to the shipper doesn't count.
//  - Tracking stops when the load is complete, or 21 days after it was created.
const express = require('express');
const crypto = require('crypto');
const { db } = require('./db');
const { requireAuth } = require('./auth');
const { logEvent } = require('./events');

const API = () => (process.env.SAMSARA_BASE || 'https://api.samsara.com').replace(/\/+$/, '');
const CENSUS = () => (process.env.GEOCODER_BASE || 'https://geocoding.geo.census.gov').replace(/\/+$/, '');
const NOMINATIM = () => (process.env.NOMINATIM_BASE || 'https://nominatim.openstreetmap.org').replace(/\/+$/, '');
const MIN = 60 * 1000;
const POLL_MS = Math.max(15000, Number(process.env.SAMSARA_POLL_MS) || 3 * MIN);
const IN_MI = 0.5, OUT_MI = 1.0;          // arrive inside ½ mile, leave once past 1 mile (no flicker at the fence)
const DWELL_MS = 4 * MIN;                 // inside this long (or stopped) = arrived, not just driving past
const MAX_AGE_MS = 21 * 24 * 60 * MIN;
const SOURCE = 'samsara';

db.exec(`
CREATE TABLE IF NOT EXISTS samsara_tokens (
  ownerOrgId TEXT NOT NULL,      -- the company that saved it (uses it on its own / brokered loads only)
  carrierId  TEXT NOT NULL,      -- the carrier whose Samsara account it reads
  tokenEnc   TEXT NOT NULL,      -- AES-256-GCM: iv.tag.data (base64)
  last4      TEXT,
  addedBy    TEXT, addedAt INTEGER NOT NULL,
  okAt       INTEGER,            -- last time Samsara answered with it
  error      TEXT,               -- why the last call failed (shown on the load); 'auth:' prefix = turned down, not retried
  PRIMARY KEY (ownerOrgId, carrierId)
);
CREATE TABLE IF NOT EXISTS geo_cache (
  q TEXT PRIMARY KEY, lat REAL, lng REAL, approx INTEGER, at INTEGER NOT NULL
);
`);
for (const c of ['samsaraVehicleId TEXT', 'samsaraVehicleName TEXT', 'samsaraHow TEXT', 'samsaraPos TEXT', 'samsaraState TEXT']) {
  try { db.exec('ALTER TABLE loads ADD COLUMN ' + c); } catch (e) {}
}
// samsaraHow: 'auto' (matched from Truck #) | 'manual' (picked on the load) | 'off' (cleared by hand: don't auto-match again)

// ---- token encryption ----
const KEY = () => crypto.createHash('sha256').update('samsara:' + (process.env.SAMSARA_KEY || process.env.JWT_SECRET || 'dev-secret-change-me')).digest();
function seal(tok) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY(), iv);
  const data = Buffer.concat([c.update(tok, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map(b => b.toString('base64')).join('.');
}
function unseal(s) {
  try {
    const [iv, tag, data] = String(s).split('.').map(x => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', KEY(), iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch (e) { return null; }
}

// ---- Samsara calls ----
class SamsaraError extends Error { constructor(msg, auth) { super(msg); this.auth = !!auth; } }
async function call(token, path) {
  let r;
  try { r = await fetch(API() + path, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) }); }
  catch (e) { throw new SamsaraError('Couldn’t reach Samsara (' + e.message + ')'); }
  if (r.status === 401) throw new SamsaraError('Samsara turned this token down (it was deleted or is wrong). Ask the carrier for a new one.', true);
  if (r.status === 403) throw new SamsaraError('This token can’t read trucks. The carrier needs to give it “Read Vehicles” and “Read Vehicle Statistics”.', true);
  if (r.status === 429) throw new SamsaraError('Samsara asked us to slow down; trying again shortly');
  if (!r.ok) throw new SamsaraError('Samsara answered HTTP ' + r.status);
  return r.json();
}
async function listVehicles(token) {
  const out = []; let after = '';
  for (let i = 0; i < 20; i++) {
    const j = await call(token, '/fleet/vehicles?limit=512' + (after ? '&after=' + encodeURIComponent(after) : ''));
    for (const v of (j && j.data) || []) out.push({ id: String(v.id), name: String(v.name || v.id), plate: v.licensePlate || null });
    const p = (j && j.pagination) || {};
    if (!p.hasNextPage || !p.endCursor) break;
    after = p.endCursor;
  }
  return out;
}
async function locations(token, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const j = await call(token, '/fleet/vehicles/locations?vehicleIds=' + ids.slice(i, i + 50).map(encodeURIComponent).join(','));
    for (const v of (j && j.data) || []) {
      const l = v.location || {};
      if (typeof l.latitude !== 'number' || typeof l.longitude !== 'number') continue;
      out.set(String(v.id), { lat: l.latitude, lng: l.longitude, at: Date.parse(l.time) || Date.now(), speed: typeof l.speed === 'number' ? l.speed : null,
        place: (l.reverseGeo && l.reverseGeo.formattedLocation) || null });
    }
  }
  return out;
}
const _vehCache = new Map();   // token row key -> { at, list }
async function vehiclesFor(t) {
  const key = t.ownerOrgId + '|' + t.carrierId, c = _vehCache.get(key);
  if (c && Date.now() - c.at < 10 * MIN) return c.list;
  const list = await listVehicles(t.token);
  _vehCache.set(key, { at: Date.now(), list });
  return list;
}

// ---- tokens ----
function tokenRow(ownerOrgId, carrierId) {
  const r = db.prepare(`SELECT * FROM samsara_tokens WHERE ownerOrgId = ? AND carrierId = ?`).get(ownerOrgId, carrierId);
  if (!r) return null;
  return { ...r, token: unseal(r.tokenEnc) };
}
// The token to use on a load: the company that owns it, else its broker, else the carrier's own.
function tokenForLoad(load) {
  if (!load || !load.carrierId) return null;
  for (const owner of [load.orgId, load.brokerId, load.carrierId]) {
    if (!owner) continue;
    const t = tokenRow(owner, load.carrierId);
    if (t && t.token) return t;
  }
  return null;
}
function markToken(t, error) {
  db.prepare(`UPDATE samsara_tokens SET okAt = CASE WHEN ? IS NULL THEN ? ELSE okAt END, error = ? WHERE ownerOrgId = ? AND carrierId = ?`)
    .run(error || null, Date.now(), error || null, t.ownerOrgId, t.carrierId);
}

// ---- geocoding (free: US Census; city-only stops fall back to OpenStreetMap, approximate) ----
function geoKey(stop) {
  const street = [stop.addr, stop.city, [stop.state, stop.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return { street, q: (stop.addr ? 'A|' : 'C|') + street.toLowerCase() };
}
// Cache only (no network): for code that can't wait, e.g. the check-on list. null = not looked up yet or not found.
function cachedPoint(stop) {
  if (!stop || (!stop.city && !stop.zip)) return null;
  const hit = db.prepare(`SELECT lat, lng, approx FROM geo_cache WHERE q = ?`).get(geoKey(stop).q);
  return hit && hit.lat != null ? { lat: hit.lat, lng: hit.lng, approx: !!hit.approx } : null;
}
async function geocode(stop) {
  const { street, q } = geoKey(stop);
  if (!stop.city && !stop.zip) return null;
  const hit = db.prepare(`SELECT * FROM geo_cache WHERE q = ?`).get(q);
  if (hit && (hit.lat != null || Date.now() - hit.at < 7 * 24 * 60 * MIN)) return hit.lat != null ? { lat: hit.lat, lng: hit.lng, approx: !!hit.approx } : null;
  let pt = null;
  if (stop.addr) {
    try {
      const r = await fetch(CENSUS() + '/geocoder/locations/onelineaddress?benchmark=Public_AR_Current&format=json&address=' + encodeURIComponent(street), { signal: AbortSignal.timeout(15000) });
      const j = r.ok ? await r.json() : null;
      const m = j && j.result && (j.result.addressMatches || [])[0];
      if (m && m.coordinates) pt = { lat: Number(m.coordinates.y), lng: Number(m.coordinates.x), approx: false };
    } catch (e) {}
  }
  if (!pt) {
    try {
      const qs = new URLSearchParams({ format: 'json', limit: '1', countrycodes: 'us' });
      if (stop.city) qs.set('city', stop.city); if (stop.state) qs.set('state', stop.state); if (stop.zip) qs.set('postalcode', stop.zip);
      const r = await fetch(NOMINATIM() + '/search?' + qs, { headers: { 'User-Agent': 'HaulProof-ePOD/1.0' }, signal: AbortSignal.timeout(15000) });
      const j = r.ok ? await r.json() : null;
      if (j && j[0]) pt = { lat: Number(j[0].lat), lng: Number(j[0].lon), approx: true };
    } catch (e) {}
  }
  if (pt && !(isFinite(pt.lat) && isFinite(pt.lng))) pt = null;
  db.prepare(`INSERT OR REPLACE INTO geo_cache (q, lat, lng, approx, at) VALUES (?,?,?,?,?)`).run(q, pt ? pt.lat : null, pt ? pt.lng : null, pt && pt.approx ? 1 : 0, Date.now());
  return pt;
}
function miles(a, b) {
  const R = 3958.8, rad = x => x * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// The load's stops as { key, kind, stopNumber, label, stop }: the first pickup, then each delivery (1, 2, …).
function stopsOf(load) {
  const info = require('./loadinfo').get(load);
  const all = (info && info.stops) || [];
  const out = [];
  const pu = all.find(s => s.type === 'pickup');
  if (pu) out.push({ key: 'p0', kind: 'pickup', stopNumber: 0, label: 'the pickup' + (pu.name ? ' (' + pu.name + ')' : ''), stop: pu });
  all.filter(s => s.type === 'delivery').forEach((s, i) => out.push({ key: 'd' + (i + 1), kind: 'delivery', stopNumber: i + 1, label: 'Stop ' + (i + 1) + (s.name ? ' (' + s.name + ')' : ''), stop: s }));
  return out;
}

// ---- matching a load's Truck # to a Samsara vehicle ----
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const digits = s => String(s || '').replace(/\D/g, '').replace(/^0+/, '');
function matchTruck(truck, list) {
  const t = norm(truck); if (!t) return null;
  let m = list.filter(v => norm(v.name) === t || (v.plate && norm(v.plate) === t));
  if (!m.length && digits(truck)) {
    const d = digits(truck);
    m = list.filter(v => digits(v.name) === d && !/[a-z]{3,}\d/i.test(norm(v.name).replace(/^(truck|unit|trk|tractor)/, '')));
  }
  return m.length === 1 ? m[0] : null;
}
function setVehicle(load, v, how, actor, pos) {
  db.prepare(`UPDATE loads SET samsaraVehicleId = ?, samsaraVehicleName = ?, samsaraHow = ?, samsaraPos = NULL, samsaraState = NULL WHERE id = ?`)
    .run(v ? v.id : null, v ? v.name : null, how, load.id);
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'updated',
    detail: v ? '🛰️ Samsara truck ' + (how === 'auto' ? 'matched from Truck #: ' : 'set: ') + v.name + (pos ? ' — ' + pos : '') : '🛰️ Samsara truck removed', actor });
}

// ---- the poll ----
const parse = s => { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } };
const fmtMi = m => m < 10 ? m.toFixed(1) : String(Math.round(m));
async function tick() {
  const since = Date.now() - MAX_AGE_MS;
  const loads = db.prepare(`SELECT * FROM loads WHERE carrierId IS NOT NULL AND completeNotifiedAt IS NULL AND createdAt > ?
    AND EXISTS (SELECT 1 FROM samsara_tokens t WHERE t.carrierId = loads.carrierId AND t.ownerOrgId IN (loads.orgId, loads.brokerId, loads.carrierId))`).all(since);
  const groups = new Map();
  for (const l of loads) {
    const t = tokenForLoad(l);
    if (!t || (t.error && t.error.startsWith('auth:'))) continue;
    const k = t.ownerOrgId + '|' + t.carrierId;
    if (!groups.has(k)) groups.set(k, { t, loads: [] });
    groups.get(k).loads.push(l);
  }
  const summary = { tokens: 0, loads: 0, matched: 0, times: 0, errors: [] };
  for (const { t, loads: ls } of groups.values()) {
    summary.tokens++;
    try {
      // 1. Loads with a Truck # and no Samsara truck yet: match it
      const need = ls.filter(l => !l.samsaraVehicleId && l.samsaraHow !== 'off' && (l.truck || l.pickupTruck || l.deliveryTruck));
      if (need.length) {
        const list = await vehiclesFor(t);
        for (const l of need) {
          const v = matchTruck(l.deliveryTruck || l.truck || l.pickupTruck, list);
          if (v) { setVehicle(l, v, 'auto', 'HaulProof'); l.samsaraVehicleId = v.id; l.samsaraVehicleName = v.name; l.samsaraState = null; summary.matched++; }
        }
      }
      // 2. Where the trucks are
      const withTruck = ls.filter(l => l.samsaraVehicleId);
      if (!withTruck.length) { markToken(t, null); continue; }
      const pos = await locations(t.token, [...new Set(withTruck.map(l => l.samsaraVehicleId))]);
      markToken(t, null);
      for (const l of withTruck) {
        const p = pos.get(String(l.samsaraVehicleId));
        if (!p) continue;
        summary.loads++;
        summary.times += await applyFix(l, p);
      }
    } catch (e) {
      const msg = (e.auth ? 'auth:' : '') + e.message;
      try { markToken(t, msg); } catch (x) {}
      summary.errors.push(e.message);
    }
  }
  return summary;
}
// One GPS fix for one load: update the arrive/leave state per stop, record times, and save the truck's position.
async function applyFix(load, p) {
  const st = require('./stoptimes');
  const state = parse(load.samsaraState) || {};
  const stops = stopsOf(load);
  const by = 'Samsara · ' + (load.samsaraVehicleName || 'truck');
  let recorded = 0;
  const pts = [];
  for (const s of stops) pts.push(await geocode(s.stop));
  const pickupDone = () => {
    const r = st.rowFor(load.id, 'pickup', 0);
    return !!((r && r.inAt) || load.pickedUpAt);
  };
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i], pt = pts[i];
    const row = st.rowFor(load.id, s.kind, s.stopNumber);
    const done = !!(row && row.outAt);
    if (!pt || pt.approx || done) { delete state[s.key]; continue; }      // only exact addresses make a geofence
    if (s.kind === 'delivery' && !pickupDone()) continue;
    const d = miles(p, pt), x = state[s.key] || {};
    if (d <= IN_MI) {
      if (!x.since) x.since = p.at;
      x.last = p.at;
      const stopped = p.speed != null && p.speed < 3;
      if (!x.arrived && (p.at - x.since >= DWELL_MS || stopped)) {
        x.arrived = true;
        if (st.systemMark({ load, kind: s.kind, stopNumber: s.stopNumber, inAt: x.since, gps: { lat: p.lat, lng: p.lng }, by, source: SOURCE })) recorded++;
      }
      state[s.key] = x;
    } else if (d > OUT_MI) {
      if (x.arrived && x.last) {
        if (st.systemMark({ load, kind: s.kind, stopNumber: s.stopNumber, outAt: x.last, gps: { lat: p.lat, lng: p.lng }, by, source: SOURCE })) recorded++;
      }
      delete state[s.key];
    } else if (x.since) { x.last = p.at; state[s.key] = x; }               // between ½ and 1 mile: still there
  }
  // The next stop the truck hasn't left yet (read after this fix's times were recorded)
  let next = null;
  for (let i = 0; i < stops.length && !next; i++) { const r = st.rowFor(load.id, stops[i].kind, stops[i].stopNumber); if (!(r && r.outAt) && pts[i]) next = { s: stops[i], pt: pts[i] }; }
  const out = { lat: p.lat, lng: p.lng, at: p.at, speed: p.speed, place: p.place };
  if (next) {
    const m = miles(p, next.pt);
    out.next = { label: next.s.label, kind: next.s.kind, stopNumber: next.s.stopNumber, miles: Math.round(m * 10) / 10, approx: !!next.pt.approx,
      etaAt: m > IN_MI ? p.at + Math.round((m * 1.2) / 50 * 60) * MIN : null };     // road miles ≈ 1.2 × straight line, 50 mph average
  }
  db.prepare(`UPDATE loads SET samsaraPos = ?, samsaraState = ? WHERE id = ?`).run(JSON.stringify(out), JSON.stringify(state), load.id);
  return recorded;
}
// "near Joplin, MO · 84 mi to the pickup" for history lines and emails
function posText(pos) {
  if (!pos) return '';
  return (pos.place ? 'near ' + pos.place : 'at ' + pos.lat.toFixed(4) + ', ' + pos.lng.toFixed(4))
    + (pos.next ? ' · ' + (pos.next.approx ? '~' : '') + fmtMi(pos.next.miles) + ' mi to ' + pos.next.label : '');
}

let _timer = null;
function start() {
  if (_timer) return;
  const run = () => tick().catch(e => console.error('[samsara]', e.message));
  setTimeout(run, 90 * 1000).unref();
  _timer = setInterval(run, POLL_MS); _timer.unref();
}

// ---- routes (/api/samsara) ----
const router = express.Router();
router.use(express.json());
const canEditRole = req => ['admin', 'dispatcher', 'superadmin'].includes(req.user.role);
// Which company is saving: a master admin works as the company it has open (orgId in the body / query).
function ownerOf(req) { return req.user.role === 'superadmin' ? (String((req.body && req.body.orgId) || req.query.orgId || '').trim() || req.user.orgId || null) : (req.user.orgId || null); }
// May this company keep a Samsara token for this carrier? The carrier itself, or a company that has the carrier on its
// approved list or has given it a load.
function mayHold(owner, carrierId) {
  if (!owner || !carrierId) return false;
  if (owner === carrierId) return true;
  if (db.prepare(`SELECT 1 FROM approved_partners WHERE ownerOrgId = ? AND partnerOrgId = ?`).get(owner, carrierId)) return true;
  return !!db.prepare(`SELECT 1 FROM loads WHERE carrierId = ? AND (orgId = ? OR brokerId = ?) LIMIT 1`).get(carrierId, owner, owner);
}
const status = t => t ? { connected: true, last4: t.last4, addedAt: t.addedAt, addedBy: t.addedBy, okAt: t.okAt || null, error: t.error ? t.error.replace(/^auth:/, '') : null } : { connected: false };

router.get('/carriers/:carrierId', requireAuth, (req, res) => {
  const owner = ownerOf(req);
  if (!mayHold(owner, req.params.carrierId)) return res.status(404).json({ error: 'Carrier not found' });
  res.json(status(tokenRow(owner, req.params.carrierId)));
});
// Save (or with token "" remove) the carrier's Samsara token for my company. Checked against Samsara before saving.
router.put('/carriers/:carrierId', requireAuth, async (req, res) => {
  if (!canEditRole(req)) return res.status(403).json({ error: 'Not allowed' });
  const owner = ownerOf(req), carrierId = req.params.carrierId;
  const carrier = db.prepare(`SELECT id, name, kind FROM orgs WHERE id = ?`).get(carrierId);
  if (!carrier || carrier.kind !== 'carrier' || !mayHold(owner, carrierId)) return res.status(404).json({ error: 'Carrier not found' });
  const actor = req.user.email || req.user.name || 'admin';
  const tok = String((req.body && req.body.token) || '').trim();
  if (!tok) {
    db.prepare(`DELETE FROM samsara_tokens WHERE ownerOrgId = ? AND carrierId = ?`).run(owner, carrierId);
    _vehCache.delete(owner + '|' + carrierId);
    return res.json({ connected: false });
  }
  if (tok.length < 20 || tok.length > 400 || /\s/.test(tok)) return res.status(400).json({ error: 'That doesn’t look like a Samsara API token. It’s one long line that starts with “samsara_api_”.' });
  let list;
  try { list = await listVehicles(tok); await locations(tok, list.slice(0, 1).map(v => v.id)); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  db.prepare(`INSERT OR REPLACE INTO samsara_tokens (ownerOrgId, carrierId, tokenEnc, last4, addedBy, addedAt, okAt, error) VALUES (?,?,?,?,?,?,?,NULL)`)
    .run(owner, carrierId, seal(tok), tok.slice(-4), actor, Date.now(), Date.now());
  _vehCache.set(owner + '|' + carrierId, { at: Date.now(), list });
  res.json({ ...status(tokenRow(owner, carrierId)), trucks: list.length });
});
function loadFor(req) {
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(req.params.id);
  if (!load) return null;
  if (req.user.role === 'superadmin') return load;
  const my = req.user.orgId || null;
  return [load.orgId, load.brokerId, load.carrierId].includes(my) && my ? load : null;
}
// The load's Samsara picture: is the carrier connected, can I connect it, the trucks to pick from, where it is now.
router.get('/loads/:id', requireAuth, async (req, res) => {
  const load = loadFor(req);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const t = tokenForLoad(load), owner = ownerOf(req);
  const out = { carrierId: load.carrierId || null, connected: !!t, canConnect: !!(load.carrierId && canEditRole(req) && mayHold(owner, load.carrierId)),
    token: t ? status(t) : null, vehicleId: load.samsaraVehicleId || null, vehicleName: load.samsaraVehicleName || null, how: load.samsaraHow || null,
    pos: parse(load.samsaraPos), vehicles: [] };
  if (t && req.query.vehicles) { try { out.vehicles = await vehiclesFor(t); } catch (e) { out.vehiclesError = e.message; } }
  res.json(out);
});
// Pick the load's Samsara truck ({ vehicleId }), or clear it ({ vehicleId: "" }: and don't match it again from Truck #).
router.put('/loads/:id/vehicle', requireAuth, async (req, res) => {
  if (!canEditRole(req)) return res.status(403).json({ error: 'Not allowed' });
  const load = loadFor(req);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const t = tokenForLoad(load);
  const actor = req.user.email || req.user.name || 'admin';
  const want = String((req.body && (req.body.vehicleId || req.body.vehicle)) || '').trim();
  if (!want) { setVehicle(load, null, 'off', actor); return res.json({ ok: true, vehicleId: null }); }
  if (!t) return res.status(400).json({ error: 'This load’s carrier isn’t connected to Samsara yet' });
  let list; try { list = await vehiclesFor(t); } catch (e) { return res.status(400).json({ error: e.message }); }
  const v = list.find(x => x.id === want) || list.find(x => norm(x.name) === norm(want)) || matchTruck(want, list);
  if (!v) return res.status(400).json({ error: 'No Samsara truck called “' + want + '” on this carrier’s account' });
  // Where it is right now, so a wrong truck shows up at once (“1,200 mi from the pickup”)
  let where = '';
  try {
    const p = (await locations(t.token, [v.id])).get(v.id);
    if (p) { await applyFix({ ...load, samsaraVehicleId: v.id, samsaraVehicleName: v.name, samsaraState: null }, p); where = posText(parse(db.prepare(`SELECT samsaraPos FROM loads WHERE id = ?`).get(load.id).samsaraPos)); }
  } catch (e) {}
  const keepPos = db.prepare(`SELECT samsaraPos, samsaraState FROM loads WHERE id = ?`).get(load.id);
  setVehicle(load, v, 'manual', actor, where ? 'now ' + where : '');
  if (where) db.prepare(`UPDATE loads SET samsaraPos = ?, samsaraState = ? WHERE id = ?`).run(keepPos.samsaraPos, keepPos.samsaraState, load.id);
  res.json({ ok: true, vehicleId: v.id, vehicleName: v.name, pos: parse(db.prepare(`SELECT samsaraPos FROM loads WHERE id = ?`).get(load.id).samsaraPos) });
});
// Master admin: run the poll now (tests, and "is it working?")
router.post('/poll', requireAuth, async (req, res) => {
  if (req.user.role !== 'superadmin') return res.status(403).json({ error: 'Not allowed' });
  try { res.json(await tick()); } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = { router, start, tick, matchTruck, miles, posText, tokenForLoad, geocode, cachedPoint };
