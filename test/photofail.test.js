// A photo the phone can't open or save must never vanish (12/21/26: a driver tapped "Use Photo", landed back on the same
// two buttons with no message, and nothing reached the server). Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-photofail-'));
const { db } = require('../db');
const express = require('express');
const html = fs.readFileSync(path.join(__dirname, '..', 'haulproof_driver.html'), 'utf8');

test('camera and picked photos both go through addPhoto, which tries a smaller copy, then keeps the photo and says so', () => {
  assert.ok(/addPhoto\(f, pushCapturedPage, true\)/.test(html), 'camera');
  assert.ok(/addPhoto\(files\[i\], function/.test(html), 'photo picker');
  assert.ok(/id="photoFail"[^>]*role="alert"/.test(html) && /id="photoFailRetry"/.test(html), 'the message and its Try again button');
  assert.ok(/trySmall\("read", e\)/.test(html) && /trySmall\("open", e\)/.test(html) && /giveUp\("small", e2\)/.test(html));
});

test('a page that fails is never left out of the document', () => {
  assert.ok(!/normalizeImage\([^)]*\]\); \}catch\(e\)\{ continue; \}/.test(html));
});

test('the phone reports the failure: one plain log line, only for a real driver link, at most 30 an hour', async () => {
  const now = Date.now();
  db.prepare('INSERT INTO orgs (id, name, kind, deviceKey, createdAt) VALUES (?,?,?,?,?)').run('o1', 'ACME CARRIER', 'carrier', 'dk_photofail', now);
  db.prepare('INSERT INTO drivers (id, orgId, name, token, active, mustChangePin, createdAt) VALUES (?,?,?,?,1,1,?)').run('d1', 'o1', 'Test Driver', 'tok_photofail', now);
  const app = express(); app.use('/api/drivers', require('../drivers').router || require('../drivers'));
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const send = (key, body) => fetch(`http://127.0.0.1:${srv.address().port}/api/drivers/photo-problem`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': key }, body: JSON.stringify(body) }).then(r => r.status);
  const lines = [], log = console.log; console.log = (...a) => { const l = a.join(' '); if (l.startsWith('[PHOTO]')) lines.push(l); else log(...a); };
  try {
    assert.equal(await send('nope', { step: 'read' }), 401);
    assert.equal(await send('tok_photofail', { step: 'read', error: 'bad\n[PHOTO] fake line', size: 123, type: 'image/jpeg', po: 'T-1' }), 200);
    for (let i = 0; i < 35; i++) await send('tok_photofail', { step: 'open' });
  } finally { console.log = log; srv.close(); }
  assert.match(lines[0], /step=read po=T-1 driver=Test Driver driverRec=d1 size=123 type=image\/jpeg/);
  assert.ok(!/\n/.test(lines[0]), 'one line, whatever the phone sends');
  assert.equal(lines.length, 30);
});

test('HEIC photos: every way of adding a photo converts one the phone cannot open, with files that are really there', () => {
  assert.ok(/function fileToDataUrl\(f\)\{ return openable\(f\)/.test(html) && /function smallPhoto\(f\)\{\s*return openable\(f\)/.test(html));
  const worker = fs.readFileSync(path.join(__dirname, '..', 'heic-worker.js'), 'utf8'), server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const lib = /importScripts\('([^']+)'\)/.exec(worker)[1], version = require('../package.json').dependencies['libheif-js'];
  assert.equal(lib, '/vendor/libheif-' + version + '.js', 'a new converter version needs a new name');
  assert.ok(server.includes("app.get('" + lib + "'") && server.includes("app.get('/vendor/heic-worker.js'"));
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'node_modules/libheif-js/libheif-wasm/libheif-bundle.js')));
});

test('a failed check for a new version is not reported as a problem', () => {
  assert.ok(/reg\.update\(\); if\(p && p\.catch\) p\.catch\(/.test(html));
  const P = require('../problems'), req = { get: () => 'phone' }, who = { who: 'T', whoId: 't1', company: 'C' };
  const sw = "Failed to update a ServiceWorker for scope ('https://x/driver') with script ('https://x/sw.js'): ";
  P.fromPage(req, 'driver', { kind: 'script', message: sw + 'An unknown error occurred when fetching the script.' }, who);
  P.fromPage(req, 'driver', { kind: 'script', message: 'x is not defined' }, who);
  assert.deepEqual(P.list(1).filter(p => p.whoId === 't1').map(p => p.message), ['x is not defined']);
});

test('photos that waited for signal: filed once however often they are sent, at the time the driver tapped', async () => {
  const now = Date.now(), JPG = 'data:image/jpeg;base64,' + Buffer.alloc(300, 7).toString('base64');
  db.prepare('INSERT INTO orgs (id, name, kind, deviceKey, createdAt) VALUES (?,?,?,?,?)').run('o2', 'WAIT CARRIER', 'carrier', 'dk_wait', now);
  db.prepare('INSERT INTO drivers (id, orgId, name, token, active, mustChangePin, createdAt) VALUES (?,?,?,?,1,0,?)').run('d2', 'o2', 'Wait Driver', 'tok_wait', now);
  db.prepare('INSERT INTO loads (id, orgId, poNumber, createdAt) VALUES (?,?,?,?)').run('l2', 'o2', 'W-1', now);
  const app = express(); app.use('/api/drivers', require('../drivers').router || require('../drivers'));
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const send = (what, body) => fetch(`http://127.0.0.1:${srv.address().port}/api/drivers/my-loads/l2/${what}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'tok_wait' }, body: JSON.stringify(body) }).then(r => r.json());
  const load = () => db.prepare('SELECT * FROM loads WHERE id = ?').get('l2');
  try {
    const pick = { photos: [JPG, JPG], clientId: 'wait-pickup-1', ageMs: 2 * 3600000 };
    assert.equal((await send('pickup', pick)).photoCount, 2);
    assert.ok(Math.abs(load().pickedUpAt - (Date.now() - 2 * 3600000)) < 10000, 'two hours ago, not now');
    const again = await send('pickup', pick);
    assert.ok(again.ok && again.already); assert.equal(JSON.parse(load().pickedUpPhotos).length, 2);
    const del = { photos: [JPG], stopNumber: 1, clientId: 'wait-delivery-1', ageMs: 60000 };
    assert.equal((await send('delivery-photos', del)).added, 1);
    assert.equal((await send('delivery-photos', del)).added, 0);
    assert.equal(JSON.parse(load().deliveredPhotos).length, 1);
    assert.equal((await send('delivery-photos', { photos: [JPG], stopNumber: 2 })).added, 1, 'an older app without an id still works');
    assert.ok(Math.abs(JSON.parse(load().deliveredPhotos)[1].at - Date.now()) < 10000);
  } finally { srv.close(); }
});

test('the driver app keeps photos on the phone before sending, and says so when they have not gone', () => {
  assert.ok(/var it=await waitAdd\(\{type:"pickup"/.test(html) && /await waitAdd\(\{type:"delivery"/.test(html));
  assert.ok(/classList\.remove\("hide"\); draftSave\(\);/.test(html), 'BOL pages are kept as they are taken');
  assert.ok(!/online\(\) \? \("✓ (Signed|Shipper|Sent|Saved)/.test(html), 'never "sent" just because the phone thinks it is online');
});
