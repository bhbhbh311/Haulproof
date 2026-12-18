// POD documents: dispatcher upload + signature setup, driver lookup/ingest, portal search.
// Every operation is scoped to ONE customer (org). Drivers are scoped by the customer's device key.
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { db, DATA_DIR } = require('./db');
const { requireAuth, requireApiKey, hasValidApiKey, resolveKey, driverUnlockValue, requireCap } = require('./auth');
const { emailPodCopy } = require('./mailer');
const emailRetry = require('./emailretry');
const { logEvent } = require('./events');
const stoptimes = require('./stoptimes');
const { stashDoc, stashLoad } = require('./trash');
const notify = require('./notify');
const { filterOptedOut } = require('./optout');
const { descendantOrgIds } = require('./hierarchy');
const { customerDocEmails, customerRepEmails } = require('./customers');

const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');

const router = express.Router();
const raw = express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: '30mb' });

// Build the signed document WITH its proof photos appended as pages: the load's pickup photos (load-wide) and this
// stop's delivery photos, each on its own captioned page after the signed pages. Used when a FINAL (signed/emailed)
// document is viewed, downloaded, or emailed, so the photos travel with the BOL and reach the customer. Returns null
// when there's nothing to add (no photos, not a final doc, missing file) — callers then serve the raw signed PDF.
async function combinedPodBytes(pod) {
  try {
    if (!pod || (pod.status !== 'signed' && pod.status !== 'emailed')) return null;
    if (!pod.loadId || !pod.filepath || !fs.existsSync(pod.filepath)) return null;
    const load = db.prepare(`SELECT pickedUpPhotos, deliveredPhotos FROM loads WHERE id = ?`).get(pod.loadId);
    if (!load) return null;
    let pickup = [], delivery = [];
    try { pickup = load.pickedUpPhotos ? (JSON.parse(load.pickedUpPhotos) || []) : []; } catch (e) {}
    try { delivery = load.deliveredPhotos ? (JSON.parse(load.deliveredPhotos) || []) : []; } catch (e) {}
    const stop = (pod.stopNumber != null && pod.stopNumber !== '') ? Number(pod.stopNumber) : null;
    // Delivery photos belong to a specific stop; include only this pod's stop (or ones with no stop tag). Pickup is
    // load-wide, so every signed stop on the load carries the pickup proof.
    const items = [];
    pickup.forEach(p => { if (p && p.id) items.push({ id: p.id, dir: 'pickup-photos', label: p.kind === 'bol' ? 'Signed BOL at pickup' : 'Pickup photo' }); });
    delivery.forEach(p => {
      if (!p || !p.id) return;
      const ps = (p.stopNumber != null && p.stopNumber !== '') ? Number(p.stopNumber) : null;
      if (stop == null || ps == null || ps === stop) items.push({ id: p.id, dir: 'delivery-photos', label: 'Delivery photo' + (ps ? ' — Stop ' + ps : '') });
    });
    if (!items.length) return null;
    const baseBytes = fs.readFileSync(pod.filepath);
    const doc = await PDFDocument.load(baseBytes, { ignoreEncryption: true });
    const font = await doc.embedFont(StandardFonts.HelveticaBold);
    const PW = 612, PH = 792, M = 36;
    let added = 0;
    for (const it of items) {
      let imgBytes;
      try { imgBytes = fs.readFileSync(path.join(DATA_DIR, it.dir, it.id + '.jpg')); } catch (e) { continue; }
      let img;
      try { img = await doc.embedJpg(imgBytes); } catch (e) { continue; }
      const page = doc.addPage([PW, PH]);
      page.drawText(it.label, { x: M, y: PH - M, size: 14, font, color: rgb(0.07, 0.22, 0.43) });
      page.drawText(require('./loadfields').term(pod.orgId, 'poNumber', true) + ' ' + (pod.poNumber || '') + (pod.consignee ? '  ·  ' + String(pod.consignee).slice(0, 48) : ''), { x: M, y: PH - M - 18, size: 10, font, color: rgb(0.3, 0.35, 0.4) });
      const availW = PW - 2 * M, availH = PH - 2 * M - 44;
      let w = img.width, h = img.height; const sc = Math.min(availW / w, availH / h, 1); w *= sc; h *= sc;
      page.drawImage(img, { x: (PW - w) / 2, y: M + (availH - h) / 2, width: w, height: h });
      added++;
    }
    if (!added) return null;
    return await doc.save();
  } catch (e) { console.error('combinedPodBytes', e && e.message); return null; }
}

// A PDF that came in without the driver app's scanner (office upload, a carrier's dispatcher, the FMS): any page that's
// just a phone photo of the paper is cropped to the page, squared up and sharpened (scanclean.js). Returns the bytes to
// file and, when something was cleaned, the original bytes to keep beside it so staff can switch back. Never throws.
async function cleanIncoming(buf) {
  try {
    if (process.env.HP_PHOTO_CLEANUP === 'off') return { buf, cleaned: 0 };
    const r = await require('./scanclean').cleanPdfInWorker(buf);
    return r.cleaned ? { buf: r.bytes, cleaned: r.cleaned, original: buf } : { buf, cleaned: 0 };
  } catch (e) { console.error('photo cleanup', e.message); return { buf, cleaned: 0 }; }
}
// Keep the original beside the cleaned file (<id>.orig.pdf) and note it on the document
function keepPhotoOriginal(podId, filepath, c) {
  if (!c || !c.cleaned || !c.original) return '';
  const orig = filepath.replace(/\.pdf$/i, '') + '.orig.pdf';
  try { fs.writeFileSync(orig, c.original); db.prepare(`UPDATE pods SET photoOrigFile = ?, photoCleaned = ? WHERE id = ?`).run(orig, c.cleaned, podId); }
  catch (e) { console.error('keep photo original', e.message); return ''; }
  return ' · photo cleaned up (cropped to the page and sharpened; the original is kept)';
}

function uriDec(v) { if (v == null) return v; try { return decodeURIComponent(v); } catch { return v; } }
function decoder(h) { return h['x-enc'] === 'uri' || h['x-pod-enc'] === 'uri' ? uriDec : (v) => v; }
function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }

// Accept either a logged-in session OR a device key (shared org key or a driver's personal token).
// A logged-in PORTAL session takes precedence over a device key: otherwise a leftover hp_driver_key cookie — e.g.
// from testing the driver app in the same browser — would authenticate a dispatcher as that one driver and hide
// every other company's documents (a 404 on /file for anything outside the driver's org). Real drivers never have a
// portal session, so they still authenticate with their key.
function requireAuthOrKey(req, res, next) {
  const h = req.headers.authorization || '';
  const hasSession = h.startsWith('Bearer ') || !!(req.cookies && req.cookies.hp_session);
  if (hasSession) return requireAuth(req, res, next);
  const r = resolveKey(req);
  if (r) { req.org = r.org; req.driver = r.driver; req.viaKey = true; return enforceDriverPin(req, res, next); }
  return requireAuth(req, res, next);
}
// If this request came in on a PIN-protected driver token, it must carry the matching unlock value.
// (req.driver is only ever set when authenticated via a device key, so no viaKey guard is needed —
// and requiring one wrongly skipped enforcement on the ingest route, which sets req.driver but not viaKey.)
function enforceDriverPin(req, res, next) {
  // Driver PINs are off unless DRIVER_PINS=on (see drivers.js).
  if (req.driver && req.driver.pinHash && String(process.env.DRIVER_PINS || '').toLowerCase() === 'on') {
    const supplied = (req.headers['x-driver-unlock'] || '').trim();
    if (!supplied || supplied !== driverUnlockValue(req.driver)) {
      return res.status(401).json({ error: 'Enter your driver PIN to continue', pin: true });
    }
  }
  next();
}
// The customer this request acts within.
function reqOrgId(req) { return req.viaKey ? req.org.id : (req.user ? req.user.orgId || null : null); }
function isSuperReq(req) { return !req.viaKey && req.user && req.user.role === 'superadmin'; }
// Is this a carrier's device key/driver token? (carrier drivers sign documents that belong to a customer)
function isCarrierKey(req) { return req.viaKey && req.org && req.org.kind === 'carrier'; }
// The carrier org this request belongs to, whether via device key or a logged-in carrier session.
function carrierOrgId(req) {
  if (isCarrierKey(req)) return req.org.id;
  if (!req.viaKey && req.user && req.user.orgKind === 'carrier') return req.user.orgId || null;
  return null;
}
// The broker org this request belongs to (a broker handles loads a customer handed them).
function brokerOrgId(req) {
  if (req.viaKey && req.org && req.org.kind === 'broker') return req.org.id;
  if (!req.viaKey && req.user && req.user.orgKind === 'broker') return req.user.orgId || null;
  return null;
}
// Can this request touch this document?
function canAccess(req, doc) {
  if (!doc) return false;
  if (isSuperReq(req)) return true;
  const cOrg = carrierOrgId(req);
  if (cOrg) {
    if ((doc.orgId || null) === cOrg) return true;               // the carrier's own document
    if (!doc.loadId) return false;
    const l = db.prepare(`SELECT carrierId FROM loads WHERE id = ?`).get(doc.loadId);
    return !!l && l.carrierId === cOrg;                          // signed on a load assigned to the carrier
  }
  const bOrg = brokerOrgId(req);
  if (bOrg) {
    if ((doc.orgId || null) === bOrg) return true;              // the broker's own document
    if (!doc.loadId) return false;
    const lb = db.prepare(`SELECT brokerId FROM loads WHERE id = ?`).get(doc.loadId);
    return !!lb && lb.brokerId === bOrg;                        // a document on a load handed to this broker
  }
  const my = reqOrgId(req);
  if ((doc.orgId || null) === my) return true;                  // the customer's own document
  if (doc.offeredToOrgId === my && doc.claimStatus === 'offered') return true; // offered to this customer (preview before accepting)
  // A receiver (or its parent company) may view a document that was delivered to it.
  if (doc.receiverId && my && descendantOrgIds(my).includes(doc.receiverId)) return true;
  // A company the load's owner shared its signed BOLs with (docshares.js rules)
  if (my && require('./docshares').viewerCanSee(my, doc)) return true;
  return false;
}

