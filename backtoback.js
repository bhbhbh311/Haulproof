// Back-to-back loads: the driver on our load is still running another load first (ours or anyone's in HaulProof).
// A driver who hasn't tapped "On my way" because he's still delivering somewhere else isn't a problem — unless the
// timing says he can't make our pickup. From his other load we work out when he's free (his delivery check-out, or
// the delivery appointment + an hour to unload) and add the drive from that delivery to our pickup (straight-line
// miles × 1.2 at 50 mph, with a 30-minute break every 8 h and a 10-hour reset every 11 h of driving).
// That gives an estimated arrival, compared with the end of our pickup window ("7-3" → 3 PM).
// Map points come from the shared geocoder cache (samsara.js); warm() fills it in the background so the
// check-on list itself never waits on the network.
const { db } = require('./db');

const MIN = 60000, H = 60 * MIN;
const UNLOAD = 60 * MIN;          // time at the receiver once he gets there
const MPH = 50, ROAD = 1.2;       // road miles ≈ 1.2 × straight-line
const LOOKBACK = 7 * 24 * H;      // other loads picked up within the last week

const co = () => require('./checkon');
const sam = () => require('./samsara');

// "Springfield, MO" → { city, state }
function cityStop(s) {
  const m = /^\s*([^,]+?)\s*,\s*([A-Za-z]{2})\b/.exec(String(s || ''));
  return m ? { city: m[1], state: m[2].toUpperCase() } : null;
}
function stopsOf(load) {
  const info = require('./loadinfo').get(load);
  const st = (info && info.stops) || [];
  const pick = st.find(x => x.type === 'pickup');
  const dels = st.filter(x => x.type === 'delivery');
  return {
    pickup: pick && (pick.city || pick.zip) ? pick : cityStop(load.origin),
    delivery: dels.length && (dels[dels.length - 1].city || dels[dels.length - 1].zip) ? dels[dels.length - 1] : cityStop(load.destination),
    deliveryStop: dels.length ? dels[dels.length - 1] : null,
  };
}

// The end of the pickup window: "7-3" with the window starting 7 AM → 3 PM that day. No window: the appointment itself.
function windowEnd(at, note) {
  if (!at) return null;
  const m = /(?:-|–|to)\s*(\d{1,2})(?::?(\d{2}))?\s*(a\.?m?\.?|p\.?m?\.?)?/i.exec(String(note || ''));
  if (!m) return at;
  const startH = +new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' }).format(new Date(at));
  let h = +m[1]; const mi = m[2] ? +m[2] : 0, ap = (m[3] || '').toLowerCase();
  if (ap.startsWith('p') && h < 12) h += 12;
  else if (ap.startsWith('a') && h === 12) h = 0;
  else if (!ap && h <= startH && h < 12) h += 12;   // "7-3" = 7 AM to 3 PM
  if (h > 23 || mi > 59) return at;
  const end = at + ((h - startH) * 60 + mi - new Date(at).getUTCMinutes()) * MIN;
  return end > at ? end : at;
}

// Drive time in ms for straight-line miles.
function driveMs(straightMiles) {
  const hours = (straightMiles * ROAD) / MPH;
  let extra = Math.floor(hours / 8) * 0.5;
  if (hours > 11) extra += Math.floor(hours / 11) * 10;
  return Math.round((hours + extra) * H);
}

// Is this load finished for the driver? (all signed, completion sent, or he checked out of the last delivery)
function deliveredAt(l) {
  if (l.completeNotifiedAt) return l.completeNotifiedAt;
  try {
    const r = db.prepare(`SELECT MAX(outAt) AS out, COUNT(*) AS n, SUM(CASE WHEN outAt IS NULL THEN 1 ELSE 0 END) AS open FROM stop_times WHERE loadId = ? AND kind = 'delivery'`).get(l.id);
    if (r && r.n > 0 && !r.open && r.out) return r.out;
  } catch (e) {}
  const d = db.prepare(`SELECT COUNT(*) AS docs, SUM(CASE WHEN status IN ('signed','emailed') THEN 1 ELSE 0 END) AS signed FROM pods WHERE loadId = ? AND status NOT IN ('parked','not_used')`).get(l.id);
  if (d && d.docs > 0 && d.signed >= d.docs) return true;
  return null;
}

