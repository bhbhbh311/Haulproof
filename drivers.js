// Driver roster for a customer. Admins (and super-admin via ?orgId) add named drivers; each gets a
// personal driver-app link. Drivers do not log into the portal.
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const { db, DATA_DIR } = require('./db');
const { requireAuth, requireDriverManager, resolveKey, driverUnlockValue } = require('./auth');
const { sendMail, helpEmail, emailPodCopy } = require('./mailer');
const { resolveUiFlags } = require('./uiflags');
const steps = require('./steps');
const stoptimes = require('./stoptimes');
let logEvent = function(){}; try { logEvent = require('./events').logEvent || logEvent; } catch (e) {}

const router = express.Router();

// Owner-operators: a driver and an office login in the same company with the same email are the same person.
function officeLoginFor(d) {
  if (!d || !d.email) return null;
  return db.prepare(`SELECT id FROM users WHERE orgId IS ? AND LOWER(email) = LOWER(?) AND role != 'superadmin'`).get(d.orgId, String(d.email).trim()) || null;
}
function driverForLogin(orgId, email) {
  if (!orgId || !email) return null;
  return db.prepare(`SELECT * FROM drivers WHERE orgId = ? AND active = 1 AND LOWER(TRIM(email)) = LOWER(?) ORDER BY createdAt LIMIT 1`).get(orgId, String(email).trim()) || null;
}
function newToken() { return 'drv_' + crypto.randomBytes(24).toString('hex'); }
function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }

// The driver-link email — plain-text fallback + a formatted HTML version with a real "Open" button and
// add-to-home-screen steps for iPhone and Android. (A mailto: can only send plain text, which is why the
// app sends this itself instead of opening the admin's mail client.)
function driverLinkText(first, orgName, link) {
  return `Hi ${first},\n\n`
    + `You're set up as a driver${orgName ? ' for ' + orgName : ''} on HaulProof. Open this link on your phone to sign deliveries — no app to install and no password:\n\n`
    + `${link}\n\n`
    + `Tip: add it to your home screen so it's one tap away.\n`
    + `• iPhone (Safari): tap the Share button, choose "Add to Home Screen", then tap Add.\n`
    + `• Android (Chrome): tap the menu (⋮, top-right), choose "Add to Home screen", then tap Add.\n\n`
    + `— HaulProof`;
}
function driverLinkHtml(first, orgName, link) {
  const forOrg = orgName ? (' for <b>' + escapeHtml(orgName) + '</b>') : '';
  return `<div style="font-family:-apple-system,system-ui,'Segoe UI',Arial,sans-serif;color:#1f2733;font-size:15px;line-height:1.6;max-width:480px;">`
    + `<p style="margin:0 0 14px;">Hi ${escapeHtml(first)},</p>`
    + `<p style="margin:0 0 22px;">You're set up as a driver${forOrg} on HaulProof. Open it on your phone to sign deliveries — no app to install and no password.</p>`
    + `<p style="margin:0 0 26px;"><a href="${link}" style="display:inline-block;background:#1f6feb;color:#ffffff;font-weight:700;text-decoration:none;font-size:16px;padding:14px 26px;border-radius:10px;">Open HaulProof &rarr;</a></p>`
    + `<div style="background:#f5f8fc;border:1px solid #dde4ec;border-radius:12px;padding:16px 18px;margin:0 0 22px;">`
    + `<p style="margin:0 0 12px;font-weight:700;">Tip: add it to your home screen so it's one tap away.</p>`
    + `<p style="margin:0 0 12px;"><b>iPhone (Safari)</b><br>Tap the Share button <span style="color:#5a6577;">(the square with an arrow pointing up)</span>, choose <b>Add to Home Screen</b>, then tap <b>Add</b>.</p>`
    + `<p style="margin:0;"><b>Android (Chrome)</b><br>Tap the menu <b>&#8942;</b> <span style="color:#5a6577;">(top-right)</span>, choose <b>Add to Home screen</b>, then tap <b>Add</b>.</p>`
    + `</div>`
    + `<p style="margin:0 0 4px;font-size:12.5px;color:#8a94a6;">If the button doesn't work, open this address on your phone:</p>`
    + `<p style="margin:0 0 20px;font-size:12.5px;color:#8a94a6;word-break:break-all;">${escapeHtml(link)}</p>`
    + `<p style="margin:0;color:#8a94a6;font-size:13px;">— HaulProof</p></div>`;
}
const PIN_RE = /^\d{4,6}$/;
function originOf(req) { return (process.env.PORTAL_URL || '').replace(/\/+$/, '') || (req.protocol + '://' + req.get('host')); }
// The customer this request manages drivers for. Super-admin may target any via ?orgId; admins pinned to their own.
function scopeOrgId(req) {
  if (req.user.role === 'superadmin') return (req.query.orgId || (req.body && req.body.orgId) || '').trim() || null;
  return req.user.orgId || null;
}
function sameOrg(req, orgId) { return req.user.role === 'superadmin' ? true : (orgId || null) === (req.user.orgId || null); }
// "Don't text this driver": they asked not to be texted their link again (Summertime's Keith and AJ). Every Text
// link (portal, load screen, connector) stops and asks first; the server sends only with force. noTextNote says why.
for (const c of ['noText INTEGER', 'noTextNote TEXT', 'noTextAt INTEGER']) { try { db.exec(`ALTER TABLE drivers ADD COLUMN ${c}`); } catch (e) {} }
// The driver's language for the driver app and the texts we send them: 'es' (Spanish), 'ru' (Russian) or null
// (English / the phone's own language). Set by the driver (🌐 in the app) or by dispatch (Edit driver).
try { db.exec('ALTER TABLE drivers ADD COLUMN language TEXT'); } catch (e) {}
const DRIVER_LANGS = ['en', 'es', 'ru'];
// From a request body: undefined = leave it, '' / 'en' / unknown = English (stored as null), 'es' / 'ru' = that.
function langFrom(v) { if (v === undefined) return undefined; const l = String(v || '').trim().toLowerCase().slice(0, 2); return l === 'es' || l === 'ru' ? l : null; }
// From a PUT body: { noText, noTextNote } → the columns to write (or null when the body doesn't change them).
function noTextFrom(b, d) {
  if (!b || (b.noText === undefined && b.noTextNote === undefined)) return null;
  const on = b.noText !== undefined ? !!b.noText : !!d.noText;
  const note = on ? (b.noTextNote !== undefined ? (String(b.noTextNote || '').trim().slice(0, 200) || null) : (d.noTextNote || null)) : null;
  return { noText: on ? 1 : 0, noTextNote: note, noTextAt: on ? (d.noText ? (d.noTextAt || Date.now()) : Date.now()) : null };
}
function saveNoText(b, d) {
  const n = noTextFrom(b, d);
  if (n) db.prepare(`UPDATE drivers SET noText = ?, noTextNote = ?, noTextAt = ? WHERE id = ?`).run(n.noText, n.noTextNote, n.noTextAt, d.id);
}
const noTextMsg = d => 'NO_TEXT: ' + (d.name || 'This driver') + ' asked not to be texted the link' + (d.noTextNote ? ' (' + d.noTextNote + ')' : '') + '.';
function driverOut(req, d) {
  return { id: d.id, name: d.name, phone: d.phone, email: d.email || '', hasPin: !!d.pinHash, active: !!d.active, createdAt: d.createdAt,
    noText: !!d.noText, noTextNote: d.noTextNote || null, noTextAt: d.noTextAt || null, language: d.language || 'en',
    linkOpenedAt: d.linkOpenedAt || null, linkLastOpenedAt: d.linkLastOpenedAt || null,   // when they tapped their link
    // Whether driver PINs are on at all, and whether this driver has opened their link: with PINs off (the normal
    // case since 12/9) tapping the link IS opening it; with PINs on it means they got past the PIN screen.
    pinsOn: pinsOn(), openedLink: pinsOn() ? !!d.pinHash : !!(d.linkOpenedAt || d.pinHash),
    link: require('./driverlink').driverLink(req, d) };
}

// A driver link with a PIN works only with the "unlock" value the phone earned by entering that PIN (sent as
// X-Driver-Unlock) — so a forwarded or copied link is useless without the PIN. The PIN screens themselves, help and
// "report a problem" stay open; portal logins (a session) aren't affected.
const PIN_FREE = new Set(['/link-info', '/verify-pin', '/change-pin', '/forgot-pin', '/help', '/report-problem', '/claim-device', '/photo-problem', '/app-problem']);
// No PIN to make: the first phone that opens a brand-new link claims it. The server sets a random PIN nobody knows
// (autoPin = 1) and hands that phone the unlock, so the driver goes straight to their loads. The link then works only
// on that phone, like a PIN-locked one: another phone gets the PIN screen ("Forgot PIN?" texts a temporary one), and
// dispatch's Reset PIN frees the link for the next phone that opens it. The driver can still pick a PIN of their own.
try { db.exec('ALTER TABLE drivers ADD COLUMN autoPin INTEGER'); } catch (e) {}
// PINs are OFF (Brian 12/9/2026: too many drivers got stuck on the PIN screen). Every driver link opens straight to the
// driver's loads on any phone; instead, HaulProof emails us when one link is used on more than one device (below).
// DRIVER_PINS=on brings the PIN lock back.
const pinsOn = () => String(process.env.DRIVER_PINS || '').toLowerCase() === 'on';

// Which devices use each driver link. The app sends a random id it keeps on the phone (X-Driver-Device). The first
// time a second device shows up on a link that another device used in the last 30 days, the HaulProof help inbox is
// emailed and the driver's open loads get a history line — once per new device.
db.exec(`CREATE TABLE IF NOT EXISTS driver_devices (driverId TEXT NOT NULL, deviceId TEXT NOT NULL, userAgent TEXT,
  firstSeen INTEGER, lastSeen INTEGER, PRIMARY KEY (driverId, deviceId))`);
const DEVICE_WINDOW = 30 * 24 * 3600 * 1000;
const _devSeen = new Map();   // driverId|deviceId -> last time lastSeen was written (write at most every 10 minutes)
function deviceLabel(ua) {
  const s = String(ua || '');
  const os = /iPhone/.test(s) ? 'iPhone' : /iPad/.test(s) ? 'iPad' : /Android/.test(s) ? 'Android phone' : /Windows/.test(s) ? 'Windows computer' : /Mac OS X/.test(s) ? 'Mac' : 'device';
  const app = /FBAN|FBAV|Instagram/.test(s) ? ' (in Facebook/Instagram)' : /GSA\//.test(s) ? ' (Google app)' : /CriOS|Chrome\//.test(s) ? ' (Chrome)' : /FxiOS|Firefox\//.test(s) ? ' (Firefox)' : /Safari\//.test(s) ? ' (Safari)' : '';
  return os + app;
}
function noteDevice(req, r) {
  try {
    if (!r || !r.driver) return;
    const dev = String(req.headers['x-driver-device'] || '').trim().slice(0, 64);
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(dev)) return;   // older app builds don't send one — nothing to compare
    const d = r.driver, k = d.id + '|' + dev, now = Date.now();
    if (_devSeen.has(k) && now - _devSeen.get(k) < 10 * 60 * 1000) return;
    _devSeen.set(k, now);
    const ua = String(req.headers['user-agent'] || '').slice(0, 300);
    const known = db.prepare(`SELECT 1 FROM driver_devices WHERE driverId = ? AND deviceId = ?`).get(d.id, dev);
    if (known) { db.prepare(`UPDATE driver_devices SET lastSeen = ?, userAgent = ? WHERE driverId = ? AND deviceId = ?`).run(now, ua, d.id, dev); return; }
    const others = db.prepare(`SELECT deviceId, userAgent, firstSeen, lastSeen FROM driver_devices WHERE driverId = ? AND lastSeen >= ? ORDER BY lastSeen DESC`).all(d.id, now - DEVICE_WINDOW);
    db.prepare(`INSERT OR IGNORE INTO driver_devices (driverId, deviceId, userAgent, firstSeen, lastSeen) VALUES (?,?,?,?,?)`).run(d.id, dev, ua, now, now);
    if (others.length) alertSecondDevice(d, r.org, ua, others, now);
  } catch (e) { console.error('[driver-device]', e.message); }
}
function alertSecondDevice(d, org, ua, others, now) {
  const { fmtCT } = require('./checkon');
  const who = (d.name || 'A driver') + (org && org.name ? ' (' + org.name + ')' : '');
  const n = others.length + 1;
  const lines = others.map(o => `• ${deviceLabel(o.userAgent)}, first used ${fmtCT(o.firstSeen)}, last used ${fmtCT(o.lastSeen)}`);
  // The driver's open loads get a history line too, so dispatch sees it on the load.
  let loads = [];
  try {
    loads = db.prepare(`SELECT DISTINCT l.id, l.orgId, l.poNumber, l.loadNumber FROM pods p JOIN loads l ON l.id = p.loadId
      WHERE p.assignedDriverId = ? AND p.status NOT IN ('signed','emailed') AND COALESCE(l.status,'') NOT IN ('delivered','cancelled')`).all(d.id);
  } catch (e) {}
  const detail = `📱 ${d.name || 'Driver'}'s link was opened on another device (${deviceLabel(ua)}). ${n} devices have used this link in the last 30 days.`;
  loads.forEach(l => logEvent({ orgId: l.orgId, loadId: l.id, poNumber: l.poNumber, type: 'driver_device', detail, actor: d.name || 'Driver' }));
  const refs = loads.map(l => l.loadNumber || l.poNumber).filter(Boolean);
  const text = `${who} opened their HaulProof driver link on another device: ${deviceLabel(ua)}, ${fmtCT(now)} Central.\n\n`
    + `Other devices that used this link in the last 30 days:\n${lines.join('\n')}\n\n`
    + (refs.length ? `Their open loads: ${refs.join(', ')}\n\n` : '')
    + `This is often the same driver in a different app (for example the text-message preview, then Safari or Chrome) or a co-driver. `
    + `If it doesn't look right, check with the carrier. Driver PINs are off, so the link works on any device.`;
  sendMail({ to: helpEmail(), subject: `Driver link on ${n} devices: ${d.name || 'driver'}${org && org.name ? ' (' + org.name + ')' : ''}`, text })
    .catch(e => console.error('[driver-device] mail', e.message));
}

