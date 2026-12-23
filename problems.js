// The problem log: anything that goes wrong on a driver's phone, on a desktop page or on the server is kept here, so
// "is HaulProof working?" can be answered without waiting for someone to call (DCI, load 126057, 12/22/26: the driver
// never got his BOL photos sent and nothing anywhere said so). The pages send theirs with the hp-problem-log script in
// <head>; the server adds its own errors, freezes and restarts. New ones are emailed to HELP_EMAIL in batches.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { db, DATA_DIR } = require('./db');
const { requireAuth, requireSuper } = require('./auth');

// A full disk (12/22/26) must not keep HaulProof from starting just because this table can't be made.
try {
db.exec(`CREATE TABLE IF NOT EXISTS app_problems (
  id TEXT PRIMARY KEY, firstAt INTEGER NOT NULL, lastAt INTEGER NOT NULL, times INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL,              -- driver | desktop | server
  kind TEXT NOT NULL, message TEXT NOT NULL, page TEXT, po TEXT,
  who TEXT, whoId TEXT, company TEXT, device TEXT, emailedAt INTEGER
)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_app_problems_last ON app_problems (lastAt)`);
} catch (e) { console.error('problem log table', e.message); }

const HOUR = 3600000, KEEP_DAYS = 60, MAX_PER_HOUR = 60;
// One plain line, cut to size, with sign-in keys and tokens taken out.
const clean = (v, n) => String(v == null ? '' : v).replace(/([?&](?:k|t|key|token|code)=)[^&\s"']+/gi, '$1…').replace(/\bdk_[\w-]+/g, '…')
  .replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);

const seen = new Map();   // who -> { at, n }: a page stuck in a loop can't fill the log
function tooMany(who) {
  const now = Date.now(), m = seen.get(who), c = m && now - m.at < HOUR ? m : { at: now, n: 0 };
  c.n++; if (seen.size > 5000) seen.clear(); seen.set(who, c);
  return c.n > MAX_PER_HOUR;
}

// Problems the database couldn't take (disk full) are held in memory, so they still get listed and emailed.
const unsaved = [];
function hold(row, now, noEmail) {
  const same = unsaved.find(p => ['source', 'kind', 'message', 'whoId', 'po'].every(k => p[k] === row[k]) && p.lastAt > now - HOUR);
  if (same) { same.times++; same.lastAt = now; }
  else if (unsaved.length < 100) unsaved.push({ id: crypto.randomUUID(), firstAt: now, lastAt: now, times: 1, ...row, emailedAt: noEmail ? now : null });
}

// Never throws: noting a problem must not cause another one. The same problem from the same person within an hour is
// one row with a count. noEmail: keep it in the log only (already emailed another way, or the app recovered).
function record({ source, kind, message, page, po, who, whoId, company, device, noEmail }) {
  const now = Date.now(); let row = null;
  try {
    row = { source, kind: clean(kind, 40) || 'error', message: clean(message, 500) || '(no message)', page: clean(page, 160), po: clean(po, 60),
      who: clean(who, 120), whoId: clean(whoId, 80), company: clean(company, 120), device: clean(device, 240) };
    if (tooMany(source + '|' + row.whoId)) return;
    const same = db.prepare(`SELECT id FROM app_problems WHERE source = ? AND kind = ? AND message = ? AND whoId = ? AND po = ? AND lastAt > ?`)
      .get(source, row.kind, row.message, row.whoId, row.po, now - HOUR);
    if (same) { db.prepare(`UPDATE app_problems SET times = times + 1, lastAt = ? WHERE id = ?`).run(now, same.id); return; }
    db.prepare(`INSERT INTO app_problems (id, firstAt, lastAt, source, kind, message, page, po, who, whoId, company, device, emailedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(crypto.randomUUID(), now, now, source, row.kind, row.message, row.page, row.po, row.who, row.whoId, row.company, row.device, noEmail ? now : null);
    console.warn(`[PROBLEM] ${source} ${row.kind}: ${row.message}` + (row.po ? ' po=' + row.po : '') + (row.who ? ' who=' + row.who : '') + (row.company ? ' at ' + row.company : '') + (row.page ? ' page=' + row.page : ''));
  } catch (e) { console.error('problem log', e.message); if (row) hold(row, now, noEmail); }
}
// What a page sends: { kind, message, page, po, at }. `at` is when it happened, if the phone had to wait for signal.
function fromPage(req, source, b, person) {
  b = b || {};
  // A driver app still on the version before 12/23/26 reports every update check that had no signal. Nothing is wrong.
  if (/^Failed to update a ServiceWorker.*unknown error occurred when fetching/.test(String(b.message || ''))) return;
  const late = Number(b.at) && Date.now() - Number(b.at) > 5 * 60000 ? ' (happened ' + when(Number(b.at)) + ')' : '';
  record({ source, kind: b.kind, message: clean(b.message, 440) + late, page: b.page, po: b.po, device: req.get('user-agent'), ...person });
}

function list(days) {
  const since = Date.now() - days * 24 * HOUR; let rows = [];
  try { rows = db.prepare(`SELECT * FROM app_problems WHERE lastAt >= ? ORDER BY lastAt DESC LIMIT 300`).all(since); } catch (e) { console.error('problem log', e.message); }
  return unsaved.filter(p => p.lastAt >= since).concat(rows).sort((a, b) => b.lastAt - a.lastAt).slice(0, 300);
}
const when = ms => new Date(ms).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const WHERE = { driver: 'Driver app', desktop: 'Desktop', server: 'Server' };

const router = express.Router();
router.post('/', requireAuth, (req, res) => {
  const u = req.user || {};
  fromPage(req, 'desktop', req.body, { who: u.name || u.email, whoId: u.id, company: u.orgName });
  res.json({ ok: true });
});
router.get('/', requireAuth, requireSuper, (req, res) => {
  const days = Math.min(KEEP_DAYS, Math.max(1, Number(req.query.days) || 7));
  res.json({ days, results: list(days) });
});

// ---- The server's own problems ----
const routeOf = req => req.method + ' ' + String(req.originalUrl || req.url).split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id').replace(/\/go\/.+/, '/go/…');
// Every answer of 500 or above, with the message that went back.
function watchAnswers(req, res, next) {
  const json = res.json.bind(res); let said = '';
  res.json = b => { if (res.statusCode >= 500 && b && b.error) said = String(b.error); return json(b); };
  res.on('finish', () => {
    if (res.statusCode < 500) return;
    const u = req.user || {};
    record({ source: 'server', kind: 'error ' + res.statusCode, message: routeOf(req) + (said || res.locals.failure ? ' — ' + (said || res.locals.failure) : ''),
      who: u.name || u.email, whoId: u.id, company: u.orgName, device: req.get('user-agent') });
  });
  next();
}
// Last in the chain: keep the reason for the log, then let Express answer as it always has.
function noteFailure(err, _req, res, next) { res.locals.failure = err && err.message; next(err); }

const RUN_FILE = path.join(DATA_DIR, 'run-state.json');
// Did the last run end without a new version? Render restarts HaulProof when it stops answering (12/21 and 12/22/26).
function noteRestart(build) {
  if (!build) return;
  let prev = null; try { prev = JSON.parse(fs.readFileSync(RUN_FILE, 'utf8')); } catch (e) {}
  if (prev && prev.build === build && prev.at) record({ source: 'server', kind: 'restart',
    message: 'HaulProof restarted without an update. Last heard from ' + when(prev.at) + ', back ' + when(Date.now()) + ' (about ' + Math.round((Date.now() - prev.at) / 1000) + ' s).' });
  const beat = () => { try { fs.writeFileSync(RUN_FILE, JSON.stringify({ build, at: Date.now() })); } catch (e) {} };
  beat(); setInterval(beat, 15000).unref();
}
// A timer due every second that comes in late means nothing else was being answered either.
function watchFreezes(limitMs = 5000) {
  let last = Date.now();
  setInterval(() => { const now = Date.now(), late = now - last - 1000; last = now;
    if (late > limitMs) record({ source: 'server', kind: 'freeze', message: 'HaulProof stopped answering for ' + (late < 15000 ? 'under 15' : late < 60000 ? '15 to 60' : 'over 60') + ' seconds' });
  }, 1000).unref();
}

// Little room left on the disk: say so while there is still time (12/22/26: it filled up and a driver's BOL was refused).
let diskLevel = 0;   // 0 fine, 1 under 15% left, 2 under 5%, 3 full. Reported each time it gets worse.
function checkDisk(stat = () => fs.statfsSync(DATA_DIR)) {
  try {
    const s = stat(), left = Math.floor(s.bavail / s.blocks * 100), level = left < 1 ? 3 : left < 5 ? 2 : left < 15 ? 1 : 0, worse = level > diskLevel;
    diskLevel = level;
    if (worse) record({ source: 'server', kind: 'disk', message: 'The HaulProof disk is ' + (level === 3 ? 'full' : 'nearly full: ' + left + '% left')
      + '. A full disk refuses photos, signed BOLs and changes. Make it bigger in Render: haulproof, Disks.' });
  } catch (e) {}
}

// ---- Email: the first new problem goes out within a couple of minutes, then at most one email every 30 minutes ----
let lastMail = 0;
const mailed = new Set();   // already emailed, for when the database can't be marked
async function mailNew() {
  if (process.env.PROBLEM_EMAILS === 'off' || Date.now() - lastMail < 30 * 60000) return null;
  let rows = [];
  try { rows = db.prepare(`SELECT * FROM app_problems WHERE emailedAt IS NULL ORDER BY firstAt LIMIT 40`).all(); } catch (e) {}
  rows = unsaved.filter(p => !p.emailedAt).concat(rows).filter(p => !mailed.has(p.id)).slice(0, 40);
  if (!rows.length) return null;
  lastMail = Date.now();
  const { sendMail, helpEmail, portalUrl } = require('./mailer');
  const lines = rows.map(p => '• ' + when(p.lastAt) + ' · ' + (WHERE[p.source] || p.source) + (p.who ? ' · ' + p.who : '') + (p.company ? ' (' + p.company + ')' : '') + (p.po ? ' · PO ' + p.po : '')
    + '\n  ' + p.message + (p.times > 1 ? ' (' + p.times + ' times)' : ''));
  const r = await sendMail({ to: helpEmail(), subject: 'HaulProof problems: ' + rows.length + ' new',
    text: 'HaulProof noticed ' + (rows.length === 1 ? 'a problem' : rows.length + ' problems') + ':\n\n' + lines.join('\n\n')
      + '\n\nThe full list is on the Master Admin screen: ' + portalUrl() + '/app' });
  if (r && (r.sent || r.simulated)) {
    rows.forEach(p => mailed.add(p.id));
    try { const up = db.prepare(`UPDATE app_problems SET emailedAt = ? WHERE id = ?`); rows.forEach(p => up.run(Date.now(), p.id)); } catch (e) { console.error('problem log', e.message); }
  }
  return rows.length;
}

function start() {
  noteRestart((process.env.RENDER_GIT_COMMIT || '').trim());
  watchFreezes();
  process.on('uncaughtExceptionMonitor', e => record({ source: 'server', kind: 'crash', message: 'HaulProof crashed: ' + (e && e.message || e) }));
  const prune = () => { try { db.prepare(`DELETE FROM app_problems WHERE lastAt < ?`).run(Date.now() - KEEP_DAYS * 24 * HOUR); } catch (e) {} };
  checkDisk(); setInterval(() => checkDisk(), 10 * 60000).unref();
  prune(); setInterval(prune, 24 * HOUR).unref();
  setInterval(() => mailNew().catch(e => console.error('problem email', e.message)), 60000).unref();
}

module.exports = { router, record, fromPage, list, watchAnswers, noteFailure, noteRestart, checkDisk, mailNew, start, when, WHERE };
