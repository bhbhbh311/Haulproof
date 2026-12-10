// Carriers: FMCSA validation + the registry of carrier orgs a customer can assign loads to.
const express = require('express');
const crypto = require('crypto');
const { db } = require('./db');
const { requireAuth, requireAdmin, createUser } = require('./auth');
const { inviteLogin } = require('./invite');
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const router = express.Router();
const FMCSA_BASE = process.env.FMCSA_BASE || 'https://mobile.fmcsa.dot.gov/qc/services/';   // overridable for tests
const WEBKEY = (process.env.FMCSA_WEBKEY || '').trim();

function newDeviceKey() { return 'dk_' + crypto.randomBytes(24).toString('hex'); }

// Create or refresh a carrier org from FMCSA data (shared by the carriers routes and broker approvals).
// De-dupes on DOT# (preferred) then MC#. Returns the carrier org row.
function upsertCarrierOrg({ name, mcNumber, dotNumber, verified, allowedToOperate, address, contactPhone }) {
  name = String(name || '').trim(); mcNumber = String(mcNumber || '').trim(); dotNumber = String(dotNumber || '').trim();
  let existing = null;
  if (dotNumber) existing = db.prepare(`SELECT * FROM orgs WHERE kind='carrier' AND dotNumber = ?`).get(dotNumber);
  if (!existing && mcNumber) existing = db.prepare(`SELECT * FROM orgs WHERE kind='carrier' AND mcNumber = ?`).get(mcNumber);
  if (existing) {
    // A lookup only refreshes the authority flags (and fills a missing address); the name of a shared
    // carrier is changed only by the carrier itself or HaulProof (PUT /:id).
    if (verified) db.prepare(`UPDATE orgs SET fmcsaVerified=1, allowedToOperate=?, address=? WHERE id=?`)
      .run(allowedToOperate || existing.allowedToOperate, (existing.address || address) || null, existing.id);
    return db.prepare(`SELECT * FROM orgs WHERE id=?`).get(existing.id);
  }
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO orgs (id, name, kind, deviceKey, mcNumber, dotNumber, fmcsaVerified, allowedToOperate, contactPhone, address, active, createdAt)
              VALUES (?,?, 'carrier', ?,?,?,?,?,?,?,1,?)`)
    .run(id, name, newDeviceKey(), mcNumber || null, dotNumber || null, verified ? 1 : 0, allowedToOperate || null, String(contactPhone || '').trim() || null, String(address || '').trim() || null, Date.now());
  return db.prepare(`SELECT * FROM orgs WHERE id=?`).get(id);
}

// The same for a broker company (a customer saving a broker it works with). De-dupes on DOT# then MC#.
function upsertBrokerOrg({ name, mcNumber, dotNumber, verified, allowedToOperate, address }) {
  name = String(name || '').trim(); mcNumber = String(mcNumber || '').trim(); dotNumber = String(dotNumber || '').trim();
  let existing = null;
  if (dotNumber) existing = db.prepare(`SELECT * FROM orgs WHERE kind='broker' AND dotNumber = ?`).get(dotNumber);
  if (!existing && mcNumber) existing = db.prepare(`SELECT * FROM orgs WHERE kind='broker' AND mcNumber = ?`).get(mcNumber);
  if (existing) {
    if (verified) db.prepare(`UPDATE orgs SET fmcsaVerified=1, allowedToOperate=?, address=? WHERE id=?`).run(allowedToOperate || existing.allowedToOperate, (existing.address || address) || null, existing.id);
    return db.prepare(`SELECT * FROM orgs WHERE id=?`).get(existing.id);
  }
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO orgs (id, name, kind, deviceKey, mcNumber, dotNumber, fmcsaVerified, allowedToOperate, address, active, createdAt)
              VALUES (?,?, 'broker', ?,?,?,?,?,?,1,?)`)
    .run(id, name, newDeviceKey(), mcNumber || null, dotNumber || null, verified ? 1 : 0, allowedToOperate || null, String(address || '').trim() || null, Date.now());
  return db.prepare(`SELECT * FROM orgs WHERE id=?`).get(id);
}