router.use((req, res, next) => {
  if ((req.headers.authorization || '').startsWith('Bearer ') || (req.cookies && req.cookies.hp_session)) return next();
  if (!pinsOn()) { const r = resolveKey(req); noteDevice(req, r); return next(); }
  if (PIN_FREE.has(req.path)) return next();
  const r = resolveKey(req);
  if (!r || !r.driver || !r.driver.pinHash) return next();
  if ((req.headers['x-driver-unlock'] || '').trim() === driverUnlockValue(r.driver)) return next();
  return res.status(401).json({ error: 'Enter your driver PIN to continue', pin: true });
});

// --- Endpoints the DRIVER APP calls with its own token (X-Api-Key), not a portal login ---
// Does this link need a PIN before it can be used? (Lets the app show the lock screen.)
router.get('/link-info', (req, res) => {
  const r = resolveKey(req);
  if (!r) return res.status(401).json({ error: 'This link is not valid' });
  const on = pinsOn();   // PINs off: never ask for one, never lock the link to a phone
  res.json({ requiresPin: on && !!(r.driver && r.driver.pinHash),
    needsPinCreate: on && !!(r.driver && !r.driver.pinHash),   // brand-new driver with no PIN yet → this phone claims the link (/claim-device)
    canClaim: on && !!(r.driver && !r.driver.pinHash),
    autoPin: on && !!(r.driver && r.driver.pinHash && r.driver.autoPin),   // locked to another phone; the driver never picked a PIN
    name: r.driver ? r.driver.name : '', language: r.driver ? (r.driver.language || null) : null,
    company: r.org ? r.org.name : '', companyKind: r.org ? (r.org.kind || 'customer') : '',
    office: !!(r.driver && officeLoginFor(r.driver)) });   // an owner-operator: this driver also has an office login
});
// The driver picked a language in the app (🌐): keep it on their record, so the office's texts go out in it.
router.post('/my-language', express.json(), (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const raw = String((req.body && req.body.language) || '').trim().toLowerCase();
  if (!DRIVER_LANGS.includes(raw)) return res.status(400).json({ error: 'Pick English, Spanish or Russian' });
  db.prepare(`UPDATE drivers SET language = ? WHERE id = ?`).run(langFrom(raw), r.driver.id);
  res.json({ ok: true, language: raw });
});
// The driver app couldn't open or save a photo: one line in the server log, so a stuck driver's cause can be looked up
// (before this, a failure on the phone left no trace here). Details only, never the photo. 30 an hour per link.
const photoProblems = new Map();
router.post('/photo-problem', express.json(), (req, res) => {
  const r = resolveKey(req);
  if (!r) return res.status(401).json({ error: 'This link is not valid' });
  const who = r.driver ? r.driver.id : r.org.id, now = Date.now(), b = req.body || {};
  const m = photoProblems.get(who), c = m && now - m.at < 3600000 ? m : { at: now, n: 0 };
  c.n++; photoProblems.set(who, c); if (photoProblems.size > 5000) photoProblems.clear();
  const t = (v, n) => String(v == null ? '' : v).replace(/[^\x20-\x7e]+/g, ' ').slice(0, n);   // one plain line each
  if (c.n <= 30) console.log(`[PHOTO] problem step=${t(b.step, 20)} po=${t(b.po, 40)} driver=${t(r.driver ? r.driver.name : 'shared link', 60)} driverRec=${who} size=${Number(b.size) || 0} type=${t(b.type, 40)} error=${t(b.error, 200)} phone=${t(req.get('user-agent'), 200)}`);
  if (c.n <= 30) require('./problems').record({ source: 'driver', kind: 'photo', message: 'The phone couldn’t use a photo (' + t(b.step, 20) + '): ' + t(b.error, 200) + ', ' + Math.round((Number(b.size) || 0) / 1024) + ' KB ' + t(b.type, 40),
    po: b.po, who: r.driver ? r.driver.name : 'Shared link', whoId: who, company: r.org && r.org.name, device: req.get('user-agent'),
    noEmail: ['open', 'read'].includes(b.step) });   // first try only: the app goes on to a smaller copy, and says so if that fails too
  res.json({ ok: true });
});
// Anything else that went wrong in the driver app (the hp-problem-log script in its <head>); see problems.js
router.post('/app-problem', express.json(), (req, res) => {
  const r = resolveKey(req);
  if (!r) return res.status(400).json({ error: 'This link is not valid' });   // not 401: the phone drops the report instead of keeping it
  require('./problems').fromPage(req, 'driver', req.body, { who: r.driver ? r.driver.name : 'Shared link', whoId: r.driver ? r.driver.id : r.org.id, company: r.org && r.org.name });
  res.json({ ok: true });
});
// Exchange the correct PIN for an "unlock" value the app stores and replays on every request.
// Wrong-PIN limit: after 5 misses on one driver link, PIN checks pause for 10 minutes (stops guessing a 4-digit PIN).
const pinMisses = new Map();
const PIN_MAX = 5, PIN_LOCK_MS = 10 * 60 * 1000;
function pinLocked(id) { const m = pinMisses.get(id); return !!(m && m.until > Date.now()); }
function pinLockSecs(id) { const m = pinMisses.get(id); return m && m.until > Date.now() ? Math.ceil((m.until - Date.now()) / 1000) : 0; }
function pinMiss(id) { const m = pinMisses.get(id) || { n: 0, until: 0 }; m.n++; if (m.n >= PIN_MAX) { m.until = Date.now() + PIN_LOCK_MS; m.n = 0; } pinMisses.set(id, m); }
const PIN_LOCK_MSG = 'Too many wrong PINs — wait 10 minutes and try again, or ask dispatch to reset your PIN.';

router.post('/verify-pin', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const d = r.driver;
  if (!d.pinHash) return res.json({ ok: true, unlock: '', name: d.name || '', company: r.org ? r.org.name : '', companyKind: r.org ? (r.org.kind || 'customer') : '' });   // no PIN set — nothing to check
  if (pinLocked(d.id)) return res.status(429).json({ error: PIN_LOCK_MSG, retryAfter: pinLockSecs(d.id) });
  const pin = String((req.body && req.body.pin) || '');
  if (!bcrypt.compareSync(pin, d.pinHash)) { pinMiss(d.id); if (pinLocked(d.id)) return res.status(429).json({ error: PIN_LOCK_MSG, retryAfter: pinLockSecs(d.id) }); return res.status(401).json({ error: 'That PIN is not correct' }); }
  pinMisses.delete(d.id);
  res.json({ ok: true, unlock: driverUnlockValue(d), name: d.name || '', company: r.org ? r.org.name : '', companyKind: r.org ? (r.org.kind || 'customer') : '', mustChangePin: !!d.mustChangePin });
});

// The first phone to open a link with no PIN claims it (see autoPin above). A second claim finds the PIN set and is refused.
router.post('/claim-device', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const d = r.driver;
  if (d.pinHash) return res.status(409).json({ error: 'This link is already set up on another phone', pin: true });
  const secret = crypto.randomBytes(24).toString('hex');
  const ok = db.prepare(`UPDATE drivers SET pinHash = ?, autoPin = 1, mustChangePin = 0 WHERE id = ? AND pinHash IS NULL`).run(bcrypt.hashSync(secret, 8), d.id);
  if (!ok.changes) return res.status(409).json({ error: 'This link is already set up on another phone', pin: true });
  const updated = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(d.id);
  res.json({ ok: true, unlock: driverUnlockValue(updated), name: d.name || '', company: r.org ? r.org.name : '', companyKind: r.org ? (r.org.kind || 'customer') : '' });
});

// The driver sets their OWN PIN (clears a forced first-use reset). Requires the current PIN so only the
// person who just unlocked can change it — or, on a link this phone claimed (autoPin), this phone's unlock.
router.post('/change-pin', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const d = r.driver;
  const currentPin = String((req.body && req.body.currentPin) || '');
  const claimedHere = !!(d.pinHash && d.autoPin && (req.headers['x-driver-unlock'] || '').trim() === driverUnlockValue(d));
  if (d.pinHash && !claimedHere && pinLocked(d.id)) return res.status(429).json({ error: PIN_LOCK_MSG });
  if (d.pinHash && !claimedHere && !bcrypt.compareSync(currentPin, d.pinHash)) { pinMiss(d.id); return res.status(401).json({ error: 'Current PIN is not correct' }); }
  const newPin = String((req.body && req.body.newPin) || '').trim();
  if (!PIN_RE.test(newPin)) return res.status(400).json({ error: 'New PIN must be 4 to 6 digits' });
  const newHash = bcrypt.hashSync(newPin, 10);
  db.prepare(`UPDATE drivers SET pinHash = ?, mustChangePin = 0, autoPin = 0 WHERE id = ?`).run(newHash, d.id);
  const updated = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(d.id);
  res.json({ ok: true, unlock: driverUnlockValue(updated) });
});

// Driver "Forgot PIN". The link itself is the driver's credential, so we NEVER show a new PIN on the
// screen. Instead, if the driver has an email on file we set a fresh temporary PIN (forcing them to
// pick their own on next unlock) and email it to that address. If there's no email on file we can't
// deliver it safely, so we route a help request to the support inbox for a human to reset it.
function maskEmail(e) {
  const s = String(e || ''); const at = s.indexOf('@');
  if (at < 1) return s;
  const name = s.slice(0, at), dom = s.slice(at);
  return (name[0] || '') + '***' + (name.length > 1 ? name[name.length - 1] : '') + dom;
}
// Drivers rarely have an email on file but nearly always a cell #, so a temporary PIN is TEXTED to the phone on file
// first (when texting is set up), then emailed, then support is asked. The text log keeps the message with the PIN
// blanked out. At most one reset text per driver a minute, so repeated taps don't run up texts.
function maskPhone(p) { const n = String(p || '').replace(/\D/g, ''); return n.length >= 4 ? '(***) ***-' + n.slice(-4) : 'your phone'; }
const _lastPinText = new Map();
router.post('/forgot-pin', async (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const d = r.driver;
  const orgName = r.org ? r.org.name : '';
  const T = require('./twilio');
  let textErr = null;
  if (d.phone && T.configured()) {
    const last = _lastPinText.get(d.id) || 0;
    if (Date.now() - last < 60 * 1000) return res.json({ ok: true, texted: true, to: maskPhone(d.phone), recent: true });
    const temp = String(1000 + Math.floor(Math.random() * 9000));
    const msg = t => `${orgName || 'HaulProof'}: your temporary HaulProof PIN is ${t}. Enter it on your driver link, then pick your own PIN. If you didn't ask for this, call your dispatcher.`;
    try {
      await T.sendText({ to: d.phone, body: msg(temp), logBody: msg('****'), orgId: d.orgId || null, driverId: d.id, sentBy: 'driver: forgot PIN', driverName: d.name });
      db.prepare(`UPDATE drivers SET pinHash = ?, mustChangePin = 1, autoPin = 0 WHERE id = ?`).run(bcrypt.hashSync(temp, 10), d.id);
      _lastPinText.set(d.id, Date.now());
      return res.json({ ok: true, texted: true, to: maskPhone(d.phone) });
    } catch (e) { textErr = e.message; }   // fall through to email / support
  }
  if (d.email) {
    const temp = String(1000 + Math.floor(Math.random() * 9000));   // fresh 4-digit temporary PIN
    db.prepare(`UPDATE drivers SET pinHash = ?, mustChangePin = 1, autoPin = 0 WHERE id = ?`).run(bcrypt.hashSync(temp, 10), d.id);
    sendMail({
      to: d.email,
      subject: 'Your HaulProof driver PIN was reset',
      text: `Hi ${d.name || 'there'},\n\nYou asked to reset the PIN for your HaulProof driver link${orgName ? ' (' + orgName + ')' : ''}.\n\nYour temporary PIN is: ${temp}\n\nOpen your driver link, enter this PIN, and you'll be asked to choose a new PIN only you know.\n\nIf you didn't request this, contact your dispatcher.`,
    });
    return res.json({ ok: true, emailed: true, to: maskEmail(d.email) });
  }
  // No email on file — hand it to support.
  sendMail({
    to: helpEmail(),
    subject: 'HaulProof help request — driver PIN reset',
    text: `Driver "${d.name || '(unnamed)'}"${orgName ? ' at ' + orgName : ''}${d.phone ? ' (' + d.phone + ')' : ''} tapped "Forgot PIN", but ${textErr ? 'the reset text didn’t go through (' + textErr + ') and there is no email on file' : d.phone ? 'texting isn’t set up and there is no email on file' : 'there is no cell # or email on file'}, so an automatic reset couldn't be sent.\n\nPlease reset this driver's PIN from the portal (Drivers → Edit → Reset PIN); they pick a new one the next time they open their link.\n\n— Sent automatically from the HaulProof driver app.`,
  });
  res.json({ ok: true, emailed: false, helpSent: true });
});

// Driver "Still need help" — free-text note routed to the support inbox.
router.post('/help', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const d = r.driver;
  const orgName = r.org ? r.org.name : '';
  const note = String((req.body && req.body.note) || '').trim().slice(0, 2000);
  sendMail({
    to: helpEmail(),
    subject: 'HaulProof help request — driver PIN reset',
    text: `Driver "${d.name || '(unnamed)'}"${orgName ? ' at ' + orgName : ''} needs help with their PIN.\n\n`
      + (d.email ? `Their email on file: ${d.email}\n` : `No email on file.\n`)
      + (note ? `\nWhat they said:\n${note}\n` : `\n(They didn't add a note.)\n`)
      + `\n— Sent automatically from the HaulProof driver app.`,
  });
  res.json({ ok: true, message: "Thanks — we've sent your request to support." });
});

