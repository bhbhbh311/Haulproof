// The problem log: drivers' phones, desktop pages and the server all report what went wrong (problems.js). Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-problems-'));
const express = require('express');
const { db } = require('../db');
const P = require('../problems');
const rows = () => db.prepare('SELECT * FROM app_problems ORDER BY firstAt').all();
const wipe = () => db.prepare('DELETE FROM app_problems').run();

const START = '<!-- hp-problem-log:';
function snippet(file) {
  const t = fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
  const i = t.indexOf(START); assert.ok(i >= 0, file);
  assert.ok(i < t.indexOf('</head>') && i > t.indexOf('<!-- hp-deploy-retry:'), file + ': in <head>, after the retry script');
  return t.slice(i, t.indexOf('</script>', i) + 9);
}
test('the three pages carry the same copy of the problem script', () => {
  const [a, b, c] = ['index.html', 'prepare.html', 'haulproof_driver.html'].map(snippet);
  assert.strictEqual(b, a); assert.strictEqual(c, a);
});

function page({ status = 200, online = true, answer = 200 } = {}) {
  const store = {}, sent = [], on = {}, timers = [];
  const net = { status, online };
  class XHR { open(m, u) { this.u = u; } setRequestHeader() {} send(b) { this.status = net.status; if (net.status) sent.push({ url: this.u, ...JSON.parse(b) }); this.onloadend(); } }
  const win = { fetch: async () => { if (answer instanceof Error) throw answer; return { status: answer }; }, alert() {}, addEventListener: (k, f) => { on[k] = f; } };
  const nav = { get onLine() { return net.online; } };
  vm.runInNewContext(snippet('index.html').replace(/^[\s\S]*?<script>/, '').replace(/<\/script>$/, ''), { window: win, navigator: nav, URL, XMLHttpRequest: XHR, setInterval() {},
    setTimeout: f => timers.push(f), localStorage: { getItem: k => store[k] || null, setItem: (k, v) => { store[k] = v; } }, location: { href: 'https://haulproofepod.com/app', origin: 'https://haulproofepod.com', pathname: '/app' } });
  return { win, on, sent, net, run() { for (let i = 0; i < 20 && timers.length; i++) timers.shift()(); }, waiting: () => JSON.parse(store.hp_problems || '[]').length };
}
test('page: a script error, a failed request and a "Couldn’t" message are each sent once; ordinary messages are not', async () => {
  const p = page({ answer: 500 });
  p.on.error({ message: 'x is not defined', filename: 'https://haulproofepod.com/app?k=secret', lineno: 7 });
  p.on.error({ message: 'x is not defined', filename: 'https://haulproofepod.com/app?k=secret', lineno: 7 });
  await p.win.fetch('/api/loads/3747fa16-2064-4f2a-8071-5b4e61458f24/pickup?k=secret', { method: 'POST' });
  p.win.alert('Couldn’t save the load'); p.win.alert('Saved');
  p.run();
  assert.deepStrictEqual(p.sent.map(x => x.message), ['x is not defined (app:7)', 'The server answered 500 to POST /api/loads/:id/pickup', 'Shown on screen: Couldn’t save the load']);
  assert.strictEqual(p.waiting(), 0);
});
test('page: a problem with no signal, or while the server is down, waits on the device and goes out later', () => {
  const p = page({ online: false });
  p.win.hpProblem('upload', 'nope'); p.run(); assert.strictEqual(p.sent.length, 0); assert.strictEqual(p.waiting(), 1);
  p.net.online = true; p.net.status = 0; p.on.online(); p.run(); assert.strictEqual(p.waiting(), 1);
  p.net.status = 200; p.on.online(); p.run(); assert.strictEqual(p.sent.length, 1); assert.strictEqual(p.waiting(), 0);
});
test('page: the caller still gets the failed answer and the thrown error', async () => {
  assert.strictEqual((await page({ answer: 503 }).win.fetch('/api/x')).status, 503);
  await assert.rejects(page({ answer: new TypeError('Failed to fetch') }).win.fetch('/api/x', { method: 'POST' }), /Failed to fetch/);
});

