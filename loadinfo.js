// "Load info": what the driver needs from the rate con, shown on the driver's load card (tap to open) with a
// Directions button per stop and a tap-to-call phone. Saved on the load as JSON (loads.stopInfo):
//   { stops: [{ type: 'pickup'|'delivery', name, addr, city, state, zip, phone, contact, email, date, time, hours,
//               apptNeeded, appt, refs, notes }], equipment, commodity, weight, miles, notes, source, at, by }
// Filled by FMS when it books a load, or by Claude reading the rate con PDF that dispatch drops on the load
// (POST /api/loads/:id/read-ratecon). Money is never kept: the reader is told to skip rates/pay, and only the
// fields above are stored.
const { db } = require('./db');

try { db.exec('ALTER TABLE loads ADD COLUMN stopInfo TEXT'); } catch (e) {}

const s = (v, n) => { const t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return t ? t.slice(0, n || 120) : null; };
const MONEY = /\$\s*\d|\b(rate|pay|linehaul|line haul|fuel surcharge|total)\s*[:=]?\s*\$?\d/i;
const noMoney = v => (v && MONEY.test(v) ? null : v);

function cleanStop(x) {
  x = x || {};
  const st = {
    type: x.type === 'delivery' ? 'delivery' : 'pickup',
    name: s(x.name), addr: s(x.addr, 160), city: s(x.city, 60), state: (s(x.state, 2) || '').toUpperCase() || null, zip: s(x.zip, 10),
    phone: s(x.phone, 40), contact: s(x.contact, 80), email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s(x.email, 120) || '') ? s(x.email, 120) : null,
    date: s(x.date, 30), time: s(x.time, 60), hours: s(x.hours, 120),
    apptNeeded: !!x.apptNeeded, appt: s(x.appt, 60),
    refs: noMoney(s(x.refs, 200)), notes: noMoney(s(x.notes, 400)),
  };
  return st.name || st.city || st.addr ? st : null;
}
function clean(info) {
  if (!info || typeof info !== 'object') return null;
  const stops = (Array.isArray(info.stops) ? info.stops : []).slice(0, 12).map(cleanStop).filter(Boolean);
  const out = { stops, equipment: s(info.equipment, 80), commodity: s(info.commodity, 120), weight: s(info.weight, 30),
    miles: s(info.miles, 12), notes: noMoney(s(info.notes, 1500)), source: s(info.source, 30), at: Number(info.at) || Date.now(), by: s(info.by, 80) };
  return out.stops.length || out.equipment || out.commodity || out.notes ? out : null;
}
function parse(txt) { try { return txt ? JSON.parse(txt) : null; } catch (e) { return null; } }
function get(load) { return load ? parse(load.stopInfo) : null; }
function save(loadId, info) {
  const c = clean(info);
  db.prepare(`UPDATE loads SET stopInfo = ? WHERE id = ?`).run(c ? JSON.stringify(c) : null, loadId);
  return c;
}

// ---- Reading the rate con with Claude ----
const STOP_SCHEMA = { type: 'object', additionalProperties: false,
  required: ['type', 'name', 'addr', 'city', 'state', 'zip', 'phone', 'contact', 'date', 'time', 'hours', 'apptNeeded', 'appt', 'refs', 'notes'],
  properties: {
    type: { type: 'string', enum: ['pickup', 'delivery'] }, name: { type: 'string', description: 'company / facility name' },
    addr: { type: 'string', description: 'street address' }, city: { type: 'string' }, state: { type: 'string', description: '2-letter' }, zip: { type: 'string' },
    phone: { type: 'string', description: 'the stop\'s phone number as printed, "" if none' }, contact: { type: 'string' },
    date: { type: 'string', description: 'MM/DD/YYYY' }, time: { type: 'string', description: 'the time or window, e.g. "1:00 PM" or "8:00 AM - 3:30 PM"' },
    hours: { type: 'string', description: 'dock / shipping / receiving hours if stated' },
    apptNeeded: { type: 'boolean' }, appt: { type: 'string', description: 'appointment date/time or # if set, else ""' },
    refs: { type: 'string', description: 'numbers the driver gives at this stop: PO #, pickup #, B/L #, delivery #' },
    notes: { type: 'string', description: 'stop-specific instructions for the driver, else ""' } } };
const SCHEMA = { type: 'object', additionalProperties: false, required: ['stops', 'equipment', 'commodity', 'weight', 'miles', 'notes'],
  properties: { stops: { type: 'array', items: STOP_SCHEMA }, equipment: { type: 'string' }, commodity: { type: 'string' }, weight: { type: 'string', description: 'with units, e.g. "48,000 lbs"' },
    miles: { type: 'string' }, notes: { type: 'string', description: 'the special instructions for the driver (tarps, references to give at pickup, PPE…)' } } };
const SYSTEM = `You read a trucking rate confirmation (rate con) and pull out what the truck driver needs to run the load: every pickup and delivery stop in order (name, street address, city, state, ZIP, phone, contact, date, time or window, dock hours, appointment, and the reference numbers to give at that stop), plus equipment, commodity, weight, miles, and the special instructions.
Never include any rate, pay, charge, fuel surcharge, total, or other money amount anywhere in your answer: the driver must not see what the load pays. Leave out the broker's and carrier's own contact details, insurance and payment terms. Use "" for anything not on the document. Copy phone numbers and reference numbers exactly as printed.`;

const MIMES = { 'application/pdf': 'document', 'image/jpeg': 'image', 'image/png': 'image', 'image/webp': 'image', 'image/gif': 'image' };
async function readRatecon(buf, mime) {
  const AI = require('./aiplace');
  const kind = MIMES[mime];
  if (!kind) { const e = new Error('Send the rate con as a PDF or a photo'); e.status = 400; throw e; }
  const block = { type: kind, source: { type: 'base64', media_type: mime, data: buf.toString('base64') } };
  const resp = await AI.askJSON({ system: SYSTEM, schema: SCHEMA, effort: 'low',
    content: [block, { type: 'text', text: 'Read this rate con into the stops and load details for the driver.' }] });
  const r = AI.readJSON(resp);
  if (r.error) { const e = new Error('Couldn’t read that rate con (' + r.error + ')'); e.status = 422; throw e; }
  return { info: r.json, resp };
}

module.exports = { clean, get, save, parse, readRatecon, SCHEMA };