// "Report a problem" from the driver app — free-text bug/issue routed to the support inbox. Works for any
// valid link (personal driver token or the shared org key).
router.post('/report-problem', (req, res) => {
  const r = resolveKey(req);
  if (!r) return res.status(401).json({ error: 'This link is not valid' });
  const b = req.body || {};
  const note = String(b.note || '').trim().slice(0, 4000);
  const contact = String(b.contact || '').trim().slice(0, 200);
  const ctx = String(b.context || '').trim().slice(0, 600);
  if (!note) return res.status(400).json({ error: 'Please describe the problem' });
  const who = r.driver ? ('Driver "' + (r.driver.name || '(unnamed)') + '"') : 'A driver-app user';
  const orgName = r.org ? r.org.name : '';
  require('./problems').record({ source: 'driver', kind: 'reported', message: note, who: r.driver ? r.driver.name : 'Shared link', whoId: r.driver ? r.driver.id : r.org.id, company: orgName, device: req.get('user-agent'), noEmail: true });   // emailed right here
  sendMail({
    to: helpEmail(),
    subject: 'HaulProof problem report — driver app',
    text: who + (orgName ? (' at ' + orgName) : '') + ' reported a problem in the driver app.\n\n'
      + 'What happened:\n' + note + '\n\n'
      + (contact ? ('Reply to: ' + contact + '\n') : (r.driver && r.driver.email ? ('Driver email on file: ' + r.driver.email + '\n') : ''))
      + (ctx ? ('\nDevice / app details: ' + ctx + '\n') : '')
      + '\n— Sent from the HaulProof driver app "Report a problem".',
  });
  res.json({ ok: true, message: "Thanks — your report was sent to support." });
});

// Loads assigned to THIS driver (their personal link) — shown in the driver app as "Your loads".
// Only a personal driver token carries assignments; the shared org key returns nothing.
// Does this PO # already exist on a load for the driver's org? Lets the app warn a driver, BEFORE an
// "upload for dispatch", that it'll be filed as a new separate load (PO.1, PO.2, …) rather than merged.
router.get('/po-check', (req, res) => {
  const r = resolveKey(req);
  if (!r) return res.status(401).json({ error: 'This link is not valid' });
  const po = (req.query.po || '').trim();
  const org = r.org.id;
  if (!po) return res.json({ exists: false, suggestion: po });
  const taken = (cand) => !!db.prepare(`SELECT 1 FROM loads WHERE orgId IS ? AND TRIM(poNumber) = ? COLLATE NOCASE LIMIT 1`).get(org, cand);
  const exists = taken(po);
  let suggestion = po;
  if (exists) { let n = 1, c; do { c = po + '.' + n; n++; } while (taken(c) && n < 100000); suggestion = c; }
  res.json({ exists, suggestion });
});

// Notices for this driver (e.g. dispatch removed a doc they were waiting on). Unseen only.
router.get('/notices', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.json({ notices: [] });
  // Only recent ones: a notice is news for a few days, after which it's noise (the app also marks each one seen as
  // soon as it's shown, so normally a driver sees it once).
  const since = Date.now() - 3 * 24 * 60 * 60 * 1000;
  const rows = db.prepare(`SELECT id, kind, poNumber, loadNumber, message, actorName, actorEmail, createdAt
     FROM driver_notices WHERE driverId = ? AND seen = 0 AND createdAt >= ? ORDER BY createdAt DESC LIMIT 20`).all(r.driver.id, since);
  res.json({ notices: rows });
});
// Dismiss (mark seen) one of this driver's notices.
router.post('/notices/:id/seen', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  try { db.prepare(`UPDATE driver_notices SET seen = 1 WHERE id = ? AND driverId = ?`).run(req.params.id, r.driver.id); } catch (e) {}
  res.json({ ok: true });
});

// The company that gave this carrier the load (its broker, else the load's owner), when the driver's company is the
// carrier on someone else's load; null when the driver's own company owns or brokers it.
function dispatchedBy(loadId, driverOrgId) {
  if (!loadId || !driverOrgId) return null;
  const l = db.prepare(`SELECT orgId, carrierId, brokerId, brokerName FROM loads WHERE id = ?`).get(loadId);
  if (!l || (l.carrierId || null) !== driverOrgId || (l.orgId || null) === driverOrgId || (l.brokerId || null) === driverOrgId) return null;
  const by = l.brokerId || l.orgId;
  return (by && (db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(by) || {}).name) || l.brokerName || null;
}
// How long after the last POD photo of a paper load the driver can still retake or add a page
const FIX_HOURS = 12;
router.get('/my-loads', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.json({ loads: [] });
  // Prepared docs the driver should sign: ones dispatch assigned to them, PLUS ones this driver saved
  // themselves ("save to load — sign later"), so a self-saved doc always shows up here to be signed.
  // Match by driver RECORD id first. Then a NAME fallback: a doc whose CURRENT assignment name (the pod's
  // assignedDriverName, else the load's driverName) equals this driver's name, when this driver's org is on the
  // load (owner / carrier / broker). This rescues the case where the load is assigned to a different driver
  // RECORD with the same name (a duplicate) than the link on the phone — the id wouldn't line up, but the name
  // does. It still follows a dispatcher reassignment, because that changes the assignment name.
  const dn = (r.driver.name || '').trim();
  const org = r.driver.orgId || null;
  const own = db.prepare(`SELECT p.*, l.orgId AS loadOrgId, l.customerId AS loadCustomerId, COALESCE(NULLIF(l.customer,''), c.name) AS loadCustomer FROM pods p
      LEFT JOIN loads l ON l.id = p.loadId
      LEFT JOIN customers c ON c.id = l.customerId
      WHERE (
          p.assignedDriverId = ?
          OR (p.assignedDriverId IS NULL AND p.signedByDriverId = ?)
          OR (
            ? != '' AND LOWER(TRIM(COALESCE(NULLIF(p.assignedDriverName,''), l.driverName))) = LOWER(?)
            AND (l.carrierId IS ? OR l.orgId IS ? OR l.brokerId IS ?)
          )
        ) AND p.status IN ('prepared','awaiting_build','needs_reupload') AND p.assignedFulfilledAt IS NULL
      ORDER BY p.uploadedAt DESC`).all(r.driver.id, r.driver.id, dn, dn.toLowerCase(), org, org, org);
  // For any LOAD the driver is engaged on, also surface its OTHER stops that aren't ready yet (still being
  // set up by dispatch), so a partly-ready multi-stop load clearly shows "Stop X not ready yet".
  const rows = own.slice();
  const seen = new Set(own.map(p => p.id));
  const loadIds = [...new Set(own.filter(p => p.loadId).map(p => p.loadId))];
  // Loads dispatch gave to this driver that have no paperwork yet: show them as a load card right away, so the driver
  // can tap "On my way", check in, pick up and scan the shipper's BOL from the card. Done loads (signed, nothing open) drop off;
  // a paper-BOL load stays until every delivery stop has its signed-BOL photo.
  try {
    db.prepare(`SELECT l.id AS loadId, l.poNumber, l.loadNumber, l.consignee, l.orgId AS loadOrgId, l.customerId AS loadCustomerId,
        COALESCE(NULLIF(l.customer,''), c.name) AS loadCustomer FROM loads l LEFT JOIN customers c ON c.id = l.customerId
      WHERE l.assignedDriverId = ? AND ((SELECT COUNT(*) FROM pods p WHERE p.loadId = l.id AND p.status IN ('signed','emailed'))
        < (CASE WHEN l.podMode = 'paper' THEN COALESCE(l.paperStops, 1) ELSE 1 END)
        -- a paper load whose POD photos are all in stays FIX_HOURS more, so the driver can retake or add a page (James, Bri-Zel 12/17)
        OR (l.podMode = 'paper' AND (SELECT MAX(p.uploadedAt) FROM pods p WHERE p.loadId = l.id AND p.paperSigned = 1 AND p.status IN ('signed','emailed')) > ?))
      ORDER BY l.createdAt DESC LIMIT 50`).all(r.driver.id, Date.now() - FIX_HOURS * 3600e3)
      .filter(l => !loadIds.includes(l.loadId))
      .forEach(l => { loadIds.push(l.loadId); rows.push({ ...l, id: 'load:' + l.loadId, noDoc: true, status: 'none', stopNumber: null, receiverName: null, docType: null, filename: null, fields: null }); });
  } catch (e) {}
  if (loadIds.length) {
    const ph = loadIds.map(() => '?').join(',');
    const mates = db.prepare(`SELECT p.*, l.orgId AS loadOrgId, l.customerId AS loadCustomerId, COALESCE(NULLIF(l.customer,''), c.name) AS loadCustomer FROM pods p
        LEFT JOIN loads l ON l.id = p.loadId
        LEFT JOIN customers c ON c.id = l.customerId
        WHERE p.loadId IN (${ph}) AND p.status IN ('prepared','awaiting_build','needs_reupload') AND p.assignedFulfilledAt IS NULL
        ORDER BY (p.stopNumber IS NULL), p.stopNumber ASC, p.uploadedAt ASC`).all(...loadIds);
    mates.forEach(p => { if (!seen.has(p.id)) { seen.add(p.id); rows.push(p); } });
  }
  const parse = (s) => { try { return s ? JSON.parse(s) : []; } catch (e) { return []; } };
  const reqCache = {}, answersCache = {}, fieldsCache = {}, lblCache = {};
  const LF = require('./loadfields');
  const loadFieldsFor = id => { try { const l = db.prepare('SELECT id, orgId FROM loads WHERE id = ?').get(id); return l ? LF.valuesFor(l).filter(f => f.showDriver && f.value).map(f => ({ name: f.name, value: f.value })) : []; } catch (e) { return []; } };
  const reqFor = p => { const k = (p.loadOrgId || org) + '|' + (p.loadCustomerId || ''); if (!reqCache[k]) { try { reqCache[k] = steps.flagsFor(p.loadOrgId || org, p.loadCustomerId || null); } catch (e) { reqCache[k] = null; } } return reqCache[k]; };
  // Per-load signing progress so the phone can show "1 of 2 signed — Stop 2 still needs signing". total counts
  // every stop on the load (signed + ready + awaiting); signed counts the ones already completed.
  const prog = {};
  if (loadIds.length) {
    const ph2 = loadIds.map(() => '?').join(',');
    db.prepare(`SELECT loadId,
        SUM(CASE WHEN status IN ('signed','emailed') THEN 1 ELSE 0 END) AS signed,
        SUM(CASE WHEN status IN ('prepared','awaiting_build','needs_reupload','signed','emailed') THEN 1 ELSE 0 END) AS total
      FROM pods WHERE loadId IN (${ph2}) GROUP BY loadId`).all(...loadIds)
      .forEach(r => { prog[r.loadId] = { signed: Number(r.signed || 0), total: Number(r.total || 0) }; });
  }
  // Pickup status per load, so the app shows "✓ Picked up" instead of the button once it's been tapped.
  const pickup = {};
  if (loadIds.length) {
    const ph3 = loadIds.map(() => '?').join(',');
    db.prepare(`SELECT id, pickedUpAt, pickedUpGps, enRouteAt FROM loads WHERE id IN (${ph3})`).all(...loadIds)
      .forEach(l => { pickup[l.id] = { at: l.pickedUpAt || null, gps: l.pickedUpGps || null, enRouteAt: l.enRouteAt || null }; });
  }
  // The driver's open "Report an issue" on each load, so the card shows "Reported … · dispatch notified".
  const issues = {};
  if (loadIds.length) {
    try {
      db.prepare(`SELECT loadId, kind, createdAt FROM load_issues WHERE resolvedAt IS NULL AND loadId IN (${loadIds.map(() => '?').join(',')}) ORDER BY createdAt ASC`).all(...loadIds)
        .forEach(i => { issues[i.loadId] = { kind: i.kind, at: i.createdAt }; });
    } catch (e) {}
  }
  // In/out times per load (pickup + each stop), so each row can show its own stop's check-in state.
  const times = stoptimes.mapFor(loadIds);
  const timesFor = (loadId, kind, stop) => (times[loadId] || []).find(t => t.kind === kind && (kind === 'pickup' || t.stopNumber === (stop || 1))) || null;
  // awaiting_build docs are ones the driver handed to dispatch — shown as "waiting", not yet signable.
  const instr = {}, mode = {};
  const lane = {};   // pickup and delivery city/state, shown next to the load # so drivers can tell loads apart
  const info = {};   // Load info from the rate con (stops, phones, hours) — no money, see loadinfo.js
  const loadPo = {}; // the LOAD's own PO #: a document filed on it can carry another (12/15: "PO.1" from a re-filed upload)
  if (loadIds.length) db.prepare(`SELECT id, poNumber, instructions, podMode, paperStops, origin, destination, stopInfo, paperBolAt, pickupAt, deliveryDate FROM loads WHERE id IN (${loadIds.map(() => '?').join(',')})`).all(...loadIds)
    .forEach(l => { loadPo[l.id] = (l.poNumber || '').trim() || null; instr[l.id] = l.instructions || null; info[l.id] = require('./loadinfo').parse(l.stopInfo); mode[l.id] = { podMode: l.podMode || null, paperStops: l.podMode === 'paper' ? (l.paperStops || 1) : null, paperBol: l.podMode === 'paper' && !!l.paperBolAt }; lane[l.id] = { origin: l.origin || null, destination: l.destination || null, pickupAt: l.pickupAt || null, deliveryDate: l.deliveryDate || null }; });
  const sent = {};
  if (loadIds.length) db.prepare(`SELECT id, loadId, stopNumber, uploadedAt FROM pods WHERE paperSigned = 1 AND status IN ('signed','emailed') AND loadId IN (${loadIds.map(() => '?').join(',')}) ORDER BY uploadedAt`).all(...loadIds)
    .forEach(x => { (sent[x.loadId] = sent[x.loadId] || []).push({ podId: x.id, stop: x.stopNumber || 1, at: x.uploadedAt }); });
  const loads = rows.map(p => ({ id: p.id, loadId: p.loadId, poNumber: loadPo[p.loadId] || p.poNumber, loadNumber: p.loadNumber, consignee: p.consignee, noDoc: !!p.noDoc, instructions: instr[p.loadId] || null,
    loadInfo: info[p.loadId] ? { stops: info[p.loadId].stops, equipment: info[p.loadId].equipment, commodity: info[p.loadId].commodity, weight: info[p.loadId].weight, miles: info[p.loadId].miles, notes: info[p.loadId].notes } : null,    origin: (lane[p.loadId] || {}).origin || null, destination: (lane[p.loadId] || {}).destination || null,
    // dates on the card, and the list in pickup order (James, Bri-Zel 12/17: "dates not visible or not in order")
    pickupAt: (lane[p.loadId] || {}).pickupAt || null, deliveryDate: (lane[p.loadId] || {}).deliveryDate || null,
    // POD photos already sent on a paper load: each can be retaken until fixUntil
    sentPods: p.noDoc ? (sent[p.loadId] || []) : undefined, fixUntil: p.noDoc && (sent[p.loadId] || []).length ? Math.max(...sent[p.loadId].map(x => x.at)) + FIX_HOURS * 3600e3 : undefined,
    // 'paper' = send a photo of the signed paper BOL; 'epod' = sign on the phone; null = not set
    podMode: (mode[p.loadId] || {}).podMode || null, paperStops: (mode[p.loadId] || {}).paperStops || null,
    // the BOL dispatch put on a paper load, to show or print from Load info (paperbol.js)
    paperBolUrl: (mode[p.loadId] || {}).paperBol ? `/api/drivers/my-loads/${p.loadId}/bol.pdf` : null,
    pickedUpAt: (pickup[p.loadId] || {}).at || null, pickedUpGps: (pickup[p.loadId] || {}).gps || null, enRouteAt: (pickup[p.loadId] || {}).enRouteAt || null,
    openIssue: issues[p.loadId] || null,
    pickupTimes: timesFor(p.loadId, 'pickup'), stopTimes: timesFor(p.loadId, 'delivery', p.stopNumber),
    // Paper-BOL loads have no document per stop, so send every stop's times (the app shows the next stop's check-in)
    deliveryTimes: p.noDoc ? (times[p.loadId] || []).filter(t => t.kind === 'delivery') : undefined,
    // A carrier's driver on another company's load (Show Me on a Callahan load) sees that company as the customer,
    // the same as the carrier's office does — not the shipper on the broker's side (Doman Lumber).
    ...(() => { const by = dispatchedBy(p.loadId, org); return by ? { customerId: null, customerName: by } : { customerId: p.loadCustomerId || null, customerName: p.loadCustomer || null }; })(),
    receiverName: p.receiverName, stopNumber: p.stopNumber, docType: p.docType,
    awaiting: p.status === 'awaiting_build',
    reupload: p.status === 'needs_reupload', rejectedPage: p.rejectedPage || null, rejectReason: p.rejectReason || null,
    loadSigned: (prog[p.loadId] || {}).signed || 0, loadTotal: (prog[p.loadId] || {}).total || 0,
    filename: p.filename, fields: parse(p.fields), fileUrl: p.noDoc ? null : '/api/pods/' + p.id + '/file',
    // what this load's company (and customer) requires of the driver, and the answers so far
    req: p.loadId ? reqFor(p) : null,
    loadFields: p.loadId ? (fieldsCache[p.loadId] || (fieldsCache[p.loadId] = loadFieldsFor(p.loadId))) : [],
    ownerLabels: p.loadOrgId ? (lblCache[p.loadOrgId] || (lblCache[p.loadOrgId] = LF.labels(p.loadOrgId))) : null, answers: p.loadId ? (answersCache[p.loadId] || (answersCache[p.loadId] = steps.answersFor(p.loadId).map(a => ({ stepId: a.stepId, stopNumber: a.stopNumber, value: a.value })))) : [] }));
  // Per-org "Simple mode" field flags so the driver app hides the same optional inputs dispatch turned off.
  let uiFlags = {}; try { uiFlags = resolveUiFlags(org); } catch (e) {}
  let labels = {}; try { labels = LF.labels(org); } catch (e) {}
  res.json({ loads, uiFlags, labels, fixHours: FIX_HOURS });
});