function findOrCreateLoad({ orgId, loadNumber, poNumber, consignee, createdBy }) {
  let row = null;
  if (poNumber) row = db.prepare(`SELECT * FROM loads WHERE orgId IS ? AND poNumber = ?`).get(orgId || null, poNumber);
  if (!row && loadNumber) row = db.prepare(`SELECT * FROM loads WHERE orgId IS ? AND loadNumber = ?`).get(orgId || null, loadNumber);
  if (row) return row;
  const id = crypto.randomUUID();
  // If the owning org is itself a carrier, it IS the assigned carrier for its own loads (changeable later).
  let carrierId = null, carrierName = null;
  if (orgId) { const o = db.prepare(`SELECT name, kind FROM orgs WHERE id = ?`).get(orgId); if (o && o.kind === 'carrier') { carrierId = orgId; carrierName = o.name; } }
  // The company's "how drivers deliver" default applies to loads a driver's upload starts too
  let podMode = null; try { podMode = require('./loads').defaultPodMode(orgId, null); } catch (e) {}
  db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, consignee, carrierId, carrierName, podMode, paperStops, podModeAuto, status, createdBy, createdAt)
     VALUES (?,?,?,?,?,?,?,?,?,?, 'open', ?, ?)`).run(id, orgId || null, loadNumber || null, poNumber || null, consignee || null, carrierId, carrierName, podMode, podMode === 'paper' ? 1 : null, podMode ? 1 : 0, createdBy || 'dispatch', Date.now());
  return db.prepare(`SELECT * FROM loads WHERE id = ?`).get(id);
}

// Keep document PO #s distinct within an org: if a document with this exact PO already exists,
// append -2, -3, … so a newly filed document never collides with a prior one (in the same customer/
// carrier/broker realm). Keys on existing documents, so the first doc for a pre-created load keeps its PO.
function uniquePoForOrg(orgId, po) {
  po = (po || '').trim();
  if (!po) return po;
  const taken = (cand) => !!db.prepare(`SELECT 1 FROM pods WHERE orgId IS ? AND TRIM(poNumber) = ? COLLATE NOCASE LIMIT 1`).get(orgId || null, cand);
  if (!taken(po)) return po;
  let n = 2, cand;
  do { cand = po + '-' + n; n++; } while (taken(cand) && n < 100000);
  return cand;
}

// For a driver's "upload for dispatch": keep each hand-off as its OWN load. If a load with this PO already
// exists for the org, find the next free "PO.1", "PO.2", … so we create a NEW load instead of merging the
// new document onto the old (possibly already-completed) load.
function uniqueLoadPo(orgId, po) {
  po = (po || '').trim();
  if (!po) return po;
  const exists = (cand) => !!db.prepare(`SELECT 1 FROM loads WHERE orgId IS ? AND TRIM(poNumber) = ? COLLATE NOCASE LIMIT 1`).get(orgId || null, cand);
  if (!exists(po)) return po;
  let n = 1, cand;
  do { cand = po + '.' + n; n++; } while (exists(cand) && n < 100000);
  return cand;
}

// A signing location is stored as a plain "lat,lng" string. Turn it into a Google Maps link.
function gpsUrl(s) {
  if (!s) return null;
  const m = String(s).match(/-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?/);
  return m ? 'https://www.google.com/maps?q=' + encodeURIComponent(m[0].replace(/\s+/g, '')) : null;
}
// " near 37.55553, -90.16512" for the history line (same wording as pickup / en route, so the portal links it to a map).
function signedNear(s) {
  const j = s ? safeJson(s) : null;
  if (j && typeof j.lat === 'number' && typeof j.lng === 'number') return ' near ' + j.lat.toFixed(5) + ', ' + j.lng.toFixed(5);
  const m = s ? String(s).match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/) : null;
  return m ? ' near ' + Number(m[1]).toFixed(5) + ', ' + Number(m[2]).toFixed(5) : '';
}
function rowOut(r) {
  const gpsStr = (r.gps && typeof r.gps === 'string' && r.gps.indexOf(',') > -1) ? r.gps : (r.gps ? (safeJson(r.gps) || null) : null);
  const gpsText = (gpsStr && typeof gpsStr === 'object' && gpsStr.lat != null) ? (gpsStr.lat + ',' + gpsStr.lng) : (typeof gpsStr === 'string' ? gpsStr : null);
  return { ...r, gps: gpsText, mapUrl: gpsUrl(gpsText), recipients: r.recipients ? safeJson(r.recipients) : [], fields: r.fields ? (safeJson(r.fields) || []) : [], fileUrl: `/api/pods/${r.id}/file` };
}

// A carrier's or broker's own number for a load matches the customer's load when it's the same number with or without
// the "-0" suffix (Callahan's 125476-0 is the carrier's 125476).
const baseNum = s => String(s || '').trim().toUpperCase().replace(/-0+$/, '');
// The load a customer gave this carrier/broker that the typed PO # / load # names — so their dispatcher's paperwork
// lands on the customer's load instead of a second, empty load in their own account (J5's 125476, 12/1). One match only.
function sharedLoadFor(orgId, poNumber, loadNumber) {
  const want = [...new Set([poNumber, loadNumber].map(baseNum).filter(Boolean))];
  if (!orgId || !want.length) return null;
  const forms = want.flatMap(n => [n, n + '-0']), ph = forms.map(() => '?').join(',');
  const rows = db.prepare(`SELECT * FROM loads WHERE (carrierId = ? OR brokerId = ?) AND orgId IS NOT ?
      AND (UPPER(TRIM(poNumber)) IN (${ph}) OR UPPER(TRIM(loadNumber)) IN (${ph})) ORDER BY createdAt DESC`)
    .all(orgId, orgId, orgId, ...forms, ...forms);
  return rows.length === 1 ? rows[0] : null;
}

// ---- UPLOAD (dispatcher files a document). Session auth; scoped to caller's customer. ----
// X-Signed: 1 = this is the BOL the receiver already signed (the delivery is done): it's filed as the stop's signed
// paper BOL, the stop shows completed and the signed copy is emailed, with no signature setup.
router.post('/upload', requireAuth, raw, async (req, res) => {
  try {
    const dec = decoder(req.headers), h = req.headers;
    // Super-admin files on behalf of a customer/carrier via X-Org; everyone else files under their own org.
    let orgId = req.user.orgId || null;
    if (req.user.role === 'superadmin') orgId = (dec(h['x-org']) || '').trim() || null;
    if (!orgId) return res.status(400).json({ error: 'Choose a customer to file this document under' });
    let poNumber = (dec(h['x-po']) || '').trim();
    const loadNumber = (dec(h['x-load']) || '').trim();
    const consignee = (dec(h['x-consignee']) || '').trim();
    const docType = (dec(h['x-doctype']) || 'BOL').trim();
    const filename = (dec(h['x-filename']) || 'document.pdf').trim();
    // Optional: tag this document with the receiver/consignee it's being delivered to, so that
    // receiver can later look it up regardless of which customer owns the load.
    const receiverId = (dec(h['x-receiver']) || '').trim() || null;
    let receiverName = null;
    if (receiverId) { const ro = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(receiverId); receiverName = ro ? ro.name : null; }
    // Optional stop number for multi-stop loads (1st stop, 2nd stop, …). When present, this document is
    // filed as another stop on the SAME PO/Load — so we do NOT auto-suffix the PO in that case.
    const stopRaw = parseInt((dec(h['x-stop']) || '').trim(), 10);
    const stopProvided = Number.isFinite(stopRaw) && stopRaw > 0;
    // Every document belongs to at least Stop 1 — default to it when no stop was entered.
    const stopNumber = stopProvided ? stopRaw : 1;
    // Team login who reps this stop — emailed when the stop completes. Must belong to the filing org.
    let salesRepUserId = (dec(h['x-salesrep']) || '').trim() || null;
    if (salesRepUserId && !db.prepare(`SELECT 1 FROM users WHERE id = ? AND orgId IS ?`).get(salesRepUserId, orgId)) salesRepUserId = null;
    // When a dispatcher SPLITS a driver-uploaded doc into per-stop documents, each new stop should stay
    // "awaiting_build" so dispatch can set it up and release it to the driver. X-Build carries that intent.
    const buildFlag = /^(dispatch|awaiting|awaiting_build|1|true)$/i.test((dec(h['x-build']) || '').trim());
    const status = buildFlag ? 'awaiting_build' : 'received';
    if (!poNumber) return res.status(422).json({ error: 'Customer PO # is required for every document' });
    if (!req.body || !req.body.length) return res.status(400).json({ error: 'Empty file' });
    if (req.body.slice(0, 5).toString('latin1') !== '%PDF-') return res.status(415).json({ error: 'That file is not a PDF' });
    const signedIn = /^(1|true|yes)$/i.test(String(h['x-signed'] || '').trim());
    const who = req.user.email || req.user.name || 'dispatch';
    // A carrier's/broker's dispatcher filing paperwork for a load the customer gave them: it goes on that load.
    const myKind = (db.prepare(`SELECT kind FROM orgs WHERE id = ?`).get(orgId) || {}).kind;
    const shared = (myKind === 'carrier' || myKind === 'broker') ? sharedLoadFor(orgId, poNumber, loadNumber) : null;
    // phone photos of paper: cropped, squared up and sharpened before filing (the original is kept)
    const cln = await cleanIncoming(req.body); req.body = cln.buf;
    if (shared) {
      if (signedIn) {
        const out = await fileSignedBol({ load: shared, buf: req.body, stop: stopNumber, filename, actor: who, email: true, cleaned: cln,
          note: 'sent by ' + (db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(orgId) || {}).name });
        return res.json({ ok: true, id: out.podId, poNumber: shared.poNumber, stopNumber: out.stop, loadId: shared.id, filedOnShared: true, signed: true, emailed: out.emailed });
      }
      const sid = crypto.randomUUID(), sfp = path.join(DATA_DIR, 'pods', sid + '.pdf');
      fs.writeFileSync(sfp, req.body);
      db.prepare(`INSERT INTO pods (id, orgId, loadId, loadNumber, poNumber, consignee, receiverId, receiverName, stopNumber, docType, filename, filepath, sizeBytes, fields, recipients, signedAt, status, uploadedAt)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'[]','[]',?,?,?)`)
        .run(sid, shared.orgId || null, shared.id, shared.loadNumber || null, shared.poNumber || null, shared.consignee || consignee || null, receiverId, receiverName, stopNumber, docType, filename, sfp, req.body.length, Date.now(), status, Date.now());
      const sNote = keepPhotoOriginal(sid, sfp, cln);
      logEvent({ orgId: shared.orgId, loadId: shared.id, poNumber: shared.poNumber, type: 'document_uploaded',
        detail: (docType || 'BOL') + ' uploaded by ' + ((db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(orgId) || {}).name || 'the carrier') + ': ' + filename + ' (Stop ' + stopNumber + ')' + sNote, actor: who });
      return res.json({ ok: true, id: sid, poNumber: shared.poNumber, stopNumber, loadId: shared.id, filedOnShared: true });
    }
    // Standalone doc: never create an exact duplicate PO # within this org — auto-suffix (-2, -3, …).
    // A stop on a multi-stop load intentionally reuses the same PO, so skip the suffix then.
    // Already signed, on the company's own load: file it as that stop's signed BOL (same PO, no -2 suffix).
    if (signedIn) {
      const own = findOrCreateLoad({ orgId, loadNumber, poNumber, consignee, createdBy: req.user.email });
      const out = await fileSignedBol({ load: own, buf: req.body, stop: stopNumber, filename, actor: who, email: true, cleaned: cln });
      return res.json({ ok: true, id: out.podId, poNumber: own.poNumber, stopNumber: out.stop, loadId: own.id, signed: true, emailed: out.emailed });
    }
    if (!stopProvided) poNumber = uniquePoForOrg(orgId, poNumber);
    const id = crypto.randomUUID();
    const filepath = path.join(DATA_DIR, 'pods', id + '.pdf');
    fs.writeFileSync(filepath, req.body);
    const load = findOrCreateLoad({ orgId, loadNumber, poNumber, consignee, createdBy: req.user.email });
    // A document's PO must match the load it lands on. The dedupe-rename above can suffix the PO (SCR017BOL ->
    // SCR017BOL-4); if the document then attaches to an existing load (matched by load #), keep it in step with
    // that load's PO so dispatch and the driver app never show two different PO #s for the same load.
    poNumber = load.poNumber || poNumber;
    // Delivery picked on the New load form (Paper BOL / ePOD): set on the load by hand, ahead of the account's default
    let pmIn = String(h['x-podmode'] || '').trim();
    if (pmIn === 'paper' && !require('./loads').paperAllowed(orgId)) pmIn = 'epod';   // ePOD required on this account
    if ((pmIn === 'paper' || pmIn === 'epod') && (load.orgId || null) === (orgId || null)) {
      const stopsIn = Math.min(Math.max(parseInt(h['x-deliverystops'], 10) || 1, 1), 20);
      db.prepare(`UPDATE loads SET podMode = ?, paperStops = ?, podModeAuto = 0 WHERE id = ?`).run(pmIn, pmIn === 'paper' ? stopsIn : null, load.id);
    }
    db.prepare(`INSERT INTO pods (id, orgId, loadId, loadNumber, poNumber, consignee, receiverId, receiverName, stopNumber, salesRepUserId, docType, filename, filepath, sizeBytes, fields, recipients, signedAt, status, uploadedAt)
       VALUES (@id,@orgId,@loadId,@loadNumber,@poNumber,@consignee,@receiverId,@receiverName,@stopNumber,@salesRepUserId,@docType,@filename,@filepath,@sizeBytes,'[]','[]',@signedAt,@status,@uploadedAt)`)
      .run({ id, orgId, loadId: load.id, loadNumber: loadNumber || null, poNumber, consignee: consignee || null, receiverId, receiverName, stopNumber, salesRepUserId, docType, filename, filepath, sizeBytes: req.body.length, signedAt: Date.now(), status, uploadedAt: Date.now() });
    const upNote = keepPhotoOriginal(id, filepath, cln);
    logEvent({ orgId, loadId: load.id, poNumber, type: 'document_uploaded', detail: (docType || 'BOL') + ' uploaded: ' + (filename || 'document.pdf') + (stopNumber ? ' (Stop ' + stopNumber + ')' : '') + upNote, actor: req.user.email });
    res.json({ ok: true, id, poNumber, stopNumber });
  } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); console.error(e); res.status(500).json({ error: 'Upload failed' }); }
});

// ---- LOOKUP a prepared doc by PO# or Load# (driver pull). Device key OR session; scoped to that customer. ----
router.get('/lookup', requireAuthOrKey, (req, res) => {
  const po = (req.query.po || '').trim(), load = (req.query.load || '').trim();
  if (!po && !load) return res.status(400).json({ error: 'Provide a PO # or Load #' });
  let rows;
  if (isCarrierKey(req)) {
    // A carrier's driver pulls documents on loads the customer assigned to that carrier.
    const where = [`loads.carrierId = ?`], args = [req.org.id];
    const or = [];
    if (po) { or.push(`TRIM(pods.poNumber) = ? COLLATE NOCASE`); args.push(po); }
    if (load) { or.push(`TRIM(pods.loadNumber) = ? COLLATE NOCASE`); args.push(load); }
    where.push('(' + or.join(' OR ') + ')');
    rows = db.prepare(`SELECT pods.* FROM pods JOIN loads ON loads.id = pods.loadId
      WHERE ${where.join(' AND ')} AND pods.status NOT IN ('parked','not_used') ORDER BY (pods.status='prepared') DESC, (pods.stopNumber IS NULL), pods.stopNumber ASC, pods.uploadedAt ASC`).all(...args);
  } else {
    const orgId = reqOrgId(req);
    const where = [`orgId IS ?`], args = [orgId];
    const or = [];
    if (po) { or.push(`TRIM(poNumber) = ? COLLATE NOCASE`); args.push(po); }
    if (load) { or.push(`TRIM(loadNumber) = ? COLLATE NOCASE`); args.push(load); }
    where.push('(' + or.join(' OR ') + ')');
    rows = db.prepare(`SELECT * FROM pods WHERE ${where.join(' AND ')} AND status NOT IN ('parked','not_used') ORDER BY (status='prepared') DESC, (stopNumber IS NULL), stopNumber ASC, uploadedAt ASC`).all(...args);
  }
  if (!rows.length) return res.status(404).json({ error: 'No document found for that PO # / Load #' });
  // A driver signs the prepared docs. Return every prepared stop so they can sign each one; if none are
  // prepared, fall back to whatever matched. Each entry carries its own server id for exact stop matching.
  const prepared = rows.filter(r => r.status === 'prepared');
  const list = (prepared.length ? prepared : rows).slice(0, 50);
  const docs = list.map(row => { const o = rowOut(row); return { id: o.id, poNumber: o.poNumber, loadNumber: o.loadNumber, consignee: o.consignee, stopNumber: o.stopNumber || null, receiverName: o.receiverName || null, docType: o.docType, filename: o.filename, status: o.status, fields: o.fields, fileUrl: o.fileUrl }; });
  res.json(Object.assign({}, docs[0], { docs }));
});

// ---- INGEST (signed POD back from the driver app). Device key; stored under that customer. ----
router.post('/ingest', requireApiKey, enforceDriverPin, raw, async (req, res) => {
  try {
    let orgId = req.org.id;
    const h = req.headers, dec = decoder(h);
    const meta = {
      loadNumber: dec(h['x-pod-load']) || null,
      poNumber: dec(h['x-pod-po']) || null,
      consignee: dec(h['x-pod-consignee']) || null,   // don't fall back to the document name — leave blank if none
      customerId: (dec(h['x-pod-customerid']) || '').trim() || null,   // link to the owner org's customer-list entry
      clientId: (dec(h['x-pod-clientid']) || '').trim() || null,       // the phone's own id for this doc — for idempotent retries
      docType: h['x-pod-type'] || 'BOL',
      gps: h['x-pod-gps'] || null,
      gpsSource: (h['x-pod-gps-source'] || '').trim() || null,   // 'gps' (precise) | 'network' (WiFi/cell) | 'arrival'
      gpsAcc: h['x-pod-gps-acc'] ? Math.round(Number(h['x-pod-gps-acc'])) : null,   // approx accuracy in meters
      signedAt: h['x-pod-signedat'] ? Number(h['x-pod-signedat']) : Date.now(),
      driver: dec(h['x-pod-driver']) || null,
      appBuild: (dec(h['x-pod-app-build']) || '').trim().slice(0, 40) || null,   // which driver-app build sent this (shown in history)
      recipients: (dec(h['x-pod-emails']) || '').split(',').map(s => s.trim()).filter(Boolean),
      filename: dec(h['x-pod-name']) || 'Signed POD',
      stopNumber: h['x-pod-stop'] ? (Math.max(1, parseInt(h['x-pod-stop'], 10) || 0) || null) : null,   // driver split one upload into per-stop docs
    };
    // If a named driver's personal token was used, attribute the signature to them automatically.
    if (req.driver && req.driver.name) meta.driver = req.driver.name;
    // "Save, sign later": the driver captured/scanned a document but hasn't signed it. Store it as a
    // PREPARED doc on the load (so it shows up to be signed later by the driver, or organized by dispatch)
    // instead of running the signed-POD + email flow.
    const asPrepared = /^(prepared|unsigned|1|true)$/i.test(String(h['x-pod-status'] || h['x-pod-unsigned'] || '').trim());
    // "Upload for dispatch": the driver just hands the raw document + PO# to dispatch to set up. It's stored
    // awaiting dispatch, NOT yet ready for the driver to sign, until dispatch marks it ready.
    const forDispatch = /^(dispatch|1|true)$/i.test(String(dec(h['x-pod-build']) || '').trim());
    console.log('[INGEST] IN po=' + (dec(h['x-pod-po']) || '') + ' prepId=' + (dec(h['x-pod-prepid']) || '') + ' clientId=' + (dec(h['x-pod-clientid']) || '') + ' asPrepared=' + /^(prepared|unsigned|1|true)$/i.test(String(h['x-pod-status'] || h['x-pod-unsigned'] || '').trim()) + ' forDispatch=' + forDispatch + ' driver=' + (dec(h['x-pod-driver']) || '') + ' org=' + (req.org && req.org.id) + ' driverRec=' + (req.driver && req.driver.id));
    if (!req.body || !req.body.length) return res.status(400).json({ error: 'Empty document body' });
    if (!meta.poNumber) return res.status(422).json({ error: 'PO number required for every document' });
    // A carrier's driver files the signed POD back to the CUSTOMER that owns the assigned load.
    // If the carrier ISN'T assigned that PO, the driver is filing it on their own — keep it under the
    // carrier so they can view it and later offer it to a customer. (No more silent rejection.)
    let load;
    // STRONGEST signal: the driver opened a specific prepared stop (X-POD-PrepId). Bind the signed POD to THAT
    // stop's exact load, ahead of any PO-based matching — so it fulfils the right stop even when several loads
    // share the same PO # (e.g. a duplicate "OKC827"). Without this, a PO match can attach the signed POD to
    // the wrong OKC827 and the real stop stays "Ready to sign" forever.
    const _prepId = (dec(h['x-pod-prepid']) || '').trim() || null;
    if (_prepId && !asPrepared) {
      try {
        const prepPod = db.prepare(`SELECT loadId FROM pods WHERE id = ?`).get(_prepId);
        if (prepPod && prepPod.loadId) {
          const byPrep = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(prepPod.loadId);
          // Only a load this driver's company is on (as owner, carrier or broker) — never another company's stop.
          const mine = req.org && byPrep && [byPrep.orgId, byPrep.carrierId, byPrep.brokerId].indexOf(req.org.id) >= 0;
          if (byPrep && mine) { load = byPrep; orgId = byPrep.orgId; }
        }
      } catch (e) {}
    }
    // Paper BOL: the driver photographed the BOL the receiver signed on paper, from that load's card (X-POD-LoadId). It's the
    // finished POD for that stop, filed on exactly that load: only one the driver's company is on, or that was given to them.
    const paperSigned = /^(1|true)$/i.test(String(h['x-pod-paper'] || '').trim()) && !asPrepared && !forDispatch;
    const _loadId = (dec(h['x-pod-loadid']) || '').trim() || null;
    // The shipper's BOL the driver scanned from a load's card ("Scan the shipper's BOL") is handed to dispatch too, but it
    // belongs on THAT load: 12/15 it was filed as a new "PO.1" load because the PO was already taken (by that very load).
    const _onLoadForDispatch = !!(_loadId && asPrepared && forDispatch);
    let boundToLoad = false;
    if (!load && _loadId && ((!asPrepared && !forDispatch) || _onLoadForDispatch)) {
      const byId = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(_loadId);
      const ok = byId && ((req.org && [byId.orgId, byId.carrierId, byId.brokerId].indexOf(req.org.id) >= 0) || (req.driver && byId.assignedDriverId === req.driver.id));
      if (ok) { load = byId; orgId = byId.orgId; boundToLoad = true; if (_onLoadForDispatch) meta.poNumber = byId.poNumber || meta.poNumber; }
    }
    // A carrier's driver files a SIGNED / sign-later doc back onto the assigned load (match by PO/Load). But an
    // "upload for dispatch" is a brand-new hand-off — never merge it onto an existing load (see the PO uniquing below).
    // Only a SIGNED POD files back onto an existing assigned load (matching its stop). A driver-originated
    // NEW document (save-to-sign-later or upload-for-dispatch, both asPrepared) must become its OWN load — so
    // we skip this pre-match for those and let the PO-uniquing below create a fresh PO.1 / PO.2 load instead.
    if (!load && req.org.kind === 'carrier' && !forDispatch && !asPrepared) {
      if (meta.poNumber) load = db.prepare(`SELECT * FROM loads WHERE carrierId = ? AND TRIM(poNumber) = ? COLLATE NOCASE`).get(req.org.id, meta.poNumber);
      if (!load && meta.loadNumber) load = db.prepare(`SELECT * FROM loads WHERE carrierId = ? AND TRIM(loadNumber) = ? COLLATE NOCASE`).get(req.org.id, meta.loadNumber);
      orgId = load ? load.orgId : req.org.id; // assigned → customer; otherwise → the carrier itself
    }
    // A driver-originated NEW document (upload-for-dispatch OR save-to-sign-later — both asPrepared): if this
    // PO # is already on a load for this org, give this hand-off a unique suffixed PO ("OKC827" → "OKC827.1"
    // → "OKC827.2" …) so it becomes its OWN new load instead of stacking onto the existing (maybe already
    // completed) one. Signed PODs are exempt — they file back onto their assigned load's stop. poRenamed lets
    // the driver app tell the driver what happened.
    let poRenamed = false; const originalPo = meta.poNumber;
    // A driver splitting ONE upload into per-stop documents sends X-POD-Stop on each — those intentionally
    // share the same PO on ONE load (separate stops), so don't rename the PO to a new load for them.
    if (asPrepared && meta.poNumber && !meta.stopNumber && !boundToLoad) {
      const uniq = uniqueLoadPo(orgId, meta.poNumber);
      if (uniq !== meta.poNumber) { meta.poNumber = uniq; poRenamed = true; }
    }
    // Idempotency: the phone sends a stable clientId per document. If a flaky connection makes it retry an
    // upload the server already stored, return that same record instead of creating a duplicate copy.
    if (meta.clientId) {
      try {
        const dupe = db.prepare(`SELECT id, loadId FROM pods WHERE clientId = ? AND orgId IS ?`).get(meta.clientId, orgId || null);
        if (dupe) { console.log('[INGEST] DUPLICATE clientId=' + meta.clientId + ' -> existing pod ' + dupe.id + ' (no new doc created)'); return res.json({ ok: true, podId: dupe.id, loadId: dupe.loadId, duplicate: true }); }
      } catch (e) {}
    }
    const id = crypto.randomUUID();
    const filepath = path.join(DATA_DIR, 'pods', id + '.pdf');
    fs.writeFileSync(filepath, req.body);
    if (!load) load = findOrCreateLoad({ orgId, ...meta });
    // Renamed to "PO.1" but it still matched an existing load (by its load #): it's on THAT load, so keep that load's PO
    // and don't tell the driver it became a new load (12/15: TEST-COMMENTS-1116.1 landed on SMT-TEST-1116).
    if (poRenamed && load && load.poNumber && String(load.poNumber).trim().toLowerCase() !== String(meta.poNumber).trim().toLowerCase()) {
      meta.poNumber = load.poNumber; poRenamed = false;
    }
    // Same document twice: the very same bytes already on this load in the last 30 minutes (a driver who tapped Send
    // again after an error, so the phone queued it twice under two ids). Keep the first; don't file a second copy.
    try {
      const same = db.prepare(`SELECT id, loadId, filepath FROM pods WHERE loadId = ? AND stopNumber IS ? AND sizeBytes = ? AND uploadedAt > ? AND status NOT IN ('parked','not_used')`)
        .all(load.id, meta.stopNumber || null, req.body.length, Date.now() - 30 * 60000)
        .find(p => { try { return fs.readFileSync(p.filepath).equals(req.body); } catch (e) { return false; } });
      if (same) {
        try { fs.unlinkSync(filepath); } catch (e) {}
        console.log('[INGEST] DUPLICATE bytes clientId=' + (meta.clientId || '') + ' -> existing pod ' + same.id + ' (no new doc created)');
        return res.json({ ok: true, podId: same.id, loadId: same.loadId, duplicate: true });
      }
    } catch (e) {}
    // Show the driver who signed/created this on the load itself (when dispatch hasn't assigned one).
    if (req.driver && req.driver.name && !((load.driverName || '').trim())) {
      try { db.prepare(`UPDATE loads SET driverName = ? WHERE id = ?`).run(req.driver.name, load.id); load.driverName = req.driver.name; } catch (e) {}
    }
    // Link the load to a customer from its owner org's list, when the driver picked one (and it belongs there).
    if (meta.customerId) {
      try {
        const cust = db.prepare(`SELECT * FROM customers WHERE id = ? AND ownerOrgId IS ?`).get(meta.customerId, load.orgId || null);
        if (cust) { db.prepare(`UPDATE loads SET customerId = ?, customer = ? WHERE id = ?`).run(cust.id, cust.name, load.id); load.customerId = cust.id; load.customer = cust.name; }
      } catch (e) {}
    }
    // Possible-duplicate guard: when a driver hands a document to dispatch and this load ALREADY has one
    // waiting for setup (same PO), flag the new one so dispatch can confirm or discard it instead of it
    // silently stacking up. Only for driver → dispatch uploads; dispatcher-built stops aren't flagged.
    let dupWarn = 0;
    if (asPrepared && forDispatch) {
      try { if (db.prepare(`SELECT COUNT(*) c FROM pods WHERE loadId = ? AND status = 'awaiting_build'`).get(load.id).c > 0) dupWarn = 1; } catch (e) {}
    }
    db.prepare(`INSERT INTO pods (id, orgId, loadId, loadNumber, poNumber, consignee, stopNumber, docType, filename, filepath, sizeBytes, fields, gps, gpsSource, gpsAcc, signedAt, recipients, driver, clientId, status, dupWarn, uploadedAt)
       VALUES (@id,@orgId,@loadId,@loadNumber,@poNumber,@consignee,@stopNumber,@docType,@filename,@filepath,@sizeBytes,'[]',@gps,@gpsSource,@gpsAcc,@signedAt,@recipients,@driver,@clientId,@status,@dupWarn,@uploadedAt)`)
      .run({ id, orgId, loadId: load.id, loadNumber: meta.loadNumber || load.loadNumber, poNumber: meta.poNumber || load.poNumber,
        consignee: meta.consignee, stopNumber: meta.stopNumber || null, docType: meta.docType, filename: meta.filename, filepath, sizeBytes: req.body.length,
        gps: meta.gps, gpsSource: meta.gpsSource, gpsAcc: meta.gpsAcc, signedAt: meta.signedAt, recipients: JSON.stringify(meta.recipients), driver: meta.driver, clientId: meta.clientId || null,
        status: asPrepared ? (forDispatch ? 'awaiting_build' : 'prepared') : 'signed', dupWarn, uploadedAt: Date.now() });
    if (paperSigned) { try { db.prepare(`UPDATE pods SET paperSigned = 1 WHERE id = ?`).run(id); } catch (e) {} }
    // The driver retook this stop's POD photo from the load's card (X-POD-Replaces): the earlier photo is set aside as
    // "not used", so only the new one counts. Only the driver's own paper POD on this load, sent in the last day.
    const replaces = paperSigned ? (dec(h['x-pod-replaces']) || '').trim() : '';
    if (replaces) {
      try {
        const old = db.prepare(`SELECT id, stopNumber FROM pods WHERE id = ? AND id <> ? AND loadId = ? AND paperSigned = 1 AND status IN ('signed','emailed') AND uploadedAt > ?`)
          .get(replaces, id, load.id, Date.now() - 24 * 3600e3);
        if (old && (!req.driver || db.prepare('SELECT 1 FROM pods WHERE id = ? AND (signedByDriverId IS NULL OR signedByDriverId = ?)').get(old.id, req.driver.id))) {
          db.prepare(`UPDATE pods SET status = 'not_used' WHERE id = ?`).run(old.id);
          if (old.stopNumber && !meta.stopNumber) db.prepare('UPDATE pods SET stopNumber = ? WHERE id = ?').run(old.stopNumber, id);
          logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'signed', detail: `Driver retook the signed BOL photo${old.stopNumber ? ' for stop ' + old.stopNumber : ''}: the new one replaces the earlier photo`, actor: meta.driver || (req.driver && req.driver.name) || 'Driver' });
        }
      } catch (e) { console.error('paper POD replace', e.message); }
    }
    // Remember which driver signed this, so their app can list their own recent documents.
    if (req.driver && req.driver.id) { try { db.prepare(`UPDATE pods SET signedByDriverId = ? WHERE id = ?`).run(req.driver.id, id); } catch (e) {} }
    // A document created by a named driver is automatically assigned to that driver.
    if (req.driver && req.driver.id) { try { db.prepare(`UPDATE pods SET assignedDriverId = ?, assignedDriverName = ? WHERE id = ?`).run(req.driver.id, req.driver.name || null, id); } catch (e) {} }
    // Shared-device uploads don't carry a personal driver token, so req.driver is null — but we still want the
    // load to land on the SENDING driver's phone ("Your loads") and stay with them. Recognize them by the name
    // the app stamped, matched to a SINGLE active driver in the uploader's org, and attribute the doc to that
    // driver RECORD (id) exactly as a personal-token upload would. Dispatch can still reassign it afterward.
    if (!(req.driver && req.driver.id) && meta.driver) {
      try {
        const orgForDriver = (req.org && req.org.id) || orgId;
        const cand = db.prepare(`SELECT id, name FROM drivers WHERE orgId IS ? AND active = 1 AND LOWER(TRIM(name)) = LOWER(TRIM(?))`).all(orgForDriver, meta.driver);
        if (cand.length === 1) {
          db.prepare(`UPDATE pods SET signedByDriverId = COALESCE(signedByDriverId, ?), assignedDriverId = COALESCE(assignedDriverId, ?), assignedDriverName = COALESCE(assignedDriverName, ?) WHERE id = ?`)
            .run(cand[0].id, cand[0].id, cand[0].name, id);
        }
      } catch (e) {}
    }
    // Save-for-later: stop here — it's a prepared (unsigned) doc, so no fingerprint, no prepared-copy
    // cleanup, and no delivery email. It now shows on the load ready to be signed.
    if (asPrepared) {
      try { logEvent({ orgId, loadId: load.id, poNumber: meta.poNumber || load.poNumber, type: 'note',
        detail: (forDispatch ? 'Uploaded for dispatch to set up' : 'Document saved to sign later') + (meta.driver ? ' — driver ' + meta.driver : '') + (meta.consignee ? ' · ' + meta.consignee : '') + (meta.appBuild ? ' · driver app build ' + meta.appBuild : ''), actor: meta.driver || 'driver' }); } catch (e) {}
      // Driver handed a document up to dispatch → notify the Always-notify team it's waiting for setup. Best-effort.
      if (forDispatch) { try { notify.notifyDriverUploaded({ load, poNumber: meta.poNumber || load.poNumber, driverName: meta.driver }); } catch (e) {} }
      return res.json({ ok: true, podId: id, loadId: load.id, prepared: true, awaiting: forDispatch, poNumber: meta.poNumber, poRenamed, originalPo });
    }
    // Carry receiver / stop / sales-rep from the prepared doc onto this signed one. When the driver app
    // sends the exact prepared-doc id it signed (X-POD-PrepId), match THAT stop precisely; otherwise fall
    // back to the most recent prepared stop on the load.
    let redoOf = null;   // set when this signing is a redo of an already-signed stop ("Send to driver again")
    try {
      const prepId = (dec(h['x-pod-prepid']) || '').trim() || null;
      let prep = null;
      if (prepId) prep = db.prepare(`SELECT id, receiverId, receiverName, stopNumber, salesRepUserId FROM pods WHERE id = ? AND loadId = ?`).get(prepId, load.id);
      // Fallbacks for an older driver app that doesn't send the exact stop id (X-POD-PrepId): the most
      // recent prepared stop with details, else any most-recent prepared assigned stop. We resolve to ONE
      // stop and only ever fulfill that one — a multi-stop load must keep its OTHER stops available to sign.
      if (!prep) prep = db.prepare(`SELECT id, receiverId, receiverName, stopNumber, salesRepUserId FROM pods WHERE loadId = ? AND status = 'prepared' AND (receiverId IS NOT NULL OR stopNumber IS NOT NULL OR salesRepUserId IS NOT NULL) ORDER BY uploadedAt DESC LIMIT 1`).get(load.id);
      if (!prep) prep = db.prepare(`SELECT id, receiverId, receiverName, stopNumber, salesRepUserId FROM pods WHERE loadId = ? AND status = 'prepared' AND assignedDriverId IS NOT NULL AND assignedFulfilledAt IS NULL ORDER BY uploadedAt DESC LIMIT 1`).get(load.id);
      try {
        const preps = db.prepare(`SELECT id, stopNumber, consignee, status FROM pods WHERE loadId = ? AND status = 'prepared'`).all(load.id);
        console.log('[INGEST] SIGNED po=' + meta.poNumber + ' load=' + load.id + ' (' + load.poNumber + ') sentPrepId=' + prepId + ' matchedPrep=' + (prep ? (prep.id + ' stop' + prep.stopNumber) : 'NONE') + ' preparedStopsOnLoad=' + preps.length + ' [' + preps.map(x => 'stop' + x.stopNumber + ':' + String(x.id).slice(-5)).join(',') + ']');
      } catch (e) {}
      if (prep) {
        const pextra = db.prepare(`SELECT redoOf, fields FROM pods WHERE id = ?`).get(prep.id) || {};
        if (pextra.redoOf && db.prepare(`SELECT id FROM pods WHERE id = ? AND status IN ('signed','emailed')`).get(pextra.redoOf)) redoOf = pextra.redoOf;
        if (prep.receiverId) db.prepare(`UPDATE pods SET receiverId = ?, receiverName = ? WHERE id = ?`).run(prep.receiverId, prep.receiverName, id);
        if (prep.stopNumber) db.prepare(`UPDATE pods SET stopNumber = ? WHERE id = ?`).run(prep.stopNumber, id);
        if (prep.salesRepUserId) db.prepare(`UPDATE pods SET salesRepUserId = ? WHERE id = ?`).run(prep.salesRepUserId, id);
        // Record a SHA-256 fingerprint of the pre-signature original before we remove it — cheap (a few
        // dozen bytes) integrity proof that the signed doc's underlying pages match what was prepared.
        try {
          const pf = db.prepare(`SELECT filepath FROM pods WHERE id = ?`).get(prep.id);
          if (pf && pf.filepath && fs.existsSync(pf.filepath)) {
            const hash = crypto.createHash('sha256').update(fs.readFileSync(pf.filepath)).digest('hex');
            db.prepare(`UPDATE pods SET originalHash = ? WHERE id = ?`).run(hash, id);
            try { logEvent({ orgId, loadId: load.id, poNumber: meta.poNumber || load.poNumber, type: 'note', detail: 'Original document fingerprint (SHA-256): ' + hash, actor: 'system' }); } catch (_) {}
          }
          // The prepared "ready to sign" copy for THIS stop has now been replaced by the signed copy above —
          // remove it so the stop shows only the signed document (no lingering duplicate to sign). Only ever
          // the ONE exact stop that was just signed; a multi-stop load keeps its other stops to sign.
          // Keep the clean original (file + signature boxes) with the signed copy, so dispatch can send it to the
          // driver again later ("Send to driver again") without the old signatures on it.
          db.prepare(`DELETE FROM pods WHERE id = ?`).run(prep.id);
          if (pf && pf.filepath && fs.existsSync(pf.filepath)) db.prepare(`UPDATE pods SET originalFile = ?, originalFields = ? WHERE id = ?`).run(pf.filepath, pextra.fields || '[]', id);
        } catch (e) {}
      }
    } catch (e) {}
    logEvent({ orgId, loadId: load.id, poNumber: meta.poNumber || load.poNumber, type: 'signed',
      detail: (redoOf ? 'Redo signed — pick which signed copy to keep' : paperSigned ? ('Photo of the paper BOL signed by the receiver' + (meta.stopNumber ? ' (Stop ' + meta.stopNumber + ')' : '')) : 'Signed POD received') + (meta.driver ? ' — driver ' + meta.driver : '') + signedNear(meta.gps), actor: meta.driver || 'driver' });
    // A redo: both signed copies wait for dispatch to pick one; the customer copy is held until then.
    if (redoOf) { try { db.prepare(`UPDATE pods SET redoOf = ?, pickPending = 1 WHERE id = ?`).run(redoOf, id); db.prepare(`UPDATE pods SET pickPending = 1 WHERE id = ?`).run(redoOf); } catch (e) {} }
    // Server check of the required delivery steps (check-in at this stop, the company's own delivery steps). A signed
    // POD is never refused — it may have waited in an offline phone's outbox — but anything skipped is recorded on the
    // document and the load history so dispatch sees it.
    try {
      const sp = db.prepare(`SELECT stopNumber FROM pods WHERE id = ?`).get(id);
      const stop = (sp && sp.stopNumber) || 1;
      const steps = require('./steps');
      const need = steps.flagsFor(load.orgId, load.customerId || null);
      const miss = [];
      if (need.requireStopTimes) {
        const t = (stoptimes.mapFor([load.id])[load.id] || []).find(x => x.kind === 'delivery' && x.stopNumber === stop);
        if (!t || !t.inAt) miss.push('Check in at stop ' + stop);
      }
      miss.push(...steps.missing(load, 'delivery', stop));
      if (miss.length) {
        db.prepare(`UPDATE pods SET missingSteps = ? WHERE id = ?`).run(JSON.stringify(miss), id);
        logEvent({ orgId, loadId: load.id, poNumber: meta.poNumber || load.poNumber, type: 'missing_steps',
          detail: '⚠ Stop ' + stop + ' signed without required: ' + miss.join(', ') + (meta.driver ? ' — driver ' + meta.driver : ''), actor: meta.driver || 'driver' });
      }
    } catch (e) {}
    // Sending a stop's signed documents = out of that delivery stop (when in/out times are on and no check-out yet).
    // Uses the time the driver actually signed, so a document that waited in the phone's outbox keeps the real time.
    try {
      const sp = db.prepare(`SELECT stopNumber FROM pods WHERE id = ?`).get(id);
      stoptimes.autoOut({ load, kind: 'delivery', stopNumber: (sp && sp.stopNumber) || 1, at: Number(meta.signedAt) || Date.now(),
        gps: meta.gps, by: meta.driver || (req.driver && req.driver.name) || null, source: 'delivery', fallbackOrgId: req.org && req.org.id });
    } catch (e) {}
    const allRecipients = signedPodRecipients(id, load, orgId, meta.recipients);
    // The signed document is saved — answer the driver's phone now. Emailing the copies (one message per
    // recipient, each can take seconds or fail) carries on in the background, so the driver never waits on email.
    res.json({ ok: true, podId: id, loadId: load.id, emailed: false, emailQueued: !!(allRecipients.length && !redoOf), recipients: allRecipients });
    const mail = await emailSignedPod({ id, load, orgId, meta, filepath, allRecipients, redoOf, actor: meta.driver || 'driver' });
    console.log('[INGEST] DONE pod=' + id + ' load=' + load.id + ' emailed=' + (!!mail.sent));
  } catch (e) { console.error('[INGEST] FAILED', e); if (!res.headersSent) res.status(500).json({ error: 'Ingest failed' }); }
});

// Everyone who gets the signed copy of a finished stop: the receiver's BOL contacts, the sales rep, the load's
// subscribers, the org's notify list, the admins of every company on the load (and their "always CC" inboxes), whoever
// created the load, and the customer's document contacts. Never the built-in HaulProof Help logins.
function signedPodRecipients(id, load, orgId, extra) {
  // Also email the completed doc to the receiver's people who asked for the BOL.
  let bolEmails = [];
  try {
    const p = db.prepare(`SELECT receiverId FROM pods WHERE id = ?`).get(id);
    // The receiver's own people, plus contacts THIS load's customer added — never another customer's contacts.
    if (p && p.receiverId) bolEmails = db.prepare(`SELECT email FROM receiver_contacts WHERE receiverId = ? AND receiveBol = 1 AND email IS NOT NULL AND TRIM(email) != '' AND (ownerOrgId IS NULL OR ownerOrgId IN (?, ?))`).all(p.receiverId, load.orgId || '', orgId || '').map(r => r.email);
  } catch (e) {}
  // Stop-completed updates → this stop's sales rep + this load's subscribers + the account master list (all team logins).
  let notifyEmails = [];
  try {
    const p = db.prepare(`SELECT salesRepUserId FROM pods WHERE id = ?`).get(id);
    if (p && p.salesRepUserId) { const u = db.prepare(`SELECT email FROM users WHERE id = ?`).get(p.salesRepUserId); if (u && u.email) notifyEmails.push(u.email); }
    db.prepare(`SELECT u.email FROM load_subscribers ls JOIN users u ON u.id = ls.userId WHERE ls.loadId = ? AND u.email IS NOT NULL AND TRIM(u.email) != ''`).all(load.id).forEach(r => notifyEmails.push(r.email));
    db.prepare(`SELECT u.email FROM org_notify onf JOIN users u ON u.id = onf.userId WHERE onf.orgId IS ? AND u.email IS NOT NULL AND TRIM(u.email) != ''`).all(orgId).forEach(r => notifyEmails.push(r.email));
    // The load's customer's assigned sales reps also get the stop-completed update (covers customers with
    // several reps — each of them is notified, not just the single per-stop rep above).
    if (load && load.customerId) customerRepEmails(load.customerId).forEach(e => notifyEmails.push(e));
    // Dispatch gets a copy: every admin and dispatcher of every org on this load (its owner, plus the assigned
    // carrier and broker) who hasn't turned "Signed BOLs" off, and whoever created it. On by default, so a completed
    // stop reaches real people even when no sales rep / subscriber / notify list was set up. The Set below dedupes.
    const notifyOrgs = [load.orgId, load.carrierId, load.brokerId].filter(Boolean);
    if (notifyOrgs.length) {
      const ph = notifyOrgs.map(() => '?').join(',');
      db.prepare(`SELECT email FROM users WHERE orgId IN (${ph}) AND role IN ('admin','superadmin','dispatcher') AND COALESCE(signedCopies, 1) = 1
         AND email IS NOT NULL AND TRIM(email) != '' AND email NOT LIKE 'haulproofhelp+%'`).all(...notifyOrgs).forEach(r => notifyEmails.push(r.email));
      // Plus each org's "always CC" completion addresses (set in the portal) — a reliable dispatch inbox that
      // doesn't have to be a login, so it gets EVERY stop regardless of the consignee typed at signing.
      db.prepare(`SELECT notifyEmails AS ne FROM orgs WHERE id IN (${ph})`).all(...notifyOrgs).forEach(r => {
        (r.ne || '').split(/[,;\s]+/).map(s => s.trim()).filter(Boolean).forEach(e => notifyEmails.push(e));
      });
    }
    // Whoever created the load — unless that login has "Signed BOLs" off (e.g. the FMS sync login, whose loads are
    // all "created" by fms@callahantrans.com, a login-only address with no mailbox).
    if (load.createdBy && /@/.test(load.createdBy)) {
      const cu = db.prepare('SELECT signedCopies FROM users WHERE LOWER(email) = LOWER(?)').get(load.createdBy);
      if (!cu || cu.signedCopies !== 0) notifyEmails.push(load.createdBy);
    }
  } catch (e) {}
  // The load's assigned customer's contacts who are flagged to receive signed documents.
  let customerEmails = [];
  try { if (load && load.customerId) customerEmails = customerDocEmails(load.customerId); } catch (e) {}
  // The built-in HaulProof Help logins never get copies (they're only HaulProof's way in to support a company).
  return Array.from(new Set([...(extra || []), ...bolEmails, ...notifyEmails, ...customerEmails])).filter(e => !/^haulproofhelp\+/i.test(e));
}

// Email a finished stop's signed copy, record who got it on the load history, and tell the Always-notify team when
// that finished the whole load. Runs after the caller has answered (it can take a while).
async function emailSignedPod({ id, load, orgId, meta, filepath, allRecipients, redoOf, actor }) {
  let mail = { sent: false };
  if (allRecipients.length && !redoOf) {
    // Attach the signed PDF WITH its proof photos appended (pickup + this stop's delivery), so the customer's copy
    // carries the condition photos. Falls back to the raw file when there are none.
    let combined = null;
    try { const pr = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(id); combined = await combinedPodBytes(pr); } catch (e) {}
    mail = await emailPodCopy({ to: allRecipients, pod: { ...meta, id, filename: meta.filename }, filePath: filepath, contentBytes: combined });
    if (mail.sent) db.prepare(`UPDATE pods SET status='emailed' WHERE id=?`).run(id);
    emailRetry.recordEmailResult(id, allRecipients, mail);
  }
  // Persist the FULL recipient list on the record (not just the consignee email typed at signing) and
  // record an 'emailed' event on the load history — an audit trail of exactly who was notified.
  try {
    db.prepare(`UPDATE pods SET recipients = ? WHERE id = ?`).run(JSON.stringify(allRecipients), id);
    const stopRow = db.prepare(`SELECT stopNumber FROM pods WHERE id = ?`).get(id);
    const stopTag = (stopRow && stopRow.stopNumber) ? ('Stop ' + stopRow.stopNumber + ' — ') : '';
    const sentTo = mail.sentTo || allRecipients;
    const blocked = mail.blocked || [];
    const optNote = blocked.length ? ' (skipped ' + blocked.length + ' opted-out: ' + blocked.join(', ') + ')' : '';
    let detail;
    if (redoOf) detail = stopTag + 'Redo signed — customer copy held until dispatch picks which signed copy to keep';
    else if (!allRecipients.length) detail = stopTag + 'No recipients configured — nothing emailed';
    else if (mail.sent) detail = stopTag + 'Emailed to ' + sentTo.length + ' recipient' + (sentTo.length > 1 ? 's' : '') + ': ' + sentTo.join(', ') + optNote;
    else if (mail.simulated) detail = stopTag + 'Email simulated (SMTP not configured) — would have gone to: ' + sentTo.join(', ') + optNote;
    else if (blocked.length && !sentTo.length) detail = stopTag + 'Not emailed — all ' + blocked.length + ' recipient(s) opted out: ' + blocked.join(', ');
    else detail = stopTag + 'Email NOT sent' + (mail.error ? ' (' + mail.error + ')' : '') + ' — intended recipients: ' + allRecipients.join(', ');
    logEvent({ orgId, loadId: load.id, poNumber: meta.poNumber || load.poNumber, type: 'emailed', detail, actor });
  } catch (e) {}
  // If this signature completed the WHOLE load (every doc signed/emailed), notify the Always-notify team — once.
  try {
    const st = db.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN status IN ('signed','emailed') THEN 1 ELSE 0 END) AS done FROM pods WHERE loadId = ? AND status NOT IN ('parked','not_used')`).get(load.id);
    if (st && Number(st.total) > 0 && Number(st.done) === Number(st.total)) {
      const lr = db.prepare(`SELECT completeNotifiedAt FROM loads WHERE id = ?`).get(load.id);
      if (!lr || !lr.completeNotifiedAt) {
        db.prepare(`UPDATE loads SET completeNotifiedAt = ? WHERE id = ?`).run(Date.now(), load.id);
        notify.notifyLoadComplete({ load, poNumber: load.poNumber || meta.poNumber });
      }
    }
  } catch (e) {}
  return mail;
}