// ---- FMCSA snapshot + eligibility gate for saving a company as a carrier or broker. ----
// The snapshot is what FMCSA reports today (company record + authority sub-record): USDOT status, operating status /
// out-of-service, authority, insurance and bond on file, safety rating and fleet size. It is information as reported by
// FMCSA, not a guarantee. A company is "eligible" as a carrier/broker when FMCSA shows nothing blocking for that type;
// anything else needs HaulProof's approval and the company carries a warning until a later check comes back clean.
async function fetchCarrierRecord(dot) {
  const d = String(dot || '').replace(/\D/g, '');
  if (!WEBKEY || !d) return null;
  try {
    const r = await fetch(FMCSA_BASE + 'carriers/' + encodeURIComponent(d) + '?webKey=' + encodeURIComponent(WEBKEY), { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(10000) });
    if (r.status === 404) return { _missing: true };
    if (!r.ok) { console.log('[fmcsa] record dot=' + d + ' HTTP ' + r.status); return null; }
    const j = await r.json();
    const c = j && j.content ? (Array.isArray(j.content) ? (j.content[0] || {}).carrier : j.content.carrier) : null;
    return c || { _missing: true };
  } catch (e) { console.log('[fmcsa] record dot=' + d + ' failed: ' + e.message); return null; }
}
// Read a field whatever its exact capitalisation.
function fld(o, ...names) {
  if (!o) return undefined;
  const keys = Object.keys(o); for (const n of names) { const k = keys.find(x => x.toLowerCase() === n.toLowerCase()); if (k !== undefined && o[k] !== null && o[k] !== '') return o[k]; }
  return undefined;
}
const num = (v) => { const n = Number(String(v == null ? '' : v).replace(/[^0-9.]/g, '')); return isFinite(n) ? n : null; };
function buildSnapshot(rec, auth) {
  const checked = !!(rec || auth);
  const r = rec && !rec._missing ? rec : null;
  const yn = (v) => v == null ? null : String(v).toUpperCase().startsWith('Y');
  const statusCode = fld(r, 'statusCode');
  return {
    checked, at: Date.now(), onFile: !!r,
    usdotStatus: statusCode == null ? null : (String(statusCode).toUpperCase() === 'A' ? 'active' : 'inactive'),
    allowedToOperate: fld(r, 'allowedToOperate') == null ? null : yn(fld(r, 'allowedToOperate')),
    oosDate: fld(r, 'oosDate') || null,
    authority: auth && auth.state ? auth.state : null,
    insurance: {
      bipdRequired: yn(fld(r, 'bipdInsuranceRequired')), bipdRequiredAmount: num(fld(r, 'bipdRequiredAmount')), bipdOnFile: num(fld(r, 'bipdInsuranceOnFile')),
      cargoRequired: yn(fld(r, 'cargoInsuranceRequired')), cargoOnFile: num(fld(r, 'cargoInsuranceOnFile')),
      bondRequired: yn(fld(r, 'bondInsuranceRequired')), bondOnFile: num(fld(r, 'bondInsuranceOnFile')),
    },
    safetyRating: fld(r, 'safetyRating') || null, safetyRatingDate: fld(r, 'safetyRatingDate') || null,
    powerUnits: num(fld(r, 'totalPowerUnits')), drivers: num(fld(r, 'totalDrivers')),
    crashes: num(fld(r, 'crashTotal')), driverOosRate: num(fld(r, 'driverOosRate')), vehicleOosRate: num(fld(r, 'vehicleOosRate')),
    mcs150Outdated: yn(fld(r, 'mcs150Outdated')),
  };
}
const AUTH_WORDS = { pending: 'pending', inactive: 'inactive or revoked', none: 'not on file' };
// What blocks this company as a carrier/broker, in plain words. Empty = nothing FMCSA reports stands in the way.
function snapshotProblems(kind, snap) {
  if (!snap || !snap.checked) return ['FMCSA couldn’t be checked'];
  const out = [], a = snap.authority && snap.authority[kind];
  if (snap.usdotStatus === 'inactive') out.push('USDOT record inactive');
  if (!snap.authority) out.push(kind + ' authority couldn’t be confirmed with FMCSA right now');
  else if (a !== 'active') out.push('no active ' + kind + ' authority' + (a && AUTH_WORDS[a] ? ' (' + AUTH_WORDS[a] + ')' : ''));
  if (snap.oosDate) out.push('out-of-service order (' + snap.oosDate + ')');
  else if (snap.allowedToOperate === false && a === 'active') out.push('not allowed to operate');
  const ins = snap.insurance || {};
  if (kind === 'carrier' && ins.bipdRequired && (ins.bipdOnFile == null || ins.bipdOnFile <= 0 || (ins.bipdRequiredAmount && ins.bipdOnFile < ins.bipdRequiredAmount))) out.push('liability insurance not on file');
  if (kind === 'broker' && ins.bondRequired && !(ins.bondOnFile > 0)) out.push('broker bond not on file');
  return out;
}
async function fmcsaEligibility(kind, dotNumber) {
  const d = String(dotNumber || '').replace(/\D/g, '');
  if (!d) { const snap = buildSnapshot(null, null); return { snap, problems: ['no DOT # to check with FMCSA'] }; }
  const [rec, auth] = await Promise.all([fetchCarrierRecord(d), fetchAuthority(d).catch(() => null)]);
  const recAuth = rec && !rec._missing ? authorityFromRecords([rec]) : null;
  const more = (x) => x && x.state && (x.state.carrier !== 'none' || x.state.broker !== 'none');
  let use = more(auth) ? auth : (more(recAuth) ? recAuth : (auth || recAuth));
  // QCMobile shows no authority for a company it knows: ask SAFER before calling it "none on file" (newer FMCSA
  // registrations can be authorized on SAFER while QCMobile is still empty). If SAFER can't be read, it's "couldn't
  // check" (no authority state), not "none".
  let mc = null;
  if (rec && !rec._missing && !more(use)) {
    const saf = await fetchSaferAuthority(d);
    if (saf && more(saf)) { use = { broker: saf.broker, carrier: saf.carrier, state: saf.state, source: 'safer' }; mc = saf.mc; }
    else if (saf) { use = { broker: false, carrier: false, state: saf.state, source: 'safer' }; mc = saf.mc; }
    else use = null;
  }
  const snap = buildSnapshot(rec, use);
  if (use && use.source) snap.authoritySource = use.source;
  if (mc) snap.mcNumber = mc;
  return { snap, problems: snapshotProblems(kind, snap), rec };
}
// ---- HaulProof's OK list: the latest FMCSA snapshot is kept on each saved carrier/broker (shared across HaulProof,
// by DOT#). A CLEAN snapshot from the last 7 days is reused instead of asking FMCSA again (adds, imports); anything
// older, or flagged, is checked with FMCSA. HaulProof's approvals of flagged companies are never reused this way. ----
const SNAP_FRESH = 7 * 24 * 3600000;
function savedSnapshot(dot) {
  const d = String(dot || '').replace(/\D/g, ''); if (!d) return null;
  const row = db.prepare(`SELECT fmcsaSnapshot FROM orgs WHERE dotNumber = ? AND kind IN ('carrier','broker') AND fmcsaSnapshot IS NOT NULL ORDER BY COALESCE(fmcsaSnapshotAt,0) DESC LIMIT 1`).get(d);
  try { const s = row ? JSON.parse(row.fmcsaSnapshot) : null; return s && s.checked ? s : null; } catch (e) { return null; }
}
function saveSnapshotForDot(dot, snap) {
  const d = String(dot || '').replace(/\D/g, '');
  if (!d || !snap || !snap.checked) return;
  try { db.prepare(`UPDATE orgs SET fmcsaSnapshot = ?, fmcsaSnapshotAt = ? WHERE dotNumber = ? AND kind IN ('carrier','broker') AND COALESCE(fmcsaSnapshotAt,0) <= ?`).run(JSON.stringify(snap), snap.at || Date.now(), d, snap.at || Date.now()); } catch (e) {}
}
async function eligibilityCached(kind, dotNumber) {
  const s = savedSnapshot(dotNumber);
  if (s && Date.now() - (s.at || 0) < SNAP_FRESH) { const problems = snapshotProblems(kind, s); if (!problems.length) return { snap: s, problems, cached: true }; }
  const r = await fmcsaEligibility(kind, dotNumber);
  saveSnapshotForDot(dotNumber, r.snap);
  return r;
}
function warningFrom(problems) { return problems.length ? 'FMCSA: ' + problems.join('; ') : null; }
// Only HaulProof may override (legal exposure): the master admin, or the master working in a company as HaulProof Help.
// Everyone else can ask HaulProof to approve it (POST /authority-request), which lands in the master's Requests inbox.
function isHaulProof(req) { return req.user.role === 'superadmin' || /^haulproofhelp\+/i.test(req.user.email || ''); }
// Returns { ok, warning, snapshot } or { ok:false, status, body } for the route to send.
async function authorityGate(req, kind, dotNumber, name, override) {
  const { snap, problems } = await eligibilityCached(kind, dotNumber);
  if (!problems.length) return { ok: true, warning: null, snapshot: snap };
  const hp = isHaulProof(req);
  const warning = warningFrom(problems);
  if (hp && override) return { ok: true, warning, snapshot: snap };
  return { ok: false, status: 409, body: { code: 'authority', problems, warning, canOverride: hp, canRequest: !hp,
    error: (name || 'This company') + ' — ' + warning + '.' + (hp ? ' You can add it anyway — it will show a warning until FMCSA’s snapshot comes back clean.' : ' Only HaulProof can approve it — send it to HaulProof for approval.') } };
}
function setAuthWarning(orgId, warning, snapshot) {
  try {
    db.prepare(`UPDATE orgs SET authWarning = ?, authCheckedAt = ? WHERE id = ?`).run(warning || null, Date.now(), orgId);
    if (snapshot && snapshot.checked) {
      db.prepare(`UPDATE orgs SET fmcsaSnapshot = ?, fmcsaSnapshotAt = ? WHERE id = ?`).run(JSON.stringify(snapshot), snapshot.at || Date.now(), orgId);
      const o = db.prepare(`SELECT dotNumber FROM orgs WHERE id = ?`).get(orgId);
      if (o && o.dotNumber) saveSnapshotForDot(o.dotNumber, snapshot);   // same company saved as carrier and broker
    }
  } catch (e) {}
}
// ---- Weekly FMCSA monitoring of EVERY saved carrier/broker (a daily timer picks up the ones last checked over 7 days
// ago, those on open loads first). A company that goes bad raises a "carrier alert" for each company that uses it
// (Dashboard → Needs attention, plus an email to its admins); a flagged one that comes back clean raises "cleared"
// (and HaulProof's ⚠ warning comes off). Loads already assigned are never touched — dispatch decides. ----
const WEEK = 7 * 24 * 3600000;
const OPEN_LOAD_DAYS = 90 * 24 * 3600000;
function openLoadsFor(orgId) {
  return db.prepare(`SELECT l.id, l.orgId, l.brokerId, l.poNumber, l.loadNumber, l.pickedUpAt,
      (SELECT COUNT(*) FROM pods p WHERE p.loadId = l.id AND p.status NOT IN ('parked','not_used')) AS total,
      (SELECT COUNT(*) FROM pods p WHERE p.loadId = l.id AND p.status IN ('signed','emailed')) AS done
    FROM loads l WHERE (l.carrierId = ? OR l.brokerId = ?) AND l.createdAt > ?`).all(orgId, orgId, Date.now() - OPEN_LOAD_DAYS)
    .filter(l => !(l.total > 0 && l.done >= l.total));
}
function raiseCarrierAlert(org, type, problems) {
  const loads = openLoadsFor(org.id);
  const owners = new Set(db.prepare(`SELECT brokerId FROM broker_carriers WHERE carrierId = ?`).all(org.id).map(r => r.brokerId));
  loads.forEach(l => { if (l.orgId && l.orgId !== org.id) owners.add(l.orgId); if (l.brokerId && l.brokerId !== org.id) owners.add(l.brokerId); });
  const text = (problems || []).join('; ');
  let n = 0;
  owners.forEach(owner => {
    if (!owner) return;
    // The same news only once: skip if this company already has an un-dismissed alert saying the same thing.
    if (db.prepare(`SELECT 1 FROM carrier_alerts WHERE ownerOrgId = ? AND carrierId = ? AND type = ? AND COALESCE(problems,'') = ? AND ackAt IS NULL`).get(owner, org.id, type, text)) return;
    // A "cleared" replaces any open "flagged" for the same company (and vice versa).
    db.prepare(`UPDATE carrier_alerts SET ackAt = ?, ackBy = 'superseded' WHERE ownerOrgId = ? AND carrierId = ? AND ackAt IS NULL`).run(Date.now(), owner, org.id);
    const mine = loads.filter(l => l.orgId === owner || l.brokerId === owner).map(l => ({ id: l.id, po: l.poNumber || l.loadNumber || '', onRoad: !!(l.pickedUpAt || l.done > 0) }));
    db.prepare(`INSERT INTO carrier_alerts (id, ownerOrgId, carrierId, carrierName, kind, type, problems, loads, createdAt) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(crypto.randomUUID(), owner, org.id, org.name, org.kind === 'broker' ? 'broker' : 'carrier', type, text || null, JSON.stringify(mine), Date.now());
    n++;
  });
  return n;
}
async function recheckAuthority() {
  if (!WEBKEY) return;
  const rows = db.prepare(`SELECT o.* FROM orgs o WHERE o.kind IN ('carrier','broker') AND o.active = 1 AND o.dotNumber IS NOT NULL AND o.dotNumber != ''
      AND COALESCE(o.fmcsaSnapshotAt, 0) < ?
    ORDER BY EXISTS (SELECT 1 FROM loads l WHERE (l.carrierId = o.id OR l.brokerId = o.id) AND l.createdAt > ?) DESC, COALESCE(o.fmcsaSnapshotAt, 0)
    LIMIT 300`).all(Date.now() - WEEK, Date.now() - OPEN_LOAD_DAYS);
  let alerts = 0;
  for (let i = 0; i < rows.length; i += 2) {
    await Promise.all(rows.slice(i, i + 2).map(async (o) => {
      const kind = o.kind === 'broker' ? 'broker' : 'carrier';
      let prev = null; try { prev = o.fmcsaSnapshot ? JSON.parse(o.fmcsaSnapshot) : null; } catch (e) {}
      const prevProblems = prev && prev.checked ? snapshotProblems(kind, prev) : null;
      const { snap, problems } = await fmcsaEligibility(kind, o.dotNumber);
      if (!snap.checked) return;   // FMCSA didn't answer — keep what we had, try again next run
      if (o.authWarning) {
        // Approved by HaulProof with a warning: keep the warning current; clear it (and say so) once FMCSA is clean.
        setAuthWarning(o.id, warningFrom(problems), snap);
        if (!problems.length) { alerts += raiseCarrierAlert(o, 'cleared', []); console.log('[monitor] ' + o.name + ' clean on FMCSA — warning cleared'); }
        return;
      }
      db.prepare(`UPDATE orgs SET fmcsaSnapshot = ?, fmcsaSnapshotAt = ?, authCheckedAt = ? WHERE id = ?`).run(JSON.stringify(snap), snap.at, Date.now(), o.id);
      saveSnapshotForDot(o.dotNumber, snap);
      const isNew = problems.some(p => !(prevProblems || []).includes(p));
      if (problems.length && isNew) { alerts += raiseCarrierAlert(o, 'flagged', problems); console.log('[monitor] ' + o.name + ' flagged: ' + problems.join('; ')); }
      else if (!problems.length && prevProblems && prevProblems.length) alerts += raiseCarrierAlert(o, 'cleared', []);
    }));
  }
  if (rows.length) console.log('[monitor] checked ' + rows.length + ' carriers/brokers with FMCSA, ' + alerts + ' alert(s)');
  await emailCarrierAlerts().catch(e => console.error('[monitor] email', e.message));
}
// One email per company with whatever changed since the last email — to its admins only. Nothing changed → no email.
async function emailCarrierAlerts() {
  const pend = db.prepare(`SELECT * FROM carrier_alerts WHERE emailedAt IS NULL AND ackAt IS NULL ORDER BY createdAt`).all();
  if (!pend.length) return;
  const byOwner = {}; pend.forEach(a => (byOwner[a.ownerOrgId] = byOwner[a.ownerOrgId] || []).push(a));
  const { sendMail, portalUrl } = require('./mailer');
  for (const owner of Object.keys(byOwner)) {
    const list = byOwner[owner];
    const to = db.prepare(`SELECT email FROM users WHERE orgId = ? AND role = 'admin'`).all(owner).map(u => u.email).filter(e => e && !/^haulproofhelp\+/i.test(e));
    db.prepare(`UPDATE carrier_alerts SET emailedAt = ? WHERE id IN (${list.map(() => '?').join(',')})`).run(Date.now(), ...list.map(a => a.id));
    if (!to.length) continue;
    const bad = list.filter(a => a.type === 'flagged'), good = list.filter(a => a.type === 'cleared');
    const line = (a) => {
      let loads = []; try { loads = JSON.parse(a.loads || '[]'); } catch (e) {}
      return '• ' + a.carrierName + (a.type === 'flagged' ? ' — ' + a.problems : ' — clean on FMCSA now') +
        (loads.length ? '\n   On ' + loads.map(l => 'PO ' + (l.po || '?') + (l.onRoad ? ' (on the road)' : '')).join(', ') + '.' : (a.type === 'flagged' ? '\n   No open loads.' : ''));
    };
    const subject = bad.length ? bad.length + ' of your ' + (bad.length === 1 ? 'carriers' : 'carriers/brokers') + ' changed on FMCSA' : 'Carrier update: ' + good.length + ' cleared on FMCSA';
    const text = 'HaulProof re-checks the carriers and brokers you work with against FMCSA every week.\n\n'
      + (bad.length ? 'Changed:\n' + bad.map(line).join('\n') + '\n\nLoads already assigned stay as they are — you decide what to do with them. New loads can’t be assigned to these until FMCSA’s snapshot is clean or HaulProof approves them.\n\n' : '')
      + (good.length ? 'Cleared:\n' + good.map(line).join('\n') + '\n\n' : '')
      + 'See them on your Dashboard: ' + (portalUrl ? portalUrl() + '/app' : 'https://haulproofepod.com/app') + '\n\n'
      + 'FMCSA snapshot only — what FMCSA reported when HaulProof checked. It is not a guarantee of a company’s authority, insurance, safety or identity.';
    try { await sendMail({ to, subject: 'HaulProof: ' + subject, text }); } catch (e) { console.error('[monitor] mail ' + owner, e.message); }
  }
}
// Assigning a saved carrier/broker to a load: re-check it if its last check is over 7 days old; one that FMCSA now
// flags can't be assigned without HaulProof (a HaulProof-approved one, with its ⚠ warning, can). FMCSA being down
// doesn't block a company that's already saved.
async function assignGate(req, org, kind, override) {
  if (!org || !org.dotNumber || org.authWarning) return { ok: true };
  const r = await eligibilityCached(kind, org.dotNumber);
  if (!r.snap || !r.snap.checked) return { ok: true };
  if (!r.cached) { try { db.prepare(`UPDATE orgs SET fmcsaSnapshot = ?, fmcsaSnapshotAt = ? WHERE id = ?`).run(JSON.stringify(r.snap), r.snap.at, org.id); } catch (e) {} }
  if (!r.problems.length) return { ok: true };
  const hp = isHaulProof(req), warning = warningFrom(r.problems);
  if (hp && override) { setAuthWarning(org.id, warning, r.snap); return { ok: true }; }
  return { ok: false, status: 409, body: { code: 'authority', problems: r.problems, warning, canOverride: hp, canRequest: !hp,
    company: { name: org.name, mcNumber: org.mcNumber, dotNumber: org.dotNumber, address: org.address },
    error: org.name + ' — ' + warning + '.' + (hp ? ' You can assign it anyway — it will carry a warning.' : ' Only HaulProof can approve using it — pick another ' + kind + ', or ask HaulProof.') } };
}
// Dashboard: this company's carrier alerts (not yet dismissed), and "Got it".
router.get('/alerts', requireAuth, (req, res) => {
  if (!req.user.orgId) return res.json({ alerts: [] });
  const rows = db.prepare(`SELECT a.*, o.fmcsaSnapshot, o.dotNumber, o.mcNumber FROM carrier_alerts a LEFT JOIN orgs o ON o.id = a.carrierId
    WHERE a.ownerOrgId = ? AND a.ackAt IS NULL ORDER BY a.createdAt DESC LIMIT 50`).all(req.user.orgId);
  res.json({ alerts: rows.map(a => ({ id: a.id, carrierId: a.carrierId, name: a.carrierName, kind: a.kind, type: a.type, problems: a.problems, createdAt: a.createdAt,
    dotNumber: a.dotNumber, mcNumber: a.mcNumber, loads: (() => { try { return JSON.parse(a.loads || '[]'); } catch (e) { return []; } })(),
    snapshot: (() => { try { return a.fmcsaSnapshot ? JSON.parse(a.fmcsaSnapshot) : null; } catch (e) { return null; } })() })) });
});
router.post('/alerts/:id/ack', requireAuth, (req, res) => {
  db.prepare(`UPDATE carrier_alerts SET ackAt = ?, ackBy = ? WHERE id = ? AND ownerOrgId = ?`).run(Date.now(), req.user.email || req.user.id, req.params.id, req.user.orgId || '');
  res.json({ ok: true });
});
function startAuthorityRecheck() { setTimeout(() => recheckAuthority().catch(() => {}), 120000).unref(); setInterval(() => recheckAuthority().catch(() => {}), 24 * 3600000).unref(); }

// "Ask HaulProof to approve": a company that wants to save a carrier/broker without active authority sends it to the
// master admin's Requests inbox; granting it there adds it to their list with the warning.
// An imported list sends its flagged rows together ({ rows: [...] }) — one email to HaulProof for the lot.
function authorityRequestRow(req, b, list, orgName) {
  const name = String(b.name || '').trim(), kind = b.kind === 'broker' ? 'broker' : 'carrier';
  if (!name) return { error: 'Pick the company to ask about' };
  if (list === 'approved' && kind === 'broker') return { error: 'Your approved list is for carriers' };
  return { name, kind };
}
router.post('/authority-request', requireAuth, async (req, res) => {
  const body = req.body || {};
  const list = req.user.orgKind === 'broker' ? 'approved' : 'roster';
  if (!req.user.orgId) return res.status(400).json({ error: 'Pick the company to ask about' });
  const many = Array.isArray(body.rows), rows = many ? body.rows.slice(0, 500) : [body];
  const reason = String(body.reason || '').trim().slice(0, 500);
  const org = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(req.user.orgId) || {};
  const results = [], sent = [];
  for (const b of rows) {
    const v = authorityRequestRow(req, b || {}, list);
    if (v.error) { results.push({ name: b && b.name, error: v.error }); continue; }
    const { name, kind } = v;
    const { problems } = await eligibilityCached(kind, b.dotNumber);
    if (!problems.length) { results.push({ name, error: 'FMCSA shows nothing blocking this one — you can add it directly.' }); continue; }
    const dup = db.prepare(`SELECT id FROM access_requests WHERE kind = 'authority' AND status = 'pending' AND requestOrgId = ? AND COALESCE(dotNumber,'') = ? AND orgType = ?`).get(req.user.orgId, String(b.dotNumber || ''), kind);
    if (dup) { results.push({ name, alreadyAsked: true }); continue; }
    const id = crypto.randomUUID();
    db.prepare(`INSERT INTO access_requests (id, code, kind, orgType, contactName, email, company, mcNumber, dotNumber, targetCompany, note, status, thread, requestOrgId, requestList, address, createdAt)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending','[]',?,?,?,?)`)
      .run(id, crypto.randomBytes(4).toString('hex').toUpperCase(), 'authority', kind, req.user.name || req.user.email, req.user.email, name,
        String(b.mcNumber || '').trim() || null, String(b.dotNumber || '').trim() || null, org.name || null,
        warningFrom(problems) + (reason ? ' — ' + reason : ''), req.user.orgId, list, String(b.address || '').trim() || null, Date.now());
    results.push({ name, ok: true }); sent.push({ name, kind, dot: b.dotNumber, problems });
  }
  if (sent.length) {
    try {
      const { sendMail, helpEmail } = require('./mailer');
      const one = sent.length === 1 ? sent[0] : null;
      sendMail({ to: helpEmail(), subject: 'HaulProof: approval needed — ' + (one ? one.name + ' as ' + one.kind : sent.length + ' carriers/brokers from ' + (org.name || 'a company')),
        text: (org.name || 'A company') + ' (' + req.user.email + ') wants to add:\n' + sent.map(x => '• ' + x.name + (x.dot ? ' (DOT ' + x.dot + ')' : '') + ' as a ' + x.kind + ' — ' + warningFrom(x.problems)).join('\n')
          + (reason ? '\nTheir note: ' + reason : '') + '\n\nReview ' + (one ? 'it' : 'them') + ' under Requests in HaulProof.' });
    } catch (e) {}
  }
  if (many) return res.status(sent.length ? 201 : 200).json({ ok: true, results, sent: sent.length });
  const r = results[0] || {};
  if (r.error) return res.status(400).json({ error: r.error });
  if (r.alreadyAsked) return res.json({ ok: true, alreadyAsked: true });
  res.status(201).json({ ok: true });
});

// ---- Import a list: check each row (MC# or DOT#, optional type) before anything is saved. The page sends the list
// a few rows at a time for its progress bar. Companies with a clean FMCSA check from the last 7 days come straight
// from HaulProof's OK list; the rest are checked with FMCSA now. Nothing here saves — the page adds the OK rows
// through the normal save (which applies the same rules) and sends the flagged ones to HaulProof. ----
async function dotFromMc(mc) {
  const m = String(mc || '').replace(/\D/g, ''); if (!m) return null;
  const o = db.prepare(`SELECT dotNumber, name FROM orgs WHERE mcNumber = ? AND kind IN ('carrier','broker') AND dotNumber IS NOT NULL LIMIT 1`).get(m);
  if (o) return { dot: String(o.dotNumber), name: o.name };
  if (!WEBKEY) return null;
  try {
    const r = await fetch(FMCSA_BASE + 'carriers/docket-number/' + m + '?webKey=' + encodeURIComponent(WEBKEY), { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(10000) });
    if (r.status === 404) return { missing: true };
    if (!r.ok) return null;
    const c = pickCarriers(await r.json())[0];
    return c && c.dotNumber != null ? { dot: String(c.dotNumber), name: c.legalName || c.dbaName || '' } : { missing: true };
  } catch (e) { return null; }
}
async function checkImportRow(row, listOrg, brokerList) {
  const kind = brokerList ? 'carrier' : (String(row.kind || '').toLowerCase().indexOf('broker') === 0 ? 'broker' : 'carrier');
  const out = { input: String(row.input || row.dot || row.mc || '').slice(0, 80), kind, mcNumber: String(row.mc || '').replace(/\D/g, ''), dotNumber: String(row.dot || '').replace(/\D/g, '') };
  if (!out.dotNumber && !out.mcNumber) return Object.assign(out, { status: 'notfound', message: 'No MC# or DOT# in this row' });
  if (!out.dotNumber) {
    const f = await dotFromMc(out.mcNumber);
    if (!f) return Object.assign(out, { status: 'error', message: 'FMCSA didn’t answer — try again' });
    if (f.missing) return Object.assign(out, { status: 'notfound', message: out.mcNumber.length >= 8
      ? 'FMCSA can’t look up the newer 8-digit MC numbers yet (MC ' + out.mcNumber + '). Use the DOT # for this one.'
      : 'No company on FMCSA with MC ' + out.mcNumber + ' — check the number' });
    out.dotNumber = f.dot; out.name = f.name;
  }
  const org = db.prepare(`SELECT * FROM orgs WHERE dotNumber = ? AND kind = ? LIMIT 1`).get(out.dotNumber, kind) || db.prepare(`SELECT * FROM orgs WHERE dotNumber = ? AND kind IN ('carrier','broker') LIMIT 1`).get(out.dotNumber);
  if (org) { out.name = org.name; out.mcNumber = out.mcNumber || org.mcNumber || ''; out.address = org.address || ''; }
  const mine = listOrg && db.prepare(`SELECT 1 FROM broker_carriers bc JOIN orgs o ON o.id = bc.carrierId WHERE bc.brokerId = ? AND o.dotNumber = ? AND o.kind = ?`).get(listOrg, out.dotNumber, kind);
  const r = await eligibilityCached(kind, out.dotNumber);
  out.snapshot = r.snap; out.problems = r.problems; out.source = r.cached ? 'haulproof' : 'fmcsa'; out.checkedAt = r.snap && r.snap.at;
  if (r.rec && !r.rec._missing) {
    out.name = out.name || r.rec.legalName || r.rec.dbaName || '';
    out.address = out.address || [r.rec.phyStreet, r.rec.phyCity, r.rec.phyState, r.rec.phyZipcode].filter(Boolean).join(', ');
    out.allowedToOperate = r.rec.allowedToOperate || '';
  }
  if (r.snap && r.snap.checked && !r.snap.onFile && !org) return Object.assign(out, { status: 'notfound', message: 'No company on FMCSA with DOT ' + out.dotNumber + ' — check the number' });
  if (!out.mcNumber) out.mcNumber = (r.snap && r.snap.mcNumber) || (!r.cached ? await fetchMcByDot(out.dotNumber) : '');
  if (mine) return Object.assign(out, { status: 'exists' });
  if (!r.snap || !r.snap.checked) return Object.assign(out, { status: 'error', message: 'FMCSA didn’t answer — try again' });
  return Object.assign(out, { status: r.problems.length ? 'flagged' : 'ok' });
}
router.post('/import/check', requireAuth, async (req, res) => {
  const rows = Array.isArray((req.body || {}).rows) ? req.body.rows.slice(0, 25) : [];
  const brokerList = req.user.orgKind === 'broker';
  const listOrg = brokerList ? req.user.orgId : rosterOrg(req);
  if (!listOrg) return res.status(403).json({ error: 'No organization on this login' });
  const results = new Array(rows.length);
  for (let i = 0; i < rows.length; i += 4) await Promise.all(rows.slice(i, i + 4).map((r, k) => checkImportRow(r || {}, listOrg, brokerList).then(x => { results[i + k] = x; })));
  res.json({ results });
});

// The master admin's view of HaulProof's OK list: every saved carrier/broker with its latest FMCSA snapshot.
router.get('/ok-list', requireAuth, (req, res) => {
  if (req.user.role !== 'superadmin') return res.status(403).json({ error: 'HaulProof only' });
  const rows = db.prepare(`SELECT * FROM orgs WHERE kind IN ('carrier','broker') AND active = 1 ORDER BY name`).all();
  const users = db.prepare(`SELECT bc.carrierId, o.name FROM broker_carriers bc JOIN orgs o ON o.id = bc.brokerId`).all();
  const usedBy = {}; users.forEach(u => { (usedBy[u.carrierId] = usedBy[u.carrierId] || []).push(u.name); });
  const groups = new Map();
  rows.forEach(o => {
    const key = o.dotNumber ? 'd' + o.dotNumber : 'id' + o.id;
    const g = groups.get(key) || { ids: [], name: o.name, mcNumber: o.mcNumber || '', dotNumber: o.dotNumber || '', kinds: [], warnings: [], usedBy: [], snapshot: null };
    g.ids.push(o.id); g.kinds.push(o.kind); if (!g.mcNumber && o.mcNumber) g.mcNumber = o.mcNumber;
    if (o.authWarning) g.warnings.push(o.authWarning);
    (usedBy[o.id] || []).forEach(n => { if (g.usedBy.indexOf(n) < 0) g.usedBy.push(n); });
    try { const s = o.fmcsaSnapshot ? JSON.parse(o.fmcsaSnapshot) : null; if (s && (!g.snapshot || (s.at || 0) > (g.snapshot.at || 0))) g.snapshot = s; } catch (e) {}
    groups.set(key, g);
  });
  const companies = [...groups.values()].map(g => Object.assign(g, { id: g.ids[0],
    problems: g.snapshot ? { carrier: snapshotProblems('carrier', g.snapshot), broker: snapshotProblems('broker', g.snapshot) } : null,
    fresh: !!(g.snapshot && Date.now() - (g.snapshot.at || 0) < SNAP_FRESH) }));
  res.json({ companies });
});

// Called when the master grants an authority request: save the company to the asker's list, flagged.
function grantAuthorityRequest(r) {
  const kind = r.orgType === 'broker' ? 'broker' : 'carrier';
  const o = kind === 'broker'
    ? upsertBrokerOrg({ name: r.company, mcNumber: r.mcNumber, dotNumber: r.dotNumber, verified: true, address: r.address })
    : upsertCarrierOrg({ name: r.company, mcNumber: r.mcNumber, dotNumber: r.dotNumber, verified: true, address: r.address });
  db.prepare(`INSERT OR IGNORE INTO broker_carriers (brokerId, carrierId, createdAt) VALUES (?,?,?)`).run(r.requestOrgId, o.id, Date.now());
  setAuthWarning(o.id, String(r.note || '').split(' — ')[0] || 'FMCSA: approved by HaulProof without a clean snapshot');
  // Fill in the FMCSA snapshot in the background (the approval itself doesn't wait on FMCSA).
  fmcsaEligibility(kind, r.dotNumber).then(({ snap, problems }) => { if (snap.checked) setAuthWarning(o.id, warningFrom(problems) || null, snap); }).catch(() => {});
  return o;
}

// "Check FMCSA now" on a flagged carrier/broker — anyone who works with it, at most once an hour per company.
router.post('/:id/recheck-authority', requireAuth, async (req, res) => {
  const o = db.prepare(`SELECT * FROM orgs WHERE id = ? AND kind IN ('carrier','broker')`).get(req.params.id);
  if (!o) return res.status(404).json({ error: 'Company not found' });
  const linked = req.user.role === 'superadmin' || req.user.orgId === o.id
    || db.prepare(`SELECT 1 FROM broker_carriers WHERE brokerId = ? AND carrierId = ?`).get(req.user.orgId || '', o.id)
    || db.prepare(`SELECT 1 FROM loads WHERE (orgId = ? OR brokerId = ?) AND (carrierId = ? OR brokerId = ?) LIMIT 1`).get(req.user.orgId || '', req.user.orgId || '', o.id, o.id);
  if (!linked) return res.status(404).json({ error: 'Company not found' });
  if (o.authCheckedAt && Date.now() - o.authCheckedAt < 3600000) {
    const mins = Math.ceil((3600000 - (Date.now() - o.authCheckedAt)) / 60000);
    const ago = Math.max(1, Math.floor((Date.now() - o.authCheckedAt) / 60000));
    return res.status(429).json({ error: 'FMCSA was checked ' + ago + ' minute' + (ago === 1 ? '' : 's') + ' ago — what’s shown is current. You can check again in ' + mins + ' minute' + (mins === 1 ? '' : 's') + '.' });
  }
  const { snap, problems } = await fmcsaEligibility(o.kind, o.dotNumber);
  if (!snap.checked) return res.status(502).json({ error: 'FMCSA didn’t answer — try again later.' });
  // Only a flagged company's warning changes here; a clean one picks up a warning only if HaulProof re-approves it.
  const warning = o.authWarning ? warningFrom(problems) : null;
  setAuthWarning(o.id, warning, snap);
  res.json({ ok: true, authWarning: warning, problems, snapshot: snap });
});

// Pull a carrier object out of QCMobile's response (content is an object for id lookups, array for name).
function pickCarriers(json) {
  if (!json || !json.content) return [];
  const arr = Array.isArray(json.content) ? json.content : [json.content];
  return arr.map(x => x && x.carrier).filter(Boolean);
}
function normalize(c, mcHint) {
  return {
    name: c.legalName || c.dbaName || '',
    dba: c.dbaName || '',
    dotNumber: c.dotNumber != null ? String(c.dotNumber) : '',
    mcNumber: mcHint ? String(mcHint) : '',
    allowedToOperate: c.allowedToOperate || '',
    statusCode: c.statusCode || '',
    address: [c.phyStreet, c.phyCity, c.phyState, c.phyZipcode].filter(Boolean).join(', '),
    verified: true,
    _recordAuth: authorityFromRecords([c]),   // the company record's own authority fields, when FMCSA includes them
  };
}
// A carrier's MC (docket) number lives on a SEPARATE FMCSA sub-record, not on the
// snapshot returned by name/DOT lookups — so fetch it by DOT# and pull the MC docket.
async function fetchMcByDot(dot) {
  const d = String(dot || '').replace(/\D/g, '');
  if (!WEBKEY || !d) return '';
  const url = FMCSA_BASE + 'carriers/' + encodeURIComponent(d) + '/docket-numbers?webKey=' + encodeURIComponent(WEBKEY);
  try {
    const r = await fetch(url, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(6000) });
    if (!r.ok) return '';
    const json = await r.json();
    const arr = Array.isArray(json.content) ? json.content : (json.content ? [json.content] : []);
    // Prefer an actual "MC" prefix; otherwise take the first docket on file.
    const pick = arr.find(x => x && String(x.prefix || '').toUpperCase() === 'MC') || arr[0];
    if (!pick) return '';
    return pick.docketNumber != null ? String(pick.docketNumber).replace(/\D/g, '') : '';
  } catch (e) { return ''; }
}
// FMCSA operating authority lives on a SEPARATE sub-record. Returns { broker, carrier } booleans
// (carrier = active common OR contract authority), or null when FMCSA didn't answer / had no data —
// callers treat null as "unknown" and must NOT block on it.
async function fetchAuthority(dot) {
  const d = String(dot || '').replace(/\D/g, '');
  if (!WEBKEY || !d) return null;
  const url = FMCSA_BASE + 'carriers/' + encodeURIComponent(d) + '/authority?webKey=' + encodeURIComponent(WEBKEY);
  try {
    const r = await fetch(url, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(10000) });
    // FMCSA answers "no authority" with a 404 or an empty list — that's "none on file", not a failed check.
    if (r.status === 404) { console.log('[fmcsa] authority dot=' + d + ' 404 → none on file'); return { broker: false, carrier: false, state: { carrier: 'none', broker: 'none' } }; }
    if (!r.ok) { console.log('[fmcsa] authority dot=' + d + ' HTTP ' + r.status); return null; }
    const json = await r.json();
    const arr = Array.isArray(json.content) ? json.content : (json.content ? [json.content] : []);
    if (!arr.length) { console.log('[fmcsa] authority dot=' + d + ' empty → none on file'); return { broker: false, carrier: false, state: { carrier: 'none', broker: 'none' } }; }
    const read = authorityFromRecords(arr);
    if (!read) { console.log('[fmcsa] authority dot=' + d + ' no status fields in ' + JSON.stringify(arr).slice(0, 300)); return { broker: false, carrier: false, state: { carrier: 'none', broker: 'none' } }; }
    return read;
  } catch (e) { console.log('[fmcsa] authority dot=' + d + ' failed: ' + e.message); return null; }
}
// SAFER Company Snapshot: FMCSA's public page. Backup for when QCMobile's authority list comes back empty. Carriers
// registered through FMCSA's newer system (8-digit MC #s, e.g. MC-67543984) can be "AUTHORIZED FOR" on SAFER while
// QCMobile has nothing yet, which made them look like "no authority on file".
const SAFER_BASE = process.env.SAFER_BASE || 'https://safer.fmcsa.dot.gov/';
// Pull the authority line and MC/MX/FF numbers out of the snapshot page. Returns { state, mc } or null if not found.
function parseSaferAuthority(html) {
  const s = String(html || '');
  const cell = label => { const i = s.indexOf(label); if (i < 0) return null; const m = s.slice(i).match(/<TD[^>]*>([\s\S]*?)<\/TD>/i); return m ? m[1] : null; };
  const raw = cell('Operating Authority Status:'); if (raw == null) return null;
  const text = raw.replace(/<a[\s\S]*?<\/a>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/For Licensing and Insurance details/i, ' ').replace(/\s+/g, ' ').trim().toUpperCase();
  const mcCell = cell('MC/MX/FF Number(s):') || '';
  const mcm = mcCell.replace(/<[^>]+>/g, ' ').match(/MC-?\s*(\d+)/i);
  const authorized = /AUTHORIZED FOR/.test(text) && !/^NOT AUTHORIZED/.test(text);
  const what = authorized ? text.replace(/^.*?AUTHORIZED FOR:?/, '') : '';
  const pendingAll = /PENDING/.test(text) && !authorized;
  const carrier = authorized && /MOTOR CARRIER/.test(what);   // SAFER lists "Motor Carrier of Property / Passengers / Household Goods"
  const broker = authorized && /BROKER/.test(what);
  const st = (on) => on ? 'active' : pendingAll ? 'pending' : /OUT-OF-SERVICE|REVOKED|INACTIVE/.test(text) ? 'inactive' : 'none';
  return { state: { carrier: st(carrier), broker: st(broker) }, carrier, broker, mc: mcm ? mcm[1] : null, text };
}
async function fetchSaferAuthority(dot) {
  const d = String(dot || '').replace(/\D/g, ''); if (!d) return null;
  try {
    const r = await fetch(SAFER_BASE + 'query.asp?searchtype=ANY&query_type=queryCarrierSnapshot&query_param=USDOT&query_string=' + encodeURIComponent(d), { signal: AbortSignal.timeout(10000) });
    if (!r.ok) { console.log('[safer] dot=' + d + ' HTTP ' + r.status); return null; }
    const out = parseSaferAuthority(await r.text());
    console.log('[safer] dot=' + d + ' → ' + (out ? JSON.stringify(out.state) + (out.mc ? ' MC ' + out.mc : '') : 'no authority line'));
    return out;
  } catch (e) { console.log('[safer] dot=' + d + ' failed: ' + e.message); return null; }
}
// Read authority status fields from FMCSA records (the authority sub-record, or a company record that carries the
// same fields). Returns { broker, carrier, state } or null when no status fields are present.
function authorityFromRecords(arr) {
    let broker = false, common = false, contract = false, sawAny = false;
    // Inactive ("I") and pending flags too, so a lookup can say Active / Pending / Inactive / none for each type.
    const inactive = { carrier: false, broker: false }, pending = { carrier: false, broker: false };
    // The status fields can sit at the top of each record or nested — scan recursively. "A" = active, "I" = inactive.
    const scan = (o) => {
      if (!o || typeof o !== 'object') return;
      for (const k in o) {
        const v = o[k];
        if (v && typeof v === 'object') { scan(v); continue; }
        const key = k.toLowerCase(), val = String(v == null ? '' : v).toUpperCase(), act = val === 'A';
        const type = key.indexOf('broker') === 0 ? 'broker' : (key.indexOf('common') === 0 || key.indexOf('contract') === 0) ? 'carrier' : null;
        if (key === 'brokerauthoritystatus') { sawAny = true; if (act) broker = true; else if (val === 'I') inactive.broker = true; }
        else if (key === 'commonauthoritystatus') { sawAny = true; if (act) common = true; else if (val === 'I') inactive.carrier = true; }
        else if (key === 'contractauthoritystatus') { sawAny = true; if (act) contract = true; else if (val === 'I') inactive.carrier = true; }
        else if (type && key.indexOf('pending') >= 0 && (val === 'Y' || val === 'A')) { sawAny = true; pending[type] = true; }
        else if (type && key.indexOf('revocation') >= 0 && (val === 'Y' || val === 'A')) { sawAny = true; inactive[type] = true; }
      }
    };
    (arr || []).forEach(scan);
    if (!sawAny) return null;
    const carrier = common || contract;
    const stateOf = (activeNow, t) => activeNow ? 'active' : pending[t] ? 'pending' : inactive[t] ? 'inactive' : 'none';
    return { broker, carrier, state: { carrier: stateOf(carrier, 'carrier'), broker: stateOf(broker, 'broker') } };
}