// "Done loads" folder at the bottom of the driver app: this driver's finished loads (every stop's signed BOL is in,
// whoever filed it — the driver or the office), so a load that dropped off "Your loads" can still be found
// (Daniel, PRS 12/18: "he doesn't see the loads he did earlier this week"). Read-only; last 60 days, newest first.
router.get('/done-loads', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.json({ loads: [] });
  const since = Date.now() - 60 * 86400e3, fixCut = Date.now() - FIX_HOURS * 3600e3;
  let rows = [];
  try {
    rows = db.prepare(`SELECT l.id, l.poNumber, l.loadNumber, l.origin, l.destination, l.pickupAt, l.deliveryDate, l.podMode, l.pickedUpAt,
        (SELECT COUNT(*) FROM pods p WHERE p.loadId = l.id AND p.status IN ('signed','emailed')) AS signedN,
        (SELECT MAX(p.uploadedAt) FROM pods p WHERE p.loadId = l.id AND p.status IN ('signed','emailed')) AS doneAt,
        (SELECT MAX(p.uploadedAt) FROM pods p WHERE p.loadId = l.id AND p.paperSigned = 1 AND p.status IN ('signed','emailed')) AS paperAt,
        CASE WHEN l.podMode = 'paper' THEN COALESCE(l.paperStops, 1) ELSE 1 END AS needN
      FROM loads l WHERE l.assignedDriverId = ? AND COALESCE(l.createdAt, 0) > ?
      ORDER BY l.createdAt DESC LIMIT 200`).all(r.driver.id, since)
      // finished, and no longer on "Your loads" (a paper load stays there FIX_HOURS so a page can be retaken)
      .filter(l => l.signedN >= l.needN && !(l.podMode === 'paper' && l.paperAt && l.paperAt > fixCut));
  } catch (e) { rows = []; }
  rows.sort((a, b) => (b.pickupAt || b.doneAt || 0) - (a.pickupAt || a.doneAt || 0));
  res.json({ loads: rows.slice(0, 60).map(l => ({ loadId: l.id, poNumber: l.poNumber, loadNumber: l.loadNumber, origin: l.origin || null,
    destination: l.destination || null, pickupAt: l.pickupAt || null, deliveryDate: l.deliveryDate || null, podMode: l.podMode || null,
    pickedUpAt: l.pickedUpAt || null, doneAt: l.doneAt || null })) });
});

// Driver taps "Pickup complete" — stamp the load with a GPS + timestamp pickup event. No signature: this is a
// lightweight "I've got the freight / I'm rolling" status so dispatch can see where the driver is on the load.
// Re-tapping just refreshes the time/location (idempotent).
router.post('/my-loads/:loadId/pickup', express.json({ limit: '28mb' }), (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(req.params.loadId);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  // The driver must be engaged on this load: their org owns / carries / brokers it, or a pod on it is theirs.
  const org = r.driver.orgId || null;
  const engaged = (load.carrierId && load.carrierId === org) || (load.orgId && load.orgId === org) || (load.brokerId && load.brokerId === org)
    || !!db.prepare(`SELECT 1 FROM pods WHERE loadId = ? AND (assignedDriverId = ? OR signedByDriverId = ?) LIMIT 1`).get(load.id, r.driver.id, r.driver.id);
  if (!engaged) return res.status(403).json({ error: 'This load is not assigned to you' });
  const b = req.body || {};
  const { at, cid } = sentLate(b);
  let had = []; try { had = JSON.parse(load.pickedUpPhotos || '[]') || []; } catch (e) {}
  if (cid && load.pickedUpAt && (had.some(p => p && p.cid === cid) || (!(b.photos || []).length && Math.abs(load.pickedUpAt - at) < 60000)))
    return res.json({ ok: true, pickedUpAt: load.pickedUpAt, pickedUpGps: null, photoCount: had.length, already: true });   // the phone missed our first answer
  // What this load's company (and its customer) requires before "Pickup complete"
  let need = {};
  try { need = steps.flagsFor(load.orgId || org, load.customerId || null); } catch (e) {}
  const requirePhoto = !!need.requirePickupPhoto;
  if (need.requireEnRoute && !load.enRouteAt) return res.status(400).json({ error: 'Tap "On my way to pickup" first — this customer requires it.' });
  if (need.requireStopTimes) {
    const t = (stoptimes.mapFor([load.id])[load.id] || []).find(x => x.kind === 'pickup');
    if (!t || !t.inAt) return res.status(400).json({ error: 'Check in at the pickup first — this customer requires it.' });
  }
  const stillNeeded = steps.missing(load, 'pickup');
  if (stillNeeded.length) return res.status(400).json({ error: 'Before pickup complete: ' + stillNeeded.join(', ') + '.' });
  const photosIn = Array.isArray(b.photos)
    ? b.photos.filter(s => typeof s === 'string' && s.indexOf('data:image/') === 0).slice(0, 6) : [];
  if (requirePhoto && !photosIn.length) return res.status(400).json({ error: 'A photo is required at pickup — take at least one.' });
  let gps = null;
  if (b.gps && typeof b.gps.lat === 'number' && typeof b.gps.lng === 'number') {
    gps = { lat: b.gps.lat, lng: b.gps.lng, acc: (typeof b.gps.acc === 'number' ? Math.round(b.gps.acc) : null) };
  }
  // Save each photo to disk; keep only the ids/time in the load row.
  const photoRefs = [];
  if (photosIn.length) {
    try {
      const dir = path.join(DATA_DIR, 'pickup-photos');
      fs.mkdirSync(dir, { recursive: true });
      photosIn.forEach(durl => {
        const m = /^data:image\/[\w.+-]+;base64,(.+)$/.exec(durl);
        if (!m) return;
        const pid = crypto.randomUUID();
        try { fs.writeFileSync(path.join(dir, pid + '.jpg'), Buffer.from(m[1], 'base64')); photoRefs.push(cid ? { id: pid, at, cid } : { id: pid, at }); } catch (e) {}
      });
    } catch (e) {}
  }
  // Keep photos already on the load (an earlier tap, or a pickup photo dispatch filed from a stray upload) and add these.
  let keep = []; try { keep = JSON.parse(load.pickedUpPhotos || '[]') || []; } catch (e) {}
  const allPhotos = keep.concat(photoRefs).slice(-12);
  try {
    db.prepare(`UPDATE loads SET pickedUpAt = ?, pickedUpGps = ?, pickedUpPhotos = ? WHERE id = ?`)
      .run(at, gps ? JSON.stringify(gps) : null, allPhotos.length ? JSON.stringify(allPhotos) : null, load.id);
  } catch (e) {}
  const where = gps ? (' near ' + gps.lat.toFixed(5) + ', ' + gps.lng.toFixed(5)) : ' (location unavailable)';
  const photoNote = photoRefs.length ? (' with ' + photoRefs.length + ' photo' + (photoRefs.length === 1 ? '' : 's')) : '';
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'picked_up',
    detail: 'Picked up by ' + (r.driver.name || 'driver') + where + photoNote, actor: (r.driver.name || 'Driver') });
  // Pickup complete = out of the pickup (when in/out times are on and no check-out was recorded yet).
  stoptimes.autoOut({ load, kind: 'pickup', at, gps, by: r.driver.name || 'Driver', source: 'pickup', fallbackOrgId: org });
  // Relay load: another driver delivers. Pickup complete hands the load to them (the pickup info stays on the load).
  let handedOffTo = null;
  if (load.deliveryDriverId && load.deliveryDriverId !== r.driver.id) {
    try { handedOffTo = require('./loads').handOff(db.prepare(`SELECT * FROM loads WHERE id = ?`).get(load.id), r.driver.name || 'Driver'); }
    catch (e) { console.error('[hand-off]', load.id, e.message); }
  }
  res.json({ ok: true, pickedUpAt: at, pickedUpGps: gps, photoCount: allPhotos.length, handedOffTo });
  // Tell the customer's contacts who asked for it ("Picked up" email, per contact in the customer list). Only on the
  // first pickup tap — a re-tap or an Undo-and-redo doesn't email them again.
  // Each new photo goes through the page clean-up first (a photo of the BOL comes out cropped and sharpened, marked as
  // the BOL signed at pickup), then the customer's "Picked up" email goes with the cleaned photos.
  const cleaning = photoRefs.length ? require('./pickupclean').cleanPickupPhotos(load.id, photoRefs.map(p => p.id)).catch(() => 0) : Promise.resolve(0);
  if (!load.pickedUpAt && !load.pickupNoticeAt) cleaning.then(() => emailPickupNotice(load, at, photoRefs)).catch(e => console.error('[pickup notice]', load.id, e.message));
});

