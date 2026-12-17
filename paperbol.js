// Paper BOL for the driver: on a paper-BOL load, dispatch (or FMS) puts the shipping papers (the BOL the shipper or
// the broker made) on the load, and the driver opens it from Load info on the phone to show, download or print.
// It is NOT a document to sign: on an ePOD load the BOL is set up for signatures instead (pods), so this is only
// kept and shown for paper loads. One per load; a new one replaces the old. Kept in DATA_DIR/paper-bols/<loadId>.pdf.
const express = require('express');
const fs = require('fs');
const path = require('path');
const { db, DATA_DIR } = require('./db');
const { requireAuth, resolveKey } = require('./auth');
const { logEvent } = require('./events');

for (const c of ['paperBolAt INTEGER', 'paperBolName TEXT', 'paperBolBy TEXT']) { try { db.exec(`ALTER TABLE loads ADD COLUMN ${c}`); } catch (e) {} }

const dir = () => path.join(DATA_DIR, 'paper-bols');
const fileFor = id => { const k = String(id || '').replace(/[^A-Za-z0-9-]/g, ''); if (!k) throw new Error('No load id'); return path.join(dir(), k + '.pdf'); };   // load ids are UUIDs
const actorOf = req => req.user.email || req.user.name || 'admin';
const cleanName = (v, ref) => (String(v || '').replace(/[^\w .()#-]/g, '').trim().slice(0, 80) || `BOL ${ref || ''}`.trim()).replace(/(\.pdf)?$/i, '.pdf');

// Same rule as the load screens: the load's own company, its broker or its carrier
function accessibleLoad(req, id) {
  const load = db.prepare('SELECT * FROM loads WHERE id = ?').get(id);
  if (!load) return null;
  if (req.user.role === 'superadmin') return load;
  const my = req.user.orgId || null;
  return [load.orgId, load.brokerId, load.carrierId].some(x => (x || null) === my) ? load : null;
}

// ---- dispatch / FMS: put the paper BOL on a load (raw PDF body), or take it off ----
const router = express.Router();
router.put('/:id/paper-bol', requireAuth, express.raw({ type: 'application/pdf', limit: '20mb' }), (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  if (load.podMode !== 'paper') return res.status(400).json({ error: 'Only for paper-BOL loads: on an ePOD load the BOL is set up for signatures' });
  const buf = Buffer.isBuffer(req.body) ? req.body : null;
  if (!buf || buf.length < 8 || buf.slice(0, 5).toString() !== '%PDF-') return res.status(400).json({ error: 'Send the BOL as a PDF' });
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(fileFor(load.id), buf);
  const name = cleanName(decodeURIComponent(String(req.get('x-filename') || '')), load.poNumber), had = !!load.paperBolAt;
  db.prepare('UPDATE loads SET paperBolAt = ?, paperBolName = ?, paperBolBy = ? WHERE id = ?').run(Date.now(), name, actorOf(req), load.id);
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'updated', detail: `${had ? 'BOL for the driver replaced' : 'BOL added for the driver'} (${name}): in Load info on the driver's phone to show or print`, actor: actorOf(req) });
  res.json({ ok: true, name, size: buf.length });
});
router.delete('/:id/paper-bol', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  try { fs.rmSync(fileFor(load.id), { force: true }); } catch (e) {}
  db.prepare('UPDATE loads SET paperBolAt = NULL, paperBolName = NULL, paperBolBy = NULL WHERE id = ?').run(load.id);
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'updated', detail: 'BOL for the driver removed', actor: actorOf(req) });
  res.json({ ok: true });
});
// Dispatch opens what the driver sees
router.get('/:id/paper-bol.pdf', requireAuth, (req, res) => {
  const load = accessibleLoad(req, req.params.id);
  if (!load || !load.paperBolAt || !fs.existsSync(fileFor(load.id))) return res.status(404).json({ error: 'No BOL for the driver on this load' });
  sendPdf(res, load, req.query.download);
});

// ---- the driver: open it from Load info (their link's cookie, or the app's key header) ----
const driverRouter = express.Router();
driverRouter.get('/my-loads/:loadId/bol.pdf', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).type('text').send('Open your HaulProof link first, then tap the BOL again.');
  const load = db.prepare('SELECT * FROM loads WHERE id = ?').get(req.params.loadId);
  if (!load || load.assignedDriverId !== r.driver.id) return res.status(404).type('text').send('This load is not on your list.');
  if (!load.paperBolAt || !fs.existsSync(fileFor(load.id))) return res.status(404).type('text').send('No BOL on this load yet. Ask dispatch.');
  sendPdf(res, load, req.query.download);
});
function sendPdf(res, load, download) {
  res.set('Cache-Control', 'private, no-store');
  res.type('application/pdf');
  res.set('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${load.paperBolName || 'BOL.pdf'}"`);
  res.send(fs.readFileSync(fileFor(load.id)));
}

module.exports = { router, driverRouter, fileFor };