// ---- File a driver's stray upload as the signed paper BOL of the load it belongs to. ----
// A driver sometimes starts his own load and uploads the BOL the receiver already signed, instead of sending the photo
// from the load he was given. This moves that document onto the right load (same carrier) as the stop's signed paper
// BOL, keeping the upload's time and GPS, switches the load to paper BOL, and emails the signed copy as usual.
// The driver's now-empty load is deleted (recoverable from the recovery bin).
router.post('/:id/file-as-signed', requireAuth, express.json(), async (req, res) => {
  const pod = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, pod)) return res.status(404).json({ error: 'Document not found' });
  if (['signed', 'emailed', 'not_used'].indexOf(pod.status) >= 0) return res.status(409).json({ error: 'This document is already a signed copy on its load.' });
  if (!pod.filepath || !fs.existsSync(pod.filepath)) return res.status(404).json({ error: 'The document file is not available' });
  const target = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(String((req.body && req.body.loadId) || ''));
  if (!target) return res.status(404).json({ error: 'Pick the load this BOL belongs to' });
  if (target.id === pod.loadId) return res.status(400).json({ error: 'The document is already on that load' });
  const my = req.user.orgId || null;
  if (!isSuperReq(req) && [target.orgId, target.carrierId, target.brokerId].indexOf(my) < 0) return res.status(404).json({ error: 'Load not found' });
  // Only onto a load the same carrier hauls — the driver's company must be the one on the load he was given.
  const src = pod.loadId ? db.prepare(`SELECT * FROM loads WHERE id = ?`).get(pod.loadId) : null;
  const driverCo = (src && src.carrierId) || pod.orgId || null;
  if (!driverCo || [target.carrierId, target.orgId].indexOf(driverCo) < 0) return res.status(409).json({ error: 'That load isn’t assigned to the carrier who uploaded this document.' });
  const stop = Math.max(1, parseInt((req.body && req.body.stopNumber) || 1, 10) || 1);
  const onStop = db.prepare(`SELECT id, status FROM pods WHERE loadId = ? AND COALESCE(stopNumber, 1) = ? AND status NOT IN ('parked','not_used')`).all(target.id, stop);
  if (onStop.length) return res.status(409).json({ error: 'Stop ' + stop + ' on that load already has a document (' + onStop.map(p => p.status).join(', ') + '). Remove it first, or pick another stop.' });
  const who = req.user.email || req.user.name || 'dispatch', signedAt =Number(pod.signedAt) || Number(pod.uploadedAt) || Date.now();
  db.transaction(() => {
    db.prepare(`UPDATE pods SET orgId = ?, loadId = ?, poNumber = ?, loadNumber = ?, stopNumber = ?, status = 'signed', paperSigned = 1, dupWarn = 0, signedAt = ? WHERE id = ?`)
      .run(target.orgId || null, target.id, target.poNumber || null, target.loadNumber || null, stop, signedAt, pod.id);
    db.prepare(`UPDATE loads SET podMode = 'paper', paperStops = MAX(COALESCE(paperStops, 1), ?), podModeAuto = 0 WHERE id = ?`).run(stop, target.id);
    if (!(target.driverName || '').trim() && pod.driver) db.prepare(`UPDATE loads SET driverName = ? WHERE id = ?`).run(pod.driver, target.id);
  })();
  const drv = pod.driver || pod.assignedDriverName || null;
  logEvent({ orgId: target.orgId, loadId: target.id, poNumber: target.poNumber, type: 'signed',
    detail: 'Photo of the paper BOL signed by the receiver' + (stop > 1 ? ' (Stop ' + stop + ')' : '') + (drv ? ' — driver ' + drv : '') + signedNear(pod.gps) +
      ' · filed by ' + who + ' from the driver’s upload on ' + (src && src.poNumber ? 'load ' + src.poNumber : 'another load'), actor: who });
  // The delivery is out when the signed BOL was sent, as with a photo from the load's own card.
  try { stoptimes.autoOut({ load: target, kind: 'delivery', stopNumber: stop, at: signedAt, gps: pod.gps, by: drv, source: 'delivery', fallbackOrgId: driverCo }); } catch (e) {}
  // The driver's own load is now empty: delete it (recoverable), the same as Delete on the Loads page.
  let removedLoad = null;
  if (src && src.id !== target.id && db.prepare(`SELECT COUNT(*) c FROM pods WHERE loadId = ?`).get(src.id).c === 0) {
    try {
      try { stashLoad(src, 0, who); } catch (e) { console.error('file-as-signed: stash empty load', e.message); }
      db.prepare(`DELETE FROM loads WHERE id = ?`).run(src.id);
      logEvent({ orgId: src.orgId, loadId: src.id, poNumber: src.poNumber, type: 'deleted', detail: 'Empty load removed — its document was filed as the signed BOL on load ' + (target.poNumber || target.id), actor: who });
      removedLoad = src.poNumber || src.id;
    } catch (e) { console.error('file-as-signed: remove empty load', e.message); }
  }
  const fresh = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(pod.id);
  const allRecipients = signedPodRecipients(pod.id, target, target.orgId, safeJson(pod.recipients) || []);
  res.json({ ok: true, podId: pod.id, loadId: target.id, poNumber: target.poNumber, stop, removedLoad, emailQueued: allRecipients.length > 0, recipients: allRecipients });
  const meta = { orgId: fresh.orgId, poNumber: fresh.poNumber, loadNumber: fresh.loadNumber, consignee: fresh.consignee, docType: fresh.docType, filename: fresh.filename, signedAt };
  try { await emailSignedPod({ id: pod.id, load: target, orgId: target.orgId, meta, filepath: fresh.filepath, allRecipients, actor: who }); } catch (e) { console.error('file-as-signed: email', e.message); }
});