// Call FMCSA QCMobile. Returns { configured, results, error }.
async function fmcsaLookup({ mc, dot, name }) {
  if (!WEBKEY) return { configured: false, results: [] };
  let url;
  if (dot) url = FMCSA_BASE + 'carriers/' + encodeURIComponent(String(dot).replace(/\D/g, ''));
  else if (mc) url = FMCSA_BASE + 'carriers/docket-number/' + encodeURIComponent(String(mc).replace(/\D/g, ''));
  else if (name) url = FMCSA_BASE + 'carriers/name/' + encodeURIComponent(name);
  else return { configured: true, results: [] };
  url += (url.includes('?') ? '&' : '?') + 'webKey=' + encodeURIComponent(WEBKEY);
  try {
    const r = await fetch(url, { headers: { 'Accept': 'application/json' } });
    const newMc = mc && !dot && String(mc).replace(/\D/g, '').length >= 8;
    if (r.status === 404 && newMc) return { configured: true, results: [], hint: 'FMCSA can’t look up the newer 8-digit MC numbers yet. Search by DOT # instead.' };
    if (!r.ok) return { configured: true, results: [], error: 'FMCSA returned ' + r.status };
    const json = await r.json();
    // Keep the list short so the follow-up MC# lookups stay quick.
    const raw = pickCarriers(json).slice(0, 15);
    // Diagnostic: which authority/status fields FMCSA's company record carries (field names and values only).
    try { raw.slice(0, 4).forEach(x => console.log('[fmcsa] record dot=' + x.dotNumber + ' ' + JSON.stringify(Object.fromEntries(Object.entries(x).filter(([k]) => /authority|broker|common|contract|status|insurance|bond|bipd|cargo|oos|safety|rating|allowed|powerunit|drivers|crash|mcs150/i.test(k)))))); } catch (e) {}
    const carriers = raw.map(c => normalize(c, mc));
    // Fill in the MC# from the docket sub-record wherever we don't already have one.
    // A few companies at a time (not all ~30 requests at once) so FMCSA doesn't throttle the lookup.
    const one = async (c, i) => {
      if (!c.mcNumber && c.dotNumber) { c.mcNumber = await fetchMcByDot(c.dotNumber); }
      if (c.dotNumber) {
        const a = await fetchAuthority(c.dotNumber);
        // null = FMCSA didn't answer; leave the flags undefined so the UI/rules treat it as "unknown".
        // The authority sub-record can come back empty while the company record itself shows the status — use whichever
        // says more (anything beyond "none on file").
        const rec = c._recordAuth, more = (x) => x && x.state && (x.state.carrier !== 'none' || x.state.broker !== 'none');
        let use = more(a) ? a : (more(rec) ? rec : (a || rec));
        if (rec && !more(a) && more(rec)) console.log('[fmcsa] dot=' + c.dotNumber + ' authority from the company record: ' + JSON.stringify(rec.state));
        // Nothing from QCMobile: ask SAFER (newer FMCSA registrations show there first). Only for a short result list,
        // e.g. a DOT # or MC # lookup, so a name search doesn't fire a page fetch per row.
        if (!more(use) && carriers.length <= 3) {
          const saf = await fetchSaferAuthority(c.dotNumber);
          if (saf) { use = { broker: saf.broker, carrier: saf.carrier, state: saf.state }; if (!c.mcNumber && saf.mc) c.mcNumber = saf.mc; }
        }
        if (use) { c.authBroker = use.broker; c.authCarrier = use.carrier; c.authState = use.state; }
      }
      delete c._recordAuth;
      // The FMCSA snapshot from the search record + authority, and what (if anything) blocks each type.
      c.snapshot = buildSnapshot(raw[i] || null, c.authState ? { state: c.authState } : null);
      c.problems = { carrier: snapshotProblems('carrier', c.snapshot), broker: snapshotProblems('broker', c.snapshot) };
      if (c.dotNumber) saveSnapshotForDot(c.dotNumber, c.snapshot);
    };
    for (let i = 0; i < carriers.length; i += 4) await Promise.all(carriers.slice(i, i + 4).map((c, k) => one(c, i + k)));
    // FMCSA's newer 8-digit MC numbers (e.g. MC-52752007) can't be looked up yet, on QCMobile or SAFER; the DOT # can.
    return { configured: true, results: carriers, hint: !carriers.length && newMc ? 'FMCSA can’t look up the newer 8-digit MC numbers yet. Search by DOT # instead.' : undefined };
  } catch (e) {
    return { configured: true, results: [], error: 'Could not reach FMCSA' };
  }
}