// The "picked up" email to the customer's contacts, with the driver's pickup photos attached when they fit.
async function emailPickupNotice(load, at, photoRefs) {
  const { customerPickupEmails } = require('./customers');
  const to = customerPickupEmails(load.customerId);
  if (!to.length) return;
  try { db.prepare(`UPDATE loads SET pickupNoticeAt = ? WHERE id = ?`).run(at, load.id); } catch (e) {}
  const LF = require('./loadfields');
  const { sendStatusNotice } = require('./mailer');
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const po = load.poNumber ? (LF.term(load.orgId, 'poNumber', true) + ' ' + load.poNumber) : (LF.term(load.orgId, 'loadNumber', true) + ' ' + (load.loadNumber || ''));
  const when = new Date(at).toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' Central';
  const from = load.origin ? (' at ' + load.origin) : '';
  const toCity = load.destination ? (' It is on its way to ' + load.destination + '.') : '';
  // Pickup photos: attach while they add up to under ~2.5 MB (what one email can carry); otherwise just say how many.
  const attachments = []; let size = 0;
  (photoRefs || []).forEach((p, i) => {
    try {
      const fp = path.join(DATA_DIR, 'pickup-photos', p.id + '.jpg'); const n = fs.statSync(fp).size;
      if (size + n <= 2.5 * 1024 * 1024) { attachments.push({ filename: 'pickup-photo-' + (i + 1) + '.jpg', path: fp, contentType: 'image/jpeg' }); size += n; }
    } catch (e) {}
  });
  const photoLine = photoRefs && photoRefs.length ? (attachments.length === photoRefs.length ? ' The driver\'s pickup photos are attached.' : (' The driver took ' + photoRefs.length + ' pickup photo' + (photoRefs.length === 1 ? '' : 's') + (attachments.length ? '; the first ' + attachments.length + ' are attached.' : '.'))) : '';
  const line = po + ' was picked up' + from + ' on ' + when + '.' + toCity + photoLine;
  const r = await sendStatusNotice({ to, subject: 'Picked up — ' + po,
    text: line + '\n\nThank you,\nHaulProof',
    html: '<p style="font:15px system-ui,Arial,sans-serif;color:#1f2733">' + esc(line) + '</p><p style="font:15px system-ui,Arial,sans-serif;color:#1f2733">Thank you,<br>HaulProof</p>',
    attachments });
  const sentTo = r.sentTo || [];
  const detail = r.sent ? ('Pickup email sent to ' + sentTo.join(', ')) : r.simulated ? ('Pickup email simulated (email not set up) — would have gone to ' + sentTo.join(', ')) : ('Pickup email not sent' + (r.reason ? ' (' + r.reason + ')' : '') + ' — intended for ' + to.join(', '));
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'emailed', detail, actor: 'HaulProof' });
}

// Photos that waited on the phone for signal: how long ago the driver tapped (an age, so a wrong phone clock doesn't
// matter) gives the real time, and the phone's id for that send keeps a repeat from filing the photos twice.
function sentLate(b) {
  const age = Number(b.ageMs);
  return { at: Date.now() - (Number.isFinite(age) && age > 0 ? Math.min(age, 7 * 86400000) : 0),
    cid: /^[\w-]{6,64}$/.test(String(b.clientId || '')) ? String(b.clientId) : null };
}
// Driver taps "On my way to pickup" — stamps the load with the time (and GPS) the truck set off, so dispatch and a
// connected FMS see the load is en route before the driver reaches the shipper. Re-tapping refreshes it; Undo clears it.
router.post('/my-loads/:loadId/en-route', express.json(), (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(req.params.loadId);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const org = r.driver.orgId || null;
  const engaged = (load.carrierId && load.carrierId === org) || (load.orgId && load.orgId === org) || (load.brokerId && load.brokerId === org)
    || !!db.prepare(`SELECT 1 FROM pods WHERE loadId = ? AND (assignedDriverId = ? OR signedByDriverId = ?) LIMIT 1`).get(load.id, r.driver.id, r.driver.id);
  if (!engaged) return res.status(403).json({ error: 'This load is not assigned to you' });
  if (load.pickedUpAt) return res.status(400).json({ error: 'This load is already picked up' });
  const b = req.body || {};
  const gps = b.gps && typeof b.gps.lat === 'number' && typeof b.gps.lng === 'number'
    ? { lat: b.gps.lat, lng: b.gps.lng, acc: (typeof b.gps.acc === 'number' ? Math.round(b.gps.acc) : null) } : null;
  const at = Date.now();
  db.prepare(`UPDATE loads SET enRouteAt = ?, enRouteGps = ? WHERE id = ?`).run(at, gps ? JSON.stringify(gps) : null, load.id);
  const where = gps ? (' near ' + gps.lat.toFixed(5) + ', ' + gps.lng.toFixed(5)) : ' (location unavailable)';
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'en_route',
    detail: 'On the way to pickup — ' + (r.driver.name || 'driver') + where, actor: (r.driver.name || 'Driver') });
  res.json({ ok: true, enRouteAt: at, enRouteGps: gps });
});
router.post('/my-loads/:loadId/en-route/undo', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(req.params.loadId);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const org = r.driver.orgId || null;
  const engaged = (load.carrierId && load.carrierId === org) || (load.orgId && load.orgId === org) || (load.brokerId && load.brokerId === org)
    || !!db.prepare(`SELECT 1 FROM pods WHERE loadId = ? AND (assignedDriverId = ? OR signedByDriverId = ?) LIMIT 1`).get(load.id, r.driver.id, r.driver.id);
  if (!engaged) return res.status(403).json({ error: 'This load is not assigned to you' });
  db.prepare(`UPDATE loads SET enRouteAt = NULL, enRouteGps = NULL WHERE id = ?`).run(load.id);
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'en_route_cleared',
    detail: '"On the way to pickup" undone by ' + (r.driver.name || 'driver'), actor: (r.driver.name || 'Driver') });
  res.json({ ok: true });
});

// Driver taps "Report an issue / breakdown": saves it on the load (red banner in the portal until someone resolves it)
// and emails the office right away — the broker's and the owner's check-on contacts plus the load's dispatchers, and
// the carrier's own dispatcher if one is set. Sent at any hour (a breakdown at 2 AM still needs to reach someone).
const ISSUE_KINDS = { breakdown: 'Breakdown', accident: 'Accident', delay: 'Running late / delay', load: 'Problem with the load', other: 'Other' };
function issueRecipients(load) {
  const out = new Set();
  const add = s => String(s || '').split(/[;,\s]+/).filter(e => /@/.test(e)).forEach(e => out.add(e.toLowerCase()));
  // The office running the load is the broker when there is one, else the load's owner. A broker's customer (the
  // shipper who handed the load to Callahan) is never told automatically: the broker decides what to tell them
  // (Brian 12/15). The carrier's own dispatchers on the load still hear about their driver.
  const office = load.brokerId || load.orgId;
  if (office) {
    try { const o = db.prepare(`SELECT checkOnEmails FROM orgs WHERE id = ?`).get(office); if (o) add(o.checkOnEmails); } catch (e) {}
  }
  const orgsOk = [office, load.carrierId].filter(Boolean);
  try {
    db.prepare(`SELECT u.email, d.orgId FROM load_dispatchers d JOIN users u ON u.id = d.userId WHERE d.loadId = ?`).all(load.id)
      .forEach(u => { if (orgsOk.includes(u.orgId)) add(u.email); });
  } catch (e) {}
  return [...out];
}
function issueEmail(load, driver, kindLabel, note, gps, at) {
  const base = (process.env.PORTAL_URL || 'https://haulproofepod.com').replace(/\/+$/, '');
  const link = base + '/app?load=' + encodeURIComponent(load.id);
  const ref = load.loadNumber || load.poNumber || load.id;
  const when = new Date(at).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' CT';
  const map = gps ? ('https://maps.google.com/?q=' + gps.lat.toFixed(5) + ',' + gps.lng.toFixed(5)) : null;
  const carrier = load.carrierId ? ((db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(load.carrierId) || {}).name || '') : '';
  const phone = driver.phone || '';
  const lane = [load.origin, load.destination].filter(Boolean).join(' → ');
  const subject = '⚠️ ' + kindLabel + ' reported — load ' + ref + ' (' + (driver.name || 'driver') + ')';
  const lines = [
    (driver.name || 'A driver') + ' reported: ' + kindLabel,
    '',
    note ? ('"' + note + '"') : '(no description)',
    '',
    'Load: ' + ref + (load.poNumber && load.poNumber !== ref ? (' (PO ' + load.poNumber + ')') : ''),
    lane ? ('Lane: ' + lane) : null,
    carrier ? ('Carrier: ' + carrier) : null,
    'Driver: ' + (driver.name || '') + (phone ? (' · ' + phone) : ''),
    'When: ' + when,
    map ? ('Location: ' + map) : 'Location: not available',
    '',
    'Open the load: ' + link,
  ].filter(l => l !== null);
  const e = escapeHtml;
  const html = `<div style="font-family:-apple-system,system-ui,'Segoe UI',Arial,sans-serif;color:#1f2733;font-size:15px;line-height:1.5;max-width:560px;">`
    + `<div style="background:#fdecea;border:1px solid #f3b4ae;border-radius:10px;padding:12px 16px;margin:0 0 14px;"><b style="color:#b42318;">⚠️ ${e(kindLabel)}</b> reported by <b>${e(driver.name || 'driver')}</b></div>`
    + `<p style="margin:0 0 14px;font-size:16px;">${note ? ('&ldquo;' + e(note) + '&rdquo;') : '<i>(no description)</i>'}</p>`
    + `<table style="border-collapse:collapse;font-size:14px;">`
    + [['Load', ref + (load.poNumber && load.poNumber !== ref ? (' (PO ' + load.poNumber + ')') : '')], ['Lane', lane], ['Carrier', carrier],
       ['Driver', (driver.name || '') + (phone ? (' · ' + phone) : '')], ['When', when]]
        .filter(r => r[1]).map(r => `<tr><td style="padding:3px 12px 3px 0;color:#5a6b82;">${r[0]}</td><td style="padding:3px 0;">${e(r[1])}</td></tr>`).join('')
    + `<tr><td style="padding:3px 12px 3px 0;color:#5a6b82;">Location</td><td style="padding:3px 0;">${map ? `<a href="${map}">Open map</a>` : 'not available'}</td></tr>`
    + `</table>`
    + `<p style="margin:18px 0 0;"><a href="${link}" style="display:inline-block;background:#1655d1;color:#fff;font-weight:700;text-decoration:none;padding:10px 18px;border-radius:9px;">Open the load</a></p></div>`;
  return { subject, text: lines.join('\n'), html };
}
router.post('/my-loads/:loadId/issue', express.json(), async (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(req.params.loadId);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const org = r.driver.orgId || null;
  const engaged = (load.carrierId && load.carrierId === org) || (load.orgId && load.orgId === org) || (load.brokerId && load.brokerId === org)
    || !!db.prepare(`SELECT 1 FROM pods WHERE loadId = ? AND (assignedDriverId = ? OR signedByDriverId = ?) LIMIT 1`).get(load.id, r.driver.id, r.driver.id);
  if (!engaged) return res.status(403).json({ error: 'This load is not assigned to you' });
  const b = req.body || {};
  const kind = ISSUE_KINDS[b.kind] ? b.kind : 'other';
  const note = String(b.note || '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  if (!note && kind === 'other') return res.status(400).json({ error: 'Say what happened in a few words' });
  // A double tap (or a retry on a slow connection) shouldn't send two alerts.
  const last = db.prepare(`SELECT createdAt, note FROM load_issues WHERE loadId = ? AND driverId = ? ORDER BY createdAt DESC LIMIT 1`).get(load.id, r.driver.id);
  if (last && Date.now() - last.createdAt < 60000 && (last.note || '') === note) return res.json({ ok: true, duplicate: true, at: last.createdAt });
  const gps = b.gps && typeof b.gps.lat === 'number' && typeof b.gps.lng === 'number' ? { lat: b.gps.lat, lng: b.gps.lng } : null;
  const at = Date.now();
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO load_issues (id, loadId, orgId, driverId, driverName, kind, note, gpsLat, gpsLng, createdAt) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(id, load.id, load.orgId || null, r.driver.id, r.driver.name || null, kind, note || null, gps ? gps.lat : null, gps ? gps.lng : null, at);
  const label = ISSUE_KINDS[kind];
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'driver_issue',
    detail: '⚠️ ' + label + ' reported by ' + (r.driver.name || 'driver') + (note ? (': ' + note) : '')
      + (gps ? (' (near ' + gps.lat.toFixed(5) + ', ' + gps.lng.toFixed(5) + ')') : ''), actor: (r.driver.name || 'Driver') });
  let to = issueRecipients(load), fallback = false;
  if (!to.length) { to = [helpEmail()].filter(Boolean); fallback = true; }
  let emailed = false;
  if (to.length) {
    const m = issueEmail(load, r.driver, label, note, gps, at);
    try { const sr = await sendMail({ to, subject: m.subject, text: m.text, html: m.html }); emailed = !(sr && sr.sent === false); }
    catch (e) { console.error('[driver-issue] mail', e.message); }
  }
  res.json({ ok: true, id, at, notified: emailed, fallback });
});

// Driver answers one of the company's own steps ("Seal #", "Straps checked"…) for the pickup or a delivery stop
router.post('/my-loads/:loadId/step', express.json(), (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(req.params.loadId);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const org = r.driver.orgId || null;
  const engaged = (load.carrierId && load.carrierId === org) || (load.orgId && load.orgId === org) || (load.brokerId && load.brokerId === org)
    || !!db.prepare(`SELECT 1 FROM pods WHERE loadId = ? AND (assignedDriverId = ? OR signedByDriverId = ?) LIMIT 1`).get(load.id, r.driver.id, r.driver.id);
  if (!engaged) return res.status(403).json({ error: 'This load is not assigned to you' });
  const b = req.body || {};
  try {
    const gps = b.gps && typeof b.gps.lat === 'number' && typeof b.gps.lng === 'number' ? { lat: b.gps.lat, lng: b.gps.lng } : null;
    const a = steps.answer(load, { stepId: b.stepId, stopNumber: b.stopNumber, value: b.value, gps }, r.driver.id);
    const st = db.prepare('SELECT name, whenAt FROM driver_steps WHERE id = ?').get(b.stepId) || {};
    logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'driver_step',
      detail: (st.name || 'Step') + (st.whenAt === 'pickup' ? ' (pickup)' : ' (stop ' + (Number(b.stopNumber) || 1) + ')') + ': ' + (a ? a.value : 'cleared') + ' — ' + (r.driver.name || 'driver'), actor: r.driver.name || 'Driver' });
    res.json({ ok: true, answers: steps.answersFor(load.id).map(x => ({ stepId: x.stepId, stopNumber: x.stopNumber, value: x.value })) });
  } catch (e) { if (e instanceof steps.StepError) return res.status(e.status).json({ error: e.message }); throw e; }
});