// The JPEG photos inside a PDF the driver app built from camera shots (each page is one embedded JPEG).
async function jpegsInPdf(buf) {
  const { PDFName, PDFRawStream } = require('pdf-lib');
  const doc = await PDFDocument.load(buf, { ignoreEncryption: true });
  const out = [];
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const d = obj.dict, sub = d.get(PDFName.of('Subtype')), filt = d.get(PDFName.of('Filter'));
    if (!sub || sub.toString() !== '/Image' || !filt) continue;
    const f = filt.toString();
    if (f === '/DCTDecode' || f === '[ /DCTDecode ]' || f === '[/DCTDecode]') out.push(Buffer.from(obj.contents));
  }
  return out;
}

// ---- File a driver's stray upload as another load's PICKUP photo. ----
// A driver sometimes starts his own load to send a photo of the pickup BOL (not signed by the receiver yet). This
// moves the photo(s) into the pickup photos of the load he was given (same carrier), keeping the upload time, and
// removes the stray document and the driver's now-empty load (both recoverable from the recovery bin).
router.post('/:id/file-as-pickup-photo', requireAuth, express.json(), async (req, res) => {
  const pod = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, pod)) return res.status(404).json({ error: 'Document not found' });
  if (!pod.filepath || !fs.existsSync(pod.filepath)) return res.status(404).json({ error: 'The document file is not available' });
  const target = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(String((req.body && req.body.loadId) || ''));
  if (!target) return res.status(404).json({ error: 'Pick the load this pickup photo belongs to' });
  // Same load: the driver's paper-BOL photo was filed as the signed delivery BOL, but it was taken at pickup
  // (before the receiver signed). Move it to this load's pickup photos and put the stop back to waiting.
  const sameLoad = target.id === pod.loadId;
  const signed = ['signed', 'emailed'].indexOf(pod.status) >= 0;
  if (signed && !sameLoad) return res.status(409).json({ error: 'This is a signed copy — file it as the signed BOL instead.' });
  if (sameLoad && !signed) return res.status(400).json({ error: 'The document is already on that load' });
  const my = req.user.orgId || null;
  if (!isSuperReq(req) && [target.orgId, target.carrierId, target.brokerId].indexOf(my) < 0) return res.status(404).json({ error: 'Load not found' });
  const src = pod.loadId ? db.prepare(`SELECT * FROM loads WHERE id = ?`).get(pod.loadId) : null;
  const driverCo = (src && src.carrierId) || pod.orgId || null;
  if (!driverCo || [target.carrierId, target.orgId].indexOf(driverCo) < 0) return res.status(409).json({ error: 'That load isn’t assigned to the carrier who uploaded this document.' });
  let jpgs = [];
  try { jpgs = await jpegsInPdf(fs.readFileSync(pod.filepath)); } catch (e) { console.error('pickup photo: read pdf', e.message); }
  if (!jpgs.length) return res.status(422).json({ error: 'No photo found inside this document to use as a pickup photo.' });
  const at = Number(pod.uploadedAt) || Date.now(), who = req.user.email || req.user.name || 'dispatch';
  const dir = path.join(DATA_DIR, 'pickup-photos'); fs.mkdirSync(dir, { recursive: true });
  const refs = jpgs.slice(0, 6).map(b => { const id = crypto.randomUUID(); fs.writeFileSync(path.join(dir, id + '.jpg'), b); return { id, at, filedBy: who }; });
  let have = []; try { have = JSON.parse(target.pickedUpPhotos || '[]') || []; } catch (e) {}
  const all = have.concat(refs).slice(-12);
  db.transaction(() => {
    db.prepare(`UPDATE loads SET pickedUpPhotos = ? WHERE id = ?`).run(JSON.stringify(all), target.id);
    if (!target.pickedUpAt) db.prepare(`UPDATE loads SET pickedUpAt = ? WHERE id = ?`).run(at, target.id);
    stashDoc(pod, 'doc', who);
    db.prepare(`DELETE FROM pods WHERE id = ?`).run(pod.id);   // file kept for the recovery bin
  })();
  const drv = pod.driver || pod.assignedDriverName || null;
  logEvent({ orgId: target.orgId, loadId: target.id, poNumber: target.poNumber, type: 'picked_up',
    detail: refs.length + ' pickup photo' + (refs.length === 1 ? '' : 's') + (drv ? ' from driver ' + drv : '') + ' · filed by ' + who
      + (sameLoad ? ' from the BOL photo that had been filed as Stop ' + (pod.stopNumber || 1) + '’s signed BOL (taken at pickup, before the receiver signed) — the stop is waiting for the signed BOL again'
        : ' from the driver’s upload on ' + (src && src.poNumber ? 'load ' + src.poNumber : 'another load')), actor: who });
  // The signed upload checked the stop out automatically; that time was the pickup photo's, so clear it.
  if (sameLoad && signed) { try { stoptimes.clearAutoOut(target, 'delivery', pod.stopNumber || 1, 'delivery'); } catch (e) {} }
  let removedLoad = null;
  if (src && src.id !== target.id && db.prepare(`SELECT COUNT(*) c FROM pods WHERE loadId = ?`).get(src.id).c === 0) {
    try {
      try { stashLoad(src, 0, who); } catch (e) { console.error('pickup photo: stash empty load', e.message); }
      db.prepare(`DELETE FROM loads WHERE id = ?`).run(src.id);
      logEvent({ orgId: src.orgId, loadId: src.id, poNumber: src.poNumber, type: 'deleted', detail: 'Empty load removed — its photo was filed as a pickup photo on load ' + (target.poNumber || target.id), actor: who });
      removedLoad = src.poNumber || src.id;
    } catch (e) { console.error('pickup photo: remove empty load', e.message); }
  }
  res.json({ ok: true, loadId: target.id, poNumber: target.poNumber, photos: refs.length, totalPickupPhotos: all.length, removedLoad });
  require('./pickupclean').cleanPickupPhotos(target.id, refs.map(r => r.id)).catch(() => {});
});