test('log: repeats count up in one row, keys are taken out, and one person can’t flood it', () => {
  wipe();
  for (let i = 0; i < 3; i++) P.record({ source: 'driver', kind: 'script', message: 'boom at /driver?k=dk_abc123', whoId: 'd1' });
  assert.strictEqual(rows().length, 1); assert.strictEqual(rows()[0].times, 3); assert.doesNotMatch(rows()[0].message, /abc123/);
  for (let i = 0; i < 100; i++) P.record({ source: 'driver', kind: 'script', message: 'm' + i, whoId: 'd2' });
  assert.ok(db.prepare(`SELECT COUNT(*) c FROM app_problems WHERE whoId = 'd2'`).get().c <= 60);
});
test('log: the same version starting twice is a restart; a new version is an update', () => {
  wipe();
  P.noteRestart('aaa'); assert.strictEqual(rows().length, 0);
  P.noteRestart('aaa'); assert.strictEqual(rows().filter(r => r.kind === 'restart').length, 1);
  P.noteRestart('bbb'); assert.strictEqual(rows().length, 1);
});
test('email: new problems go out once', async () => {
  wipe(); P.record({ source: 'server', kind: 'freeze', message: 'stopped' });
  P.record({ source: 'driver', kind: 'reported', message: 'already emailed', noEmail: true });
  assert.strictEqual(await P.mailNew(), 1);
  assert.ok(rows().every(r => r.emailedAt)); assert.strictEqual(await P.mailNew(), null);
});

test('full disk: problems are still listed and emailed once, and low space is reported as it gets worse', async () => {
  wipe();
  const pages = db.pragma('page_count', { simple: true }); db.pragma('max_page_count = ' + pages);
  db.exec('CREATE TABLE IF NOT EXISTS filler (x)');
  assert.throws(() => { for (;;) db.prepare('INSERT INTO filler VALUES (?)').run('x'.repeat(4000)); }, /full/);
  const real = db.prepare; const fail = sql => { if (/INSERT INTO app_problems/.test(sql)) throw new Error('database or disk is full'); return real.call(db, sql); };
  db.prepare = fail;
  try {
    const at = left => P.checkDisk(() => ({ bavail: left, blocks: 100 }));
    at(40); assert.strictEqual(P.list(1).length, 0);
    at(12); at(11); at(0); at(0);
    assert.deepStrictEqual(P.list(1).map(p => /full: 12% left|is full/.exec(p.message)[0]).sort(), ['full: 12% left', 'is full']);
    const now = Date.now; Date.now = () => now() + 31 * 60000;
    try { assert.strictEqual(await P.mailNew(), 2); Date.now = () => now() + 62 * 60000; assert.strictEqual(await P.mailNew(), null); } finally { Date.now = now; }
  } finally { db.prepare = real; db.pragma('max_page_count = 1073741823'); db.exec('DROP TABLE filler'); }
});

test('routes: a driver’s phone can report, a stranger can’t, 5xx answers are logged, and only the master admin reads the list', async () => {
  wipe();
  const org = crypto.randomUUID(), token = 'dk_' + crypto.randomUUID();
  db.prepare('INSERT INTO orgs (id, name, kind, deviceKey, createdAt) VALUES (?,?,?,?,?)').run(org, 'Acme Hauling', 'carrier', 'dk_' + org, Date.now());
  db.prepare('INSERT INTO drivers (id, orgId, name, token, active, createdAt) VALUES (?,?,?,?,1,?)').run('drv1', org, 'Test Driver', token, Date.now());
  const app = express(); app.use(P.watchAnswers); app.use(express.json());
  app.use('/api/problems', P.router); app.use('/api/drivers', require('../drivers'));
  app.get('/said', (_q, s) => s.status(500).json({ error: 'disk full' }));
  app.get('/threw', () => { throw new Error('kaput'); });
  app.use(P.noteFailure); app.use((e, _q, s, _n) => s.status(500).end());
  const srv = app.listen(0); const base = 'http://127.0.0.1:' + srv.address().port;
  const post = key => fetch(base + '/api/drivers/app-problem', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Api-Key': key }, body: JSON.stringify({ kind: 'camera-restart', message: 'photo lost', po: 'PO1' }) });
  try {
    assert.strictEqual((await post(token)).status, 200); assert.strictEqual((await post('dk_nope')).status, 400);
    await fetch(base + '/said'); await fetch(base + '/threw');
    assert.strictEqual((await fetch(base + '/api/problems')).status, 401);
    assert.strictEqual((await fetch(base + '/api/problems', { method: 'POST' })).status, 401);
    const r = rows();
    assert.deepStrictEqual([r[0].who, r[0].company, r[0].po, r[0].source], ['Test Driver', 'Acme Hauling', 'PO1', 'driver']);
    assert.ok(r.some(x => /GET \/said — disk full/.test(x.message))); assert.ok(r.some(x => /GET \/threw — kaput/.test(x.message)));
    assert.strictEqual(r.length, 3);
  } finally { srv.close(); }
});