// Driver self-undo of a pickup they just recorded (e.g. an accidental tap). Clears the time/GPS/photos and logs
// it, so the record stays honest. Same engagement check as marking a pickup.
router.post('/my-loads/:loadId/pickup/undo', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(req.params.loadId);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const org = r.driver.orgId || null;
  const engaged = (load.carrierId && load.carrierId === org) || (load.orgId && load.orgId === org) || (load.brokerId && load.brokerId === org)
    || !!db.prepare(`SELECT 1 FROM pods WHERE loadId = ? AND (assignedDriverId = ? OR signedByDriverId = ?) LIMIT 1`).get(load.id, r.driver.id, r.driver.id);
  if (!engaged) return res.status(403).json({ error: 'This load is not assigned to you' });
  try {
    const photos = load.pickedUpPhotos ? JSON.parse(load.pickedUpPhotos) : [];
    (photos || []).forEach(p => { if (p && /^[a-f0-9-]{36}$/i.test(p.id)) { try { fs.unlinkSync(path.join(DATA_DIR, 'pickup-photos', p.id + '.jpg')); } catch (e) {} } });
    try { require('./pickupclean').removeFiles(photos); } catch (e) {}
  } catch (e) {}
  try { db.prepare(`UPDATE loads SET pickedUpAt = NULL, pickedUpGps = NULL, pickedUpPhotos = NULL WHERE id = ?`).run(load.id); }
  catch (e) { try { db.prepare(`UPDATE loads SET pickedUpAt = NULL, pickedUpGps = NULL WHERE id = ?`).run(load.id); } catch (e2) {} }
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'pickup_cleared', detail: 'Pickup undone by ' + (r.driver.name || 'driver'), actor: (r.driver.name || 'Driver') });
  stoptimes.clearAutoOut(load, 'pickup', 0, 'pickup');   // the automatic check-out came from that pickup — undo it too
  res.json({ ok: true });
});

// Driver Check in / Check out at a stop: { kind: 'pickup' | 'delivery', stopNumber, action: 'in' | 'out', gps, undo }.
// Only when the load's account has in/out times turned on. Same engagement check as pickup.
router.post('/my-loads/:loadId/stop-time', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(req.params.loadId);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const org = r.driver.orgId || null;
  const engaged = (load.carrierId && load.carrierId === org) || (load.orgId && load.orgId === org) || (load.brokerId && load.brokerId === org)
    || !!db.prepare(`SELECT 1 FROM pods WHERE loadId = ? AND (assignedDriverId = ? OR signedByDriverId = ?) LIMIT 1`).get(load.id, r.driver.id, r.driver.id);
  if (!engaged) return res.status(403).json({ error: 'This load is not assigned to you' });
  if (!stoptimes.enabledFor(load, org)) return res.status(400).json({ error: 'In/out times are turned off for this account' });
  const b = req.body || {};
  try {
    const args = { load, kind: b.kind, stopNumber: b.stopNumber, action: b.action, gps: b.gps, driverName: r.driver.name };
    const t = b.undo ? stoptimes.driverUndo(args) : stoptimes.driverMark(args);
    res.json({ ok: true, times: t });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Driver attaches delivery proof photos on the "Send documents & complete" screen. Unlike pickup (one per load),
// a load can have several deliveries (stops), so these APPEND to the load's delivery-photo list, each tagged with
// its stop number. Same engagement check as pickup.
router.post('/my-loads/:loadId/delivery-photos', express.json({ limit: '28mb' }), (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(req.params.loadId);
  if (!load) return res.status(404).json({ error: 'Load not found' });
  const org = r.driver.orgId || null;
  const engaged = (load.carrierId && load.carrierId === org) || (load.orgId && load.orgId === org) || (load.brokerId && load.brokerId === org)
    || !!db.prepare(`SELECT 1 FROM pods WHERE loadId = ? AND (assignedDriverId = ? OR signedByDriverId = ?) LIMIT 1`).get(load.id, r.driver.id, r.driver.id);
  if (!engaged) return res.status(403).json({ error: 'This load is not assigned to you' });
  const b = req.body || {};
  const photosIn = Array.isArray(b.photos)
    ? b.photos.filter(s => typeof s === 'string' && s.indexOf('data:image/') === 0).slice(0, 6) : [];
  if (!photosIn.length) return res.status(400).json({ error: 'No photos to save' });
  let stopNumber = null; { const n = parseInt(b.stopNumber, 10); if (Number.isFinite(n) && n > 0) stopNumber = n; }
  const { at, cid } = sentLate(b);
  let had = []; try { had = JSON.parse(load.deliveredPhotos || '[]') || []; } catch (e) {}
  if (cid && had.some(p => p && p.cid === cid)) return res.json({ ok: true, added: 0, total: had.length, already: true });
  const newRefs = [];
  try {
    const dir = path.join(DATA_DIR, 'delivery-photos');
    fs.mkdirSync(dir, { recursive: true });
    photosIn.forEach(durl => {
      const m = /^data:image\/[\w.+-]+;base64,(.+)$/.exec(durl);
      if (!m) return;
      const pid = crypto.randomUUID();
      try { fs.writeFileSync(path.join(dir, pid + '.jpg'), Buffer.from(m[1], 'base64')); newRefs.push(cid ? { id: pid, at, stopNumber: stopNumber, cid } : { id: pid, at, stopNumber: stopNumber }); } catch (e) {}
    });
  } catch (e) {}
  if (!newRefs.length) return res.status(500).json({ error: 'Could not save the photos' });
  let existing = []; try { existing = load.deliveredPhotos ? (JSON.parse(load.deliveredPhotos) || []) : []; } catch (e) { existing = []; }
  const merged = existing.concat(newRefs).slice(0, 60);   // generous cap across all stops on a load
  try { db.prepare(`UPDATE loads SET deliveredPhotos = ? WHERE id = ?`).run(JSON.stringify(merged), load.id); }
  catch (e) { return res.status(500).json({ error: 'Could not record the photos' }); }
  logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'delivery_photos',
    detail: (r.driver.name || 'Driver') + ' added ' + newRefs.length + ' delivery photo' + (newRefs.length === 1 ? '' : 's') + (stopNumber ? ' (Stop ' + stopNumber + ')' : ''), actor: (r.driver.name || 'Driver') });
  res.json({ ok: true, added: newRefs.length, total: merged.length });
});

// This driver's own signed documents — recent by default, or a full-history search when ?q= is given.
// Read-only: the app lets the driver VIEW / SEND / DOWNLOAD these; it never re-opens them for signing.
router.get('/my-documents', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.json({ docs: [] });
  const q = (req.query.q || '').trim();
  const args = [r.driver.id, r.driver.name || '', r.driver.orgId || null];
  let where = '', lim = 60;
  if (q) {
    where = ` AND (poNumber LIKE ? OR loadNumber LIKE ? OR consignee LIKE ? OR receiverName LIKE ? OR filename LIKE ?)`;
    const like = '%' + q + '%'; args.push(like, like, like, like, like); lim = 200;
  }
  const rows = db.prepare(`SELECT id, loadId, poNumber, loadNumber, consignee, receiverName, stopNumber, filename, docType, status, uploadedAt, signedAt
      FROM pods
      WHERE status IN ('signed','emailed')
        AND (signedByDriverId = ? OR (driver = ? AND orgId IS ?))${where}
      ORDER BY uploadedAt DESC LIMIT ${lim}`).all(...args);
  const docs = rows.map(p => ({ id: p.id, loadId: p.loadId, poNumber: p.poNumber, loadNumber: p.loadNumber, consignee: p.consignee,
    receiverName: p.receiverName, stopNumber: p.stopNumber, docType: p.docType,
    filename: p.filename, when: p.uploadedAt || p.signedAt, fileUrl: '/api/pods/' + p.id + '/file' }));
  res.json({ docs, query: q || null });
});

// Driver re-sends a copy of one of their OWN completed documents to typed email address(es). View/send/download
// only — this does not alter or re-sign the document. Opt-outs are honored by the mailer.
router.post('/my-documents/:id/send', express.json(), async (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.driver) return res.status(401).json({ error: 'This link is not valid' });
  const row = db.prepare(`SELECT * FROM pods WHERE id = ? AND status IN ('signed','emailed')
      AND (signedByDriverId = ? OR (driver = ? AND orgId IS ?))`).get(req.params.id, r.driver.id, r.driver.name || '', r.driver.orgId || null);
  if (!row) return res.status(404).json({ error: 'Document not found' });
  const emails = Array.isArray(req.body && req.body.emails)
    ? req.body.emails.map(e => String(e).trim().toLowerCase()).filter(e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))
    : [];
  if (!emails.length) return res.status(400).json({ error: 'Add at least one valid email address' });
  try {
    const mail = await emailPodCopy({ to: emails, pod: { id: row.id, poNumber: row.poNumber, loadNumber: row.loadNumber, consignee: row.consignee, docType: row.docType, filename: row.filename, signedAt: row.signedAt }, filePath: row.filepath });
    const sentTo = mail.sentTo || emails, blocked = mail.blocked || [];
    try { logEvent({ orgId: row.orgId, loadId: row.loadId, poNumber: row.poNumber, type: 'emailed',
      detail: (row.stopNumber ? ('Stop ' + row.stopNumber + ' — ') : '') + 'Copy re-sent by driver to ' + sentTo.join(', ') + (blocked.length ? ' (skipped opted-out: ' + blocked.join(', ') + ')' : ''),
      actor: r.driver.name || 'driver' }); } catch (e) {}
    res.json({ ok: true, sent: !!mail.sent, sentTo, blocked });
  } catch (e) { res.status(500).json({ error: 'Could not send the document' }); }
});