// ---- Add pickup photos sent in some other way (the carrier emailed them: seal, reefer setting, loaded freight). ----
// Used by the connector's add_pickup_photos tool and its pickup-photo upload link. Each file is a JPEG photo, or a PDF
// whose pages are JPEG photos. Kept like the driver's own pickup photos (max 12 on a load); nothing is emailed.
const MAX_PICKUP_PHOTOS = 12;
async function addPickupPhotos({ load, files, at, who, note }) {
  const err = (status, message) => Object.assign(new Error(message), { status });
  const jpgs = [];
  for (const buf of files || []) {
    if (!buf || !buf.length) continue;
    if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) { jpgs.push(buf); continue; }
    if (buf.slice(0, 5).toString('latin1') === '%PDF-') {
      let inPdf = []; try { inPdf = await jpegsInPdf(buf); } catch (e) {}
      if (!inPdf.length) throw err(422, 'No photo found inside that PDF. Send the photo itself (a JPEG).');
      jpgs.push(...inPdf); continue;
    }
    throw err(415, 'Pickup photos must be JPEG photos (.jpg). Convert other formats (PNG, HEIC) to JPEG first.');
  }
  if (!jpgs.length) throw err(400, 'No photo was sent.');
  if (jpgs.some(b => b.length > 15 * 1024 * 1024)) throw err(413, 'A photo is too large (max 15 MB each).');
  let have = []; try { have = JSON.parse(load.pickedUpPhotos || '[]') || []; } catch (e) {}
  if (have.length + jpgs.length > MAX_PICKUP_PHOTOS) throw err(409, 'Load ' + (load.poNumber || load.id) + ' already has ' + have.length + ' pickup photo' + (have.length === 1 ? '' : 's') + '; a load keeps at most ' + MAX_PICKUP_PHOTOS + '.');
  const when = Number(at) || Date.now();
  const dir = path.join(DATA_DIR, 'pickup-photos'); fs.mkdirSync(dir, { recursive: true });
  const refs = jpgs.map(b => { const id = crypto.randomUUID(); fs.writeFileSync(path.join(dir, id + '.jpg'), b); return { id, at: when, filedBy: who }; });
  const all = have.concat(refs);
  db.transaction(() => {
    db.prepare(`UPDATE loads SET pickedUpPhotos = ? WHERE id = ?`).run(JSON.stringify(all), load.id);
    if (!load.pickedUpAt) db.prepare(`UPDATE loads SET pickedUpAt = ? WHERE id = ?`).run(when, load.id);
  })();
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'picked_up',
    detail: refs.length + ' pickup photo' + (refs.length === 1 ? '' : 's') + ' added by ' + who + (note ? ' · ' + String(note).slice(0, 200) : ''), actor: who });
  require('./pickupclean').cleanPickupPhotos(load.id, refs.map(r => r.id)).catch(() => {});   // a BOL photo comes out cleaned
  return { photos: refs.length, photoIds: refs.map(r => r.id), totalPickupPhotos: all.length, markedPickedUp: !load.pickedUpAt };
}

// ---- SEARCH (portal). Session auth; scoped to caller's customer (super-admin may pass ?orgId). ----
// ---- Count of LOADS with driver uploads still waiting for dispatch to set up (for the tab badge). ----
// Counts loads, not documents, so the badge matches the "N loads needing action" list right below it —
// a load with several waiting documents still counts once.
router.get('/awaiting-count', requireAuth, (req, res) => {
  try {
    if (req.user.role === 'superadmin') {
      return res.json({ count: db.prepare(`SELECT COUNT(DISTINCT loadId) c FROM pods WHERE status = 'awaiting_build'`).get().c });
    }
    const org = req.user.orgId || null;
    const c = db.prepare(`SELECT COUNT(DISTINCT p.loadId) c FROM pods p LEFT JOIN loads l ON l.id = p.loadId
       WHERE p.status = 'awaiting_build' AND (p.orgId IS ? OR l.carrierId = ?)`).get(org, org).c;
    res.json({ count: c });
  } catch (e) { res.json({ count: 0 }); }
});