// Look up carriers to assign — searches FMCSA (live) plus already-saved carriers in your registry.
router.get('/lookup', requireAuth, async (req, res) => {
  const mc = (req.query.mc || '').trim(), dot = (req.query.dot || '').trim(), name = (req.query.name || '').trim();
  if (!mc && !dot && !name) return res.status(400).json({ error: 'Search by name, MC#, or DOT#' });
  const fm = await fmcsaLookup({ mc, dot, name });
  res.json({ configured: fm.configured, fmcsa: fm.results, error: fm.error || null, hint: fm.hint || null });
});

// Customers this carrier has hauled for (used for the "offer a document to a customer" picker).
router.get('/my-customers', requireAuth, (req, res) => {
  const carrierOrg = req.user.role === 'superadmin' ? (req.query.carrierId || '').trim() : (req.user.orgId || null);
  if (!carrierOrg) return res.json({ customers: [] });
  const rows = db.prepare(`SELECT DISTINCT orgs.id, orgs.name FROM loads JOIN orgs ON orgs.id = loads.orgId
    WHERE loads.carrierId = ? AND (orgs.kind IS NULL OR orgs.kind != 'carrier') ORDER BY orgs.name`).all(carrierOrg);
  res.json({ customers: rows });
});

// List saved carrier orgs (optionally filtered by q). Active only unless ?includeInactive=1.
router.get('/', requireAuth, (req, res) => {
  const q = (req.query.q || '').trim();
  const act = req.query.includeInactive === '1' ? '' : 'AND active = 1';
  let rows;
  if (q) rows = db.prepare(`SELECT * FROM orgs WHERE kind='carrier' ${act} AND (name LIKE ? OR mcNumber LIKE ? OR dotNumber LIKE ?) ORDER BY active DESC, name`).all('%' + q + '%', '%' + q + '%', '%' + q + '%');
  else rows = db.prepare(`SELECT * FROM orgs WHERE kind='carrier' ${act} ORDER BY active DESC, name`).all();
  res.json({ carriers: rows.map(carrierOut) });
});