// The driver's other load that comes before ours and isn't finished yet (the latest one, if several).
function priorLoad(load, now = Date.now()) {
  if (!load.assignedDriverId || !load.pickupAt) return null;
  const rows = db.prepare(`SELECT * FROM loads WHERE assignedDriverId = ? AND id != ?
      AND (pickedUpAt IS NOT NULL OR enRouteAt IS NOT NULL OR (pickupAt IS NOT NULL AND pickupAt < ?))
      AND COALESCE(pickupAt, pickedUpAt, createdAt) >= ? AND COALESCE(pickupAt, 0) <= ?
      AND completeNotifiedAt IS NULL AND COALESCE(status, '') NOT IN ('deleted', 'cancelled')
    ORDER BY COALESCE(pickupAt, pickedUpAt) DESC`).all(load.assignedDriverId, load.id, load.pickupAt, now - LOOKBACK, load.pickupAt);
  for (const r of rows) if (!deliveredAt(r)) return r;
  return null;
}

// Estimate for one of our loads. Returns null when the driver has no unfinished load ahead of ours.
// { prior, using: driver has app activity on the other load, freeAt, driveMs, eta, deadline, late, lateMs, known: we could compute }
function estimate(load, viewerOrg, now = Date.now()) {
  const p = priorLoad(load, now);
  if (!p) return null;
  const C = co();
  const using = !!(p.enRouteAt || p.pickedUpAt);
  const ps = stopsOf(p), ours = stopsOf(load);
  // when the other load delivers: its delivery stop's date/time, else its delivery date (8 AM)
  let apptAt = null;
  if (ps.deliveryStop && ps.deliveryStop.date) { const x = C.parsePickup(ps.deliveryStop.date + ' ' + (ps.deliveryStop.appt || ps.deliveryStop.time || ''), now) || C.parsePickup(ps.deliveryStop.date, now); apptAt = x && x.at; }
  if (!apptAt && p.deliveryDate) { const x = C.parsePickup(p.deliveryDate, now); apptAt = x && x.at; }
  // checked in at the receiver already: free an hour after check-in (or now, whichever is later)
  let inAt = null;
  try { const r = db.prepare(`SELECT MAX(inAt) AS inAt FROM stop_times WHERE loadId = ? AND kind = 'delivery' AND outAt IS NULL`).get(p.id); inAt = r && r.inAt; } catch (e) {}
  const visible = [p.orgId, p.brokerId, p.carrierId].includes(viewerOrg);
  const out = { prior: { id: p.id, visible, poNumber: visible ? p.poNumber : null, loadNumber: visible ? p.loadNumber : null,
      deliveryCity: visible ? (ps.delivery ? [ps.delivery.city, ps.delivery.state].filter(Boolean).join(', ') : p.destination || null) : null,
      deliveryAt: apptAt || null, pickedUp: !!p.pickedUpAt },
    using, known: false };
  const a = ps.delivery && sam().cachedPoint(ps.delivery), b = ours.pickup && sam().cachedPoint(ours.pickup);
  if (!a || !b || (!apptAt && !inAt)) return out;
  const freeAt = Math.max(now, inAt ? inAt + UNLOAD : apptAt + UNLOAD);
  const miles = sam().miles(a, b), dms = driveMs(miles);
  const eta = freeAt + dms, deadline = windowEnd(load.pickupAt, load.pickupNote);
  return Object.assign(out, { known: true, freeAt, miles: Math.round(miles * ROAD), driveMs: dms, eta, deadline, late: eta > deadline, lateMs: Math.max(0, eta - deadline) });
}

// Look up the map points the list will need (a few per pass: the free geocoders ask us to go slow).
async function warm(orgId, now = Date.now(), max = 8) {
  const rows = db.prepare(`SELECT * FROM loads WHERE (orgId = ? OR brokerId = ?) AND pickupAt IS NOT NULL AND pickedUpAt IS NULL
      AND assignedDriverId IS NOT NULL AND pickupAt <= ? AND pickupAt >= ?`).all(orgId, orgId, now + 36 * H, now - 3 * 24 * H);
  let looked = 0;
  for (const l of rows) {
    const p = priorLoad(l, now); if (!p) continue;
    for (const s of [stopsOf(p).delivery, stopsOf(l).pickup]) {
      if (!s || sam().cachedPoint(s) || looked >= max) continue;
      looked++;
      try { await sam().geocode(s); } catch (e) {}
    }
  }
  return looked;
}

module.exports = { estimate, priorLoad, warm, windowEnd, driveMs, stopsOf };