router.get('/', requireAuth, (req, res) => {
  // Carrier view: every document tied to this carrier — filed directly under it OR signed on a load assigned to it.
  // A logged-in carrier always gets this union of their own account; super-admin can request any via ?carrierId.
  let carrierId = (req.query.carrierId || '').trim();
  if (!carrierId && req.user.orgKind === 'carrier') carrierId = req.user.orgId || '';
  if (carrierId) {
    if (req.user.role !== 'superadmin' && (req.user.orgId || null) !== carrierId) return res.status(403).json({ error: 'Not allowed' });
    const where = [`(pods.orgId IS ? OR loads.carrierId = ?)`], args = [carrierId, carrierId];
    if (req.query.po) { where.push(`pods.poNumber LIKE ?`); args.push(`%${req.query.po}%`); }
    if (req.query.q) { where.push(`(pods.poNumber LIKE ? OR pods.loadNumber LIKE ? OR pods.consignee LIKE ? OR pods.filename LIKE ?)`); args.push(`%${req.query.q}%`, `%${req.query.q}%`, `%${req.query.q}%`, `%${req.query.q}%`); }
    const rows = db.prepare(`SELECT pods.id, pods.orgId, pods.loadId, pods.loadNumber, pods.poNumber, pods.consignee, pods.stopNumber, pods.receiverName, pods.docType, pods.filename, pods.sizeBytes, pods.gps, pods.gpsSource, pods.gpsAcc, pods.signedAt, pods.recipients, pods.driver, pods.status, pods.claimStatus, pods.offeredToOrgId, pods.assignedDriverId, pods.assignedDriverName, pods.uploadedAt
      FROM pods LEFT JOIN loads ON loads.id = pods.loadId
      WHERE ${where.join(' AND ')} ORDER BY pods.uploadedAt DESC LIMIT 200`).all(...args).map(rowOut);
    return res.json({ count: rows.length, results: rows });
  }
  const orgId = req.user.role === 'superadmin' ? ((req.query.orgId || '').trim() || null) : (req.user.orgId || null);
  const { q, po, load, consignee, from, to } = req.query;
  const where = [`orgId IS ?`], args = [orgId];
  if (po) { where.push(`poNumber LIKE ?`); args.push(`%${po}%`); }
  if (load) { where.push(`loadNumber LIKE ?`); args.push(`%${load}%`); }
  if (consignee) { where.push(`consignee LIKE ?`); args.push(`%${consignee}%`); }
  if (from) { where.push(`uploadedAt >= ?`); args.push(Number(from)); }
  if (to) { where.push(`uploadedAt <= ?`); args.push(Number(to)); }
  if (q) { where.push(`(poNumber LIKE ? OR loadNumber LIKE ? OR consignee LIKE ? OR filename LIKE ?)`); args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
  const sql = `SELECT id, orgId, loadId, loadNumber, poNumber, consignee, stopNumber, receiverName, docType, filename, sizeBytes, gps, gpsSource, gpsAcc, signedAt, recipients, driver, status, assignedDriverId, assignedDriverName, uploadedAt,
                 (SELECT driverName FROM loads WHERE loads.id = pods.loadId) AS loadDriverName
               FROM pods WHERE ${where.join(' AND ')} ORDER BY uploadedAt DESC LIMIT 200`;
  const rows = db.prepare(sql).all(...args).map(rowOut);
  res.json({ count: rows.length, results: rows });
});

// ---- Documents delivered TO this receiver (across every customer that shipped to them). ----
// A parent-company login also sees all of its child locations' received documents.
router.get('/received', requireAuth, (req, res) => {
  let orgId = req.user.orgId || null;
  if (req.user.role === 'superadmin') orgId = (req.query.orgId || '').trim() || orgId;
  if (!orgId) return res.json({ count: 0, results: [] });
  const ids = descendantOrgIds(orgId);
  const ph = ids.map(() => '?').join(',');
  const where = [`pods.receiverId IN (${ph})`, `pods.status IN ('signed','emailed')`];
  const args = [...ids];
  if (req.query.po) { where.push(`pods.poNumber LIKE ?`); args.push(`%${req.query.po}%`); }
  if (req.query.q) { where.push(`(pods.poNumber LIKE ? OR pods.loadNumber LIKE ? OR pods.consignee LIKE ? OR pods.filename LIKE ?)`); args.push(`%${req.query.q}%`, `%${req.query.q}%`, `%${req.query.q}%`, `%${req.query.q}%`); }
  const rows = db.prepare(`SELECT pods.*, orgs.name AS shipperName FROM pods LEFT JOIN orgs ON orgs.id = pods.orgId
     WHERE ${where.join(' AND ')} ORDER BY COALESCE(pods.signedAt, pods.uploadedAt) DESC LIMIT 200`).all(...args).map(rowOut);
  res.json({ count: rows.length, results: rows });
});

// ---- Carrier → customer hand-off ----
// Documents a carrier has offered to THIS customer, waiting to be accepted.
router.get('/offered', requireAuth, (req, res) => {
  const orgId = req.user.role === 'superadmin' ? ((req.query.orgId || '').trim() || null) : (req.user.orgId || null);
  if (!orgId) return res.json({ count: 0, results: [] });
  const rows = db.prepare(`SELECT pods.id, pods.poNumber, pods.loadNumber, pods.consignee, pods.docType, pods.filename, pods.driver, pods.signedAt, pods.uploadedAt, orgs.name AS fromCarrier
    FROM pods LEFT JOIN orgs ON orgs.id = pods.orgId
    WHERE pods.offeredToOrgId = ? AND pods.claimStatus = 'offered' ORDER BY pods.uploadedAt DESC`).all(orgId)
    .map(r => ({ ...r, fileUrl: `/api/pods/${r.id}/file` }));
  res.json({ count: rows.length, results: rows });
});
// Storage gauge (super-admin): total stored document bytes vs the app's persistent-disk budget, so we can
// see how close we are to needing object storage. Registered before '/:id' so it isn't read as an id.
router.get('/storage', requireAuth, (req, res) => {
  if (req.user.role !== 'superadmin') return res.status(403).json({ error: 'Super-admin only' });
  const row = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(sizeBytes),0) AS bytes FROM pods`).get();
  const limitBytes = Number(process.env.DISK_LIMIT_BYTES || (1024 * 1024 * 1024)); // Render disk is ~1 GB
  res.json({ count: row.count, bytes: Number(row.bytes) || 0, limitBytes });
});
// Suggested recipient emails for a document — everyone plausibly associated with it, so "Send Document" can
// offer them instead of making the user retype addresses. Sources: addresses this doc was already sent to, the
// receiver's BOL contacts, the customer's document contacts and sales reps, the org's always-CC list, and the
// people subscribed to the load. Deduped; opted-out addresses are flagged (still shown, but the server skips them).
router.get('/:id/recipients-suggest', requireAuth, (req, res) => {
  const pod = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, pod)) return res.status(404).json({ error: 'Document not found' });
  const out = new Map();   // lowercased email -> { email, label }
  const add = (email, label) => {
    const e = String(email || '').trim().toLowerCase();
    if (!e || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return;
    if (!out.has(e)) out.set(e, { email: e, label: label || '' });
  };
  try { (safeJson(pod.recipients) || []).forEach(e => add(e, 'Previously sent')); } catch (e) {}
  try { if (pod.receiverId) db.prepare(`SELECT name, email FROM receiver_contacts WHERE receiverId = ? AND email IS NOT NULL AND TRIM(email) != '' AND (ownerOrgId IS NULL OR ownerOrgId IN (?, ?))`).all(pod.receiverId, pod.orgId || '', (req.user && req.user.orgId) || '').forEach(c => add(c.email, (c.name ? c.name + ' · ' : '') + (pod.receiverName || 'Receiver'))); } catch (e) {}
  const load = pod.loadId ? db.prepare(`SELECT * FROM loads WHERE id = ?`).get(pod.loadId) : null;
  try { if (load && load.customerId) customerDocEmails(load.customerId).forEach(e => add(e, load.customer || 'Customer')); } catch (e) {}
  try { if (load && load.customerId) customerRepEmails(load.customerId).forEach(e => add(e, 'Sales rep')); } catch (e) {}
  try { const org = db.prepare(`SELECT notifyEmails FROM orgs WHERE id = ?`).get(pod.orgId); if (org && org.notifyEmails) String(org.notifyEmails).split(/[,;\s]+/).forEach(e => add(e, 'Always CC')); } catch (e) {}
  try { if (pod.loadId) db.prepare(`SELECT u.email, u.name FROM load_subscribers ls JOIN users u ON u.id = ls.userId WHERE ls.loadId = ?`).all(pod.loadId).forEach(u => add(u.email, (u.name || 'Team member') + ' · on this load')); } catch (e) {}
  let blocked = new Set();
  try { const r = filterOptedOut([...out.keys()]); (r.blocked || []).forEach(e => blocked.add(String(e).toLowerCase())); } catch (e) {}
  const suggestions = [...out.values()].map(s => ({ ...s, optedOut: blocked.has(s.email) }));
  res.json({ suggestions, consignee: pod.consignee || pod.receiverName || null, poNumber: pod.poNumber || null, stopNumber: pod.stopNumber || null, docType: pod.docType || 'BOL' });
});

// Email a copy of this document to one or more addresses (the "Send Document" action). Opt-outs are honored by
// emailPodCopy. Recipients are remembered on the document so they surface as suggestions next time.
router.post('/:id/send', requireAuth, express.json(), async (req, res) => {
  const pod = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, pod)) return res.status(404).json({ error: 'Document not found' });
  if (!pod.filepath || !fs.existsSync(pod.filepath)) return res.status(404).json({ error: 'The document file is not available' });
  const emails = Array.isArray(req.body && req.body.emails)
    ? req.body.emails.map(e => String(e).trim().toLowerCase()).filter(e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))
    : [];
  if (!emails.length) return res.status(400).json({ error: 'Add at least one valid email address' });
  try {
    // Attach the signed PDF with its proof photos appended (falls back to the raw file when there are none).
    let combined = null; try { combined = await combinedPodBytes(pod); } catch (e) {}
    const mail = await emailPodCopy({ to: emails, pod: { id: pod.id, poNumber: pod.poNumber, loadNumber: pod.loadNumber, consignee: pod.consignee, docType: pod.docType, filename: pod.filename, signedAt: pod.signedAt }, filePath: pod.filepath, contentBytes: combined });
    const sentTo = mail.sentTo || (mail.simulated ? emails : []), blocked = mail.blocked || [];
    try { const prev = safeJson(pod.recipients) || []; const merged = Array.from(new Set([...prev, ...emails])); db.prepare(`UPDATE pods SET recipients = ? WHERE id = ?`).run(JSON.stringify(merged), pod.id); } catch (e) {}
    try { logEvent({ orgId: pod.orgId, loadId: pod.loadId, poNumber: pod.poNumber, type: 'emailed',
      detail: (pod.stopNumber ? ('Stop ' + pod.stopNumber + ' — ') : '') + 'Document sent to ' + (sentTo.length ? sentTo.join(', ') : emails.join(', ')) + (blocked.length ? ' (skipped opted-out: ' + blocked.join(', ') + ')' : ''),
      actor: req.user.email }); } catch (e) {}
    res.json({ ok: true, sent: !!mail.sent, simulated: !!mail.simulated, sentTo, blocked });
  } catch (e) { console.error('pod send', e); res.status(500).json({ error: 'Could not send the document' }); }
});

// A carrier offers one of its own documents to a customer it has worked with.
router.post('/:id/offer', requireAuth, express.json(), (req, res) => {
  const pod = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!pod) return res.status(404).json({ error: 'Document not found' });
  const isSuper = req.user.role === 'superadmin';
  const carrierOrg = isSuper ? pod.orgId : (req.user.orgId || null);
  // The document must be owned by the carrier making the offer.
  if (!isSuper && pod.orgId !== carrierOrg) return res.status(403).json({ error: 'You can only send your own documents' });
  const toOrgId = (req.body && req.body.toOrgId || '').trim();
  if (!toOrgId) return res.status(400).json({ error: 'Choose a customer to send it to' });
  const cust = db.prepare(`SELECT id, kind FROM orgs WHERE id = ? AND active = 1`).get(toOrgId);
  if (!cust || cust.kind === 'carrier') return res.status(400).json({ error: 'That is not a valid customer' });
  // Privacy: a carrier may only offer to a customer it has an existing load relationship with.
  if (!isSuper) {
    const rel = db.prepare(`SELECT 1 FROM loads WHERE carrierId = ? AND orgId IS ? LIMIT 1`).get(carrierOrg, toOrgId);
    if (!rel) return res.status(403).json({ error: 'You can only send to customers you have hauled a load for' });
  }
  db.prepare(`UPDATE pods SET claimStatus = 'offered', offeredToOrgId = ? WHERE id = ?`).run(toOrgId, pod.id);
  logEvent({ orgId: pod.orgId, loadId: pod.loadId, poNumber: pod.poNumber, type: 'offered', detail: 'Document offered to customer', actor: req.user.email });
  res.json({ ok: true });
});
// A customer accepts an offered document — a copy is filed under the customer, linked to the PO.
router.post('/:id/accept', requireAuth, (req, res) => {
  const pod = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!pod || pod.claimStatus !== 'offered') return res.status(404).json({ error: 'That document is no longer waiting' });
  const custOrg = req.user.role === 'superadmin' ? pod.offeredToOrgId : (req.user.orgId || null);
  if (pod.offeredToOrgId !== custOrg) return res.status(403).json({ error: 'This document was not offered to you' });
  // Copy the PDF into a fresh document owned by the customer, linked to a load by PO.
  const newId = crypto.randomUUID();
  const newPath = path.join(DATA_DIR, 'pods', newId + '.pdf');
  try { fs.copyFileSync(pod.filepath, newPath); } catch (e) { return res.status(500).json({ error: 'Could not file the document' }); }
  const load = findOrCreateLoad({ orgId: custOrg, loadNumber: pod.loadNumber, poNumber: pod.poNumber, consignee: pod.consignee, createdBy: req.user.email });
  db.prepare(`INSERT INTO pods (id, orgId, loadId, loadNumber, poNumber, consignee, docType, filename, filepath, sizeBytes, fields, gps, signedAt, recipients, driver, offeredFromOrgId, status, uploadedAt)
     VALUES (@id,@orgId,@loadId,@loadNumber,@poNumber,@consignee,@docType,@filename,@filepath,@sizeBytes,'[]',@gps,@signedAt,@recipients,@driver,@from,'signed',@uploadedAt)`)
    .run({ id: newId, orgId: custOrg, loadId: load.id, loadNumber: pod.loadNumber, poNumber: pod.poNumber, consignee: pod.consignee,
      docType: pod.docType, filename: pod.filename, filepath: newPath, sizeBytes: pod.sizeBytes, gps: pod.gps, signedAt: pod.signedAt,
      recipients: pod.recipients || '[]', driver: pod.driver, from: pod.orgId, uploadedAt: Date.now() });
  db.prepare(`UPDATE pods SET claimStatus = 'accepted' WHERE id = ?`).run(pod.id);
  logEvent({ orgId: custOrg, loadId: load.id, poNumber: pod.poNumber, type: 'accepted', detail: 'Accepted a document offered by a carrier', actor: req.user.email });
  res.json({ ok: true, podId: newId });
});
// A customer declines an offered document (it stays with the carrier).
router.post('/:id/decline', requireAuth, (req, res) => {
  const pod = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!pod || pod.claimStatus !== 'offered') return res.status(404).json({ error: 'That document is no longer waiting' });
  const custOrg = req.user.role === 'superadmin' ? pod.offeredToOrgId : (req.user.orgId || null);
  if (pod.offeredToOrgId !== custOrg) return res.status(403).json({ error: 'This document was not offered to you' });
  db.prepare(`UPDATE pods SET claimStatus = 'declined' WHERE id = ?`).run(pod.id);
  res.json({ ok: true });
});

// ---- GET one doc + its signature template. Session; same customer only. ----
router.get('/:id', requireAuth, (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  res.json(rowOut(row));
});

// ---- SAVE the signature-field template a dispatcher placed. Session; same customer only. ----
router.put('/:id/fields', requireAuth, express.json({ limit: '1mb' }), (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  // A completed document is a finished record — never let a signature re-setup flip it back to "ready to sign".
  if (row && (row.status === 'signed' || row.status === 'emailed')) return res.status(409).json({ error: 'This document is already signed and completed — its signature setup can’t be changed.' });
  const fields = Array.isArray(req.body && req.body.fields) ? req.body.fields : [];
  const status = fields.length ? 'prepared' : row.status;
  db.prepare(`UPDATE pods SET fields = ?, status = ? WHERE id = ?`).run(JSON.stringify(fields), status, row.id);
  // Setting up signatures means the re-shoot/removal is resolved — so clear the driver's stale "re-shoot" /
  // "removed" banner for this PO automatically, as long as nothing else on the load is still awaiting a re-shoot.
  if (status === 'prepared' && row.poNumber) {
    try {
      const drvIds = [row.assignedDriverId, row.signedByDriverId].filter(Boolean);
      const stillReup = row.loadId ? db.prepare(`SELECT COUNT(*) c FROM pods WHERE loadId = ? AND status = 'needs_reupload'`).get(row.loadId).c : 0;
      if (drvIds.length && !stillReup) {
        const ph = drvIds.map(() => '?').join(',');
        db.prepare(`UPDATE driver_notices SET seen = 1 WHERE seen = 0 AND kind IN ('reupload','removed') AND driverId IN (${ph}) AND poNumber IS ?`).run(...drvIds, row.poNumber);
      }
    } catch (e) {}
  }
  res.json({ ok: true, count: fields.length, status });
});

// ---- Reusable signature LAYOUTS (templates), keyed by the pod's customer + document type. Lets dispatch
//      save a layout once and apply it to every matching document instead of placing fields by hand. ----
// A load with no customer (a shipper's own loads, where every BOL is the company's own paperwork) uses the company's
// own layout, kept under the customer key '*'. A load with a customer uses that customer's layout first, else the company's.
const ALL = '*';
function tplKeyForPod(row) {
  const load = (row && row.loadId) ? db.prepare(`SELECT customerId FROM loads WHERE id = ?`).get(row.loadId) : null;
  return { customerId: (load && load.customerId) || null, docType: (row && row.docType) || 'BOL' };
}
const orgName = id => ((id && db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(id)) || {}).name || 'your company';
// Is there a saved layout for this pod's customer + type? If so, return its fields to apply.
router.get('/:id/template', requireAuth, (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  const { customerId, docType } = tplKeyForPod(row);
  const get = cid => db.prepare(`SELECT fields, updatedAt FROM sig_templates WHERE ownerOrgId IS ? AND customerId = ? AND docType = ?`).get(row.orgId || null, cid, docType);
  if (!customerId) {   // no customer: the company's own layout for all its loads
    const own = get(ALL), name = `${orgName(row.orgId)} (all loads)`;
    if (!own) return res.json({ exists: false, hasCustomer: true, companyWide: true, docType, customerId: ALL, customerName: name });
    let f = []; try { f = JSON.parse(own.fields) || []; } catch (e) {}
    return res.json({ exists: true, hasCustomer: true, companyWide: true, docType, customerId: ALL, customerName: name, fields: f, updatedAt: own.updatedAt });
  }
  const cust = db.prepare(`SELECT name FROM customers WHERE id = ?`).get(customerId);
  const t = get(customerId);
  if (!t) return res.json({ exists: false, hasCustomer: true, docType, customerId, customerName: cust ? cust.name : null });
  let fields = []; try { fields = JSON.parse(t.fields) || []; } catch (e) {}
  res.json({ exists: true, hasCustomer: true, docType, customerId, customerName: cust ? cust.name : null, fields, updatedAt: t.updatedAt });
});
// Save the current layout as THE template for this pod's customer + document type (replaces any prior one).
router.post('/:id/save-template', requireAuth, express.json({ limit: '1mb' }), (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  const key = tplKeyForPod(row), docType = key.docType, customerId = key.customerId || ALL;   // no customer: the company's own layout
  const fields = Array.isArray(req.body && req.body.fields) ? req.body.fields : [];
  if (!fields.length) return res.status(400).json({ error: 'Place at least one signature field before saving a layout.' });
  const orgId = row.orgId || null, now = Date.now(), by = req.user.email || req.user.name || '';
  const existing = db.prepare(`SELECT id FROM sig_templates WHERE ownerOrgId IS ? AND customerId = ? AND docType = ?`).get(orgId, customerId, docType);
  if (existing) db.prepare(`UPDATE sig_templates SET fields = ?, updatedAt = ?, updatedBy = ? WHERE id = ?`).run(JSON.stringify(fields), now, by, existing.id);
  else db.prepare(`INSERT INTO sig_templates (id, ownerOrgId, customerId, docType, fields, updatedAt, updatedBy) VALUES (?,?,?,?,?,?,?)`)
    .run(crypto.randomUUID(), orgId, customerId, docType, JSON.stringify(fields), now, by);
  const cust = customerId === ALL ? { name: `${orgName(orgId)} (all loads)` } : db.prepare(`SELECT name FROM customers WHERE id = ?`).get(customerId);
  res.json({ ok: true, count: fields.length, docType, customerName: cust ? cust.name : null });
});

// ---- EDIT a stop's details (stop #, doc type, receiver, sales rep) without re-uploading the file. ----
router.put('/:id', requireAuth, express.json(), (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  let stopNumber = row.stopNumber;
  if (b.stopNumber !== undefined) { const n = parseInt(b.stopNumber, 10); stopNumber = (Number.isFinite(n) && n > 0) ? n : null; }
  const docType = (b.docType !== undefined) ? (String(b.docType || '').trim() || 'BOL') : row.docType;
  let receiverId = row.receiverId, receiverName = row.receiverName;
  if (b.receiverId !== undefined) {
    receiverId = (b.receiverId || '').trim() || null;
    receiverName = receiverId ? ((db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(receiverId) || {}).name || null) : null;
  }
  let salesRepUserId = row.salesRepUserId;
  if (b.salesRepUserId !== undefined) {
    const rid = (b.salesRepUserId || '').trim() || null;
    salesRepUserId = (rid && db.prepare(`SELECT 1 FROM users WHERE id = ? AND orgId IS ?`).get(rid, row.orgId)) ? rid : null;
  }
  let dupWarn = row.dupWarn ? 1 : 0;
  if (b.dupWarn !== undefined) dupWarn = b.dupWarn ? 1 : 0;   // dispatch confirmed it's NOT a duplicate → clear the flag
  db.prepare(`UPDATE pods SET stopNumber = ?, docType = ?, receiverId = ?, receiverName = ?, salesRepUserId = ?, dupWarn = ? WHERE id = ?`)
    .run(stopNumber, docType, receiverId, receiverName, salesRepUserId, dupWarn, row.id);
  res.json({ ok: true });
});

// ---- MARK READY FOR DRIVER: release a dispatch-built document so the driver can sign it. ----
// ---- "Send to driver again": redo a signed stop. The driver gets a fresh, unsigned copy of the same stop (the
// clean original kept at signing, with its signature boxes); the signed copy stays. When the redo is signed, both
// copies wait for dispatch to pick one (POST /:id/keep) and the customer copy is held until then. ----
router.post('/:id/send-again', requireAuth, express.json(), (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  if (row.status !== 'signed' && row.status !== 'emailed') return res.status(409).json({ error: 'Only a signed document can be sent to the driver again' });
  if (row.pickPending) return res.status(409).json({ error: 'Pick which signed copy to keep first' });
  if (db.prepare(`SELECT id FROM pods WHERE redoOf = ? AND status IN ('prepared','awaiting_build')`).get(row.id)) return res.status(409).json({ error: 'This stop is already out with the driver to sign again' });
  const load = row.loadId ? db.prepare(`SELECT * FROM loads WHERE id = ?`).get(row.loadId) : null;
  // Which driver: the one picked, else whoever signed it, else the stop's / load's driver.
  let drv = null;
  const pick = String((req.body && req.body.driverId) || '').trim();
  const allowedOrgs = new Set([row.orgId, load && load.orgId, load && load.carrierId, load && load.brokerId].filter(Boolean).map(String));
  for (const cand of [pick, row.signedByDriverId, row.assignedDriverId]) {
    if (!cand) continue;
    const d = db.prepare(`SELECT * FROM drivers WHERE id = ? AND active = 1`).get(cand);
    if (d && allowedOrgs.has(String(d.orgId || ''))) { drv = d; break; }
    if (cand === pick) return res.status(400).json({ error: 'That driver is not on this load’s account or its carrier/broker' });
  }
  // Start from the clean original when we kept one; older documents only have the signed copy.
  const fromOriginal = !!(row.originalFile && fs.existsSync(row.originalFile));
  const src = fromOriginal ? row.originalFile : row.filepath;
  if (!src || !fs.existsSync(src)) return res.status(410).json({ error: 'The document file is missing, so it can’t be sent again' });
  let fields = '[]';
  if (fromOriginal) { try { const f = JSON.parse(row.originalFields || '[]'); if (Array.isArray(f) && f.length) fields = JSON.stringify(f); } catch (e) {} }
  // body.setup: dispatch wants to fix the boxes first — the redo waits on the signature setup page instead of
  // going straight to the driver (it keeps the old boxes as a starting point).
  const wantSetup = !!(req.body && req.body.setup);
  const hasBoxes = fields !== '[]' && !wantSetup;
  try {
    const newId = crypto.randomUUID();
    const newPath = path.join(DATA_DIR, 'pods', newId + '.pdf');
    fs.copyFileSync(src, newPath);
    db.prepare(`INSERT INTO pods (id, orgId, loadId, loadNumber, poNumber, consignee, receiverId, receiverName, stopNumber, salesRepUserId, docType, filename, filepath, sizeBytes, fields, recipients, status, assignedDriverId, assignedDriverName, redoOf, uploadedAt)
       VALUES (@id,@orgId,@loadId,@loadNumber,@poNumber,@consignee,@receiverId,@receiverName,@stopNumber,@salesRepUserId,@docType,@filename,@filepath,@sizeBytes,@fields,'[]',@status,@assignedDriverId,@assignedDriverName,@redoOf,@uploadedAt)`)
      .run({ id: newId, orgId: row.orgId || null, loadId: row.loadId || null, loadNumber: row.loadNumber || null, poNumber: row.poNumber || null,
        consignee: row.consignee || null, receiverId: row.receiverId || null, receiverName: row.receiverName || null, stopNumber: row.stopNumber || null,
        salesRepUserId: row.salesRepUserId || null, docType: row.docType || 'BOL', filename: row.filename || 'document.pdf', filepath: newPath,
        sizeBytes: fs.statSync(newPath).size, fields, status: hasBoxes ? 'prepared' : 'awaiting_build',
        assignedDriverId: drv ? drv.id : null, assignedDriverName: drv ? drv.name : null, redoOf: row.id, uploadedAt: Date.now() });
    try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'note',
      detail: (row.stopNumber ? 'Stop ' + row.stopNumber + ' — ' : '') + 'Sent to ' + (drv ? drv.name : 'the driver') + ' to sign again; the signed copy stays until dispatch picks which one to keep'
        + (hasBoxes ? '' : ' (signature boxes to be set up first)'), actor: req.user.email }); } catch (e) {}
    if (hasBoxes) { try { notify.notifyDriverReady(newId); } catch (e) {} }
    res.json({ ok: true, podId: newId, driver: drv ? drv.name : null, needsSetup: !hasBoxes, fromOriginal });
  } catch (e) { console.error('send-again', e.message); res.status(500).json({ error: 'Could not send it again' }); }
});

// ---- Cancel a redo that hasn't been signed yet: it comes off the driver's phone; the signed copy stays as is. ----
router.post('/:id/cancel-redo', requireAuth, (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  if (!row.redoOf || (row.status !== 'prepared' && row.status !== 'awaiting_build')) return res.status(409).json({ error: 'This isn’t a redo waiting on the driver' });
  db.prepare(`DELETE FROM pods WHERE id = ?`).run(row.id);
  if (row.filepath) { try { fs.unlinkSync(row.filepath); } catch (e) {} }
  try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'note',
    detail: (row.stopNumber ? 'Stop ' + row.stopNumber + ' — ' : '') + 'Redo cancelled; the first signed copy stays', actor: req.user.email }); } catch (e) {}
  res.json({ ok: true });
});

// ---- Keep this signed copy. Two signed copies of a stop (the first signing and its redo): the one kept stays the
// stop's document; the other is archived as not used (a mistake) — still viewable, never emailed or counted.
// Picking from a pending pair emails the kept copy to the customer if it hasn't gone out yet; swapping later
// ("Use this one instead") emails only when dispatch says so (body.email). ----
router.post('/:id/keep', requireAuth, express.json(), async (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  console.log('[keep] pod=' + req.params.id + ' by=' + (req.user && req.user.email) + ' found=' + !!row + ' status=' + (row && row.status) + ' redoOf=' + (row && row.redoOf) + ' pick=' + (row && row.pickPending));
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  const isDone = (p) => p && (p.status === 'signed' || p.status === 'emailed' || p.status === 'not_used');
  if (!isDone(row)) return res.status(409).json({ error: 'Only a signed copy can be kept' });
  let other = row.redoOf ? db.prepare(`SELECT * FROM pods WHERE id = ?`).get(row.redoOf) : null;
  if (!isDone(other)) other = db.prepare(`SELECT * FROM pods WHERE redoOf = ? AND status IN ('signed','emailed','not_used') ORDER BY signedAt DESC LIMIT 1`).get(row.id);
  if (!isDone(other)) return res.status(409).json({ error: 'There’s no other signed copy of this stop to choose between' });
  const wasPending = !!(row.pickPending || other.pickPending);
  const now = Date.now(), who = req.user.email || null;
  const keptStatus = row.status === 'not_used' ? (row.notUsedPrevStatus || 'signed') : row.status;
  db.transaction(() => {
    db.prepare(`UPDATE pods SET status = ?, pickPending = NULL, notUsedAt = NULL, notUsedBy = NULL, notUsedPrevStatus = NULL WHERE id = ?`).run(keptStatus, row.id);
    if (other.status !== 'not_used') db.prepare(`UPDATE pods SET notUsedPrevStatus = status, status = 'not_used', pickPending = NULL, notUsedAt = ?, notUsedBy = ?, emailNextRetryAt = NULL WHERE id = ?`).run(now, who, other.id);
    else db.prepare(`UPDATE pods SET pickPending = NULL WHERE id = ?`).run(other.id);
  })();
  const label = (p) => (p.redoOf ? 'the redo' : 'the first signing') + (p.signedAt ? ' (' + new Date(Number(p.signedAt)).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ')' : '');
  try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'note',
    detail: (row.stopNumber ? 'Stop ' + row.stopNumber + ' — ' : '') + 'Kept ' + label(row) + '; ' + label(other) + ' archived as not used', actor: who }); } catch (e) {}
  const sendNow = req.body && req.body.email === true ? true : (req.body && req.body.email === false ? false : (wasPending && keptStatus === 'signed'));
  // Answer right away; the customer copy goes out in the background (its result shows on the stop and in history).
  res.json({ ok: true, kept: row.id, archived: other.id, emailQueued: sendNow });
  if (sendNow) {
    const fresh = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(row.id);
    try { await emailRetry.resendPod(Object.assign({}, fresh, { emailFailedTo: null }), { manual: true, actor: who }); } catch (e) { console.error('keep: email', e.message); }
  }
  // Picking may finish the load — tell the Always-notify team once, the same as a normal last signature.
  try {
    const st = db.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN status IN ('signed','emailed') THEN 1 ELSE 0 END) AS done FROM pods WHERE loadId = ? AND status NOT IN ('parked','not_used')`).get(row.loadId);
    if (st && Number(st.total) > 0 && Number(st.done) === Number(st.total)) {
      const lr = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(row.loadId);
      if (lr && !lr.completeNotifiedAt) { db.prepare(`UPDATE loads SET completeNotifiedAt = ? WHERE id = ?`).run(Date.now(), lr.id); notify.notifyLoadComplete({ load: lr, poNumber: lr.poNumber }); }
    }
  } catch (e) {}
});