// Edit a carrier's company info (fix mistakes). Admin/super.
router.put('/:id', requireAuth, requireAdmin, (req, res) => {
  const o = db.prepare(`SELECT * FROM orgs WHERE id = ? AND kind='carrier'`).get(req.params.id);
  if (!o) return res.status(404).json({ error: 'Carrier not found' });
  // Carriers are shared across HaulProof: only the master admin, or the carrier's own admins, may edit one.
  if (req.user.role !== 'superadmin' && req.user.orgId !== o.id) return res.status(403).json({ error: 'Only this carrier or HaulProof can change its company info' });
  const b = req.body || {};
  const name = (b.name !== undefined ? String(b.name) : o.name).trim();
  if (!name) return res.status(400).json({ error: 'Carrier name is required' });
  const mcNumber = (b.mcNumber !== undefined ? String(b.mcNumber) : (o.mcNumber || '')).trim();
  const dotNumber = (b.dotNumber !== undefined ? String(b.dotNumber) : (o.dotNumber || '')).trim();
  // Don't let two carriers collide on the same DOT# / MC#.
  if (dotNumber) { const dup = db.prepare(`SELECT id FROM orgs WHERE kind='carrier' AND dotNumber = ? AND id != ?`).get(dotNumber, o.id); if (dup) return res.status(409).json({ error: 'Another carrier already uses that DOT #' }); }
  if (mcNumber) { const dup = db.prepare(`SELECT id FROM orgs WHERE kind='carrier' AND mcNumber = ? AND id != ?`).get(mcNumber, o.id); if (dup) return res.status(409).json({ error: 'Another carrier already uses that MC #' }); }
  db.prepare(`UPDATE orgs SET name = ?, mcNumber = ?, dotNumber = ?, contactPhone = ?, address = ? WHERE id = ?`)
    .run(name, mcNumber || null, dotNumber || null, (b.contactPhone !== undefined ? String(b.contactPhone).trim() : o.contactPhone) || null, (b.address !== undefined ? String(b.address).trim() : o.address) || null, o.id);
  res.json({ carrier: carrierOut(db.prepare(`SELECT * FROM orgs WHERE id = ?`).get(o.id)) });
});