// --- Driver-app load details: pick/add a customer + edit a load's details (device-key auth) ---
function drvNorm(s) { return String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function drvCustOut(c) { return { id: c.id, name: c.name, mcNumber: c.mcNumber, contactName: c.contactName, contactEmail: c.contactEmail }; }

// The driver's org customer list (for the phone picker).
router.get('/customers', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.org) return res.json({ customers: [] });
  const rows = db.prepare(`SELECT * FROM customers WHERE ownerOrgId = ? ORDER BY name COLLATE NOCASE`).all(r.org.id);
  res.json({ customers: rows.map(drvCustOut) });
});
// Add a customer to the org's list from the phone. Exact-name dedup (unless force), same as the portal.
router.post('/customers', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.org) return res.status(401).json({ error: 'This link is not valid' });
  const b = req.body || {};
  const name = (b.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Customer name is required' });
  const q = drvNorm(name);
  const existing = db.prepare(`SELECT * FROM customers WHERE ownerOrgId = ?`).all(r.org.id).find(x => drvNorm(x.name) === q);
  if (existing && !b.force) return res.json({ customer: drvCustOut(existing), existed: true });
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO customers (id, ownerOrgId, name, contactName, contactEmail, createdAt) VALUES (?,?,?,?,?,?)`)
    .run(id, r.org.id, name, (b.contactName || '').trim() || null, (b.contactEmail || '').trim() || null, Date.now());
  res.status(201).json({ customer: drvCustOut(db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id)), existed: false });
});
// Save a load's details (PO / Load # / Consignee / Customer) for a document the driver has open.
router.post('/pods/:id/details', (req, res) => {
  const r = resolveKey(req);
  if (!r || !r.org) return res.status(401).json({ error: 'This link is not valid' });
  const pod = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(req.params.id);
  if (!pod) return res.status(404).json({ error: 'Document not found' });
  const load = pod.loadId ? db.prepare(`SELECT * FROM loads WHERE id = ?`).get(pod.loadId) : null;
  const loadOrg = load ? (load.orgId || null) : (pod.orgId || null);
  // Allow if this driver's org owns it, or the doc is assigned to / was signed by this driver.
  const ownOrg = (loadOrg === (r.org.id || null)) || ((pod.orgId || null) === (r.org.id || null));
  const mine = r.driver && (pod.assignedDriverId === r.driver.id || pod.signedByDriverId === r.driver.id);
  if (!ownOrg && !mine) return res.status(403).json({ error: 'Not allowed' });
  // Once dispatch has prepared the document (or it's signed), its details belong to dispatch — the driver contacts them.
  if (['prepared', 'signed', 'emailed'].includes(pod.status)) return res.status(403).json({ error: 'Set by dispatch — contact dispatch to change these details' });
  const b = req.body || {};
  const po = (b.poNumber !== undefined) ? ((b.poNumber || '').trim() || null) : (load ? load.poNumber : pod.poNumber);
  if (!po) return res.status(400).json({ error: 'PO # is required' });
  const ln = (b.loadNumber !== undefined) ? ((b.loadNumber || '').trim() || null) : (load ? load.loadNumber : pod.loadNumber);
  const cons = (b.consignee !== undefined) ? ((b.consignee || '').trim() || null) : (load ? load.consignee : pod.consignee);
  const curPo = load ? load.poNumber : pod.poNumber;
  if (po !== curPo) {
    const clash = db.prepare(`SELECT id FROM loads WHERE orgId IS ? AND poNumber = ? AND id != ?`).get(loadOrg, po, load ? load.id : '');
    if (clash) return res.status(409).json({ error: 'Another load already uses PO ' + po });
  }
  // Customer can only be changed on a load this driver's org OWNS (mirrors the desktop rule).
  let setCustomer = false, customerId = null, customerName = null;
  if (b.customerId !== undefined && loadOrg === (r.org.id || null)) {
    setCustomer = true;
    const cid = (b.customerId || '').trim() || null;
    if (cid) {
      const c = db.prepare(`SELECT * FROM customers WHERE id = ? AND ownerOrgId IS ?`).get(cid, r.org.id);
      if (!c) return res.status(400).json({ error: 'That customer is not in your list' });
      customerId = c.id; customerName = c.name;
    }
  }
  db.prepare(`UPDATE pods SET poNumber = ?, loadNumber = ?, consignee = ? WHERE id = ?`).run(po, ln, cons, pod.id);
  if (load) {
    if (setCustomer) db.prepare(`UPDATE loads SET poNumber = ?, loadNumber = ?, consignee = ?, customerId = ?, customer = ? WHERE id = ?`).run(po, ln, cons, customerId, customerName, load.id);
    else db.prepare(`UPDATE loads SET poNumber = ?, loadNumber = ?, consignee = ? WHERE id = ?`).run(po, ln, cons, load.id);
    if (po !== curPo) { try { db.prepare(`UPDATE pods SET poNumber = ? WHERE loadId = ?`).run(po, load.id); } catch (e) {} }
  }
  res.json({ ok: true, poNumber: po, loadNumber: ln, consignee: cons, customerId: setCustomer ? customerId : (load ? load.customerId : null) });
});

// --- BROKER managing a CARRIER's roster on their behalf ---------------------------------------------------
// A broker who has handed one of their loads to a carrier can (when that carrier allows it) see the carrier's
// drivers and add new ones straight into the carrier's account — so a small owner-operator doesn't have to set
// themselves up. Gated by: caller is a broker (or super-admin), the target is an active carrier, that carrier's
// allowBrokerDrivers flag is ON, and the broker actually has a load currently assigned to that carrier.
function brokerMayManageCarrier(req, carrierId) {
  if (!carrierId) return { ok: false, code: 400, error: 'No carrier specified' };
  const isSuper = req.user.role === 'superadmin';
  if (!isSuper && req.user.orgKind !== 'broker') return { ok: false, code: 403, error: 'Only a broker can manage a carrier’s drivers.' };
  const carrier = db.prepare(`SELECT * FROM orgs WHERE id = ? AND active = 1`).get(carrierId);
  if (!carrier || carrier.kind !== 'carrier') return { ok: false, code: 404, error: 'Carrier not found' };
  let flags = {}; try { flags = resolveUiFlags(carrierId); } catch (e) {}
  if (!flags.allowBrokerDrivers) return { ok: false, code: 403, errcode: 'broker_drivers_off', error: carrier.name + ' hasn’t turned on broker-added drivers, so only they can manage their roster.' };
  if (isSuper) return { ok: true, carrier };
  // The broker works with this carrier: it's on their approved-carrier list, or they've given it a load.
  const link = db.prepare(`SELECT 1 FROM broker_carriers WHERE brokerId IS ? AND carrierId IS ?`).get(req.user.orgId || null, carrierId)
    || db.prepare(`SELECT 1 FROM loads WHERE (brokerId IS ? OR orgId IS ?) AND carrierId IS ? LIMIT 1`).get(req.user.orgId || null, req.user.orgId || null, carrierId);
  if (!link) return { ok: false, code: 403, error: 'You can only manage drivers for a carrier on your approved list.' };
  return { ok: true, carrier };
}
// Edit a carrier's driver on the broker's behalf: name, phone, email, or turn them off / back on.
router.put('/for-carrier/:carrierId/:driverId', requireAuth, requireDriverManager, (req, res) => {
  const g = brokerMayManageCarrier(req, req.params.carrierId);
  if (!g.ok) return res.status(g.code || 403).json({ code: g.errcode, error: g.error });
  const d = db.prepare(`SELECT * FROM drivers WHERE id = ? AND orgId = ?`).get(req.params.driverId, req.params.carrierId);
  if (!d) return res.status(404).json({ error: 'Driver not found' });
  const b = req.body || {};
  const name = b.name !== undefined ? String(b.name || '').trim() : d.name;
  if (!name) return res.status(400).json({ error: "Enter the driver's name" });
  const phone = b.phone !== undefined ? (String(b.phone || '').trim() || null) : d.phone;
  const email = b.email !== undefined ? (String(b.email || '').trim() || null) : d.email;
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
  const active = b.active !== undefined ? (b.active ? 1 : 0) : d.active;
  db.prepare(`UPDATE drivers SET name = ?, phone = ?, email = ?, active = ? WHERE id = ?`).run(name, phone, email, active, d.id);
  saveNoText(b, d); saveLanguage(b, d);
  res.json({ driver: brokerDriverOut(req, db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(d.id)) });
});
function brokerDriverOut(req, d) {
  return Object.assign(driverOut(req, d), { addedByOrgId: d.addedByOrgId || null, addedByName: d.addedByName || null });
}
// List a carrier's drivers (broker view).
router.get('/for-carrier/:carrierId', requireAuth, requireDriverManager, (req, res) => {
  const g = brokerMayManageCarrier(req, req.params.carrierId);
  if (!g.ok) return res.status(g.code || 403).json({ code: g.errcode, error: g.error });
  const rows = db.prepare(`SELECT * FROM drivers WHERE orgId = ? ORDER BY active DESC, createdAt DESC`).all(req.params.carrierId);
  res.json({ carrier: { id: g.carrier.id, name: g.carrier.name }, drivers: rows.map(d => brokerDriverOut(req, d)) });
});
// Add a driver into the carrier's account on the broker's behalf (stamped with the broker's name as provenance).
router.post('/for-carrier/:carrierId', requireAuth, requireDriverManager, (req, res) => {
  const g = brokerMayManageCarrier(req, req.params.carrierId);
  if (!g.ok) return res.status(g.code || 403).json({ code: g.errcode, error: g.error });
  const orgId = req.params.carrierId;
  const name = (req.body && req.body.name || '').trim();
  const phone = (req.body && req.body.phone || '').trim();
  const email = (req.body && req.body.email || '').trim();
  if (!name) return res.status(400).json({ error: "Enter the driver's name" });
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
  if (!(req.body && req.body.allowDuplicateName)) {
    const dupe = db.prepare(`SELECT id FROM drivers WHERE orgId IS ? AND active = 1 AND LOWER(TRIM(name)) = LOWER(TRIM(?))`).get(orgId, name);
    if (dupe) return res.status(409).json({ error: 'DUPLICATE_NAME: A driver named "' + name + '" is already on ' + g.carrier.name + '’s account. If it’s the same person, use the existing one.' });
  }
  const id = crypto.randomUUID();
  // No PIN — the driver sets their own on first use. mustChangePin handles that uniformly.
  db.prepare(`INSERT INTO drivers (id, orgId, name, phone, email, pinHash, token, active, mustChangePin, addedByOrgId, addedByName, createdAt) VALUES (?,?,?,?,?,?,?,1,1,?,?,?)`)
    .run(id, orgId, name, phone || null, email || null, null, newToken(), req.user.orgId || null, req.user.orgName || null, Date.now());
  res.status(201).json({ driver: brokerDriverOut(req, db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(id)) });
});
// Email the carrier's driver their personal link (so the broker can get a mom-and-pop set up without copy/paste).
router.post('/for-carrier/:carrierId/:driverId/email-link', requireAuth, requireDriverManager, async (req, res) => {
  const g = brokerMayManageCarrier(req, req.params.carrierId);
  if (!g.ok) return res.status(g.code || 403).json({ code: g.errcode, error: g.error });
  const d = db.prepare(`SELECT * FROM drivers WHERE id = ? AND orgId = ?`).get(req.params.driverId, req.params.carrierId);
  if (!d) return res.status(404).json({ error: 'Driver not found' });
  const to = (d.email || '').trim();
  if (!to) return res.status(400).json({ error: 'This driver has no email on file — add one first, or use Copy link.' });
  const link = require('./driverlink').driverLink(req, d);
  const first = (d.name || '').split(/\s+/)[0] || 'there';
  try {
    const r = await sendMail({ to, subject: 'Your HaulProof driver link', text: driverLinkText(first, g.carrier.name, link), html: driverLinkHtml(first, g.carrier.name, link) });
    if (r && (r.sent || r.simulated)) return res.json({ ok: true, sentTo: to, simulated: !!r.simulated });
    return res.status(502).json({ error: 'Email could not be sent right now' + (r && r.error ? ' (' + r.error + ')' : '') });
  } catch (e) { console.error('broker email-link', e); return res.status(500).json({ error: 'Email could not be sent right now' }); }
});

// Text the carrier's driver their link through Twilio (broker view).
router.post('/for-carrier/:carrierId/:driverId/text-link', requireAuth, requireDriverManager, async (req, res) => {
  const g = brokerMayManageCarrier(req, req.params.carrierId);
  if (!g.ok) return res.status(g.code || 403).json({ code: g.errcode, error: g.error });
  const d = db.prepare(`SELECT * FROM drivers WHERE id = ? AND orgId = ?`).get(req.params.driverId, req.params.carrierId);
  if (!d) return res.status(404).json({ error: 'Driver not found' });
  return textDriverLink(req, res, d, g.carrier.name);
});

// Text the carrier's driver a message dispatch typed (broker view): e.g. "English or Spanish?" (Brian, 12/18/26).
router.post('/for-carrier/:carrierId/:driverId/text-message', requireAuth, requireDriverManager, async (req, res) => {
  const g = brokerMayManageCarrier(req, req.params.carrierId);
  if (!g.ok) return res.status(g.code || 403).json({ code: g.errcode, error: g.error });
  const d = db.prepare(`SELECT * FROM drivers WHERE id = ? AND orgId = ?`).get(req.params.driverId, req.params.carrierId);
  if (!d) return res.status(404).json({ error: 'Driver not found' });
  const me = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(req.user.orgId);
  return textDriverMessage(req, res, d, me ? me.name : g.carrier.name);
});

// How a text from "Text link" went: the button asks a few times after sending, so a text the driver's phone company
// refused shows as "Not delivered" right there instead of "Texted ✓" (it used to land only in the load's history).
// Readable by whoever sent it or anyone in the sending company.
router.get('/text-status/:sid', requireAuth, requireDriverManager, (req, res) => {
  const row = db.prepare(`SELECT * FROM sms_log WHERE twilioSid = ?`).get(String(req.params.sid || ''));
  const mine = row && (req.user.role === 'superadmin' || (row.orgId && row.orgId === req.user.orgId) || (row.sentBy && row.sentBy === req.user.email));
  if (!mine) return res.status(404).json({ error: 'Text not found' });
  res.json(require('./twilio').textResult(row));
});

// The signed-in office login's own driver record, if they also drive (same company, same email).
router.get('/me', requireAuth, (req, res) => {
  const d = driverForLogin(req.user.orgId, req.user.email);
  if (!d) return res.json({ driver: null });
  res.json({ driver: { id: d.id, name: d.name, link: require('./driverlink').driverLink(req, d) } });
});

// List a customer's drivers.
router.get('/', requireAuth, requireDriverManager, (req, res) => {
  const orgId = scopeOrgId(req);
  if (!orgId) return res.status(400).json({ error: 'No customer specified' });
  const rows = db.prepare(`SELECT * FROM drivers WHERE orgId = ? ORDER BY active DESC, createdAt DESC`).all(orgId);
  res.json({ drivers: rows.map(d => driverOut(req, d)) });
});

// RULE: a broker's drivers are its carriers' drivers. A broker (Callahan) never gets drivers on its own roster: a
// driver added there has no carrier, never sees the carrier's loads, and gets a link that opens to "No loads
// assigned" (Raul of RTW Logistics on load 125817, 12/15). Carrier drivers are added under the carrier
// (POST /api/drivers/for-carrier/:carrierId, the load screen's "Add a driver for them", the connector's carrier=).
// Only the master admin can still add a broker's own driver, deliberately, with ownDriver: true.
const BROKER_OWN_DRIVER = 'BROKER_OWN_DRIVER: Drivers go under their carrier, not your company. Put the carrier on the load, then use “Add a driver for them” (or Approved carriers → the carrier → Drivers).';
function brokerOwnDriverBlocked(req, orgId) {
  const o = orgId && db.prepare(`SELECT kind, roles FROM orgs WHERE id = ?`).get(orgId);
  if (!o) return false;
  let roles = []; try { roles = o.roles ? JSON.parse(o.roles) : []; } catch (e) {}
  const broker = o.kind === 'broker' || (roles.includes('broker') && !roles.includes('carrier') && o.kind !== 'carrier');
  if (!broker) return false;
  return !(req.user.role === 'superadmin' && req.body && req.body.ownDriver === true);
}

// Add a driver.
router.post('/', requireAuth, requireDriverManager, (req, res) => {
  const orgId = scopeOrgId(req);
  if (!orgId) return res.status(400).json({ error: 'No customer specified' });
  if (brokerOwnDriverBlocked(req, orgId)) return res.status(409).json({ error: BROKER_OWN_DRIVER, code: 'broker_own_driver' });
  const name = (req.body && req.body.name || '').trim();
  const phone = (req.body && req.body.phone || '').trim();
  const email = (req.body && req.body.email || '').trim();
  const pin = String((req.body && req.body.pin) || '').trim();
  if (!name) return res.status(400).json({ error: "Enter the driver's name" });
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
  // PIN is optional now: leave it blank and the driver creates their own the first time they open the link.
  if (pin && !PIN_RE.test(pin)) return res.status(400).json({ error: 'PIN must be 4 to 6 digits, or leave it blank so the driver sets it' });
  // Guard against a second driver with the same name on this account — the exact trap that made a load
  // "vanish" (two "Craig Harris" records: the load assigned to one, the phone using the other). The admin
  // can still add a genuine namesake by confirming (allowDuplicateName), but not by accident.
  if (!(req.body && req.body.allowDuplicateName)) {
    const dupe = db.prepare(`SELECT id FROM drivers WHERE orgId IS ? AND active = 1 AND LOWER(TRIM(name)) = LOWER(TRIM(?))`).get(orgId, name);
    if (dupe) return res.status(409).json({ error: 'DUPLICATE_NAME: A driver named "' + name + '" already exists on this account. If this is the same person, use the existing driver instead of adding another.' });
  }
  const id = crypto.randomUUID();
  // Either way the driver is prompted on first use — to change an admin-set PIN, or to create their own when none was set.
  db.prepare(`INSERT INTO drivers (id, orgId, name, phone, email, pinHash, token, active, mustChangePin, createdAt) VALUES (?,?,?,?,?,?,?,1,1,?)`)
    .run(id, orgId, name, phone || null, email || null, pin ? bcrypt.hashSync(pin, 10) : null, newToken(), Date.now());
  res.status(201).json({ driver: driverOut(req, db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(id)) });
});

// ---- Bulk import drivers (name, phone, email). Each new driver gets a personal link (returned so the
//      admin can hand them out). No PIN — the driver sets their own on first use. Dedup on name. ----
router.post('/import', requireAuth, requireDriverManager, (req, res) => {
  const orgId = scopeOrgId(req);
  if (!orgId) return res.status(400).json({ error: 'No customer specified' });
  if (brokerOwnDriverBlocked(req, orgId)) return res.status(409).json({ error: BROKER_OWN_DRIVER, code: 'broker_own_driver' });
  const records = Array.isArray(req.body && req.body.records) ? req.body.records : [];
  if (!records.length) return res.status(400).json({ error: 'No records to import' });
  const insert = db.prepare(`INSERT INTO drivers (id, orgId, name, phone, email, pinHash, token, active, mustChangePin, createdAt) VALUES (?,?,?,?,?,?,?,1,1,?)`);
  const existsName = db.prepare(`SELECT id FROM drivers WHERE orgId = ? AND active = 1 AND LOWER(TRIM(name)) = LOWER(TRIM(?))`);
  let created = 0, skipped = 0; const drivers = []; const errors = [];
  const run = db.transaction((rows) => {
    for (const r of rows) {
      try {
        const name = String(r && r.name || '').trim();
        if (!name) { skipped++; continue; }
        const email = String(r && r.email || '').trim();
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { skipped++; continue; }
        if (existsName.get(orgId, name)) { skipped++; continue; }   // a driver with this name already exists
        const phone = String(r && r.phone || '').trim();
        const id = crypto.randomUUID();
        insert.run(id, orgId, name, phone || null, email || null, null, newToken(), Date.now());
        drivers.push(driverOut(req, db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(id)));
        created++;
      } catch (e) { if (errors.length < 8) errors.push(String(e && e.message || e)); }
    }
  });
  run(records);
  res.json({ ok: true, total: records.length, created, skipped, drivers, errors });
});

// Edit a driver's details (fix input mistakes). Same org only.
router.put('/:id', requireAuth, requireDriverManager, (req, res) => {
  const d = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(req.params.id);
  if (!d || !sameOrg(req, d.orgId)) return res.status(404).json({ error: 'Driver not found' });
  const b = req.body || {};
  const name = (b.name !== undefined ? String(b.name) : d.name).trim();
  if (!name) return res.status(400).json({ error: "Enter the driver's name" });
  const phone = (b.phone !== undefined ? String(b.phone) : (d.phone || '')).trim();
  const email = (b.email !== undefined ? String(b.email) : (d.email || '')).trim();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
  // resetPin: clear the PIN so the driver picks a new one the next time they open their link (the portal's
  // "Reset PIN"). b.pin (4–6 digits) still sets one directly, for older callers. undefined = leave as-is.
  let pinHash = d.pinHash, resetPin = 0;
  if (b.resetPin) { pinHash = null; resetPin = 1; }
  else if (b.pin !== undefined) {
    const pin = String(b.pin).trim();
    if (!pin) return res.status(400).json({ error: 'A PIN is required — enter a new one to change it' });
    if (!PIN_RE.test(pin)) return res.status(400).json({ error: 'PIN must be 4 to 6 digits' });
    pinHash = bcrypt.hashSync(pin, 10);
    resetPin = 1;   // an admin-set PIN — prompt the driver to set their own on next use
  }
  db.prepare(`UPDATE drivers SET name = ?, phone = ?, email = ?, pinHash = ?${resetPin ? ', mustChangePin = 1, autoPin = 0' : ''} WHERE id = ?`).run(name, phone || null, email || null, pinHash, d.id);
  saveNoText(b, d); saveLanguage(b, d);
  res.json({ driver: driverOut(req, db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(d.id)) });
});

// Turn a driver on/off (deactivating instantly revokes their personal link).
router.post('/:id/active', requireAuth, requireDriverManager, (req, res) => {
  const d = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(req.params.id);
  if (!d || !sameOrg(req, d.orgId)) return res.status(404).json({ error: 'Driver not found' });
  const active = req.body && req.body.active ? 1 : 0;
  db.prepare(`UPDATE drivers SET active = ? WHERE id = ?`).run(active, d.id);
  res.json({ driver: driverOut(req, db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(d.id)) });
});

// Issue a fresh personal link (invalidates the old one).
router.post('/:id/rotate', requireAuth, requireDriverManager, (req, res) => {
  const d = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(req.params.id);
  if (!d || !sameOrg(req, d.orgId)) return res.status(404).json({ error: 'Driver not found' });
  db.prepare(`UPDATE drivers SET token = ? WHERE id = ?`).run(newToken(), d.id);
  res.json({ driver: driverOut(req, db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(d.id)) });
});

// Email a driver their personal link — a formatted message with a real "Open HaulProof" button and
// add-to-home-screen steps. Sent by the app (not a mailto) so it can carry a button, not just a raw URL.
router.post('/:id/email-link', requireAuth, requireDriverManager, async (req, res) => {
  const d = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(req.params.id);
  if (!d || !sameOrg(req, d.orgId)) return res.status(404).json({ error: 'Driver not found' });
  const to = (d.email || '').trim();
  if (!to) return res.status(400).json({ error: 'This driver has no email on file — add one first, or use Text / Copy link.' });
  const org = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(d.orgId);
  const orgName = org ? org.name : '';
  const link = require('./driverlink').driverLink(req, d);
  const first = (d.name || '').split(/\s+/)[0] || 'there';
  try {
    const r = await sendMail({ to, subject: 'Your HaulProof driver link', text: driverLinkText(first, orgName, link), html: driverLinkHtml(first, orgName, link) });
    if (r && (r.sent || r.simulated)) return res.json({ ok: true, sentTo: to, simulated: !!r.simulated });
    return res.status(502).json({ error: 'Email could not be sent right now' + (r && r.error ? ' (' + r.error + ')' : '') });
  } catch (e) { console.error('email-link', e); return res.status(500).json({ error: 'Email could not be sent right now' }); }
});

// Text a driver their personal link through Twilio (needs the Twilio settings in Render; see twilio.js).
router.post('/:id/text-link', requireAuth, requireDriverManager, async (req, res) => {
  const d = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(req.params.id);
  if (!d || !sameOrg(req, d.orgId)) return res.status(404).json({ error: 'Driver not found' });
  const org = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(d.orgId);
  return textDriverLink(req, res, d, org ? org.name : '');
});
function saveLanguage(b, d) { const l = langFrom(b && b.language); if (l !== undefined) db.prepare(`UPDATE drivers SET language = ? WHERE id = ?`).run(l, d.id); }
// The text itself: short, with the link on its own last line so phones show a preview card. lang: the driver's
// language ('es', 'ru'); the app opens in it too.
function driverLinkSms(first, orgName, link, lang) {
  const who = orgName || 'Dispatch', save = require('./twilio').saveNumberLine(lang);
  if (lang === 'es') return who + ': aquí está su app de conductor HaulProof' + (first ? ', ' + first : '') + '. Toque el enlace y ahí aparecen sus cargas. ' + save + ' Responda STOP para no recibir más mensajes.\n' + link;
  if (lang === 'ru') return who + ': ваше приложение водителя HaulProof' + (first ? ', ' + first : '') + '. Нажмите на ссылку — там ваши грузы. ' + save + ' Ответьте STOP, чтобы отписаться.\n' + link;
  return who + ': here\'s your HaulProof driver app' + (first ? ', ' + first : '') + '. Tap the link and your loads show up there. ' + save + ' Reply STOP to opt out.\n' + link;
}
async function textDriverLink(req, res, d, orgName) {
  const T = require('./twilio');
  if (!T.configured()) return res.status(400).json({ code: 'sms_off', error: 'Texting isn’t set up yet. Use Copy link, or Text link on your phone.' });
  if (!d.phone) return res.status(400).json({ error: 'This driver has no phone number on file. Add one first.' });
  if (d.active === 0) return res.status(400).json({ error: 'This driver is turned off' });
  if (d.noText && !(req.body && req.body.force === true)) return res.status(409).json({ code: 'no_text', noTextNote: d.noTextNote || null, error: noTextMsg(d) });
  const link = require('./driverlink').driverLink(req, d);
  const first = (d.name || '').split(/\s+/)[0] || '';
  try {
    const me = String(req.user.email || '');
    const cur = db.prepare(`SELECT id FROM loads WHERE assignedDriverId = ? ORDER BY createdAt DESC LIMIT 1`).get(d.id);
    const r = await T.sendText({ to: d.phone, body: driverLinkSms(first, orgName, link, d.language), orgId: req.user.orgId || null, driverId: d.id, sentBy: me || null,
      loadId: cur ? cur.id : null, notifyEmail: me && !/^haulproofhelp\+/i.test(me) ? me : (process.env.SUPERADMIN_EMAIL || null), link, driverName: d.name,
      callbackBase: require('./invite').originOf(req) });
    return res.json({ ok: true, sentTo: r.to, status: r.status, sid: r.sid });
  } catch (e) {
    if (e instanceof T.SmsError) return res.status(502).json({ error: e.message });
    console.error('text-link', e); return res.status(500).json({ error: 'The text could not be sent right now' });
  }
}

// Text a driver a message dispatch typed. Starts with who it's from; ends with how to opt out. Replies come back
// to the office like any reply to our number.
const MSG_MAX = 600;
router.post('/:id/text-message', requireAuth, requireDriverManager, async (req, res) => {
  const d = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(req.params.id);
  if (!d || !sameOrg(req, d.orgId)) return res.status(404).json({ error: 'Driver not found' });
  const org = db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(d.orgId);
  return textDriverMessage(req, res, d, org ? org.name : '');
});
function driverMessageSms(orgName, message, lang) {
  const stop = lang === 'es' ? 'Responda STOP para no recibir más mensajes.' : lang === 'ru' ? 'Ответьте STOP, чтобы отписаться.' : 'Reply STOP to opt out.';
  return (orgName || 'Dispatch') + ': ' + message + '\n' + stop;
}
async function textDriverMessage(req, res, d, orgName) {
  const T = require('./twilio');
  const message = String((req.body && req.body.message) || '').replace(/\r/g, '').trim();
  if (!message) return res.status(400).json({ error: 'Type the message to send' });
  if (message.length > MSG_MAX) return res.status(400).json({ error: 'Keep the message under ' + MSG_MAX + ' characters' });
  if (!T.configured()) return res.status(400).json({ code: 'sms_off', error: 'Texting isn’t set up yet. Text them from your phone.' });
  if (!d.phone) return res.status(400).json({ error: 'This driver has no phone number on file. Add one first.' });
  if (d.active === 0) return res.status(400).json({ error: 'This driver is turned off' });
  if (d.noText && !(req.body && req.body.force === true)) return res.status(409).json({ code: 'no_text', noTextNote: d.noTextNote || null, error: noTextMsg(d) });
  try {
    const me = String(req.user.email || '');
    const cur = db.prepare(`SELECT id FROM loads WHERE assignedDriverId = ? ORDER BY createdAt DESC LIMIT 1`).get(d.id);
    const r = await T.sendText({ to: d.phone, body: driverMessageSms(orgName, message, d.language), orgId: req.user.orgId || null, driverId: d.id, sentBy: me || null,
      loadId: cur ? cur.id : null, notifyEmail: me && !/^haulproofhelp\+/i.test(me) ? me : (process.env.SUPERADMIN_EMAIL || null), driverName: d.name,
      callbackBase: require('./invite').originOf(req) });
    return res.json({ ok: true, sentTo: r.to, status: r.status, sid: r.sid });
  } catch (e) {
    if (e instanceof T.SmsError) return res.status(502).json({ error: e.message });
    console.error('text-message', e); return res.status(500).json({ error: 'The text could not be sent right now' });
  }
}

// Remove a driver.
router.delete('/:id', requireAuth, requireDriverManager, (req, res) => {
  const d = db.prepare(`SELECT * FROM drivers WHERE id = ?`).get(req.params.id);
  if (!d || !sameOrg(req, d.orgId)) return res.status(404).json({ error: 'Driver not found' });
  db.prepare(`DELETE FROM drivers WHERE id = ?`).run(d.id);
  res.json({ ok: true });
});

module.exports = router;
module.exports.driverForLogin = driverForLogin;
module.exports.pinsOn = pinsOn;
module.exports.driverMessageSms = driverMessageSms;
module.exports.newDriverToken = newToken;
module.exports.brokerMayManageCarrier = brokerMayManageCarrier;
module.exports.driverLinkSms = driverLinkSms;
module.exports.brokerOwnDriverBlocked = brokerOwnDriverBlocked;
module.exports.BROKER_OWN_DRIVER = BROKER_OWN_DRIVER;
module.exports.issueRecipients = issueRecipients;