router.post('/:id/ready', requireAuth, (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  db.prepare(`UPDATE pods SET status = 'prepared' WHERE id = ?`).run(row.id);
  try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'prepared',
    detail: 'Marked ready for driver' + (row.assignedDriverName ? ' — ' + row.assignedDriverName : ''), actor: req.user.email }); } catch (e) {}
  try { notify.notifyDriverReady(row.id); } catch (e) {}   // email the assigned driver "ready to sign" (best-effort)
  res.json({ ok: true });
});

// ---- DELETE a document (remove a wrong/duplicate upload so a corrected one can be filed). ----
router.delete('/:id', requireAuth, requireCap('delete_loadsdocs'), (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  // If a driver was waiting on this doc (they uploaded it for dispatch, or it was assigned to them to sign),
  // leave them a notice — with WHO removed it — so it doesn't just silently vanish from their app. EXCEPT when
  // this delete is a REPLACEMENT (?replaced=1): the setup "Split into stops" flow creates per-stop docs and then
  // deletes the original combined upload — that's not a cancellation, so no "removed" alarm should reach the driver.
  const replaced = /^(1|true)$/i.test(String((req.query && req.query.replaced) || ''));
  // ?superseded=1 — the AI connector trimmed / split this document into new ones: no "removed" notice to the
  // driver (nothing was cancelled), but unlike ?replaced=1 the original goes to the recovery bin so it can be restored.
  const superseded = /^(1|true)$/i.test(String((req.query && req.query.superseded) || ''));
  try {
    const drvId = row.signedByDriverId || row.assignedDriverId || null;
    if (!replaced && !superseded && drvId && (row.status === 'awaiting_build' || row.status === 'prepared')) {
      db.prepare(`INSERT INTO driver_notices (id, driverId, orgId, kind, poNumber, loadNumber, message, actorName, actorEmail, seen, createdAt)
        VALUES (?,?,?,?,?,?,?,?,?,0,?)`).run(
        crypto.randomUUID(), drvId, row.orgId || null, 'removed', row.poNumber || null, row.loadNumber || null,
        (row.docType || 'Document') + (row.poNumber ? ' for PO ' + row.poNumber : '') + ' was removed by dispatch before it was set up.',
        req.user.name || null, req.user.email || null, Date.now());
    }
  } catch (e) {}
  // Recoverable delete: snapshot the document into the recovery bin and KEEP its file, so an admin can
  // restore it (retained per the app's retention window, then purged for good). EXCEPT a "split into stops"
  // replacement (?replaced=1) — that original combined upload is being superseded, not deleted by a person,
  // so it's hard-removed as before and doesn't clutter the recovery bin.
  if (replaced) {
    try { if (row.filepath && fs.existsSync(row.filepath)) fs.unlinkSync(row.filepath); } catch (e) {}
    db.prepare(`DELETE FROM pods WHERE id = ?`).run(row.id);
  } else {
    try { stashDoc(row, 'doc', req.user.email); } catch (e) { console.error('stashDoc', e.message); }
    db.prepare(`DELETE FROM pods WHERE id = ?`).run(row.id);   // file is intentionally kept for restore
  }
  try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'document_removed',
    detail: (row.docType || 'Document') + (replaced ? ' split into per-stop documents' : superseded ? ' trimmed / split by the AI connector — original kept in the recovery bin' : ' removed (recoverable)') + (row.stopNumber ? ' (Stop ' + row.stopNumber + ')' : '') + (row.filename ? ': ' + row.filename : ''), actor: req.user.email }); } catch (e) {}
  res.json({ ok: true });
});

// ---- DOWNLOAD the PDF. Session OR device key; same customer only. ----
router.get('/:id/file', requireAuthOrKey, async (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row) || !row || !fs.existsSync(row.filepath)) return res.status(404).json({ error: 'Not found' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${(row.filename || 'BOL').replace(/[^\w.\- ]+/g, '_')}.pdf"`);
  // The file on disk is replaced in place when dispatch crops/cleans a page (same URL, new bytes), so never let the
  // browser serve a stale cached copy — otherwise a just-cropped document shows up uncropped on the next screen.
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  // For a FINAL (signed) document, append the pickup/delivery proof photos as pages so they travel with the BOL.
  // combinedPodBytes returns null for anything else (or when there are no photos) — then we stream the raw file.
  let combined = null;
  try { combined = await combinedPodBytes(row); } catch (e) {}
  if (combined && combined.length) { const buf = Buffer.from(combined); res.setHeader('Content-Length', buf.length); return res.end(buf); }
  fs.createReadStream(row.filepath).pipe(res);
});

// ---- ASSIGN a prepared document to a specific driver → it appears as a load in that driver's app. Admin/super. ----
router.post('/:id/assign-driver', requireAuth, express.json(), (req, res) => {
  if (req.user.role !== 'superadmin' && req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  const pod = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, pod)) return res.status(404).json({ error: 'Document not found' });
  // Once a document is signed (or its copy emailed) it's a completed legal record — the driver who signed it
  // can no longer be changed. Guarded on the server so no stale UI can reassign a finished document.
  if (pod.status === 'signed' || pod.status === 'emailed') return res.status(409).json({ error: 'This document is already signed and completed — the driver can no longer be changed.' });
  const driverId = (req.body && req.body.driverId || '').trim();
  if (!driverId) {   // clear assignment
    db.prepare(`UPDATE pods SET assignedDriverId = NULL, assignedDriverName = NULL WHERE id = ?`).run(pod.id);
    return res.json({ ok: true, assignedDriverId: null, assignedDriverName: null });
  }
  const drv = db.prepare(`SELECT * FROM drivers WHERE id = ? AND active = 1`).get(driverId);
  if (!drv) return res.status(400).json({ error: 'That driver is not on this account' });
  // The driver must belong to an org connected to this document's load — its owner (customer), its assigned
  // carrier, or its broker. A carrier's driver signs the customer's load, so their orgs legitimately differ.
  const asgLoad = pod.loadId ? db.prepare(`SELECT orgId, carrierId, brokerId FROM loads WHERE id = ?`).get(pod.loadId) : null;
  const allowedOrgs = new Set([pod.orgId, asgLoad && asgLoad.orgId, asgLoad && asgLoad.carrierId, asgLoad && asgLoad.brokerId].filter(Boolean).map(String));
  if (!allowedOrgs.has(String(drv.orgId || ''))) return res.status(400).json({ error: 'That driver is not on this load’s account or its assigned carrier/broker' });
  // Re-assigning makes it active again on the new driver's list.
  db.prepare(`UPDATE pods SET assignedDriverId = ?, assignedDriverName = ?, assignedFulfilledAt = NULL WHERE id = ?`).run(drv.id, drv.name, pod.id);
  logEvent({ orgId: pod.orgId, loadId: pod.loadId, poNumber: pod.poNumber, type: 'assigned_driver', detail: 'Assigned to driver ' + drv.name, actor: req.user.email });
  try { notify.notifyDriverReady(pod.id); } catch (e) {}   // if it's already set up (prepared), tell the newly-assigned driver
  res.json({ ok: true, assignedDriverId: drv.id, assignedDriverName: drv.name });
});

// ---- Dispatcher REJECTS a page of a driver's upload and asks them to re-shoot just that page. ----
// The document goes back to the driver's phone flagged "re-shoot page N"; it returns here once they resubmit.
router.post('/:id/reject-page', requireAuth, express.json(), (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  if (row.status === 'signed' || row.status === 'emailed') return res.status(409).json({ error: 'This document is already signed — a page can’t be sent back.' });
  const page = Math.max(1, parseInt((req.body && req.body.page) || 0, 10) || 0);
  if (!page) return res.status(400).json({ error: 'Which page should be re-shot?' });
  const reason = String((req.body && req.body.reason) || '').trim().slice(0, 400);
  // It has to land on a specific driver's phone — use the assigned driver, or the load's driver name.
  const load = row.loadId ? db.prepare(`SELECT driverName FROM loads WHERE id = ?`).get(row.loadId) : null;
  const drvId = row.assignedDriverId || row.signedByDriverId || null;
  const drvName = row.assignedDriverName || (load && load.driverName) || null;
  if (!drvId && !drvName) return res.status(409).json({ error: 'Assign a driver to this load first, so they can re-shoot the page.' });
  // Note: when the dispatcher chose to "set aside" the page, the client sends ONLY that one rejected page to
  // /park-page (built with PDF tools in the browser) — so the set-aside copy holds just the rejected image, not the
  // whole document. This endpoint only marks the original for re-upload.
  db.prepare(`UPDATE pods SET status = 'needs_reupload', rejectedPage = ?, rejectReason = ?, rejectedAt = ?, rejectedBy = ?, assignedFulfilledAt = NULL WHERE id = ?`)
    .run(page, reason || null, Date.now(), req.user.email || null, row.id);
  try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'note',
    detail: 'Page ' + page + ' sent back to the driver to re-shoot' + (reason ? ': ' + reason : ''), actor: req.user.email }); } catch (e) {}
  // Leave the driver an in-app notice as well.
  try {
    if (drvId) db.prepare(`INSERT INTO driver_notices (id, driverId, orgId, kind, poNumber, loadNumber, message, actorName, actorEmail, seen, createdAt)
      VALUES (?,?,?,?,?,?,?,?,?,0,?)`).run(crypto.randomUUID(), drvId, row.orgId || null, 'reupload', row.poNumber || null, row.loadNumber || null,
      'Dispatch asked you to re-shoot page ' + page + ' of ' + (row.docType || 'the document') + (row.poNumber ? ' for PO ' + row.poNumber : '') + (reason ? ': ' + reason : '') + '.',
      req.user.name || null, req.user.email || null, Date.now());
  } catch (e) {}
  try { notify.notifyDriverReupload(row.id); } catch (e) {}   // email the driver (best-effort)
  res.json({ ok: true });
});

// ---- Paper BOL: ask the driver for a NEW PHOTO of the signed BOL (blurry, cut off, wrong page). There's nothing to
// re-sign on the phone, so the photo goes to the recovery bin (restorable) and the stop goes back on the driver's phone
// as "Photo of the POD"; the new photo files as the stop's signed POD like the first one. The driver gets a notice. ----
router.post('/:id/retake-photo', requireAuth, express.json(), (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  if (!row.paperSigned) return res.status(409).json({ error: 'This isn’t a photo of a paper BOL — use “Have driver re-sign” instead.' });
  const reason = String((req.body && req.body.reason) || '').trim().slice(0, 400);
  const load = row.loadId ? db.prepare(`SELECT * FROM loads WHERE id = ?`).get(row.loadId) : null;
  const drvId = row.signedByDriverId || row.assignedDriverId || (load && load.assignedDriverId) || null;
  try { stashDoc(row, 'doc', req.user.email); } catch (e) { console.error('retake stashDoc', e.message); }
  db.prepare(`DELETE FROM pods WHERE id = ?`).run(row.id);
  if (load) { try { db.prepare(`UPDATE loads SET completeNotifiedAt = NULL WHERE id = ?`).run(load.id); } catch (e) {} }
  const stop = row.stopNumber ? ' (stop ' + row.stopNumber + ')' : '';
  try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'note',
    detail: 'Asked the driver for a new photo of the signed BOL' + stop + (reason ? ': ' + reason : '') + ' — the old photo is in the recovery bin', actor: req.user.email }); } catch (e) {}
  try {
    if (drvId) db.prepare(`INSERT INTO driver_notices (id, driverId, orgId, kind, poNumber, loadNumber, message, actorName, actorEmail, seen, createdAt)
      VALUES (?,?,?,?,?,?,?,?,?,0,?)`).run(crypto.randomUUID(), drvId, row.orgId || null, 'reupload', row.poNumber || null, row.loadNumber || null,
      'Dispatch needs a new photo of the signed BOL' + (row.poNumber ? ' for PO ' + row.poNumber : '') + stop + (reason ? ': ' + reason : '') + '. Open the load and tap “Photo of the POD”.',
      req.user.name || null, req.user.email || null, Date.now());
  } catch (e) {}
  res.json({ ok: true });
});

// ---- Driver RE-UPLOADS a corrected document after dispatch asked them to re-shoot a page. Device key. ----
router.post('/:id/reupload', requireApiKey, enforceDriverPin, raw, (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  // The device key must belong to an org connected to this document (its owner, or the assigned carrier/broker).
  const load = row.loadId ? db.prepare(`SELECT * FROM loads WHERE id = ?`).get(row.loadId) : null;
  const allowed = new Set([row.orgId, load && load.orgId, load && load.carrierId, load && load.brokerId].filter(Boolean).map(String));
  if (!allowed.has(String((req.org && req.org.id) || ''))) return res.status(403).json({ error: 'Not your document' });
  if (row.status !== 'needs_reupload') return res.status(409).json({ error: 'This document isn’t waiting for a re-upload.' });
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'Empty document body' });
  if (req.body.slice(0, 5).toString('latin1') !== '%PDF-') return res.status(415).json({ error: 'That file is not a PDF' });
  try { fs.writeFileSync(row.filepath, req.body); } catch (e) { return res.status(500).json({ error: 'Could not save the file' }); }
  // Back to dispatch to review / set up signatures. Clear the rejection; keep the driver assignment.
  db.prepare(`UPDATE pods SET status = 'awaiting_build', rejectedPage = NULL, rejectReason = NULL, rejectedAt = NULL, rejectedBy = NULL, sizeBytes = ?, uploadedAt = ? WHERE id = ?`)
    .run(req.body.length, Date.now(), row.id);
  const drvName = (req.driver && req.driver.name) || row.assignedDriverName || null;
  const reAppBuild = (req.headers['x-pod-app-build'] || '').trim().slice(0, 40);
  try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'document_uploaded',
    detail: 'Driver re-shot page ' + (row.rejectedPage || '') + ' and resubmitted' + (drvName ? ' — ' + drvName : '') + (reAppBuild ? ' · driver app build ' + reAppBuild : ''), actor: drvName || 'driver' }); } catch (e) {}
  try { if (load) notify.notifyDriverUploaded({ load, poNumber: row.poNumber, driverName: drvName }); } catch (e) {}
  res.json({ ok: true, podId: row.id });
});

// ---- Replace a document's FILE in place (e.g. after cropping its pages on the signature-setup page). ----
// Clears any placed signature fields, since cropping changes page geometry and old coordinates would be wrong.
router.post('/:id/replace-file', requireAuth, raw, (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  if (row.status === 'signed' || row.status === 'emailed') return res.status(409).json({ error: 'This document is already signed — its pages can’t be changed.' });
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'Empty document body' });
  if (req.body.slice(0, 5).toString('latin1') !== '%PDF-') return res.status(415).json({ error: 'That file is not a PDF' });
  try { fs.writeFileSync(row.filepath, req.body); } catch (e) { return res.status(500).json({ error: 'Could not save the file' }); }
  db.prepare(`UPDATE pods SET sizeBytes = ?, fields = '[]', uploadedAt = ? WHERE id = ?`).run(req.body.length, Date.now(), row.id);
  try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'note',
    detail: (row.docType || 'Document') + ' pages cropped by dispatch', actor: req.user.email }); } catch (e) {}
  res.json({ ok: true });
});

// ---- A phone photo cleaned up on the way in: switch to the photo as it came (or back to the cleaned-up one) ----
router.post('/:id/photo-original', requireAuth, express.json(), (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  if (!row.photoOrigFile || !fs.existsSync(row.photoOrigFile)) return res.status(404).json({ error: 'There’s no other version of this document.' });
  if (row.status === 'prepared') return res.status(409).json({ error: 'Its signatures are already set up on this version. Take it back to setup first.' });
  const useOrig = !(req.body && req.body.cleaned);   // {cleaned:true} = back to the cleaned-up one
  if (!!row.photoUsingOrig === useOrig) return res.json({ ok: true, usingOriginal: useOrig });
  // the two files trade places, so whatever reads the document's file gets the chosen one
  const tmp = row.filepath + '.swap';
  try { fs.renameSync(row.filepath, tmp); fs.renameSync(row.photoOrigFile, row.filepath); fs.renameSync(tmp, row.photoOrigFile); }
  catch (e) { console.error('photo-original', e.message); return res.status(500).json({ error: 'Could not switch the file' }); }
  db.prepare(`UPDATE pods SET photoUsingOrig = ?, sizeBytes = ? WHERE id = ?`).run(useOrig ? 1 : 0, fs.statSync(row.filepath).size, row.id);
  logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'note',
    detail: (row.docType || 'Document') + (useOrig ? ': switched back to the photo as it came in (not cleaned up)' : ': switched to the cleaned-up photo'), actor: req.user.email || req.user.name });
  res.json({ ok: true, usingOriginal: useOrig });
});