// Activate / deactivate a carrier (admin/super).
router.post('/:id/active', requireAuth, requireAdmin, (req, res) => {
  const o = db.prepare(`SELECT * FROM orgs WHERE id = ? AND kind='carrier'`).get(req.params.id);
  if (!o) return res.status(404).json({ error: 'Carrier not found' });
  // Turning a carrier off locks out its logins and drivers, so only the master admin may do it.
  if (req.user.role !== 'superadmin') return res.status(403).json({ error: 'Only HaulProof can turn a carrier on or off' });
  db.prepare(`UPDATE orgs SET active = ? WHERE id = ?`).run(req.body && req.body.active ? 1 : 0, o.id);
  res.json({ carrier: carrierOut(db.prepare(`SELECT * FROM orgs WHERE id = ?`).get(o.id)) });
});
function carrierOut(o) {
  return { id: o.id, name: o.name, mcNumber: o.mcNumber, dotNumber: o.dotNumber, fmcsaVerified: !!o.fmcsaVerified,
    allowedToOperate: o.allowedToOperate, address: o.address, contactPhone: o.contactPhone, active: !!o.active, authWarning: o.authWarning || null,
    fmcsaSnapshot: (() => { try { return o.fmcsaSnapshot ? JSON.parse(o.fmcsaSnapshot) : null; } catch (e) { return null; } })() };
}