// ---- The driver's full camera picture of each page (shrunk), sent by the app right after the document itself ----
// Proof the phone sent the document: its own client id for it, within a day of the upload. Never shown to drivers.
const FULL_PHOTO_DAYS = 60;
router.post('/:id/full-photo', requireApiKey, raw, (req, res) => {
  const row = db.prepare(`SELECT id, orgId, loadId, poNumber, clientId, uploadedAt, filepath, photoFullFile FROM pods WHERE id = ?`).get(req.params.id);
  const cid = String(req.headers['x-pod-clientid'] || '').trim();
  if (!row || !cid || row.clientId !== cid || Date.now() - (row.uploadedAt || 0) > 86400000) return res.status(404).json({ error: 'Not found' });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 100 || buf.slice(0, 5).toString() !== '%PDF-') return res.status(400).json({ error: 'Send the photos as a PDF' });
  if (row.photoFullFile && fs.existsSync(row.photoFullFile)) return res.json({ ok: true, already: true });
  const file = path.join(DATA_DIR, 'pods', row.id + '.full.pdf');
  try { fs.writeFileSync(file, buf); } catch (e) { console.error('full-photo', e.message); return res.status(500).json({ error: 'Could not save it' }); }
  db.prepare(`UPDATE pods SET photoFullFile = ?, photoFullAt = ? WHERE id = ?`).run(file, Date.now(), row.id);
  res.json({ ok: true, bytes: buf.length });
});
// Dispatch opens it from the document's row ("Full photo")
router.get('/:id/full-photo', requireAuth, (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row) || !row || !row.photoFullFile || !fs.existsSync(row.photoFullFile)) return res.status(404).json({ error: 'The full photo isn’t kept for this document (only for 60 days, and only for pages scanned on the phone).' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${('Full photo - ' + (row.filename || 'BOL')).replace(/[^\w.\- ]+/g, '_')}.pdf"`);
  res.setHeader('Cache-Control', 'private, no-store');
  fs.createReadStream(row.photoFullFile).pipe(res);
});
// Delete full photos older than 60 days (and any left behind by a deleted document). Runs at start-up and twice a day.
function purgeFullPhotos(now = Date.now()) {
  const cut = now - FULL_PHOTO_DAYS * 86400000;
  let n = 0;
  try {
    for (const r of db.prepare(`SELECT id, photoFullFile FROM pods WHERE photoFullFile IS NOT NULL AND photoFullAt < ?`).all(cut)) {
      try { fs.unlinkSync(r.photoFullFile); } catch (e) {}
      db.prepare(`UPDATE pods SET photoFullFile = NULL, photoFullAt = NULL WHERE id = ?`).run(r.id); n++;
    }
    const dir = path.join(DATA_DIR, 'pods');
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.full.pdf')) continue;
      const fp = path.join(dir, f);
      try { if (fs.statSync(fp).mtimeMs < cut) { fs.unlinkSync(fp); n++; } } catch (e) {}
    }
  } catch (e) { console.error('purgeFullPhotos', e.message); }
  return n;
}
if (process.env.NODE_ENV !== 'test') {
  setTimeout(() => purgeFullPhotos(), 60000).unref();
  setInterval(() => purgeFullPhotos(), 12 * 3600000).unref();
}

// ---- RESTORE a "set aside" (parked) document back into play. Dispatcher-only, explicit action. ----
// Parked docs are never sent to a driver; restoring makes it an active awaiting_build document the dispatcher can
// then crop / split / set up signatures on as normal. Nothing reaches the driver until they do that.
router.post('/:id/restore-parked', requireAuth, express.json(), (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  if (row.status !== 'parked') return res.status(409).json({ error: 'This document isn’t set aside.' });
  // Bring it back as a dispatch-side document to set up; never auto-assign a driver here.
  db.prepare(`UPDATE pods SET status = 'awaiting_build', parkedReason = NULL, parkedAt = NULL, assignedDriverId = NULL, assignedDriverName = NULL, assignedFulfilledAt = NULL WHERE id = ?`).run(row.id);
  try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'note',
    detail: (row.docType || 'Document') + ' restored from set-aside' + (row.stopNumber ? ' (Stop ' + row.stopNumber + ')' : ''), actor: req.user.email }); } catch (e) {}
  res.json({ ok: true, podId: row.id });
});

// ---- SET ASIDE just the rejected page. The browser extracts the single rejected page into its own PDF and posts
// it here, so the set-aside copy holds ONLY that page (not the whole document). Creates a parked pod (never sent to
// a driver, not active) linked to the original. Called alongside /reject-page when "keep set aside" is checked. ----
router.post('/:id/park-page', requireAuth, raw, (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'Empty document body' });
  if (req.body.slice(0, 5).toString('latin1') !== '%PDF-') return res.status(415).json({ error: 'That file is not a PDF' });
  const page = Math.max(1, parseInt(req.headers['x-page'] || '1', 10) || 1);
  let reason = ''; try { reason = decodeURIComponent(String(req.headers['x-reason'] || '')); } catch (e) { reason = String(req.headers['x-reason'] || ''); }
  reason = reason.trim().slice(0, 400);
  try {
    const newId = crypto.randomUUID();
    const newPath = path.join(DATA_DIR, 'pods', newId + '.pdf');
    fs.writeFileSync(newPath, req.body);
    const parkName = String(row.filename || 'document.pdf').replace(/\.pdf$/i, '') + ' (set aside — page ' + page + ').pdf';
    db.prepare(`INSERT INTO pods (id, orgId, loadId, loadNumber, poNumber, consignee, receiverId, receiverName, stopNumber, salesRepUserId, docType, filename, filepath, sizeBytes, fields, recipients, signedAt, status, parkedReason, parkedAt, parkedFromPodId, uploadedAt)
       VALUES (@id,@orgId,@loadId,@loadNumber,@poNumber,@consignee,@receiverId,@receiverName,@stopNumber,@salesRepUserId,@docType,@filename,@filepath,@sizeBytes,'[]','[]',@signedAt,'parked',@parkedReason,@parkedAt,@parkedFromPodId,@uploadedAt)`)
      .run({ id: newId, orgId: row.orgId || null, loadId: row.loadId || null, loadNumber: row.loadNumber || null,
        poNumber: row.poNumber || null, consignee: row.consignee || null, receiverId: row.receiverId || null,
        receiverName: row.receiverName || null, stopNumber: row.stopNumber || null, salesRepUserId: row.salesRepUserId || null,
        docType: row.docType || 'BOL', filename: parkName, filepath: newPath, sizeBytes: req.body.length,
        signedAt: Date.now(), parkedReason: reason || ('Set aside — page ' + page + ' sent back to re-shoot'),
        parkedAt: Date.now(), parkedFromPodId: row.id, uploadedAt: Date.now() });
    try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'note',
      detail: 'Page ' + page + ' set aside on the load before sending it back to re-shoot', actor: req.user.email }); } catch (e) {}
    res.json({ ok: true, podId: newId });
  } catch (e) { console.error('park-page', e.message); res.status(500).json({ error: 'Could not set the page aside' }); }
});

// ---- Reject just ONE page of a MULTI-page upload WITHOUT freezing the whole document. ----
// The browser splits the upload: it posts the GOOD pages back to /replace-file (so the original document keeps them
// and stays active for the dispatcher to work), and posts the single rejected page HERE. This creates a NEW, separate
// document that lands on the driver's phone flagged "re-shoot" — so one bad page no longer blocks the good ones.
// The re-shot page returns (via /reupload) as its own one-page document, not merged back into the original.
router.post('/:id/reshoot-page', requireAuth, raw, (req, res) => {
  const row = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!canAccess(req, row)) return res.status(404).json({ error: 'Not found' });
  if (row.status === 'signed' || row.status === 'emailed') return res.status(409).json({ error: 'This document is already signed — a page can’t be sent back.' });
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'Empty document body' });
  if (req.body.slice(0, 5).toString('latin1') !== '%PDF-') return res.status(415).json({ error: 'That file is not a PDF' });
  const page = Math.max(1, parseInt(req.headers['x-page'] || '1', 10) || 1);
  let reason = ''; try { reason = decodeURIComponent(String(req.headers['x-reason'] || '')); } catch (e) { reason = String(req.headers['x-reason'] || ''); }
  reason = reason.trim().slice(0, 400);
  // The re-shoot has to land on a specific driver's phone — use the assigned driver, or the load's driver name.
  const load = row.loadId ? db.prepare(`SELECT driverName FROM loads WHERE id = ?`).get(row.loadId) : null;
  const drvId = row.assignedDriverId || row.signedByDriverId || null;
  const drvName = row.assignedDriverName || (load && load.driverName) || null;
  if (!drvId && !drvName) return res.status(409).json({ error: 'Assign a driver to this load first, so they can re-shoot the page.' });
  try {
    const newId = crypto.randomUUID();
    const newPath = path.join(DATA_DIR, 'pods', newId + '.pdf');
    fs.writeFileSync(newPath, req.body);
    const reName = String(row.filename || 'document.pdf').replace(/\.pdf$/i, '') + ' (re-shoot page ' + page + ').pdf';
    db.prepare(`INSERT INTO pods (id, orgId, loadId, loadNumber, poNumber, consignee, receiverId, receiverName, stopNumber, salesRepUserId, docType, filename, filepath, sizeBytes, fields, recipients, status, rejectedPage, rejectReason, rejectedAt, rejectedBy, assignedDriverId, assignedDriverName, uploadedAt)
       VALUES (@id,@orgId,@loadId,@loadNumber,@poNumber,@consignee,@receiverId,@receiverName,@stopNumber,@salesRepUserId,@docType,@filename,@filepath,@sizeBytes,'[]','[]','needs_reupload',1,@rejectReason,@rejectedAt,@rejectedBy,@assignedDriverId,@assignedDriverName,@uploadedAt)`)
      .run({ id: newId, orgId: row.orgId || null, loadId: row.loadId || null, loadNumber: row.loadNumber || null,
        poNumber: row.poNumber || null, consignee: row.consignee || null, receiverId: row.receiverId || null,
        receiverName: row.receiverName || null, stopNumber: row.stopNumber || null, salesRepUserId: row.salesRepUserId || null,
        docType: row.docType || 'BOL', filename: reName, filepath: newPath, sizeBytes: req.body.length,
        rejectReason: reason || null, rejectedAt: Date.now(), rejectedBy: req.user.email || null,
        assignedDriverId: row.assignedDriverId || null, assignedDriverName: row.assignedDriverName || null, uploadedAt: Date.now() });
    try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'note',
      detail: 'Page ' + page + ' sent back to the driver to re-shoot (the rest of the document stays on the load)' + (reason ? ': ' + reason : ''), actor: req.user.email }); } catch (e) {}
    try {
      if (drvId) db.prepare(`INSERT INTO driver_notices (id, driverId, orgId, kind, poNumber, loadNumber, message, actorName, actorEmail, seen, createdAt)
        VALUES (?,?,?,?,?,?,?,?,?,0,?)`).run(crypto.randomUUID(), drvId, row.orgId || null, 'reupload', row.poNumber || null, row.loadNumber || null,
        'Dispatch asked you to re-shoot a page of ' + (row.docType || 'the document') + (row.poNumber ? ' for PO ' + row.poNumber : '') + (reason ? ': ' + reason : '') + '.',
        req.user.name || null, req.user.email || null, Date.now());
    } catch (e) {}
    try { notify.notifyDriverReupload(newId); } catch (e) {}
    res.json({ ok: true, podId: newId });
  } catch (e) { console.error('reshoot-page', e.message); res.status(500).json({ error: 'Could not send the page back' }); }
});

// ---- Office files a BOL that was already signed (paper copy the carrier sent in, a scan from the AP inbox) ----
// Puts the PDF on the load's stop as its signed paper BOL. An unsigned document still on that stop (the ePOD BOL the
// driver never signed, one waiting for setup) is set aside as "not used" so it leaves the driver's phone; a stop that
// already has a signed copy is refused. email=false skips the signed-copy email (AP already has it).
async function fileSignedBol({ load, buf, stop, filename, signedAt, note, actor, email = true, cleaned = null }) {
  const bad = (status, msg) => Object.assign(new Error(msg), { status });
  if (!load) throw bad(404, 'Load not found');
  if (!buf || !buf.length) throw bad(400, 'Empty file');
  if (buf.slice(0, 5).toString('latin1') !== '%PDF-') throw bad(415, 'That file is not a PDF');
  stop = Math.max(1, parseInt(stop, 10) || 1);
  const onStop = db.prepare(`SELECT id, status FROM pods WHERE loadId = ? AND COALESCE(stopNumber, 1) = ? AND status NOT IN ('parked','not_used')`).all(load.id, stop);
  if (onStop.some(p => p.status === 'signed' || p.status === 'emailed')) throw bad(409, 'Stop ' + stop + ' on load ' + (load.loadNumber || load.poNumber) + ' already has a signed copy.');
  // a phone photo of the signed paper: cropped, squared up and sharpened before it's filed and emailed
  if (!cleaned) { cleaned = await cleanIncoming(buf); buf = cleaned.buf; }
  const who = actor || 'dispatch', now = Date.now(), at = Number(signedAt) || now;
  const id = crypto.randomUUID(), filepath = path.join(DATA_DIR, 'pods', id + '.pdf');
  fs.writeFileSync(filepath, buf);
  const name = String(filename || ('BOL ' + (load.loadNumber || load.poNumber || '') + '.pdf')).slice(0, 120);
  const setAside = onStop.length;
  db.transaction(() => {
    for (const p of onStop) db.prepare(`UPDATE pods SET notUsedPrevStatus = status, status = 'not_used', notUsedAt = ?, notUsedBy = ? WHERE id = ?`).run(now, who, p.id);
    db.prepare(`INSERT INTO pods (id, orgId, loadId, loadNumber, poNumber, consignee, stopNumber, docType, filename, filepath, sizeBytes, fields, recipients, signedAt, status, paperSigned, uploadedAt)
       VALUES (?,?,?,?,?,?,?, 'BOL', ?,?,?, '[]','[]', ?, 'signed', 1, ?)`)
      .run(id, load.orgId || null, load.id, load.loadNumber || null, load.poNumber || null, load.consignee || null, stop, name, filepath, buf.length, at, now);
  })();
  const cleanNote = keepPhotoOriginal(id, filepath, cleaned);
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'signed',
    detail: 'Signed BOL filed by the office' + (stop > 1 ? ' (Stop ' + stop + ')' : '') + ': ' + name + (note ? ' · ' + note : '') + cleanNote +
      (setAside ? ' · the unsigned BOL on this stop was set aside as not used' : '') + (email ? '' : ' · not emailed'), actor: who });
  const fresh = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(id);
  let recipients = [];
  if (email) {
    recipients = signedPodRecipients(id, load, load.orgId, []);
    const meta = { orgId: fresh.orgId, poNumber: fresh.poNumber, loadNumber: fresh.loadNumber, consignee: fresh.consignee, docType: 'BOL', filename: name, signedAt: at };
    emailSignedPod({ id, load, orgId: load.orgId, meta, filepath, allRecipients: recipients, actor: who }).catch(e => console.error('signed-bol email', e.message));
  }
  return { podId: id, stop, setAside, emailed: !!email && recipients.length > 0, recipients };
}
// Portal: POST the PDF with X-Load (load id), optional X-Stop, X-Filename, X-Signed-Date (YYYY-MM-DD), X-No-Email: 1
router.post('/office-signed', requireAuth, raw, async (req, res) => {
  try {
    if (!['admin', 'dispatcher', 'superadmin'].includes(req.user.role)) return res.status(403).json({ error: 'Not allowed' });
    const dec = decoder(req.headers), h = req.headers;
    const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get((dec(h['x-load']) || '').trim());
    const my = req.user.orgId || null;
    // The carrier on the load may file its signed BOL too (their dispatcher has the delivered paperwork)
    if (!load || (!isSuperReq(req) && [load.orgId, load.brokerId, load.carrierId].indexOf(my) < 0)) return res.status(404).json({ error: 'Load not found' });
    const d = (dec(h['x-signed-date']) || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const out = await fileSignedBol({ load, buf: req.body, stop: dec(h['x-stop']), filename: dec(h['x-filename']), signedAt: d ? Date.UTC(+d[1], +d[2] - 1, +d[3], 18) : null,
      actor: req.user.email || req.user.name, email: !/^(1|true|yes)$/i.test(String(h['x-no-email'] || '')) });
    res.json(Object.assign({ ok: true }, out));
  } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); console.error('office-signed', e); res.status(500).json({ error: 'Could not file the signed BOL' }); }
});

router.canAccess = canAccess;
router.fileSignedBol = fileSignedBol;
router.addPickupPhotos = addPickupPhotos;
router.combinedPodBytes = combinedPodBytes;   // used by emailretry.js to resend   // shared with the AI placement routes (aiplace.js)
module.exports = router;
module.exports.signedPodRecipients = signedPodRecipients;
module.exports.jpegsInPdf = jpegsInPdf;   // tests: pull the camera photos back out of a driver's PDF   // tests: who a signed stop is emailed to
module.exports.purgeFullPhotos = purgeFullPhotos;