// Save a carrier into the registry (from an FMCSA result, or an admin override for one FMCSA didn't return).
// A NON-verified (override) carrier requires an admin/super — a plain dispatcher cannot invent carriers.
router.post('/', requireAuth, async (req, res) => {
  const b = req.body || {};
  const name = (b.name || '').trim();
  const mcNumber = (b.mcNumber || '').trim();
  const dotNumber = (b.dotNumber || '').trim();
  const verified = b.fmcsaVerified ? 1 : 0;
  if (!name) return res.status(400).json({ error: 'Carrier name is required' });
  if (!verified && !(req.user.role === 'admin' || req.user.role === 'superadmin')) {
    return res.status(403).json({ error: 'Only an admin can add a carrier that FMCSA did not verify' });
  }
  // Legal rule: a carrier without active FMCSA carrier authority is only added with HaulProof's approval (HaulProof's
  // own logins pass, flagged with a warning; everyone else gets the "send to HaulProof for approval" answer).
  const gate = await authorityGate(req, 'carrier', dotNumber, name, !!b.override || isHaulProof(req));
  if (!gate.ok) return res.status(gate.status).json(gate.body);
  // De-dupe on DOT# (preferred) or MC#.
  let existing = null;
  if (dotNumber) existing = db.prepare(`SELECT * FROM orgs WHERE kind='carrier' AND dotNumber = ?`).get(dotNumber);
  if (!existing && mcNumber) existing = db.prepare(`SELECT * FROM orgs WHERE kind='carrier' AND mcNumber = ?`).get(mcNumber);
  if (existing) {
    // Refresh verification snapshot if this call carries a verified result.
    if (verified && (req.user.role === 'superadmin' || req.user.orgId === existing.id)) db.prepare(`UPDATE orgs SET fmcsaVerified=1, allowedToOperate=?, name=?, address=? WHERE id=?`)
      .run(b.allowedToOperate || existing.allowedToOperate, name, (b.address || existing.address) || null, existing.id);
    setAuthWarning(existing.id, gate.warning, gate.snapshot);
    return res.json({ carrier: carrierOut(db.prepare(`SELECT * FROM orgs WHERE id=?`).get(existing.id)) });
  }
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO orgs (id, name, kind, deviceKey, mcNumber, dotNumber, fmcsaVerified, allowedToOperate, contactPhone, address, active, createdAt)
              VALUES (?,?, 'carrier', ?,?,?,?,?,?,?,1,?)`)
    .run(id, name, newDeviceKey(), mcNumber || null, dotNumber || null, verified, b.allowedToOperate || null, (b.contactPhone || '').trim() || null, (b.address || '').trim() || null, Date.now());
  setAuthWarning(id, gate.warning, gate.snapshot);
  // Optionally create the carrier's first admin login (master/customer admin only).
  const adminEmail = (b.adminEmail || '').toLowerCase().trim();
  let adminLink = null;   // their first admin gets an email with a link to choose their own password
  if (adminEmail) {
    if (!(req.user.role === 'admin' || req.user.role === 'superadmin')) return res.status(403).json({ error: 'Only an admin can create a carrier login' });
    if (!EMAIL_RE.test(adminEmail)) return res.status(400).json({ error: 'A valid carrier admin email is required' });
    if (db.prepare(`SELECT id FROM users WHERE email = ?`).get(adminEmail)) return res.status(409).json({ error: 'That admin email already has a login' });
    adminLink = inviteLogin(req, { email: adminEmail, name: (b.adminName || '').trim(), role: 'admin', orgId: id, company: name }).link;
  }
  res.status(201).json({ carrier: carrierOut(db.prepare(`SELECT * FROM orgs WHERE id=?`).get(id)), adminEmail: adminLink ? adminEmail : null, adminLink });
});

// ---- Per-org CARRIER ROSTER: "the carriers you work with." Lets a customer (or any org) save carriers found on
// FMCSA and reuse them on loads instead of re-looking them up each time. Stored in broker_carriers keyed by the
// caller's own org id (that table is just a generic org→carrier link; a customer's roster never mixes with a
// broker's because org ids are unique). ----
function rosterOrg(req) {
  if (req.user.role === 'superadmin') return ((req.query.orgId || (req.body && req.body.orgId) || '').trim() || null);
  return req.user.orgId || null;
}
// ---- "Always this driver" for one-driver carriers (carrier_regular_drivers): when this company puts the carrier on a
// load with no driver, HaulProof puts this driver on it (loads.js applyRegularDriver). ----
function regularDriversOut(org) {
  return db.prepare(`SELECT r.carrierId, c.name AS carrierName, r.driverId, d.name AS driverName, d.phone AS driverPhone, r.setBy, r.updatedAt
    FROM carrier_regular_drivers r JOIN orgs c ON c.id = r.carrierId LEFT JOIN drivers d ON d.id = r.driverId
    WHERE r.ownerOrgId = ? ORDER BY c.name`).all(org);
}
router.get('/regular-drivers', requireAuth, (req, res) => {
  const org = rosterOrg(req);
  res.json({ rules: org ? regularDriversOut(org) : [] });
});
// Body { driverId } sets it; { driverId: null } (or '') clears it.
router.put('/regular-drivers/:carrierId', requireAuth, (req, res) => {
  const org = rosterOrg(req);
  if (!org) return res.status(403).json({ error: 'No organization on this login' });
  if (req.user.orgKind === 'carrier' || req.user.orgId === req.params.carrierId) return res.status(403).json({ error: 'This setting is for the companies that give loads to a carrier' });
  const carrier = db.prepare(`SELECT id, name FROM orgs WHERE id = ? AND kind = 'carrier'`).get(req.params.carrierId);
  if (!carrier) return res.status(404).json({ error: 'Carrier not found' });
  const driverId = String((req.body && req.body.driverId) || '').trim();
  if (!driverId) {
    db.prepare(`DELETE FROM carrier_regular_drivers WHERE ownerOrgId = ? AND carrierId = ?`).run(org, carrier.id);
    return res.json({ rules: regularDriversOut(org) });
  }
  const drv = db.prepare(`SELECT id FROM drivers WHERE id = ? AND orgId = ? AND active = 1`).get(driverId, carrier.id);
  if (!drv) return res.status(400).json({ error: 'That driver is not an active driver of ' + carrier.name });
  db.prepare(`INSERT INTO carrier_regular_drivers (ownerOrgId, carrierId, driverId, setBy, updatedAt) VALUES (?,?,?,?,?)
    ON CONFLICT(ownerOrgId, carrierId) DO UPDATE SET driverId = excluded.driverId, setBy = excluded.setBy, updatedAt = excluded.updatedAt`)
    .run(org, carrier.id, drv.id, req.user.email || req.user.name || null, Date.now());
  res.json({ rules: regularDriversOut(org) });
});

router.get('/roster', requireAuth, (req, res) => {
  const org = rosterOrg(req);
  if (!org) return res.json({ carriers: [] });
  const rows = db.prepare(`SELECT orgs.* FROM broker_carriers bc JOIN orgs ON orgs.id = bc.carrierId
    WHERE bc.brokerId = ? AND orgs.active = 1 ORDER BY orgs.name`).all(org);
  res.json({ carriers: rows.map(o => Object.assign(carrierOut(o), { kind: o.kind === 'broker' ? 'broker' : 'carrier' })) });
});
router.post('/roster', requireAuth, async (req, res) => {
  const org = rosterOrg(req);
  if (!org) return res.status(403).json({ error: 'No organization on this login' });
  const b = req.body || {};
  const name = (b.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Carrier name is required' });
  if (!b.fmcsaVerified && !(req.user.role === 'admin' || req.user.role === 'superadmin')) {
    return res.status(403).json({ error: 'Only an admin can add a carrier FMCSA did not verify' });
  }
  // A customer can also save the brokers it hands loads to (kind: 'broker'); a broker's own roster is carriers only.
  const asBroker = b.kind === 'broker';
  if (asBroker && req.user.orgKind === 'broker') return res.status(400).json({ error: 'Your approved list is for carriers' });
  const gate = await authorityGate(req, asBroker ? 'broker' : 'carrier', b.dotNumber, name, !!b.override);
  if (!gate.ok) return res.status(gate.status).json(gate.body);
  const carrier = asBroker
    ? upsertBrokerOrg({ name, mcNumber: b.mcNumber, dotNumber: b.dotNumber, verified: !!b.fmcsaVerified, allowedToOperate: b.allowedToOperate, address: b.address })
    : upsertCarrierOrg({ name, mcNumber: b.mcNumber, dotNumber: b.dotNumber, verified: !!b.fmcsaVerified, allowedToOperate: b.allowedToOperate, address: b.address });
  db.prepare(`INSERT OR IGNORE INTO broker_carriers (brokerId, carrierId, createdAt) VALUES (?,?,?)`).run(org, carrier.id, Date.now());
  setAuthWarning(carrier.id, gate.warning, gate.snapshot);
  const saved = db.prepare(`SELECT * FROM orgs WHERE id = ?`).get(carrier.id);
  res.status(201).json({ carrier: Object.assign(carrierOut(saved), { kind: asBroker ? 'broker' : 'carrier' }) });
});
router.delete('/roster/:carrierId', requireAuth, (req, res) => {
  const org = rosterOrg(req);
  if (!org) return res.status(403).json({ error: 'No organization on this login' });
  db.prepare(`DELETE FROM broker_carriers WHERE brokerId = ? AND carrierId = ?`).run(org, req.params.carrierId);
  res.json({ ok: true });
});

module.exports = { router, parseSaferAuthority, fmcsaLookup, upsertCarrierOrg, carrierOut, authorityGate, assignGate, setAuthWarning, startAuthorityRecheck, recheckAuthority, emailCarrierAlerts, grantAuthorityRequest, isHaulProof };
