// HaulProof end-to-end checks: a real server on a throwaway database, driven the way the portal and driver app do.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-test-'));
process.env.DATA_DIR = DATA_DIR;
const PORT = 3400 + Math.floor(Math.random() * 500);
const B = `http://127.0.0.1:${PORT}`;
const PW = crypto.randomBytes(9).toString('hex');
// A stand-in for Twilio, so "Text link" is tested end to end without texting anyone
const http = require('http');
const smsSent = [];
const TW_PORT = PORT + 1000;
const twilioFake = http.createServer((req, res) => {
  let body = ''; req.on('data', c => body += c); req.on('end', () => {
    const f = new URLSearchParams(body); smsSent.push({ url: req.url, auth: req.headers.authorization, to: f.get('To'), from: f.get('From'), body: f.get('Body'), statusCallback: f.get('StatusCallback') });
    res.writeHead(201, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ sid: 'SM' + smsSent.length, status: 'queued' }));
  });
}).listen(TW_PORT, '127.0.0.1');
Object.assign(process.env, { HOOKS_ALLOW_LOCAL: '1', HOOK_DELAY_MS: '200', DRIVER_REQUEST_BATCH_MS: '400', TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: 'tok-test', TWILIO_FROM: '+18884017286', TWILIO_API_BASE: 'http://127.0.0.1:' + TW_PORT });
const { db } = require('../db');
const { createUser } = require('../auth');

const id = () => crypto.randomUUID();
function org(name, kind) { const o = id(); db.prepare('INSERT INTO orgs (id, name, kind, deviceKey, createdAt) VALUES (?,?,?,?,?)').run(o, name, kind, 'dk_' + crypto.randomBytes(12).toString('hex'), Date.now()); return o; }
const shipper = org('Test Shipper Co', 'customer');
const broker = org('Test Broker LLC', 'broker');
const carrier = org('Test Carrier Inc', 'carrier');
createUser({ email: 'ship@test.example', name: 'Ship Admin', role: 'admin', password: PW, orgId: shipper });
createUser({ email: 'brk@test.example', name: 'Broker Admin', role: 'admin', password: PW, orgId: broker });
// A driver of another company (a carrier's): brokers can't add drivers to their own list
function strangerDriver(name) { const d = id(); db.prepare('INSERT INTO drivers (id, orgId, name, token, active, mustChangePin, createdAt) VALUES (?,?,?,?,1,1,?)').run(d, carrier, name, 'tok' + crypto.randomBytes(12).toString('hex'), Date.now()); return { id: d, name }; }
function pod(orgId, loadId, status = 'received') { const p = id(); db.prepare("INSERT INTO pods (id, orgId, loadId, poNumber, docType, filename, filepath, status, uploadedAt, fields) VALUES (?,?,?,?,?,?,?,?,?,'[]')").run(p, orgId, loadId, 'X', 'BOL', 'x.pdf', '/dev/null', status, Date.now()); return p; }

let server;
test.before(async () => {
  server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR, PORT: String(PORT), JWT_SECRET: 'test-only-' + PW }, stdio: 'ignore' });
  for (let i = 0; i < 160; i++) { try { const r = await fetch(B + '/api/app-version'); if (r.ok) return; } catch (e) {} await new Promise(r => setTimeout(r, 250)); }
  throw new Error('server did not start');
});
test.after(() => { if (server) server.kill(); twilioFake.close(); });

async function login(email) {
  const r = await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: PW }) });
  assert.equal(r.status, 200, 'login');
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return async (method, url, body) => {
    const x = await fetch(B + url, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: x.status, body: await x.json().catch(() => ({})) };
  };
}
const asDriver = token => async (method, url, body) => {
  const x = await fetch(B + url, { method, headers: { 'X-Api-Key': token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: x.status, body: await x.json().catch(() => ({})) };
};

test('every page script parses', () => {
  for (const f of ['index.html', 'haulproof_driver.html', 'prepare.html']) {
    const s = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    for (const m of s.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new Function(m[1]), f);
  }
});

test('special instructions: the owner saves them on the load', async () => {
  const api = await login('ship@test.example');
  const l = (await api('POST', '/api/loads', { poNumber: 'INS-1', instructions: 'Forklift side unload' })).body.load;
  assert.equal(l.instructions, 'Forklift side unload');
  const u = (await api('PUT', '/api/loads/' + l.id, { instructions: '  NO UNLOAD APPT NEEDED  ' })).body.load;
  assert.equal(u.instructions, 'NO UNLOAD APPT NEEDED');
});

test('truck tracking link: https only, saved on the load, logged, and "" removes it', async () => {
  const api = await login('ship@test.example');
  const l = (await api('POST', '/api/loads', { poNumber: 'TRK-1' })).body.load;
  const bad = await api('PUT', '/api/loads/' + l.id + '/tracking', { trackingUrl: 'http://example.com/x' });
  assert.equal(bad.status, 400);
  const bad2 = await api('PUT', '/api/loads/' + l.id + '/tracking', { trackingUrl: 'javascript:alert(1)' });
  assert.equal(bad2.status, 400);
  const ok = await api('PUT', '/api/loads/' + l.id + '/tracking', { trackingUrl: ' cloud.samsara.com/o/123/fleet/viz/live_share/abc ' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.load.trackingUrl, 'https://cloud.samsara.com/o/123/fleet/viz/live_share/abc');
  const ev = db.prepare(`SELECT detail FROM load_events WHERE loadId = ? AND detail LIKE 'Truck tracking%'`).all(l.id).map(e => e.detail);
  assert.deepEqual(ev, ['Truck tracking link added (Samsara)']);
  const off = await api('PUT', '/api/loads/' + l.id + '/tracking', { trackingUrl: '' });
  assert.equal(off.body.load.trackingUrl, null);
});

test('signed BOLs go to every admin and dispatcher by default; each can opt out (sales only via Always notify)', async () => {
  const co = org('Copies Co', 'broker');
  createUser({ email: 'cadm@test.example', name: 'C Admin', role: 'admin', password: PW, orgId: co });
  createUser({ email: 'cdisp@test.example', name: 'C Disp', role: 'dispatcher', password: PW, orgId: co });
  createUser({ email: 'csales@test.example', name: 'C Sales', role: 'sales', password: PW, orgId: co });
  const lid = id(); db.prepare('INSERT INTO loads (id, orgId, poNumber, status, createdAt) VALUES (?,?,?,?,?)').run(lid, co, 'CPY-1', 'open', Date.now());
  const p = pod(co, lid, 'signed');
  const { signedPodRecipients } = require('../pods');
  const who = () => signedPodRecipients(p, db.prepare('SELECT * FROM loads WHERE id = ?').get(lid), co, []);
  assert.deepEqual(who().filter(e => /^c(adm|disp|sales)@/.test(e)).sort(), ['cadm@test.example', 'cdisp@test.example'], 'admin + dispatcher on by default');
  // the dispatcher turns it off for themselves; the admin's list shows it
  const disp = await login('cdisp@test.example'), adm = await login('cadm@test.example');
  const me = (await adm('GET', '/api/users')).body.users.find(u => u.email === 'cdisp@test.example');
  assert.equal(me.signedCopies, true);
  assert.equal((await disp('PUT', `/api/users/${me.id}/signed-copies`, { on: false })).status, 200);
  assert.ok(!who().includes('cdisp@test.example'), 'opted out');
  assert.equal((await adm('GET', '/api/users')).body.users.find(u => u.email === 'cdisp@test.example').signedCopies, false);
  // a dispatcher can't change someone else's; the admin can turn it back on
  const admRow = (await adm('GET', '/api/users')).body.users.find(u => u.email === 'cadm@test.example');
  assert.equal((await disp('PUT', `/api/users/${admRow.id}/signed-copies`, { on: false })).status, 403);
  assert.equal((await adm('PUT', `/api/users/${me.id}/signed-copies`, { on: true })).status, 200);
  assert.ok(who().includes('cdisp@test.example'), 'back on');
});

test('Forgot PIN with no email: a temporary PIN is texted to the driver\'s cell (not kept in the text log), once a minute', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Forgot Pin Fred', phone: '501-555-0187' })).body.driver;
  const drv = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token);
  const before = smsSent.length;
  const r = await drv('POST', '/api/drivers/forgot-pin', {});
  assert.equal(r.status, 200); assert.equal(r.body.texted, true); assert.equal(r.body.to, '(***) ***-0187');
  assert.equal(smsSent.length, before + 1); assert.equal(smsSent[before].to, '+15015550187');
  const pin = (smsSent[before].body.match(/PIN is (\d{4})/) || [])[1];
  assert.ok(pin, smsSent[before].body);
  const row = db.prepare('SELECT pinHash, mustChangePin FROM drivers WHERE id = ?').get(d.id);
  assert.ok(require('bcryptjs').compareSync(pin, row.pinHash)); assert.equal(row.mustChangePin, 1);
  const logged = db.prepare('SELECT body FROM sms_log WHERE driverId = ? ORDER BY at DESC').get(d.id).body;
  assert.ok(!logged.includes(pin) && logged.includes('****'), 'the PIN is blanked in the log');
  assert.equal((await drv('POST', '/api/drivers/forgot-pin', {})).body.recent, true);
  assert.equal(smsSent.length, before + 1, 'a second tap within a minute sends nothing');
});

test('Remove driver takes the load off the driver\'s phone and clears driver, truck and trailer', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Old Load Driver' })).body.driver;
  const drv = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token);
  const l = (await api('POST', '/api/loads', { poNumber: 'RMD-1' })).body.load;
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id, truck: '9' })).status, 200);
  const p = pod(shipper, l.id, 'prepared');
  db.prepare('UPDATE pods SET assignedDriverId = ? WHERE id = ?').run(d.id, p);
  assert.ok((await drv('GET', '/api/drivers/my-loads')).body.loads.some(x => x.loadId === l.id), 'on the phone first');
  const r = await api('POST', `/api/loads/${l.id}/remove-driver`, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.load.driverName, null); assert.equal(r.body.load.truck, null); assert.equal(r.body.load.assignedDriverId, null);
  assert.ok(!(await drv('GET', '/api/drivers/my-loads')).body.loads.some(x => x.loadId === l.id), 'gone from the phone');
  assert.equal(db.prepare('SELECT assignedDriverId FROM pods WHERE id = ?').get(p).assignedDriverId, null);
  assert.ok(db.prepare(`SELECT 1 FROM load_events WHERE loadId = ? AND detail LIKE 'Driver Old Load Driver taken off%'`).get(l.id), 'in the history');
  assert.equal((await api('POST', `/api/loads/${l.id}/remove-driver`, {})).status, 400, 'nothing left to remove');
});

test('Done loads folder: a finished load (BOL filed by the office) leaves "Your loads" and is listed under Done loads', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Done Folder Driver' })).body.driver;
  const drv = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token);
  const open = (await api('POST', '/api/loads', { poNumber: 'DONE-OPEN' })).body.load;
  const done = (await api('POST', '/api/loads', { poNumber: 'DONE-1' })).body.load;
  for (const l of [open, done]) assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id })).status, 200);
  assert.deepEqual((await drv('GET', '/api/drivers/done-loads')).body.loads, [], 'nothing done yet');
  pod(shipper, done.id, 'signed');   // the signed BOL filed from the office, not from the phone
  const mine = (await drv('GET', '/api/drivers/my-loads')).body.loads.map(x => x.loadId);
  assert.ok(mine.includes(open.id) && !mine.includes(done.id), 'only the open load on "Your loads"');
  const folder = (await drv('GET', '/api/drivers/done-loads')).body.loads;
  assert.deepEqual(folder.map(x => x.poNumber), ['DONE-1']);
  assert.ok(folder[0].doneAt, 'with when the BOL came in');
  assert.deepEqual((await asDriver('nope')('GET', '/api/drivers/done-loads')).body.loads, [], 'a bad link sees nothing');
});

test('a load given to a driver shows on their phone before any paperwork, with its instructions; it drops off once signed', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Fleet Driver' })).body.driver;
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  const l = (await api('POST', '/api/loads', { poNumber: 'OWN-1', instructions: 'Tarps required' })).body.load;
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id })).status, 200);
  const drv = asDriver(tok);
  let mine = (await drv('GET', '/api/drivers/my-loads')).body.loads.filter(x => x.loadId === l.id);
  assert.equal(mine.length, 1); assert.equal(mine[0].noDoc, true); assert.equal(mine[0].instructions, 'Tarps required');
  // pickup and delivery city show next to the load #
  db.prepare("UPDATE loads SET origin = 'Osceola, AR', destination = 'Muskogee, OK' WHERE id = ?").run(l.id);
  mine = (await drv('GET', '/api/drivers/my-loads')).body.loads.filter(x => x.loadId === l.id);
  assert.deepEqual([mine[0].origin, mine[0].destination], ['Osceola, AR', 'Muskogee, OK']);
  // the driver's buttons work on it
  assert.equal((await drv('POST', `/api/drivers/my-loads/${l.id}/en-route`, {})).status, 200);
  pod(shipper, l.id, 'signed');
  mine = (await drv('GET', '/api/drivers/my-loads')).body.loads.filter(x => x.loadId === l.id);
  assert.equal(mine.length, 0, 'a signed load drops off the list');
});

test('relay load: one driver picks up, another delivers; pickup info stays and the load moves phones at Pickup complete', async () => {
  const api = await login('ship@test.example');
  const a = (await api('POST', '/api/drivers', { name: 'Relay Pickup Pat' })).body.driver;
  const b = (await api('POST', '/api/drivers', { name: 'Relay Delivery Dee' })).body.driver;
  const drvA = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(a.id).token);
  const drvB = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(b.id).token);
  const l = (await api('POST', '/api/loads', { poNumber: 'RELAY-1' })).body.load;
  assert.equal((await api('POST', `/api/loads/${l.id}/delivery-driver`, { driverId: b.id })).status, 400, 'pickup driver first');
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: a.id, truck: '11' })).status, 200);
  assert.equal((await api('POST', `/api/loads/${l.id}/delivery-driver`, { driverId: a.id })).status, 400, 'not the same driver');
  const p = pod(shipper, l.id, 'prepared');
  db.prepare('UPDATE pods SET assignedDriverId = ? WHERE id = ?').run(a.id, p);
  const set = await api('POST', `/api/loads/${l.id}/delivery-driver`, { driverId: b.id, truck: '22' });
  assert.equal(set.status, 200); assert.equal(set.body.load.deliveryDriverName, 'Relay Delivery Dee'); assert.equal(set.body.load.assignedDriverId, a.id, 'still the pickup driver');
  assert.ok((await drvA('GET', '/api/drivers/my-loads')).body.loads.some(x => x.loadId === l.id), 'on the pickup driver’s phone');
  assert.ok(!(await drvB('GET', '/api/drivers/my-loads')).body.loads.some(x => x.loadId === l.id), 'not on the delivery driver’s phone yet');
  const pu = await drvA('POST', `/api/drivers/my-loads/${l.id}/pickup`, { gps: { lat: 35.7, lng: -89.9 } });
  assert.equal(pu.status, 200); assert.equal(pu.body.handedOffTo, 'Relay Delivery Dee');
  const row = db.prepare('SELECT * FROM loads WHERE id = ?').get(l.id);
  assert.equal(row.assignedDriverId, b.id); assert.equal(row.driverName, 'Relay Delivery Dee'); assert.equal(row.truck, '22');
  assert.equal(row.pickupDriverId, a.id); assert.equal(row.pickupDriverName, 'Relay Pickup Pat'); assert.equal(row.pickupTruck, '11');
  assert.ok(row.pickedUpAt && row.pickedUpGps, 'pickup time and GPS kept'); assert.equal(row.deliveryDriverId, null);
  assert.equal(db.prepare('SELECT assignedDriverId FROM pods WHERE id = ?').get(p).assignedDriverId, b.id, 'the stop’s document moved too');
  assert.ok(!(await drvA('GET', '/api/drivers/my-loads')).body.loads.some(x => x.loadId === l.id), 'gone from the pickup driver’s phone');
  const mineB = (await drvB('GET', '/api/drivers/my-loads')).body.loads.find(x => x.loadId === l.id);
  assert.ok(mineB && mineB.pickedUpAt, 'on the delivery driver’s phone, already picked up');
  assert.ok((await drvB('GET', '/api/drivers/notices')).body.notices.some(n => n.kind === 'handoff' && /Relay Pickup Pat picked it up/.test(n.message)));
  assert.ok(db.prepare(`SELECT 1 FROM load_events WHERE loadId = ? AND detail LIKE 'Picked up by Relay Pickup Pat%'`).get(l.id), 'pickup history under the pickup driver');
  assert.ok(db.prepare(`SELECT 1 FROM load_events WHERE loadId = ? AND detail LIKE 'Handed off for delivery: Relay Pickup Pat → Relay Delivery Dee%'`).get(l.id));
});

test('relay load: dispatch can hand off now, and removing the delivery driver keeps one driver on it', async () => {
  const api = await login('ship@test.example');
  const a = (await api('POST', '/api/drivers', { name: 'Relay Two A' })).body.driver;
  const b = (await api('POST', '/api/drivers', { name: 'Relay Two B' })).body.driver;
  const l = (await api('POST', '/api/loads', { poNumber: 'RELAY-2' })).body.load;
  await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: a.id });
  await api('POST', `/api/loads/${l.id}/delivery-driver`, { driverId: b.id });
  const off = await api('POST', `/api/loads/${l.id}/delivery-driver`, { driverId: '' });
  assert.equal(off.status, 200); assert.equal(off.body.load.deliveryDriverId, null); assert.equal(off.body.load.assignedDriverId, a.id);
  await api('POST', `/api/loads/${l.id}/delivery-driver`, { driverId: b.id });
  const now = await api('POST', `/api/loads/${l.id}/delivery-driver`, { driverId: b.id, now: true });
  assert.equal(now.status, 200); assert.equal(now.body.load.assignedDriverId, b.id); assert.equal(now.body.load.pickupDriverName, 'Relay Two A');
});

test('signature layouts: a load with no customer saves and reuses the company layout', async () => {
  const api = await login('ship@test.example');
  const a = (await api('POST', '/api/loads', { poNumber: 'LAY-1' })).body.load, b = (await api('POST', '/api/loads', { poNumber: 'LAY-2' })).body.load;
  const p1 = pod(shipper, a.id), p2 = pod(shipper, b.id);
  const before = (await api('GET', `/api/pods/${p1}/template`)).body;
  assert.deepEqual([before.exists, before.companyWide, before.customerName], [false, true, 'Test Shipper Co (all loads)']);
  const fields = [{ role: 'Consignee', type: 'sigdate', page: 1, x: 0.4, y: 0.8, w: 0.2, h: 0.04 }];
  assert.equal((await api('POST', `/api/pods/${p1}/save-template`, { fields })).status, 200);
  const next = (await api('GET', `/api/pods/${p2}/template`)).body;
  assert.equal(next.exists, true); assert.deepEqual(next.fields, fields);
});

test('saved layouts open without a load waiting for setup: the customer\'s latest clean document is the example', async () => {
  const api = await login('ship@test.example');
  const cust = db.prepare('SELECT id FROM customers WHERE ownerOrgId = ? LIMIT 1').get(shipper) || (() => {
    const cid = id(); db.prepare('INSERT INTO customers (id, ownerOrgId, name, createdAt) VALUES (?,?,?,?)').run(cid, shipper, 'Layout Cust', Date.now()); return { id: cid }; })();
  assert.equal((await api('GET', `/api/customers/${cust.id}/layouts/BOL/sample`)).status, 404, 'no document yet');
  const l = (await api('POST', '/api/loads', { poNumber: 'LAY-S' })).body.load;
  db.prepare('UPDATE loads SET customerId = ? WHERE id = ?').run(cust.id, l.id);
  const clean = pod(shipper, l.id, 'prepared');
  pod(shipper, l.id, 'signed');   // newer, but signed: the clean copy is shown instead
  const r = await api('GET', `/api/customers/${cust.id}/layouts/BOL/sample`);
  assert.equal(r.status, 200); assert.equal(r.body.podId, clean);
  assert.equal((await (await login('brk@test.example'))('GET', `/api/customers/${cust.id}/layouts/BOL/sample`)).status, 404, 'another company can\'t');
});

test('a company that owns a load and gave it to a carrier can add that carrier\'s driver and assign them', async () => {
  const api = await login('brk@test.example');
  const l = (await api('POST', '/api/loads', { poNumber: 'BRK-1' })).body.load;
  // no load with that carrier yet: not allowed
  assert.equal((await api('POST', `/api/drivers/for-carrier/${carrier}`, { name: 'Early Driver' })).status, 403);
  db.prepare('UPDATE loads SET carrierId = ?, carrierName = ? WHERE id = ?').run(carrier, 'Test Carrier Inc', l.id);
  const add = await api('POST', `/api/drivers/for-carrier/${carrier}`, { name: 'Carrier Driver', phone: '555-0100' });
  assert.equal(add.status, 201); assert.match(add.body.driver.link, /\/go\/[2-9A-HJKMNP-Z]{10}$/, 'a short link to text');
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: add.body.driver.id })).status, 200);
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(add.body.driver.id).token;
  const mine = (await asDriver(tok)('GET', '/api/drivers/my-loads')).body.loads;
  assert.ok(mine.some(x => x.loadId === l.id && x.noDoc), 'the carrier\'s driver sees the load');
});

test('a broker helps an approved carrier: adds and edits its drivers and adds its team logins, no load needed', async () => {
  const api = await login('brk@test.example');
  const helped = org('Helped Carrier LLC', 'carrier'), stranger = org('Stranger Carrier LLC', 'carrier');
  db.prepare('INSERT INTO broker_carriers (brokerId, carrierId, createdAt) VALUES (?,?,?)').run(broker, helped, Date.now());
  // not on the approved list: no access
  assert.equal((await api('GET', `/api/drivers/for-carrier/${stranger}`)).status, 403);
  assert.equal((await api('POST', `/api/users/for-carrier/${stranger}`, { email: 'x@stranger.example' })).status, 403);
  // approved: drivers
  const add = await api('POST', `/api/drivers/for-carrier/${helped}`, { name: 'Helped Driver', phone: '555-0101' });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  const ed = await api('PUT', `/api/drivers/for-carrier/${helped}/${add.body.driver.id}`, { phone: '555-0202', email: 'hd@helped.example' });
  assert.equal(ed.status, 200, JSON.stringify(ed.body)); assert.equal(ed.body.driver.phone, '555-0202');
  assert.equal((await api('PUT', `/api/drivers/for-carrier/${helped}/${add.body.driver.id}`, { email: 'nope' })).status, 400);
  // approved: team logins (in the carrier's account, not the broker's)
  const u = await api('POST', `/api/users/for-carrier/${helped}`, { email: 'Owner@Helped.example', name: 'Owner', role: 'admin' });
  assert.equal(u.status, 201, JSON.stringify(u.body)); assert.match(u.body.link, /\/login-info\?t=/);
  assert.equal(db.prepare('SELECT orgId, role FROM users WHERE email = ?').get('owner@helped.example').orgId, helped);
  assert.equal((await api('POST', `/api/users/for-carrier/${helped}`, { email: 'owner@helped.example' })).status, 409, 'one login per email');
  const list = (await api('GET', `/api/users/for-carrier/${helped}`)).body.users;
  assert.deepEqual(list.map(x => [x.email, x.role, x.signedIn]), [['owner@helped.example', 'admin', false]]);
  // a carrier that turns the option off manages its own people
  db.prepare('UPDATE orgs SET uiFlags = ? WHERE id = ?').run(JSON.stringify({ allowBrokerDrivers: false }), helped);
  assert.equal((await api('POST', `/api/users/for-carrier/${helped}`, { email: 'late@helped.example' })).status, 403);
  // the one-time switch-on for every existing carrier ran
  assert.ok(db.prepare("SELECT 1 FROM app_once WHERE key = '2026-11-18-carriers-allow-broker-help'").get());
});

test('dispatcher on a load: each company picks one of its own team logins, and only it sees who', async () => {
  const kyle = createUser({ email: 'kyle@disp.example', name: 'Kyle', role: 'dispatcher', password: PW, orgId: carrier });
  createUser({ email: 'cory@disp.example', name: 'Cory', role: 'dispatcher', password: PW, orgId: carrier });
  const brk = await login('brk@test.example');
  const l = (await brk('POST', '/api/loads', { poNumber: 'DISP-1' })).body.load;
  db.prepare('UPDATE loads SET carrierId = ?, carrierName = ?, status = ? WHERE id = ?').run(carrier, 'Test Carrier Inc', 'assigned', l.id);
  const k = await login('kyle@disp.example'), c = await login('cory@disp.example');
  const kyleId = (kyle && kyle.id) || db.prepare('SELECT id FROM users WHERE email = ?').get('kyle@disp.example').id;
  const brokerAdminId = db.prepare('SELECT id FROM users WHERE email = ?').get('brk@test.example').id;
  // the carrier can't put the broker's people on it, and a stranger id is refused
  assert.equal((await k('PUT', `/api/loads/${l.id}/dispatcher`, { userId: brokerAdminId })).status, 400);
  const set = await k('PUT', `/api/loads/${l.id}/dispatcher`, { userId: kyleId });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.myDispatcherName, 'Kyle');
  // Kyle's teammate sees it on the list and the load; the broker does not see the carrier's pick
  const cl = (await c('GET', '/api/loads?q=DISP-1')).body.results.find(x => x.id === l.id);
  assert.equal(cl.myDispatcherId, kyleId);
  assert.equal((await c('GET', `/api/loads/${l.id}`)).body.load.myDispatcherName, 'Kyle');
  const bl = (await brk('GET', '/api/loads?q=DISP-1')).body.results.find(x => x.id === l.id);
  assert.equal(bl.myDispatcherId, null, 'the broker only sees its own dispatcher');
  // the broker picks its own, independently
  assert.equal((await brk('PUT', `/api/loads/${l.id}/dispatcher`, { userId: brokerAdminId })).body.myDispatcherName, 'Broker Admin');
  assert.equal((await c('GET', `/api/loads/${l.id}`)).body.load.myDispatcherId, kyleId, 'the carrier’s pick is untouched');
  // picking a dispatcher doesn't become the load's status in the list
  assert.notEqual(((await brk('GET', '/api/loads?q=DISP-1')).body.results.find(x => x.id === l.id).lastEvent || {}).type, 'dispatcher');
  assert.ok((await brk('GET', `/api/loads/${l.id}/history`)).body.events.some(e => /Test Carrier Inc dispatcher: Kyle/.test(e.detail)));
  // a carrier that isn't on the load can't touch it; clearing works
  assert.equal((await c('PUT', `/api/loads/${l.id}/dispatcher`, { userId: '' })).body.myDispatcherId, null);
  assert.equal((await k('GET', `/api/loads/${l.id}`)).body.load.myDispatcherId, null);
  db.prepare('UPDATE loads SET carrierId = NULL WHERE id = ?').run(l.id);
  assert.equal((await k('PUT', `/api/loads/${l.id}/dispatcher`, { userId: kyleId })).status, 404);
});

test('carrier cancels: unassigning the carrier also takes its driver off, and the load leaves that driver’s phone', async () => {
  const api = await login('brk@test.example');
  const l = (await api('POST', '/api/loads', { poNumber: 'CANCEL-1' })).body.load;
  db.prepare('UPDATE loads SET carrierId = ?, carrierName = ? WHERE id = ?').run(carrier, 'Test Carrier Inc', l.id);
  const p = pod(broker, l.id, 'prepared');
  const drv = (await api('POST', `/api/drivers/for-carrier/${carrier}`, { name: 'Cancel Driver', phone: '555-0199' })).body.driver;
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: drv.id, truck: '14' })).status, 200);
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(drv.id).token;
  assert.ok((await asDriver(tok)('GET', '/api/drivers/my-loads')).body.loads.some(x => x.loadId === l.id), 'on the driver’s phone');
  const u = await api('POST', `/api/loads/${l.id}/unassign-carrier`, {});
  assert.equal(u.status, 200, JSON.stringify(u.body));
  const row = db.prepare('SELECT carrierId, driverName, truck, assignedDriverId FROM loads WHERE id = ?').get(l.id);
  assert.deepEqual([row.carrierId, row.driverName, row.truck, row.assignedDriverId], [null, null, null, null]);
  assert.equal(db.prepare('SELECT assignedDriverId FROM pods WHERE id = ?').get(p).assignedDriverId, null);
  assert.equal(db.prepare('SELECT status FROM pods WHERE id = ?').get(p).status, 'prepared', 'the BOL stays set up for the next carrier');
  assert.ok(!(await asDriver(tok)('GET', '/api/drivers/my-loads')).body.loads.some(x => x.loadId === l.id), 'gone from the driver’s phone');
  const hist = (await api('GET', `/api/loads/${l.id}/history`)).body.events;
  assert.ok(hist.some(e => /Carrier unassigned \(Test Carrier Inc\); driver Cancel Driver taken off too/.test(e.detail)));
});

test('a carrier dispatcher\'s upload lands on the load the broker gave them; "already signed" files it as the signed BOL', async () => {
  const { PDFDocument } = require('pdf-lib');
  const d = await PDFDocument.create(); d.addPage([612, 792]); const pdf = Buffer.from(await d.save());
  createUser({ email: 'cdisp2@test.example', name: 'Carrier Disp', role: 'admin', password: PW, orgId: carrier });
  const r = await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'cdisp2@test.example', password: PW }) });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  const up = (po, extra = {}) => fetch(B + '/api/pods/upload', { method: 'POST', body: pdf, headers: { cookie, 'Content-Type': 'application/pdf', 'X-PO': po, 'X-Filename': 'Adobe Scan.pdf', ...extra } }).then(x => x.json());
  const api = await login('brk@test.example');
  const mk = po => { return api('POST', '/api/loads', { poNumber: po }).then(x => { db.prepare('UPDATE loads SET carrierId = ?, carrierName = ? WHERE id = ?').run(carrier, 'Test Carrier Inc', x.body.load.id); return x.body.load; }); };
  // the broker's PO is "SHR-1-0"; the carrier types "SHR-1": it goes on the broker's load, no load of the carrier's own
  const a = await mk('SHR-1-0');
  const u1 = await up('SHR-1');
  assert.deepEqual([u1.filedOnShared, u1.loadId], [true, a.id]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM loads WHERE orgId = ? AND poNumber LIKE 'SHR-1%'").get(carrier).n, 0, 'no second load in the carrier\'s account');
  assert.equal(db.prepare('SELECT orgId FROM pods WHERE id = ?').get(u1.id).orgId, broker, 'the document is the broker\'s, on the broker\'s load');
  // "already signed": filed as stop 1's signed paper BOL, the stop shows completed
  const b = await mk('SHR-2-0');
  const u2 = await up('SHR-2', { 'X-Signed': '1' });
  assert.deepEqual([u2.signed, u2.filedOnShared, u2.loadId], [true, true, b.id]);
  assert.deepEqual(Object.values(db.prepare('SELECT status, paperSigned, stopNumber FROM pods WHERE id = ?').get(u2.id)), ['signed', 1, 1]);
  const row = (await api('GET', '/api/loads?q=SHR-2')).body; const lr = (row.results || row.loads || []).find(x => x.id === b.id);
  assert.equal(lr.complete, true, 'Loads list: completed');
  // the same signed copy again: refused, the stop already has one
  const again = await fetch(B + '/api/pods/upload', { method: 'POST', body: pdf, headers: { cookie, 'Content-Type': 'application/pdf', 'X-PO': 'SHR-2', 'X-Signed': '1' } });
  assert.equal(again.status, 409);
  // a number the carrier wasn't given: its own load, as before
  const u3 = await up('OWN-9');
  assert.ok(!u3.filedOnShared); assert.equal(db.prepare('SELECT orgId FROM loads WHERE poNumber = ?').get('OWN-9').orgId, carrier);
});

test('switching carriers takes the old carrier’s driver off; the new carrier’s own driver stays', async () => {
  const api = await login('brk@test.example');
  const other = org('Switch Carrier LLC', 'carrier');
  const l = (await api('POST', '/api/loads', { poNumber: 'SWITCH-1' })).body.load;
  db.prepare('UPDATE loads SET carrierId = ?, carrierName = ? WHERE id = ?').run(carrier, 'Test Carrier Inc', l.id);
  const drv = (await api('POST', `/api/drivers/for-carrier/${carrier}`, { name: 'Old Carrier Driver', phone: '555-0177' })).body.driver;
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: drv.id, truck: '9' })).status, 200);
  const sw = await api('POST', `/api/loads/${l.id}/assign-carrier`, { carrierId: other });
  assert.equal(sw.status, 200, JSON.stringify(sw.body));
  const row = db.prepare('SELECT carrierId, driverName, truck, assignedDriverId FROM loads WHERE id = ?').get(l.id);
  assert.deepEqual([row.carrierId, row.driverName, row.truck, row.assignedDriverId], [other, null, null, null]);
  assert.ok((await api('GET', `/api/loads/${l.id}/history`)).body.events.some(e => /driver Old Carrier Driver \(other carrier\) taken off/.test(e.detail)));
  // the new carrier's own driver survives re-assigning the same carrier
  const mine = (await api('POST', `/api/drivers/for-carrier/${other}`, { name: 'New Carrier Driver', phone: '555-0178' })).body.driver;
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: mine.id })).status, 200);
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-carrier`, { carrierId: other })).status, 200);
  assert.equal(db.prepare('SELECT assignedDriverId FROM loads WHERE id = ?').get(l.id).assignedDriverId, mine.id);
});

test('unassigning the carrier also clears a driver left over from an earlier carrier', async () => {
  const api = await login('brk@test.example');
  const other = org('Leftover Carrier LLC', 'carrier');
  const l = (await api('POST', '/api/loads', { poNumber: 'LEFTOVER-1' })).body.load;
  db.prepare('UPDATE loads SET carrierId = ?, carrierName = ? WHERE id = ?').run(carrier, 'Test Carrier Inc', l.id);
  const drv = (await api('POST', `/api/drivers/for-carrier/${carrier}`, { name: 'Leftover Driver', phone: '555-0179' })).body.driver;
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: drv.id })).status, 200);
  db.prepare('UPDATE loads SET carrierId = ?, carrierName = ? WHERE id = ?').run(other, 'Leftover Carrier LLC', l.id);  // the old bug's state
  assert.equal((await api('POST', `/api/loads/${l.id}/unassign-carrier`, {})).status, 200);
  assert.equal(db.prepare('SELECT assignedDriverId FROM loads WHERE id = ?').get(l.id).assignedDriverId, null);
});

// ---- AI connector: a token for a login, then tools/call the way Claude does ----
function mcpToken(email) {
  const u = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  const tok = 'test_' + crypto.randomBytes(12).toString('hex');
  db.prepare("INSERT INTO oauth_tokens (tokenHash, kind, clientId, userId, expiresAt, createdAt) VALUES (?, 'access', ?, ?, ?, ?)")
    .run(crypto.createHash('sha256').update(tok).digest('hex'), 'test-client-' + email, u.id, Date.now() + 3600e3, Date.now());
  return async (name, args) => {
    const r = await fetch(B + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const j = await r.json(); const res = j.result || {};
    const text = (res.content || [{}])[0].text || (j.error && j.error.message) || '';
    let out = text; try { out = JSON.parse(text); } catch (e) {}
    return { err: !!(res.isError || j.error), out };
  };
}

test('loads list says where the driver is: checked in at pickup, then checked out', async () => {
  const api = await login('brk@test.example');
  const l = (await api('POST', '/api/loads', { poNumber: 'ATSTOP-1' })).body.load;
  const row = () => api('GET', '/api/loads?q=ATSTOP-1').then(r => r.body.results.find(x => x.id === l.id));
  assert.equal((await row()).atStop, null);
  const t = Date.now() - 60000;
  db.prepare("INSERT INTO stop_times (id, loadId, kind, stopNumber, inAt, updatedAt) VALUES (?, ?, 'pickup', 0, ?, ?)").run(crypto.randomUUID(), l.id, t, t);
  assert.deepEqual((await row()).atStop, { kind: 'pickup', stop: null, inAt: t });
  db.prepare("UPDATE stop_times SET outAt = ? WHERE loadId = ?").run(t + 1000, l.id);
  const r = await row();
  assert.equal(r.atStop, null); assert.deepEqual(r.lastOut, { kind: 'pickup', stop: null, outAt: t + 1000 });
});

test('connector: remove_document asks first, removes to the recovery bin, and restore_document puts it back', async () => {
  const api = await login('brk@test.example');
  const l = (await api('POST', '/api/loads', { poNumber: 'RMDOC-1' })).body.load;
  const p = pod(broker, l.id, 'signed');
  const call = mcpToken('brk@test.example');
  const ask = await call('remove_document', { load: 'RMDOC-1' });
  assert.equal(ask.err, false, JSON.stringify(ask.out));
  assert.deepEqual([ask.out.would_remove, ask.out.document], [true, p]);
  assert.match(ask.out.note, /signed/);
  assert.ok(db.prepare('SELECT id FROM pods WHERE id = ?').get(p), 'nothing removed without confirm');
  const rm = await call('remove_document', { document: p, confirm: true });
  assert.equal(rm.err, false, JSON.stringify(rm.out)); assert.equal(rm.out.removed, true);
  assert.equal(db.prepare('SELECT id FROM pods WHERE id = ?').get(p), undefined);
  const list = await call('restore_document', { load: 'RMDOC-1' });
  assert.equal(list.out.in_bin.length, 1);
  const back = await call('restore_document', { document: list.out.in_bin[0].id });
  assert.equal(back.err, false, JSON.stringify(back.out)); assert.equal(back.out.restored, true);
  assert.ok(db.prepare('SELECT id FROM pods WHERE id = ?').get(p), 'back on the load');
});

test('connector: a broker dispatcher works an approved carrier’s drivers and logins (carrier option)', async () => {
  createUser({ email: 'brkdisp@test.example', name: 'Broker Dispatcher', role: 'dispatcher', password: PW, orgId: broker });
  const car = org('Connector Carrier LLC', 'carrier');
  const call = mcpToken('brkdisp@test.example');
  assert.equal((await call('add_drivers', { carrier: 'Connector Carrier', drivers: [{ name: 'Nope' }] })).err, true, 'not approved yet');
  db.prepare('INSERT INTO broker_carriers (brokerId, carrierId, createdAt) VALUES (?,?,?)').run(broker, car, Date.now());
  const add = await call('add_drivers', { carrier: 'Connector Carrier', drivers: [{ name: 'Cora Driver', phone: '555-0303' }, { name: 'Cora Driver' }] });
  assert.equal(add.err, false, JSON.stringify(add.out));
  assert.deepEqual([add.out.carrier, add.out.added, add.out.skipped], ['Connector Carrier LLC', 1, 1]);
  assert.match(add.out.drivers[0].link, /\/go\//);
  assert.equal(db.prepare('SELECT orgId FROM drivers WHERE name = ?').get('Cora Driver').orgId, car, 'in the carrier’s account');
  const ls = await call('list_drivers', { carrier: 'Connector Carrier' });
  assert.deepEqual(ls.out.drivers.map(d => [d.name, d.phone, !!d.link, d.opened_link]), [['Cora Driver', '555-0303', true, false]], 'not opened yet: no PIN');
  const up = await call('update_driver', { carrier: 'Connector Carrier', driver: '555-0303', phone: '913-488-0404' });
  assert.equal(up.err, false, JSON.stringify(up.out)); assert.equal(up.out.now.phone, '913-488-0404');
  assert.equal((await call('update_driver', { carrier: 'Connector Carrier', driver: 'Cora Driver', reset_pin: true })).err, true, 'PIN stays the carrier’s');
  const tx = await call('text_driver_link', { carrier: 'Connector Carrier', driver: 'Cora Driver' });
  assert.equal(tx.err, false, JSON.stringify(tx.out)); assert.equal(smsSent[smsSent.length - 1].to, '+19134880404');
  const lg = await call('add_team_logins', { carrier: 'Connector Carrier', logins: [{ email: 'boss@connector.example', name: 'Boss', role: 'admin' }] });
  assert.equal(lg.err, false, JSON.stringify(lg.out)); assert.deepEqual([lg.out.created, lg.out.logins[0].role], [1, 'admin']);
  assert.equal(db.prepare('SELECT orgId FROM users WHERE email = ?').get('boss@connector.example').orgId, car);
  assert.equal((await call('add_team_logins', { carrier: 'Connector Carrier', logins: [{ email: 'boss@connector.example' }] })).out.skipped, 1);
});

test('connector: a company deletes its own load — preview first, then only with confirm, and it can be restored', async () => {
  const api = await login('ship@test.example');
  const l = (await api('POST', '/api/loads', { poNumber: 'DEL-1' })).body.load;
  pod(shipper, l.id, 'signed');
  const call = mcpToken('ship@test.example');
  const preview = await call('delete_load', { load: 'DEL-1' });
  assert.equal(preview.err, false, JSON.stringify(preview.out));
  assert.deepEqual([preview.out.would_delete, preview.out.documents, preview.out.signed_documents], [true, 1, 1]);
  assert.ok(db.prepare('SELECT 1 FROM loads WHERE id = ?').get(l.id), 'nothing deleted without confirm');
  const done = await call('delete_load', { load: 'DEL-1', confirm: true });
  assert.equal(done.out.deleted, true);
  assert.equal(db.prepare('SELECT 1 FROM loads WHERE id = ?').get(l.id), undefined);
  const bin = db.prepare('SELECT docCount FROM deleted_loads WHERE id = ?').get(l.id);
  assert.ok(bin, 'the load is in the recovery bin'); assert.equal(bin.docCount, 1);
  // another company's load can't be deleted through the connector
  const other = (await (await login('brk@test.example'))('POST', '/api/loads', { poNumber: 'NOT-MINE' })).body.load;
  const no = await call('delete_load', { load: other.id, confirm: true });
  assert.equal(no.err, true);
  assert.ok(db.prepare('SELECT 1 FROM loads WHERE id = ?').get(other.id));
});

test('connector: the master admin turns a company off and back on; others never see the tool', async () => {
  createUser({ email: 'master@test.example', name: 'Master', role: 'superadmin', password: PW, orgId: null });
  const master = mcpToken('master@test.example');
  const off = await master('set_company_active', { company: 'Test Carrier Inc', active: false });
  assert.equal(off.err, false, JSON.stringify(off.out));
  assert.deepEqual([off.out.changed, off.out.active], [true, false]);
  assert.equal(db.prepare('SELECT active FROM orgs WHERE id = ?').get(carrier).active, 0);
  const again = await master('set_company_active', { company: 'Test Carrier Inc', active: false });
  assert.equal(again.out.changed, false, 'already off: nothing to do');
  const on = await master('set_company_active', { company: 'Test Carrier Inc', active: true });
  assert.equal(on.out.active, true); assert.equal(db.prepare('SELECT active FROM orgs WHERE id = ?').get(carrier).active, 1);
  const notMaster = await mcpToken('ship@test.example')('set_company_active', { company: 'Test Carrier Inc', active: false });
  assert.equal(notMaster.err, true, 'a company login can not use it');
  assert.equal(db.prepare('SELECT active FROM orgs WHERE id = ?').get(carrier).active, 1);
  // move a login that landed in a stray company: it (and an app connected with it) works in the new company
  const stray = org('Stray Co', 'customer');
  createUser({ email: 'stray.login@test.example', name: 'Stray', role: 'admin', password: PW, orgId: stray });
  const look = await master('move_login', { email: 'stray.login@test.example' });
  assert.equal(look.out.company, 'Stray Co');
  const mv = await master('move_login', { email: 'Stray.Login@test.example', company: 'Test Broker LLC' });
  assert.equal(mv.err, false, JSON.stringify(mv.out)); assert.equal(mv.out.changed, true);
  assert.equal(db.prepare('SELECT orgId FROM users WHERE email = ?').get('stray.login@test.example').orgId, broker);
  assert.ok((await mcpToken('stray.login@test.example')('find_loads', {})).err === false, 'its connection now works in the broker');
  assert.equal((await master('move_login', { email: 'master@test.example', company: 'Test Broker LLC' })).err, true, 'master admin stays put');
  assert.equal((await mcpToken('ship@test.example')('move_login', { email: 'stray.login@test.example', company: 'Stray Co' })).err, true, 'master admin only');
  // rename a carrier HaulProof named from its owner's name: the carrier name on its loads follows
  const ren = org('JIM JOHNSON', 'carrier'), rl = id();
  db.prepare(`INSERT INTO loads (id, orgId, poNumber, carrierId, carrierName, status, createdAt) VALUES (?,?,?,?,?,'assigned',?)`).run(rl, broker, 'REN-1', ren, 'JIM JOHNSON', Date.now());
  const r = await master('rename_company', { company: ren, name: 'JIM-MAR TRANSPORTATION' });
  assert.equal(r.err, false, JSON.stringify(r.out)); assert.deepEqual([r.out.now, r.out.loads_updated], ['JIM-MAR TRANSPORTATION', 1]);
  assert.equal(db.prepare('SELECT name FROM orgs WHERE id = ?').get(ren).name, 'JIM-MAR TRANSPORTATION');
  assert.equal(db.prepare('SELECT carrierName FROM loads WHERE id = ?').get(rl).carrierName, 'JIM-MAR TRANSPORTATION');
  assert.equal((await mcpToken('ship@test.example')('rename_company', { company: ren, name: 'X' })).err, true, 'a company login can not rename');
});

// ---- driver "Report an issue / breakdown": saved on the load, flagged for the office until resolved ----
test('driver issue report: saved, shown on the load and the driver card, resolved by the office; strangers turned away', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Issue Driver' })).body.driver;
  const drv = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token);
  const l = (await api('POST', '/api/loads', { poNumber: 'ISS-1' })).body.load;
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id })).status, 200);
  // "Other" needs a description
  assert.equal((await drv('POST', `/api/drivers/my-loads/${l.id}/issue`, { kind: 'other' })).status, 400);
  const r = await drv('POST', `/api/drivers/my-loads/${l.id}/issue`, { kind: 'breakdown', note: 'Blown tire on I-44 mile 80', gps: { lat: 37.2, lng: -93.3 } });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.id);
  // a double tap doesn't make a second one
  const again = await drv('POST', `/api/drivers/my-loads/${l.id}/issue`, { kind: 'breakdown', note: 'Blown tire on I-44 mile 80' });
  assert.equal(again.body.duplicate, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM load_issues WHERE loadId = ?').get(l.id).n, 1);
  // the office sees it on the load (with a map link) and in the list
  const one = (await api('GET', `/api/loads/${l.id}`)).body;
  assert.equal(one.issues.length, 1); assert.equal(one.issues[0].kind, 'breakdown'); assert.ok(/maps\.google/.test(one.issues[0].map));
  assert.equal(one.load.openIssue.kind, 'breakdown');
  assert.ok(db.prepare(`SELECT 1 FROM load_events WHERE loadId = ? AND type = 'driver_issue'`).get(l.id), 'in the history');
  // the driver's card shows it was sent
  const mine = (await drv('GET', '/api/drivers/my-loads')).body.loads.find(x => x.loadId === l.id);
  assert.equal(mine.openIssue.kind, 'breakdown');
  // another company's driver can't report on it; a bad link gets nothing
  const other = await login('brk@test.example');
  const od = strangerDriver('Stranger Issue Driver');
  const stranger = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(od.id).token);
  assert.equal((await stranger('POST', `/api/drivers/my-loads/${l.id}/issue`, { kind: 'delay', note: 'x' })).status, 403);
  assert.equal((await asDriver('nope')('POST', `/api/drivers/my-loads/${l.id}/issue`, { kind: 'delay', note: 'x' })).status, 401);
  // resolved: the flag goes away
  const res = await api('POST', `/api/loads/${l.id}/issues/${r.body.id}/resolve`, {});
  assert.equal(res.status, 200); assert.ok(res.body.issues[0].resolvedAt);
  assert.equal((await api('GET', `/api/loads/${l.id}`)).body.load.openIssue, null);
});

// ---- a pickup photo of the BOL: cleaned up like a BOL photo and shown as the BOL signed at pickup ----
test('pickup photo of the BOL: cleaned up (original kept), marked "Signed BOL at pickup"; a photo with no page stays as it came; dispatch can switch it', async () => {
  const { photo } = require('./photo-fixture');
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Pickup BOL Driver' })).body.driver;
  const drv = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token);
  const l = (await api('POST', '/api/loads', { poNumber: 'PUBOL-1' })).body.load;
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id })).status, 200);
  const nowhere = [{ x: -9, y: -9 }, { x: -8, y: -9 }, { x: -8, y: -8 }, { x: -9, y: -8 }];
  const bol = photo(), plain = photo(1000, 1300, nowhere, { screen: false, thumb: false });   // freight: no page in it
  const url = b => 'data:image/jpeg;base64,' + b.toString('base64');
  const pu = await drv('POST', `/api/drivers/my-loads/${l.id}/pickup`, { photos: [url(bol), url(plain)] });
  assert.equal(pu.status, 200);
  const list = () => JSON.parse(db.prepare('SELECT pickedUpPhotos FROM loads WHERE id = ?').get(l.id).pickedUpPhotos);
  for (let i = 0; i < 100 && !list().every(p => p.checked); i++) await new Promise(r => setTimeout(r, 100));
  const [a, b] = list();
  assert.deepEqual([a.kind, a.cleaned, b.kind, b.cleaned], ['bol', true, undefined, undefined]);
  const lr = await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'ship@test.example', password: PW }) });
  const cookie = (lr.headers.get('set-cookie') || '').split(';')[0];
  const get = async q => { const r = await fetch(B + `/api/loads/${l.id}/pickup-photo/${a.id}` + q, { headers: { cookie } }); assert.equal(r.status, 200); return Buffer.from(await r.arrayBuffer()); };
  assert.ok((await get('?orig=1')).equals(bol), 'the driver\'s original photo is kept');
  assert.ok(!(await get('')).equals(bol), 'the photo shown is the cleaned page');
  // dispatch: the plain photo is the BOL after all, and back again
  assert.equal((await api('POST', `/api/loads/${l.id}/pickup-photo/${b.id}/kind`, { bol: true })).body.photo.kind, 'bol');
  const back = (await api('POST', `/api/loads/${l.id}/pickup-photo/${a.id}/kind`, { bol: false })).body.photo;
  assert.deepEqual([back.kind, back.notBol], [undefined, true]);
  assert.equal((await api('POST', `/api/loads/${l.id}/pickup-photo/nope/kind`, { bol: true })).status, 404);
});

// ---- driver buttons: the path a driver takes on a load, and what they can't touch ----
test('driver buttons: on my way, pickup with a photo, delivery photos, undo; another company\'s driver is turned away', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Button Driver' })).body.driver;
  const drv = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token);
  const l = (await api('POST', '/api/loads', { poNumber: 'BTN-1' })).body.load;
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id })).status, 200);
  const gps = { lat: 36.15, lng: -95.99, acc: 12 };
  const jpg = 'data:image/jpeg;base64,' + Buffer.from('not really a jpeg').toString('base64');
  assert.equal((await drv('POST', `/api/drivers/my-loads/${l.id}/en-route`, { gps })).status, 200);
  assert.ok(db.prepare('SELECT enRouteAt FROM loads WHERE id = ?').get(l.id).enRouteAt);
  const pu = await drv('POST', `/api/drivers/my-loads/${l.id}/pickup`, { gps, photos: [jpg] });
  assert.equal(pu.status, 200); assert.equal(pu.body.photoCount, 1);
  assert.equal((await drv('POST', `/api/drivers/my-loads/${l.id}/en-route`, {})).status, 400, 'already picked up');
  // dispatch can reset "On my way" (e.g. after a test run)
  const ce = await api('POST', `/api/loads/${l.id}/clear-en-route`);
  assert.equal(ce.status, 200); assert.equal(db.prepare('SELECT enRouteAt FROM loads WHERE id = ?').get(l.id).enRouteAt, null);
  const dp = await drv('POST', `/api/drivers/my-loads/${l.id}/delivery-photos`, { stopNumber: 1, photos: [jpg, jpg] });
  assert.deepEqual([dp.status, dp.body.added], [200, 2]);
  assert.equal((await drv('POST', `/api/drivers/my-loads/${l.id}/delivery-photos`, { photos: [] })).status, 400);
  // an accidental pickup tap can be undone, and the record says so
  assert.equal((await drv('POST', `/api/drivers/my-loads/${l.id}/pickup/undo`, {})).status, 200);
  assert.equal(db.prepare('SELECT pickedUpAt FROM loads WHERE id = ?').get(l.id).pickedUpAt, null);
  const types = db.prepare('SELECT type FROM load_events WHERE loadId = ?').all(l.id).map(e => e.type);
  for (const t of ['en_route', 'picked_up', 'delivery_photos', 'pickup_cleared']) assert.ok(types.includes(t), 'logged: ' + t);
  // a driver from another company can't press buttons on this load
  const other = await login('brk@test.example');
  const od = strangerDriver('Stranger Driver');
  const stranger = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(od.id).token);
  assert.equal((await stranger('POST', `/api/drivers/my-loads/${l.id}/en-route`, {})).status, 403);
  assert.equal((await stranger('POST', `/api/drivers/my-loads/${l.id}/pickup`, {})).status, 403);
  assert.ok(!(await stranger('GET', '/api/drivers/my-loads')).body.loads.some(x => x.loadId === l.id), 'not on their list');
  // a bad link gets nothing
  assert.deepEqual((await asDriver('nope')('GET', '/api/drivers/my-loads')).body.loads, [], 'an empty list, nothing leaked');
  assert.equal((await asDriver('nope')('POST', `/api/drivers/my-loads/${l.id}/en-route`, {})).status, 401);
});

test('driver upload: a PO # already in use is flagged before upload, with the next free number', async () => {
  const api = await login('ship@test.example');
  await api('POST', '/api/loads', { poNumber: 'DUP-7' });
  const d = (await api('POST', '/api/drivers', { name: 'PO Driver' })).body.driver;
  const drv = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token);
  assert.deepEqual((await drv('GET', '/api/drivers/po-check?po=DUP-7')).body, { exists: true, suggestion: 'DUP-7.1' });
  assert.deepEqual((await drv('GET', '/api/drivers/po-check?po=' + encodeURIComponent(' dup-7 '))).body.exists, true, 'spaces and case do not matter');
  assert.deepEqual((await drv('GET', '/api/drivers/po-check?po=FRESH-1')).body, { exists: false, suggestion: 'FRESH-1' });
});

test('driver signs: the signed PDF lands on the load by PO #, a retry is not filed twice, and the load drops off the list', async () => {
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.create(); doc.addPage([612, 792]); const pdf = Buffer.from(await doc.save());
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Signing Driver' })).body.driver;
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  const l = (await api('POST', '/api/loads', { poNumber: 'SIGN-1' })).body.load;
  await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id });
  const send = () => fetch(B + '/api/pods/ingest', { method: 'POST', body: pdf, headers: { 'X-Api-Key': tok, 'Content-Type': 'application/pdf',
    'X-POD-PO': 'SIGN-1', 'X-POD-Type': 'BOL', 'X-POD-Name': 'Signed BOL', 'X-POD-ClientId': 'phone-doc-1', 'X-POD-SignedAt': String(Date.now()) } });
  const r1 = await send(); assert.ok(r1.status < 300, 'upload ok: ' + r1.status + ' ' + await r1.text());
  const r2 = await send(); assert.ok(r2.status < 300, 'retry ok');
  const pods = db.prepare('SELECT status, driver FROM pods WHERE loadId = ?').all(l.id);
  assert.equal(pods.length, 1, 'filed once, on the load');
  assert.ok(['signed', 'emailed'].includes(pods[0].status)); assert.equal(pods[0].driver, 'Signing Driver');
  assert.ok(!(await asDriver(tok)('GET', '/api/drivers/my-loads')).body.loads.some(x => x.loadId === l.id), 'done: off the driver\'s list');
  // no PO #, no upload
  const bad = await fetch(B + '/api/pods/ingest', { method: 'POST', body: pdf, headers: { 'X-Api-Key': tok, 'Content-Type': 'application/pdf' } });
  assert.equal(bad.status, 422);
});

test('where the driver signed shows on the load: the stop carries the spot and the history line links to it', async () => {
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.create(); doc.addPage([612, 792]); const pdf = Buffer.from(await doc.save());
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Gps Driver' })).body.driver;
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  const l = (await api('POST', '/api/loads', { poNumber: 'SIGN-GPS-1' })).body.load;
  await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id });
  const r = await fetch(B + '/api/pods/ingest', { method: 'POST', body: pdf, headers: { 'X-Api-Key': tok, 'Content-Type': 'application/pdf',
    'X-POD-PO': 'SIGN-GPS-1', 'X-POD-Type': 'BOL', 'X-POD-Name': 'Signed BOL', 'X-POD-ClientId': 'phone-gps-1', 'X-POD-SignedAt': String(Date.now()),
    'X-POD-GPS': '37.555525229,-90.165122819', 'X-POD-GPS-Source': 'gps' } });
  assert.ok(r.status < 300, 'upload ok: ' + r.status);
  const one = (await api('GET', `/api/loads/${l.id}`)).body;
  assert.deepEqual(one.pods[0].gps, { lat: 37.555525229, lng: -90.165122819 });
  assert.equal(one.pods[0].gpsSource, 'gps');
  const hist = (await api('GET', `/api/loads/${l.id}/history`)).body.events;
  assert.ok(hist.some(e => e.type === 'signed' && / near 37\.55553, -90\.16512$/.test(e.detail)), 'signed line ends with where');
});

test('connector: the master admin can list receivers already merged into another, with where they went', async () => {
  const keep = org('Merge Test Steel', 'receiver'), old = org('MERGE TEST STEEL', 'receiver');
  db.prepare('UPDATE orgs SET active = 0, mergedInto = ?, city = ? WHERE id = ?').run(keep, 'Denver', old);
  const master = mcpToken('master@test.example');
  const plain = await master('list_receivers', { search: 'merge test' });
  assert.equal(plain.err, false, JSON.stringify(plain.out));
  assert.deepEqual(plain.out.receivers.map(r => r.id), [keep], 'merged ones hidden by default');
  const all = (await master('list_receivers', { search: 'merge test', include_merged: true })).out.receivers;
  const m = all.find(r => r.id === old);
  assert.ok(m, 'merged one listed'); assert.equal(m.merged_into, 'Merge Test Steel'); assert.equal(m.active, false); assert.match(m.address, /Denver/);
});

// ---- first-time setup: nobody types a PIN or password for someone else ----
// Skipped while driver PINs are off (12/9/2026); run with DRIVER_PINS=on to check the PIN lock.
test.skip('new driver: no PIN from dispatch; they make their own on first open; Reset PIN lets them pick a new one', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Fresh Driver' })).body.driver;
  assert.equal(d.hasPin, false);
  const drv = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token);
  assert.equal((await drv('GET', '/api/drivers/link-info')).body.needsPinCreate, true, 'the app asks them to create a PIN');
  const made = await drv('POST', '/api/drivers/change-pin', { newPin: '4821' });
  assert.equal(made.status, 200); assert.ok(made.body.unlock);
  assert.equal((await drv('GET', '/api/drivers/link-info')).body.requiresPin, true);
  assert.equal((await drv('GET', '/api/drivers/notices')).status, 401, 'locked without the PIN now');
  // dispatch resets it: no PIN to type, the driver picks a new one next time
  const rs = await api('PUT', '/api/drivers/' + d.id, { resetPin: true });
  assert.equal(rs.status, 200); assert.equal(rs.body.driver.hasPin, false);
  assert.equal((await drv('GET', '/api/drivers/link-info')).body.needsPinCreate, true);
  assert.equal((await drv('POST', '/api/drivers/change-pin', { newPin: '7713' })).status, 200);
  // an edit without resetPin leaves the PIN alone
  await api('PUT', '/api/drivers/' + d.id, { name: 'Fresh Driver', phone: '555-0199' });
  assert.equal((await drv('GET', '/api/drivers/link-info')).body.requiresPin, true);
});

// Skipped while driver PINs are off (12/9/2026); run with DRIVER_PINS=on to check the PIN lock.
test.skip('no PIN to make: the first phone that opens a new link claims it; another phone is told and can’t get in', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Claim Driver' })).body.driver;
  const token = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  const drv = asDriver(token);
  assert.equal((await drv('GET', '/api/drivers/link-info')).body.canClaim, true);
  const c = await drv('POST', '/api/drivers/claim-device', {});
  assert.equal(c.status, 200); assert.ok(c.body.unlock, 'this phone gets the unlock');
  const withUnlock = (method, url, body, unlock) => fetch(B + url, { method, headers: { 'X-Api-Key': token, 'X-Driver-Unlock': unlock, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  assert.equal((await withUnlock('GET', '/api/drivers/notices', null, c.body.unlock)).status, 200, 'the claiming phone is in');
  // a second phone: no unlock → locked, can't claim again, and the app says it's set up on another phone
  assert.equal((await drv('GET', '/api/drivers/notices')).status, 401);
  assert.equal((await drv('POST', '/api/drivers/claim-device', {})).status, 409);
  const li = (await drv('GET', '/api/drivers/link-info')).body;
  assert.equal(li.canClaim, false); assert.equal(li.autoPin, true); assert.equal(li.requiresPin, true);
  assert.equal((await api('GET', '/api/drivers')).body.drivers.find(x => x.id === d.id).hasPin, true, 'dispatch sees the link is in use');
  // the claiming phone can pick a PIN of its own without knowing the random one
  assert.equal((await drv('POST', '/api/drivers/change-pin', { newPin: '5512' })).status, 401, 'not from another phone');
  const own = await withUnlock('POST', '/api/drivers/change-pin', { newPin: '5512' }, c.body.unlock);
  assert.equal(own.status, 200);
  assert.equal((await drv('POST', '/api/drivers/verify-pin', { pin: '5512' })).status, 200, 'now the second phone can use that PIN');
  // dispatch Reset PIN frees the link for the next phone that opens it
  await api('PUT', '/api/drivers/' + d.id, { resetPin: true });
  assert.equal((await drv('GET', '/api/drivers/link-info')).body.canClaim, true);
});

// PINs off (Brian 12/9/2026): any phone opens the link; a second device on one link is flagged instead
test('driver PINs off: the link opens on any phone with no PIN; a second device is flagged once on the driver’s open loads', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Two Phone Tom' })).body.driver;
  const token = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  const as = dev => (method, url, body) => fetch(B + url, { method, headers: { 'X-Api-Key': token, 'X-Driver-Device': dev, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const p1 = as('phoneOne1234'), p2 = as('phoneTwo5678');
  const li = await (await p1('GET', '/api/drivers/link-info')).json();
  assert.deepEqual([li.requiresPin, li.needsPinCreate, li.canClaim], [false, false, false], 'no PIN screen, no claiming');
  assert.equal((await p1('GET', '/api/drivers/notices')).status, 200, 'first phone is in');
  // even a driver who had made a PIN before isn't asked for it now
  db.prepare("UPDATE drivers SET pinHash = 'x' WHERE id = ?").run(d.id);
  assert.equal((await p2('GET', '/api/drivers/notices')).status, 200, 'second phone is in too, no PIN');
  const l = (await api('POST', '/api/loads', { poNumber: 'DEV-1' })).body.load;
  db.prepare('UPDATE pods SET assignedDriverId = ? WHERE id = ?').run(d.id, pod(l.orgId || null, l.id, 'prepared'));
  const p3 = as('phoneThree999');
  await p3('GET', '/api/drivers/notices'); await p3('GET', '/api/drivers/notices');
  const ev = db.prepare("SELECT detail FROM load_events WHERE loadId = ? AND type = 'driver_device'").all(l.id);
  assert.equal(ev.length, 1, 'one line for the new device, not one per request'); assert.match(ev[0].detail, /3 devices/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM driver_devices WHERE driverId = ?').get(d.id).n, 3);
});

const linkToken = link => new URL(link).searchParams.get('t');
async function setPassword(t, password) {
  const r = await fetch(B + '/api/auth/set-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t, password }) });
  return { status: r.status, body: await r.json().catch(() => ({})), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
const canSignIn = async (email, password) => (await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })).status === 200;

test('new login: no temp password; the link opens "choose your password", signs them in, and works once', async () => {
  const api = await login('ship@test.example');
  const made = await api('POST', '/api/users', { email: 'newbie@test.example', name: 'New Person', role: 'dispatcher' });
  assert.equal(made.status, 201);
  const t = linkToken(made.body.link);
  const info = await (await fetch(B + '/api/auth/login-info?t=' + t)).json();
  assert.equal(info.email, 'newbie@test.example'); assert.equal(info.tempPassword, undefined, 'no temporary password shown');
  assert.equal((await setPassword(t, 'abc')).status, 400, 'too short');
  const set = await setPassword(t, 'my-own-pass-1');
  assert.equal(set.status, 200); assert.equal(set.body.signedIn, true); assert.match(set.cookie, /^hp_session=/);
  const me = await fetch(B + '/api/me', { headers: { cookie: set.cookie } });
  assert.equal(me.status, 200); assert.equal((await me.json()).user.mustChangePassword, false, 'no second "change your password" step');
  assert.ok(await canSignIn('newbie@test.example', 'my-own-pass-1'));
  assert.equal((await setPassword(t, 'someone-else-1')).status, 404, 'the link is used up');
});

test('forgot password and Send password link: the old password works until they choose a new one', async () => {
  const api = await login('ship@test.example');
  const u = (await api('POST', '/api/users', { email: 'forgets@test.example', name: 'Forgetful', role: 'sales' })).body;
  await setPassword(linkToken(u.link), 'first-pass-1');
  // a stranger asks to reset it: nothing changes until the link is used
  await fetch(B + '/api/auth/forgot-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'forgets@test.example' }) });
  const uid = db.prepare('SELECT id FROM users WHERE email = ?').get('forgets@test.example').id;
  const t = db.prepare('SELECT token FROM login_links WHERE userId = ? AND pendingReset = 1').get(uid).token;
  const info = await (await fetch(B + '/api/auth/login-info?t=' + t)).json();
  assert.equal(info.reset, true);
  assert.ok(await canSignIn('forgets@test.example', 'first-pass-1'), 'opening the link changes nothing');
  assert.equal((await setPassword(t, 'second-pass-2')).status, 200);
  assert.ok(!(await canSignIn('forgets@test.example', 'first-pass-1'))); assert.ok(await canSignIn('forgets@test.example', 'second-pass-2'));
  // the admin's "Send password link" doesn't lock them out either
  const sent = await api('POST', `/api/users/${uid}/login-link`, {});
  assert.equal(sent.status, 200);
  assert.ok(await canSignIn('forgets@test.example', 'second-pass-2'), 'current password still works');
  assert.equal((await setPassword(linkToken(sent.body.link), 'third-pass-3')).status, 200);
  assert.ok(await canSignIn('forgets@test.example', 'third-pass-3'));
});

test('master admin adds a company: no admin password; the first admin gets a link to choose their own', async () => {
  const master = await login('master@test.example');
  const c = await master('POST', '/api/orgs', { name: 'Invite Customer Co', adminEmail: 'boss@invite-cust.example', adminName: 'Cust Boss' });
  assert.equal(c.status, 201, JSON.stringify(c.body)); assert.match(c.body.adminLink, /\/login-info\?t=/);
  assert.ok(!(await canSignIn('boss@invite-cust.example', '')), 'no usable password until they choose one');
  assert.equal((await setPassword(linkToken(c.body.adminLink), 'cust-boss-pass')).body.signedIn, true);
  assert.ok(await canSignIn('boss@invite-cust.example', 'cust-boss-pass'));
  const car = await master('POST', '/api/carriers', { name: 'Invite Carrier LLC', adminEmail: 'boss@invite-carrier.example' });
  assert.equal(car.status, 201, JSON.stringify(car.body)); assert.ok(car.body.adminLink);
  assert.equal((await setPassword(linkToken(car.body.adminLink), 'carrier-boss-1')).status, 200);
  const rcv = await master('POST', '/api/receivers', { name: 'Invite Receiver Yard', adminEmail: 'dock@invite-recv.example' });
  assert.equal(rcv.status, 201, JSON.stringify(rcv.body)); assert.ok(rcv.body.adminLink);
  const noLogin = await master('POST', '/api/receivers', { name: 'Receiver Without Login' });
  assert.equal(noLogin.status, 201); assert.equal(noLogin.body.adminLink, null);
});

test('access request for a carrier already on HaulProof (same MC #) joins that account instead of making a second one', async () => {
  const master = await login('master@test.example');
  const real = org('JOINME TRANSPORT LLC', 'carrier');
  db.prepare('UPDATE orgs SET mcNumber = ?, active = 1 WHERE id = ?').run('937175', real);
  const sub = await fetch(B + '/api/requests', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'company', orgType: 'carrier', contactName: 'Ed Dispatch', email: 'ed@joinme.example', company: 'JOINME TRANSPORT LLC', mcNumber: 'MC 937175' }) });
  assert.equal(sub.status, 200, 'request submitted');
  const list = (await master('GET', '/api/requests')).body;
  const req = (list.requests || list).find(x => x.email === 'ed@joinme.example');
  assert.equal(req.existingCompany, 'JOINME TRANSPORT LLC', 'the inbox says it will join the existing account');
  const g = await master('POST', '/api/requests/' + req.id + '/grant', {});
  assert.equal(g.status, 200, JSON.stringify(g.body));
  assert.equal(g.body.joined, true); assert.equal(g.body.orgId, real);
  assert.equal(db.prepare('SELECT orgId, role FROM users WHERE email = ?').get('ed@joinme.example').orgId, real);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM orgs WHERE name = 'JOINME TRANSPORT LLC'`).get().n, 1, 'no second company');
});

test('merge a duplicate company: its logins and drivers move to the real one, it is turned off; one with loads is refused', async () => {
  const master = await login('master@test.example');
  const keep = org('DUPE CARRIER LLC', 'carrier'), dupe = org('DUPE CARRIER LLC', 'carrier');
  createUser({ email: 'ed@dupe.example', name: 'Ed', role: 'admin', password: PW, orgId: dupe });
  createUser({ email: 'haulproofhelp+dupe@haulproofepod.com', name: 'HaulProof Help', role: 'admin', password: PW, orgId: dupe });
  db.prepare('INSERT INTO drivers (id, orgId, name, token, active, createdAt) VALUES (?,?,?,?,1,?)').run(id(), dupe, 'Dupe Driver', 'drv_' + id(), Date.now());
  const m = await master('POST', '/api/orgs/' + dupe + '/merge-into', { intoId: keep });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.deepEqual(m.body.movedLogins, ['ed@dupe.example']); assert.deepEqual(m.body.movedDrivers, ['Dupe Driver']);
  assert.equal(db.prepare('SELECT orgId FROM users WHERE email = ?').get('ed@dupe.example').orgId, keep);
  assert.equal(db.prepare('SELECT orgId FROM users WHERE email = ?').get('haulproofhelp+dupe@haulproofepod.com').orgId, dupe, 'support login stays behind');
  const d = db.prepare('SELECT active, mergedInto FROM orgs WHERE id = ?').get(dupe);
  assert.deepEqual([d.active, d.mergedInto], [0, keep]);
  assert.equal((await master('POST', '/api/orgs/' + dupe + '/merge-into', { intoId: keep })).status, 400, 'not twice');
  const busy = org('BUSY CARRIER', 'carrier');
  db.prepare("INSERT INTO loads (id, orgId, poNumber, carrierId, status, createdAt) VALUES (?,?,?,?, 'open', ?)").run(id(), broker, 'BUSY-1', busy, Date.now());
  const refused = await master('POST', '/api/orgs/' + busy + '/merge-into', { intoId: keep });
  assert.equal(refused.status, 400); assert.match(refused.body.error, /already has 1 load/);
  assert.equal((await (await login('brk@test.example'))('POST', '/api/orgs/' + dupe + '/merge-into', { intoId: keep })).status, 403, 'master admin only');
});

test('Text link: with Twilio set up, the server texts the driver their link from the HaulProof number; no phone or texting off is said plainly', async () => {
  const brk = await login('brk@test.example');
  assert.equal((await brk('GET', '/api/me')).body.textingOn, true, 'the portal knows texting is on');
  const drv = id(), bare = id();
  db.prepare('INSERT INTO drivers (id, orgId, name, phone, token, active, createdAt) VALUES (?,?,?,?,?,1,?)').run(drv, broker, 'Shaun Test', '970-596-3477', 'drv_' + id(), Date.now());
  db.prepare('INSERT INTO drivers (id, orgId, name, token, active, createdAt) VALUES (?,?,?,?,1,?)').run(bare, broker, 'No Phone', 'drv_' + id(), Date.now());
  const before = smsSent.length;
  const r = await brk('POST', '/api/drivers/' + drv + '/text-link', {});
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.sentTo, '+19705963477');
  const m = smsSent[before];
  assert.equal(m.to, '+19705963477'); assert.equal(m.from, '+18884017286'); assert.match(m.url, /\/Accounts\/ACtest\/Messages\.json$/);
  assert.equal(m.auth, 'Basic ' + Buffer.from('ACtest:tok-test').toString('base64'));
  assert.match(m.body, /Test Broker LLC: here's your HaulProof driver app, Shaun\./); assert.match(m.body, /\/go\/[A-Z0-9]{10}$/);
  assert.equal(db.prepare('SELECT status FROM sms_log WHERE driverId = ?').get(drv).status, 'queued', 'logged');
  const none = await brk('POST', '/api/drivers/' + bare + '/text-link', {});
  assert.equal(none.status, 400); assert.match(none.body.error, /no phone number/);
  assert.equal((await (await login('ship@test.example'))('POST', '/api/drivers/' + drv + '/text-link', {})).status, 404, 'another company can’t text our driver');
  assert.equal(smsSent.length, before + 1, 'nothing else was sent');
});

test('Text a message: dispatch texts a driver its own words (company first, opt-out last); empty, too long, no phone, another company and do-not-text are refused', async () => {
  const brk = await login('brk@test.example');
  const drv = id(), bare = id(), quiet = id();
  db.prepare('INSERT INTO drivers (id, orgId, name, phone, token, active, createdAt) VALUES (?,?,?,?,?,1,?)').run(drv, broker, 'Javi Test', '970-596-3480', 'drv_' + id(), Date.now());
  db.prepare('INSERT INTO drivers (id, orgId, name, token, active, createdAt) VALUES (?,?,?,?,1,?)').run(bare, broker, 'No Phone Msg', 'drv_' + id(), Date.now());
  db.prepare("INSERT INTO drivers (id, orgId, name, phone, token, active, noText, createdAt) VALUES (?,?,?,?,?,1,1,?)").run(quiet, broker, 'Quiet Test', '970-596-3481', 'drv_' + id(), Date.now());
  const before = smsSent.length;
  const r = await brk('POST', '/api/drivers/' + drv + '/text-message', { message: 'English or Spanish? / ¿Inglés o español?' });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.sentTo, '+19705963480');
  assert.equal(smsSent[before].body, 'Test Broker LLC: English or Spanish? / ¿Inglés o español?\nReply STOP to opt out.');
  assert.equal((await brk('POST', '/api/drivers/' + drv + '/text-message', { message: '  ' })).status, 400, 'nothing typed');
  assert.equal((await brk('POST', '/api/drivers/' + drv + '/text-message', { message: 'x'.repeat(601) })).status, 400, 'too long');
  assert.match((await brk('POST', '/api/drivers/' + bare + '/text-message', { message: 'hi' })).body.error, /no phone number/);
  assert.equal((await (await login('ship@test.example'))('POST', '/api/drivers/' + drv + '/text-message', { message: 'hi' })).status, 404, 'another company can’t text our driver');
  assert.equal((await brk('POST', '/api/drivers/' + quiet + '/text-message', { message: 'hi' })).status, 409, 'asked not to be texted');
  assert.equal(smsSent.length, before + 1, 'nothing else was sent');
  assert.equal(require('../drivers').driverMessageSms('ACME', 'Hola', 'es'), 'ACME: Hola\nResponda STOP para no recibir más mensajes.');
});

test('Driver language: the driver picks Spanish in the app, dispatch sees it, and the link text goes out in Spanish', async () => {
  const brk = await login('brk@test.example');
  const drv = id(), tok = 'drv_' + id();
  db.prepare('INSERT INTO drivers (id, orgId, name, phone, token, active, createdAt) VALUES (?,?,?,?,?,1,?)').run(drv, broker, 'Mateo Test', '970-596-3478', tok, Date.now());
  const app = asDriver(tok);
  assert.equal((await app('GET', '/api/drivers/link-info')).body.language, null, 'no language yet: the app follows the phone');
  assert.equal((await app('POST', '/api/drivers/my-language', { language: 'fr' })).status, 400, 'only English, Spanish, Russian');
  assert.equal((await app('POST', '/api/drivers/my-language', { language: 'es' })).status, 200);
  assert.equal((await app('GET', '/api/drivers/link-info')).body.language, 'es');
  const before = smsSent.length;
  assert.equal((await brk('POST', '/api/drivers/' + drv + '/text-link', {})).status, 200);
  const m = smsSent[before].body;
  assert.match(m, /^Test Broker LLC: aquí está su app de conductor HaulProof, Mateo\./); assert.match(m, /Responda OK/); assert.match(m, /STOP/); assert.match(m, /\/go\/[A-Z0-9]{10}$/);
  // dispatch switches him to Russian from Edit driver; the portal's list shows it
  assert.equal((await brk('PUT', '/api/drivers/' + drv, { language: 'ru' })).status, 200);
  assert.equal((await brk('GET', '/api/drivers')).body.drivers.find(x => x.id === drv).language, 'ru');
  assert.equal((await brk('PUT', '/api/drivers/' + drv, { name: 'Mateo Test' })).status, 200);
  assert.equal(db.prepare('SELECT language FROM drivers WHERE id = ?').get(drv).language, 'ru', 'a save without language leaves it');
  assert.equal((await brk('PUT', '/api/drivers/' + drv, { language: 'en' })).status, 200);
  assert.equal(db.prepare('SELECT language FROM drivers WHERE id = ?').get(drv).language, null, 'English is the default');
});

test('Load info (from the booking or the rate con) reaches the driver, never any money', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Info Driver' })).body.driver;
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  const info = { stops: [
      { type: 'pickup', name: 'Glen-Gery Adel Plant', addr: '204 Brickyard Dr', city: 'Adel', state: 'ia', zip: '50003', phone: '515-993-4549', date: '12/03/2026', time: '1:00 PM', apptNeeded: true, refs: 'PU # 4438569' },
      { type: 'delivery', name: 'Midwest Block', addr: '3115 Paris Road', city: 'Columbia', state: 'MO', phone: '573-445-9484', time: '8:00 AM - 3:30 PM', notes: 'Carrier pay $800' },
      { type: 'delivery' } ],
    equipment: 'Flat / SD tarp', weight: '48,000 lbs', notes: 'Tarps required', rate: 1020 };
  const l = (await api('POST', '/api/loads', { poNumber: 'INFO-1', loadInfo: info })).body.load;
  assert.equal(l.loadInfo.stops.length, 2, 'the empty stop is dropped');
  assert.equal(l.loadInfo.stops[0].state, 'IA'); assert.equal(l.loadInfo.stops[1].notes, null, 'a money note is never kept');
  assert.equal(l.loadInfo.rate, undefined); assert.ok(!/1020|800/.test(JSON.stringify(l.loadInfo)), 'no money anywhere');
  await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id });
  const mine = (await asDriver(tok)('GET', '/api/drivers/my-loads')).body.loads.find(x => x.loadId === l.id);
  assert.equal(mine.loadInfo.stops[0].phone, '515-993-4549'); assert.equal(mine.loadInfo.notes, 'Tarps required');
  // dispatch clears it; the rate con reader needs the AI key (none in tests) and a PDF or photo
  assert.equal((await api('PUT', `/api/loads/${l.id}/load-info`, { loadInfo: null })).body.loadInfo, null);
  const rc = await fetch(B + `/api/loads/${l.id}/read-ratecon`, { method: 'POST', body: Buffer.from('%PDF-1.4'), headers: { ...api.headers, 'Content-Type': 'application/pdf' } }).catch(() => null);
  if (rc) assert.ok([401, 402, 503].includes(rc.status), 'no AI key: refused, nothing saved (' + rc.status + ')');
  assert.equal(db.prepare('SELECT stopInfo FROM loads WHERE id = ?').get(l.id).stopInfo, null);
});

// ---- Paper BOL (tracking) loads: status taps + a photo of the BOL the receiver signed on paper ----
test('paper BOL load: the driver sees it as paper; each stop\'s photo is its signed POD; the load stays until every stop has one', async () => {
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.create(); doc.addPage([612, 792]); const pdf = Buffer.from(await doc.save());
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Paper Driver' })).body.driver;
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token, drv = asDriver(tok);
  const l = (await api('POST', '/api/loads', { poNumber: 'PAPER-1', podMode: 'paper', deliveryStops: 2 })).body.load;
  assert.deepEqual([l.podMode, l.paperStops], ['paper', 2]);
  await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id });
  const card = () => drv('GET', '/api/drivers/my-loads').then(r => r.body.loads.filter(x => x.loadId === l.id));
  let mine = await card();
  assert.equal(mine.length, 1); assert.deepEqual([mine[0].podMode, mine[0].paperStops, mine[0].noDoc], ['paper', 2, true]);
  const photo = (stop, cid, key = tok, loadId = l.id) => fetch(B + '/api/pods/ingest', { method: 'POST', body: pdf, headers: { 'X-Api-Key': key, 'Content-Type': 'application/pdf',
    'X-POD-PO': 'PAPER-1', 'X-POD-Paper': '1', 'X-POD-LoadId': loadId, 'X-POD-Stop': String(stop), 'X-POD-ClientId': cid, 'X-POD-Name': 'Signed BOL - PO PAPER-1' } });
  assert.ok((await photo(1, 'paper-s1')).status < 300);
  const p1 = db.prepare('SELECT status, paperSigned, stopNumber FROM pods WHERE loadId = ?').all(l.id);
  assert.deepEqual(p1.map(p => [p.status, p.paperSigned, p.stopNumber]), [['signed', 1, 1]], 'filed on the load as stop 1, signed on paper');
  // the same photo sent again under a new id (driver tapped Send twice after an error): filed once
  const again = await (await photo(1, 'paper-s1-again')).json();
  assert.equal(again.duplicate, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM pods WHERE loadId = ?').get(l.id).n, 1, 'no second copy');
  mine = await card();
  assert.equal(mine.length, 1, 'still on the list: stop 2 needs its photo'); assert.equal(mine[0].loadSigned, 1);
  // in/out times on: the driver checks in on arrival at stop 2 (no document there) and the card carries that time
  const orgRow = db.prepare('SELECT o.id, o.uiFlags FROM orgs o JOIN loads l ON l.orgId = o.id WHERE l.id = ?').get(l.id);
  db.prepare('UPDATE orgs SET uiFlags = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(orgRow.uiFlags || '{}'), stopTimes: true }), orgRow.id);
  const ci = await drv('POST', `/api/drivers/my-loads/${l.id}/stop-time`, { kind: 'delivery', stopNumber: 2, action: 'in' });
  assert.equal(ci.status, 200, JSON.stringify(ci.body));
  mine = await card();
  assert.ok((mine[0].deliveryTimes || []).some(t => t.stopNumber === 2 && t.inAt && !t.outAt), 'stop 2 check-in on the paper card');
  // each drop gets its own Delivered tap before any photo is sent (Rolling Coal 12/3); the later photo keeps that time
  const dv = await drv('POST', `/api/drivers/my-loads/${l.id}/stop-time`, { kind: 'delivery', stopNumber: 2, action: 'out' });
  assert.equal(dv.status, 200, JSON.stringify(dv.body));
  const outAt2 = (await card())[0].deliveryTimes.find(t => t.stopNumber === 2).outAt;
  assert.ok(outAt2, 'stop 2 Delivered time on the card');
  db.prepare('UPDATE orgs SET uiFlags = ? WHERE id = ?').run(orgRow.uiFlags, orgRow.id);
  const listed = () => api('GET', '/api/loads?q=PAPER-1').then(r => (r.body.results || r.body.loads || []).find(x => x.id === l.id));
  let row = await listed();
  assert.deepEqual([row.stopsDone, row.stopsTotal, row.complete], [1, 2, false], 'Loads list: 1 of 2 stops, not Completed');
  assert.ok((await photo(2, 'paper-s2')).status < 300);
  row = await listed();
  assert.deepEqual([row.stopsDone, row.stopsTotal, row.complete], [2, 2, true], 'both photos in: Completed');
  // every stop has its photo: done, but the load stays on the phone for a few hours so a page can be retaken (James 12/17)
  mine = await card();
  assert.equal(mine.length, 1); assert.equal(mine[0].loadSigned, 2); assert.ok(mine[0].fixUntil > Date.now() + 11 * 3600e3, 'fixable for 12 hours');
  assert.deepEqual(mine[0].sentPods.map(x => x.stop), [1, 2]);
  // retake stop 1 from the card: the new photo replaces the old one, which is set aside
  const old1 = mine[0].sentPods[0].podId;
  const again1 = await fetch(B + '/api/pods/ingest', { method: 'POST', body: Buffer.concat([pdf, Buffer.from('\n% better\n')]), headers: { 'X-Api-Key': tok, 'Content-Type': 'application/pdf',
    'X-POD-PO': 'PAPER-1', 'X-POD-Paper': '1', 'X-POD-LoadId': l.id, 'X-POD-Stop': '1', 'X-POD-Replaces': old1, 'X-POD-ClientId': 'paper-s1-fix', 'X-POD-Name': 'Signed BOL - PO PAPER-1' } });
  assert.ok(again1.status < 300);
  assert.equal(db.prepare('SELECT status FROM pods WHERE id = ?').get(old1).status, 'not_used');
  mine = await card();
  assert.equal(mine[0].loadSigned, 2, 'still 2 of 2, not 3');
  assert.equal(mine[0].sentPods.length, 2); assert.notEqual(mine[0].sentPods.find(x => x.stop === 1).podId, old1);
  assert.match(db.prepare("SELECT detail FROM load_events WHERE loadId = ? AND detail LIKE 'Driver retook%'").get(l.id).detail, /stop 1/);
  // a stranger's pod id can't be set aside this way
  db.prepare('UPDATE pods SET uploadedAt = ? WHERE loadId = ? AND paperSigned = 1 AND status IN (\'signed\',\'emailed\')').run(Date.now() - 13 * 3600e3, l.id);
  assert.equal((await card()).length, 0, '12 hours after the last photo it drops off');
  // the load page shows the photo as signed on paper; the history says so
  const hist = db.prepare('SELECT detail FROM load_events WHERE loadId = ?').all(l.id).map(e => e.detail).join('\n');
  assert.match(hist, /Photo of the paper BOL signed by the receiver \(Stop 2\)/);
  assert.match(hist, /Delivered at Stop 2 by /);
  assert.equal(db.prepare("SELECT outAt FROM stop_times WHERE loadId = ? AND kind = 'delivery' AND stopNumber = 2").get(l.id).outAt, outAt2, "the photo didn't overwrite the driver's Delivered time");
  // a blurry photo: dispatch asks for a new one → the stop is back on the driver's phone; the new photo files as signed
  const s2 = db.prepare('SELECT id FROM pods WHERE loadId = ? AND stopNumber = 2').get(l.id).id;
  assert.equal((await api('POST', `/api/pods/${s2}/retake-photo`, { reason: 'blurry' })).status, 200);
  assert.equal((await card()).length, 1, 'stop 2 needs its photo again');
  assert.match(db.prepare("SELECT message FROM driver_notices WHERE kind = 'reupload' ORDER BY createdAt DESC").get().message, /new photo of the signed BOL.*stop 2.*blurry/);
  const sharper = Buffer.concat([pdf, Buffer.from('\n% retake\n')]);
  assert.ok((await fetch(B + '/api/pods/ingest', { method: 'POST', body: sharper, headers: { 'X-Api-Key': tok, 'Content-Type': 'application/pdf',
    'X-POD-PO': 'PAPER-1', 'X-POD-Paper': '1', 'X-POD-LoadId': l.id, 'X-POD-Stop': '2', 'X-POD-ClientId': 'paper-s2-retake', 'X-POD-Name': 'Signed BOL - PO PAPER-1' } })).status < 300);
  assert.equal((await card()).length, 1, 'done again (kept a few hours to fix a page)'); assert.ok((await card())[0].fixUntil);
  // the Drivers page "Loads" button: one driver's loads, by their driver record
  const byDriver = (await api('GET', '/api/loads?driverId=' + d.id)).body.results;
  assert.deepEqual(byDriver.map(x => x.id), [l.id]);
  assert.deepEqual((await api('GET', '/api/loads?driverId=nobody')).body.results, []);
  // Reset load (a test run): progress cleared, the signed photos go to the recovery bin, the load is back on the driver's list
  db.prepare('UPDATE loads SET enRouteAt = ?, pickedUpAt = ?, completeNotifiedAt = ? WHERE id = ?').run(Date.now(), Date.now(), Date.now(), l.id);
  const rs = await api('POST', `/api/loads/${l.id}/reset`);
  assert.equal(rs.status, 200, JSON.stringify(rs.body)); assert.equal(rs.body.signedRemoved, 2);
  const after = db.prepare('SELECT enRouteAt, pickedUpAt, completeNotifiedAt FROM loads WHERE id = ?').get(l.id);
  assert.deepEqual(after, { enRouteAt: null, pickedUpAt: null, completeNotifiedAt: null });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM pods WHERE loadId = ?').get(l.id).n, 0);
  assert.equal((await card()).length, 1, 'back on the driver\'s list to run for real');
  assert.match(db.prepare("SELECT detail FROM load_events WHERE loadId = ? AND type = 'load_reset'").get(l.id).detail, /2 signed documents moved to the recovery bin/);
  // dispatch can switch a load's delivery type, and nonsense is ignored
  assert.equal((await api('PUT', '/api/loads/' + l.id, { podMode: 'epod' })).body.load.podMode, 'epod');
  assert.equal((await api('PUT', '/api/loads/' + l.id, { podMode: 'banana' })).body.load.podMode, null);
});

test('driver uploaded the signed BOL on his own load: dispatch files it on the load he was given, as its signed paper BOL with the upload\'s GPS', async () => {
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.create(); doc.addPage([612, 792]); const pdf = Buffer.from(await doc.save());
  createUser({ email: 'car-fs@test.example', name: 'Carrier Admin', role: 'admin', password: PW, orgId: carrier });
  const car = await login('car-fs@test.example');
  const d = (await car('POST', '/api/drivers', { name: 'Stray Driver' })).body.driver;
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  // the broker's load, given to the carrier, not set up yet
  const target = id();
  db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, carrierId, carrierName, status, createdBy, createdAt) VALUES (?,?,?,?,?,?,'assigned','brk@test.example',?)`)
    .run(target, broker, '9351', '9351-0', carrier, 'Test Carrier Inc', Date.now());
  // the driver starts his own load with the receiver's BL # and hands the signed BOL to dispatch
  const up = await fetch(B + '/api/pods/ingest', { method: 'POST', body: pdf, headers: { 'X-Api-Key': tok, 'Content-Type': 'application/pdf',
    'X-POD-PO': 'BL-541', 'X-POD-Status': 'prepared', 'X-POD-Build': 'dispatch', 'X-POD-GPS': '38.10000,-97.20000', 'X-POD-ClientId': 'stray-1', 'X-POD-Name': 'PO BL-541' } });
  const { podId, loadId: strayLoad } = await up.json();
  assert.equal(db.prepare('SELECT status FROM pods WHERE id = ?').get(podId).status, 'awaiting_build');
  // a company that isn't on either load can't move it
  assert.equal((await (await login('ship@test.example'))('POST', `/api/pods/${podId}/file-as-signed`, { loadId: target })).status, 404);
  // not onto a load another carrier hauls
  const elsewhere = id();
  db.prepare(`INSERT INTO loads (id, orgId, poNumber, status, createdAt) VALUES (?,?,?,'open',?)`).run(elsewhere, carrier, 'OWN-X', Date.now());
  db.prepare(`UPDATE loads SET carrierId = ? WHERE id = ?`).run(broker, elsewhere);
  db.prepare(`UPDATE loads SET orgId = ? WHERE id = ?`).run(broker, elsewhere);
  assert.equal((await car('POST', `/api/pods/${podId}/file-as-signed`, { loadId: elsewhere })).status, 404);
  const r = await car('POST', `/api/pods/${podId}/file-as-signed`, { loadId: target });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.removedLoad, 'BL-541', 'the driver\'s empty load is removed');
  const p = db.prepare('SELECT * FROM pods WHERE id = ?').get(podId);
  assert.deepEqual([p.loadId, p.orgId, p.poNumber, p.stopNumber, p.paperSigned, p.gps], [target, broker, '9351-0', 1, 1, '38.10000,-97.20000']);
  assert.ok(['signed', 'emailed'].includes(p.status));
  assert.equal(db.prepare('SELECT podMode FROM loads WHERE id = ?').get(target).podMode, 'paper');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM loads WHERE id = ?').get(strayLoad).n, 0);
  const hist = db.prepare('SELECT detail FROM load_events WHERE loadId = ?').all(target).map(e => e.detail).join('\n');
  assert.match(hist, /Photo of the paper BOL signed by the receiver — driver Stray Driver near 38\.10*, -97\.20* · filed by car-fs@test\.example from the driver’s upload on load BL-541/);
  // the broker sees it completed on its load
  const bl = (await (await login('brk@test.example'))('GET', '/api/loads/' + target)).body;
  assert.ok((bl.pods || []).some(x => x.id === podId && ['signed', 'emailed'].includes(x.status)));
  // once filed it can't be filed again
  assert.equal((await car('POST', `/api/pods/${podId}/file-as-signed`, { loadId: target })).status, 409);
});

test('a BOL photo filed as the signed BOL but taken at pickup moves to the same load\'s pickup photos; the stop waits again', async () => {
  const { PDFDocument } = require('pdf-lib');
  const JPG = Buffer.from('/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD9U6KKKAP/2Q==', 'base64');
  const doc = await PDFDocument.create(); const pg = doc.addPage([612, 792]); pg.drawImage(await doc.embedJpg(new Uint8Array(JPG)), { x: 0, y: 0, width: 612, height: 792 });
  const pdf = Buffer.from(await doc.save());
  createUser({ email: 'car-pp@test.example', name: 'Carrier Admin', role: 'admin', password: PW, orgId: carrier });
  const car = await login('car-pp@test.example');
  const d = (await car('POST', '/api/drivers', { name: 'Early Photo Driver' })).body.driver;
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  const target = id();
  db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, carrierId, carrierName, status, createdBy, createdAt) VALUES (?,?,?,?,?,?,'assigned','brk@test.example',?)`)
    .run(target, broker, '9352', '9352-0', carrier, 'Test Carrier Inc', Date.now());
  const up = await fetch(B + '/api/pods/ingest', { method: 'POST', body: pdf, headers: { 'X-Api-Key': tok, 'Content-Type': 'application/pdf',
    'X-POD-PO': 'BL-777', 'X-POD-Status': 'prepared', 'X-POD-Build': 'dispatch', 'X-POD-ClientId': 'early-1', 'X-POD-Name': 'PO BL-777' } });
  const { podId } = await up.json();
  assert.equal((await car('POST', `/api/pods/${podId}/file-as-signed`, { loadId: target })).status, 200);
  // the signed BOL checked the stop out; now it turns out the photo was taken at pickup
  db.prepare(`INSERT OR IGNORE INTO stop_times (id, loadId, kind, stopNumber, updatedAt) VALUES (?,?,?,?,?)`).run(id(), target, 'delivery', 1, Date.now());
  db.prepare(`UPDATE stop_times SET outAt = ?, outSource = 'delivery' WHERE loadId = ? AND kind = 'delivery' AND stopNumber = 1`).run(Date.now() - 864e5, target);
  // another load is still refused for a signed copy
  const other = id();
  db.prepare(`INSERT INTO loads (id, orgId, poNumber, carrierId, status, createdAt) VALUES (?,?,?,?,'assigned',?)`).run(other, broker, '9353-0', carrier, Date.now());
  assert.equal((await car('POST', `/api/pods/${podId}/file-as-pickup-photo`, { loadId: other })).status, 409);
  const r = await car('POST', `/api/pods/${podId}/file-as-pickup-photo`, { loadId: target });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.photos, 1); assert.equal(r.body.removedLoad, null, 'the load itself is never removed');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM pods WHERE id = ?').get(podId).n, 0, 'no signed BOL on the stop any more');
  assert.equal(JSON.parse(db.prepare('SELECT pickedUpPhotos FROM loads WHERE id = ?').get(target).pickedUpPhotos).length, 1);
  assert.equal(db.prepare(`SELECT outAt FROM stop_times WHERE loadId = ? AND kind = 'delivery' AND stopNumber = 1`).get(target).outAt, null, 'automatic check-out cleared');
  const hist = db.prepare('SELECT detail FROM load_events WHERE loadId = ?').all(target).map(e => e.detail).join('\n');
  assert.match(hist, /taken at pickup, before the receiver signed\) — the stop is waiting for the signed BOL again/);
});

test('connector: the stray signed BOL playbook is offered as a prompt and named in the instructions', async () => {
  const u = db.prepare('SELECT id FROM users WHERE email = ?').get('brk@test.example');
  const tok = 'test_' + crypto.randomBytes(12).toString('hex');
  db.prepare("INSERT INTO oauth_tokens (tokenHash, kind, clientId, userId, expiresAt, createdAt) VALUES (?, 'access', ?, ?, ?, ?)")
    .run(crypto.createHash('sha256').update(tok).digest('hex'), 'test-client-prompts', u.id, Date.now() + 3600e3, Date.now());
  const rpc = async (method, params) => (await (await fetch(B + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json());
  const init = (await rpc('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.ok(init.capabilities.prompts); assert.match(init.instructions, /fix_stray_signed_bol/); assert.match(init.instructions, /never add a carrier’s driver to the broker’s own roster/);
  assert.ok((await rpc('prompts/list')).result.prompts.some(p => p.name === 'fix_stray_signed_bol'));
  const got = (await rpc('prompts/get', { name: 'fix_stray_signed_bol', arguments: { carrier: '3 BS', load: '125351' } })).result;
  assert.match(got.messages[0].content.text, /for carrier 3 BS \(our load 125351\)[\s\S]*file_signed_bol/);
  assert.ok((await rpc('prompts/get', { name: 'nope' })).error);
});

test('paper BOL photo: another company\'s driver can\'t file onto someone else\'s load by its id', async () => {
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.create(); doc.addPage([612, 792]); const pdf = Buffer.from(await doc.save());
  const api = await login('ship@test.example');
  const l = (await api('POST', '/api/loads', { poNumber: 'PAPER-OWN', podMode: 'paper' })).body.load;
  const other = await login('brk@test.example');
  const od = strangerDriver('Outside Driver');
  const otok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(od.id).token;
  await fetch(B + '/api/pods/ingest', { method: 'POST', body: pdf, headers: { 'X-Api-Key': otok, 'Content-Type': 'application/pdf',
    'X-POD-PO': 'SOMETHING-ELSE', 'X-POD-Paper': '1', 'X-POD-LoadId': l.id, 'X-POD-ClientId': 'outside-1' } });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM pods WHERE loadId = ?').get(l.id).n, 0, 'nothing landed on the other company\'s load');
});

test('short driver link: /go/<code> opens the driver app with that driver\'s key; a switched-off driver\'s link stops', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Short Link Sue', phone: '816-555-0177' })).body.driver;
  const code = d.link.split('/go/')[1];
  assert.equal(code.length, 10);
  const r = await fetch(B + '/go/' + code, { redirect: 'manual' });
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/driver?k=' + encodeURIComponent(tok));
  assert.equal((await fetch(B + '/go/' + code.toLowerCase(), { redirect: 'manual' })).status, 302, 'typed in lower case still works');
  assert.equal((await api('GET', '/api/drivers')).body.drivers.find(x => x.id === d.id).link, d.link, 'the same link every time');
  await api('POST', `/api/drivers/${d.id}/active`, { active: false });
  assert.equal((await fetch(B + '/go/' + code, { redirect: 'manual' })).status, 404);
  assert.equal((await fetch(B + '/go/NOTAREALONE', { redirect: 'manual' })).status, 404);
  const html = await (await fetch(B + '/driver')).text();
  assert.match(html, /property="og:title" content="HaulProof Driver"/, 'a tidy preview when the link is texted');
  assert.match(html, /og:image" content="[^"]+\/icons\/share-card\.png"/);
  const card = await fetch(B + '/icons/share-card.png');
  assert.equal(card.status, 200); assert.equal(card.headers.get('content-type'), 'image/png');
});

test('field names shown to other companies: "BOL # (PO #)", but a swap (PO # called "Load #") shows without the contradicting brackets', () => {
  const LF = require('../loadfields');
  const org = 'lbl-test-' + Date.now();
  LF.setLabel(org, 'poNumber', 'BOL #', 'test');
  assert.deepEqual(LF.shared(org), { poNumber: 'BOL # (PO #)' });
  LF.setLabel(org, 'poNumber', 'Load #', 'test'); LF.setLabel(org, 'loadNumber', 'PO #', 'test');
  assert.deepEqual(LF.shared(org), { poNumber: 'Load #', loadNumber: 'PO #' });
});

test('delivery date: set on create or edit ("12/2", "2026-12-02"), cleared with "", shown with the loads, and logged', async () => {
  const api = await login('ship@test.example');
  const a = (await api('POST', '/api/loads', { poNumber: 'DD-1', origin: 'Osceola, AR', destination: 'Terrell, TX', deliveryDate: '2026-12-02', pickup: '12/01' })).body.load;
  assert.equal(db.prepare('SELECT deliveryDate FROM loads WHERE id = ?').get(a.id).deliveryDate, '2026-12-02');
  const row = (await api('GET', '/api/loads?q=DD-1')).body.results.find(l => l.id === a.id);
  assert.equal(row.deliveryDate, '2026-12-02'); assert.equal(row.origin, 'Osceola, AR'); assert.ok(row.pickupAt, 'the list has the pickup time');
  await api('PUT', '/api/loads/' + a.id, { deliveryDate: '12/3/2026' });
  assert.equal(db.prepare('SELECT deliveryDate FROM loads WHERE id = ?').get(a.id).deliveryDate, '2026-12-03');
  assert.ok(db.prepare("SELECT 1 FROM load_events WHERE loadId = ? AND detail LIKE '%Delivery date: 12/03%'").get(a.id), 'the change is in the history');
  await api('PUT', '/api/loads/' + a.id, { deliveryDate: 'whenever' });
  assert.equal(db.prepare('SELECT deliveryDate FROM loads WHERE id = ?').get(a.id).deliveryDate, '2026-12-03', 'a date it can’t read changes nothing');
  await api('PUT', '/api/loads/' + a.id, { deliveryDate: '' });
  assert.equal(db.prepare('SELECT deliveryDate FROM loads WHERE id = ?').get(a.id).deliveryDate, null);
});

test('a company whose second number is "PO #": it IS the pickup PO (either one sets both), never a copy of the load #', async () => {
  const api = await login('ship@test.example');
  const org = db.prepare("SELECT orgId FROM users WHERE email = 'ship@test.example'").get().orgId;
  const LF = require('../loadfields');
  LF.setLabel(org, 'poNumber', 'Load #', 'test'); LF.setLabel(org, 'loadNumber', 'PO #', 'test');
  try {
    const a = (await api('POST', '/api/loads', { poNumber: 'SW-1', pickupPo: '403366', deliveryPo: 'D-9' })).body.load;
    let r = db.prepare('SELECT loadNumber, pickupPo, deliveryPo FROM loads WHERE id = ?').get(a.id);
    assert.deepEqual([r.loadNumber, r.pickupPo, r.deliveryPo], ['403366', '403366', 'D-9'], 'pickup PO fills PO #');
    await api('PUT', '/api/loads/' + a.id, { loadNumber: '777', pickupPo: '403366' });   // edited "PO #" only (auto-save re-sends the other)
    r = db.prepare('SELECT loadNumber, pickupPo FROM loads WHERE id = ?').get(a.id);
    assert.deepEqual([r.loadNumber, r.pickupPo], ['777', '777']);
    await api('PUT', '/api/loads/' + a.id, { loadNumber: '777', pickupPo: '888' });      // edited "Pickup PO" only
    r = db.prepare('SELECT loadNumber, pickupPo FROM loads WHERE id = ?').get(a.id);
    assert.deepEqual([r.loadNumber, r.pickupPo], ['888', '888']);
    // the old sync's "load # 125463 on PO 125463-0" is not a pickup PO
    const b = (await api('POST', '/api/loads', { poNumber: '125463-0', loadNumber: '125463' })).body.load;
    assert.equal(db.prepare('SELECT pickupPo FROM loads WHERE id = ?').get(b.id).pickupPo, null);
  } finally { LF.setLabel(org, 'poNumber', '', 'test'); LF.setLabel(org, 'loadNumber', '', 'test'); }
});

test('a driver taps their link: dispatch sees when (driver list + the load\'s history), before any PIN; link previews and repeat taps don\'t add lines', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Tap Test Tom', phone: '816-555-0191' })).body.driver;
  assert.equal(d.linkOpenedAt, null, 'not opened yet');
  const l = (await api('POST', '/api/loads', { poNumber: 'TAP-1' })).body.load;
  await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id });
  const code = d.link.split('/go/')[1];
  // an iMessage link preview isn't a tap
  await fetch(B + '/go/' + code, { headers: { 'User-Agent': 'facebookexternalhit/1.1 Facebot Twitterbot/1.0' } });
  assert.equal(db.prepare('SELECT linkOpenedAt FROM drivers WHERE id = ?').get(d.id).linkOpenedAt, null);
  // the driver taps it: /go/ sends the phone on to /driver?k=…, which records it
  const go = await fetch(B + '/go/' + code, { redirect: 'manual' });
  await fetch(B + go.headers.get('location'));
  const row = db.prepare('SELECT linkOpenedAt, linkLastOpenedAt FROM drivers WHERE id = ?').get(d.id);
  assert.ok(row.linkOpenedAt && row.linkLastOpenedAt, 'first and latest tap saved');
  const mine = (await api('GET', '/api/drivers')).body.drivers.find(x => x.id === d.id);
  assert.equal(mine.linkOpenedAt, row.linkOpenedAt); assert.equal(mine.hasPin, false);
  await fetch(B + go.headers.get('location'));
  const lines = db.prepare("SELECT detail FROM load_events WHERE loadId = ? AND type = 'driver_opened'").all(l.id);
  assert.deepEqual(lines.map(e => e.detail), ['Tap Test Tom opened their HaulProof link (no PIN yet)'], 'one line, not one per tap');
  // the load screen gets it too, with the driver's link and where Text link posts
  const di = (await api('GET', `/api/loads/${l.id}`)).body.driverInfo;
  assert.equal(di.id, d.id); assert.equal(di.linkLastOpenedAt, db.prepare('SELECT linkLastOpenedAt FROM drivers WHERE id = ?').get(d.id).linkLastOpenedAt); assert.equal(di.hasPin, false);
  assert.equal(di.textUrl, '/api/drivers/' + d.id + '/text-link'); assert.ok(di.link && di.link.includes('/go/'));
  // no driver on the load → nothing
  const l2 = (await api('POST', '/api/loads', { poNumber: 'TAP-2' })).body.load;
  assert.equal((await api('GET', `/api/loads/${l2.id}`)).body.driverInfo, null);
});

test('texted driver link preview: iMessage gets the HaulProof card saying whose paper BOL upload it is, and never the driver\'s key', async () => {
  const carrier = org('Preview Carrier LLC', 'carrier');
  createUser({ email: 'car-prev@test.example', name: 'Carrier Prev', role: 'admin', password: PW, orgId: carrier });
  const car = await login('car-prev@test.example');
  const d = (await car('POST', '/api/drivers', { name: 'Preview Pete' })).body.driver;
  const code = d.link.split('/go/')[1], tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  const imsg = { 'User-Agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 facebookexternalhit/1.1 Facebot Twitterbot/1.0' };
  let r = await fetch(B + '/go/' + code, { redirect: 'manual', headers: imsg });
  let html = await r.text();
  assert.equal(r.status, 200); assert.ok(!html.includes(tok), 'the preview never carries the driver\'s key');
  assert.match(html, /share-card\.png/); assert.match(html, /og:title" content="HaulProof Driver"/);
  db.prepare(`INSERT INTO loads (id, orgId, poNumber, carrierId, podMode, status, createdAt) VALUES (?,?,?,?,?,'assigned',?)`).run(id(), broker, 'PREV-1', carrier, 'paper', Date.now() + 5000);
  html = await (await fetch(B + '/go/' + code, { headers: imsg })).text();
  assert.match(html, /og:title" content="Test Broker · HaulProof Driver"/);
  assert.match(html, /Test Broker’s paper BOL upload: once the paperwork is signed, send a photo of the BOL here and it goes to your company and Test Broker\./);
  // a person tapping the link still goes straight into the app
  assert.equal((await fetch(B + '/go/' + code, { redirect: 'manual' })).status, 302);
});

test('how drivers deliver: new loads start with the company setting, a customer\'s own setting wins, and a hand-picked one stays put', async () => {
  const api = await login('brk@test.example');   // a broker, like Callahan: its loads carry a customer
  const cust = (await api('POST', '/api/customers', { name: 'Delivery Default Steel' })).body.customer;
  const other = (await api('POST', '/api/customers', { name: 'Plain Customer Co' })).body.customer;
  assert.equal((await api('PUT', '/api/delivery-defaults', { company: 'paper' })).body.company, 'paper');
  const set = await api('PUT', '/api/delivery-defaults', { customerId: cust.id, podMode: 'epod' });
  assert.equal(set.body.customers.find(c => c.id === cust.id).podMode, 'epod');
  // a new load starts as the company's Paper BOL; picking the ePOD customer switches it; picking another customer goes back
  const l = (await api('POST', '/api/loads', { poNumber: 'DEF-1' })).body.load;
  assert.deepEqual([l.podMode, l.paperStops], ['paper', 1]);
  assert.equal((await api('PUT', '/api/loads/' + l.id, { customerId: cust.id })).body.load.podMode, 'epod');
  assert.equal((await api('PUT', '/api/loads/' + l.id, { customerId: other.id })).body.load.podMode, 'paper');
  // chosen by hand: a customer change no longer moves it
  await api('PUT', '/api/loads/' + l.id, { podMode: 'epod' });
  assert.equal((await api('PUT', '/api/loads/' + l.id, { customerId: '' })).body.load.podMode, 'epod');
  // chosen when the load is made: kept
  assert.equal((await api('POST', '/api/loads', { poNumber: 'DEF-2', podMode: 'epod' })).body.load.podMode, 'epod');
  // back to not set
  await api('PUT', '/api/delivery-defaults', { company: '' });
  assert.equal((await api('POST', '/api/loads', { poNumber: 'DEF-3' })).body.load.podMode, null);
  // another company's customer can't be changed from here
  const ship = await login('ship@test.example');
  assert.equal((await ship('PUT', '/api/delivery-defaults', { customerId: cust.id, podMode: 'paper' })).status, 404);
});

test('new load form: Delivery picked with the upload is set on the load, ahead of the account setting', async () => {
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.create(); doc.addPage([612, 792]); const pdf = Buffer.from(await doc.save());
  const lr = await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'ship@test.example', password: PW }) });
  const cookie = (lr.headers.get('set-cookie') || '').split(';')[0];
  const up = (po, extra) => fetch(B + '/api/pods/upload', { method: 'POST', body: pdf, headers: Object.assign({ cookie, 'Content-Type': 'application/pdf', 'X-Enc': 'uri', 'X-PO': po, 'X-DocType': 'BOL', 'X-Filename': 'bol.pdf' }, extra) });
  assert.equal((await up('FORM-PAPER', { 'X-PodMode': 'paper', 'X-DeliveryStops': '3' })).status, 200);
  assert.deepEqual(Object.values(db.prepare('SELECT podMode, paperStops, podModeAuto FROM loads WHERE poNumber = ?').get('FORM-PAPER')), ['paper', 3, 0]);
  assert.equal((await up('FORM-EPOD', { 'X-PodMode': 'epod' })).status, 200);
  assert.equal(db.prepare('SELECT podMode FROM loads WHERE poNumber = ?').get('FORM-EPOD').podMode, 'epod');
  assert.equal((await up('FORM-NONE', {})).status, 200);
  assert.equal(db.prepare('SELECT podMode FROM loads WHERE poNumber = ?').get('FORM-NONE').podMode, null, 'nothing picked: the account setting (none here)');
});

test('require ePOD: with Paper BOL turned off every load is ePOD, whatever asks for paper; turning it back on restores the choice', async () => {
  const api = await login('brk@test.example');
  const off = await api('PUT', '/api/delivery-defaults', { allowPaper: false });
  assert.equal(off.body.allowPaper, false); assert.equal(off.body.fields.allowPaperBol, false);
  assert.equal((await api('POST', '/api/loads', { poNumber: 'REQ-1' })).body.load.podMode, 'epod', 'a new load is ePOD');
  const asked = (await api('POST', '/api/loads', { poNumber: 'REQ-2', podMode: 'paper' })).body.load;
  assert.equal(asked.podMode, 'epod', 'asking for paper (FMS, connector) still gives ePOD');
  assert.equal((await api('PUT', '/api/loads/' + asked.id, { podMode: 'paper' })).body.load.podMode, 'epod');
  assert.equal((await api('PUT', '/api/delivery-defaults', { company: 'paper' })).status, 400);
  // back on: the choice is there again
  assert.equal((await api('PUT', '/api/delivery-defaults', { allowPaper: true })).body.allowPaper, true);
  assert.equal((await api('PUT', '/api/loads/' + asked.id, { podMode: 'paper' })).body.load.podMode, 'paper');
  await api('PUT', '/api/delivery-defaults', { company: '' });
});

test('FMCSA authority from SAFER: "AUTHORIZED FOR" with a new 8-digit MC reads as active carrier authority', () => {
  const { parseSaferAuthority } = require('../carriers');
  const page = (auth, mc) => `<TR><TH><A class="querylabel">Operating Authority Status:</A></TH> <TD colspan="4" class="queryfield">${auth} <br><br> <b>For Licensing and Insurance details </b> <a href="http://motus.dot.gov/customer/1/account">click here.</a></TD></TR>
    <TR><TH><A class="querylabel">MC/MX/FF Number(s):</A></TH> <TD colspan="4" class="queryfield"> ${mc}<br> &nbsp;</TD></TR>`;
  const a = parseSaferAuthority(page('AUTHORIZED FOR: <br> Motor Carrier of Property (Except Household Goods)', '<A href="x"> MC-67543984</A>'));
  assert.deepEqual([a.state.carrier, a.state.broker, a.mc], ['active', 'none', '67543984']);
  const b = parseSaferAuthority(page('AUTHORIZED FOR: <br> Broker of Property (Except Household Goods)', '<A href="x"> MC-123456</A>'));
  assert.deepEqual([b.state.carrier, b.state.broker], ['none', 'active']);
  const both = parseSaferAuthority(page('AUTHORIZED FOR: <br> Motor Carrier of Property, Broker of Property', 'MC-1'));
  assert.deepEqual([both.state.carrier, both.state.broker], ['active', 'active']);
  const not = parseSaferAuthority(page('NOT AUTHORIZED', 'None'));
  assert.deepEqual([not.state.carrier, not.state.broker, not.mc], ['none', 'none', null]);
  assert.equal(parseSaferAuthority('<html>nothing here</html>'), null, 'a page without the line is "couldn\'t read", not "none"');
});

test('connector: a broker creates a load with an approved carrier and that carrier\'s driver in one step', async () => {
  const c2 = org('Roster Carrier LLC', 'carrier');
  db.prepare('UPDATE orgs SET mcNumber = ? WHERE id = ?').run('7654321', c2);
  const drvId = id();
  db.prepare("INSERT INTO drivers (id, orgId, name, phone, token, active, mustChangePin, createdAt) VALUES (?,?,?,?,?,1,1,?)").run(drvId, c2, 'Roster Bob', '5550109', 'tok_' + crypto.randomBytes(8).toString('hex'), Date.now());
  const call = mcpToken('brk@test.example');
  // not on the broker's approved list yet
  const no = await call('create_load', { po_number: 'CAR-0', carrier: 'Roster Carrier' });
  assert.equal(no.err, true, 'only approved carriers');
  db.prepare('INSERT INTO broker_carriers (brokerId, carrierId, createdAt) VALUES (?,?,?)').run(broker, c2, Date.now());
  const list = await call('list_carriers', { search: '7654321' });
  assert.deepEqual(list.out.carriers.map(c => c.name), ['Roster Carrier LLC']);
  assert.match(list.out.carriers[0].drivers[0], /Roster Bob/);
  const r = await call('create_load', { po_number: 'CAR-1', carrier: 'MC 7654321', driver: 'Roster Bob', delivery: 'paper' });
  assert.equal(r.err, false, JSON.stringify(r.out));
  assert.equal(r.out.warning, undefined, JSON.stringify(r.out));
  const row = db.prepare('SELECT carrierId, assignedDriverId AS driverId FROM loads WHERE poNumber = ? AND orgId = ?').get('CAR-1', broker);
  assert.deepEqual([row.carrierId, row.driverId], [c2, drvId]);
  // and on an existing load: assign_carrier, then assign_driver by phone
  await call('create_load', { po_number: 'CAR-2' });
  const ac = await call('assign_carrier', { load: 'CAR-2', carrier: 'Roster Carrier LLC' });
  assert.deepEqual(ac.out.carrier_drivers, ['Roster Bob']);
  const ad = await call('assign_driver', { load: 'CAR-2', driver: '555-0109' });
  assert.equal(ad.err, false, JSON.stringify(ad.out));
  assert.equal(db.prepare('SELECT assignedDriverId FROM loads WHERE poNumber = ?').get('CAR-2').assignedDriverId, drvId);
  // relay: a second carrier driver delivers
  const drv2 = id();
  db.prepare("INSERT INTO drivers (id, orgId, name, phone, token, active, mustChangePin, createdAt) VALUES (?,?,?,?,?,1,1,?)").run(drv2, c2, 'Roster Sue', '5550110', 'tok_' + crypto.randomBytes(8).toString('hex'), Date.now());
  const sd = await call('set_delivery_driver', { load: 'CAR-2', driver: 'Roster Sue', truck: '77' });
  assert.equal(sd.err, false, JSON.stringify(sd.out));
  assert.equal(sd.out.delivery_driver, 'Roster Sue'); assert.equal(sd.out.driver_now, 'Roster Bob');
  const rm = await call('set_delivery_driver', { load: 'CAR-2', driver: '' });
  assert.equal(rm.err, false, JSON.stringify(rm.out)); assert.equal(rm.out.delivery_driver, null);
});

test('connector: change a driver — rename, new phone, reset PIN; the link stays the same', async () => {
  const call = mcpToken('ship@test.example');
  const add = await call('add_drivers', { drivers: [{ name: 'Bruce', phone: '5550142' }] });
  const link = add.out.drivers[0].link;
  const dId = db.prepare('SELECT id FROM drivers WHERE orgId = ? AND name = ?').get(shipper, 'Bruce').id;
  db.prepare("UPDATE drivers SET pinHash = 'x', mustChangePin = 0 WHERE id = ?").run(dId);
  const r = await call('update_driver', { driver: '555-0142', name: 'Bruce Foster', reset_pin: true });
  assert.equal(r.err, false, JSON.stringify(r.out));
  assert.deepEqual([r.out.now.name, r.out.now.has_pin, r.out.now.link], ['Bruce Foster', false, link]);
  const row = db.prepare('SELECT name, phone, mustChangePin FROM drivers WHERE id = ?').get(dId);
  assert.deepEqual([row.name, row.phone, row.mustChangePin], ['Bruce Foster', '5550142', 1]);
  assert.equal((await call('update_driver', { driver: 'Bruce Foster' })).err, true, 'nothing to change');
  // another company's driver can't be changed
  assert.equal((await mcpToken('brk@test.example')('update_driver', { driver: dId, name: 'X' })).err, true);
});

test('owner-operator: a login that also drives gets a driver record, sees "My driver app", and the driver sees Office', async () => {
  const api = await login('ship@test.example');
  const r = await api('POST', '/api/users', { email: 'Owner.Op@test.example', name: 'Owen Operator', role: 'admin', alsoDrives: true, phone: '5550177' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.ok(r.body.driver && /\/go\//.test(r.body.driver.link), 'a driver link came back');
  const d = db.prepare('SELECT * FROM drivers WHERE id = ?').get(r.body.driver.id);
  assert.deepEqual([d.orgId, d.name, d.phone, d.email], [shipper, 'Owen Operator', '5550177', 'owner.op@test.example']);
  const team = (await api('GET', '/api/users')).body.users;
  assert.equal(team.find(u => u.email === 'owner.op@test.example').alsoDrives, true);
  assert.equal(team.find(u => u.email === 'ship@test.example').alsoDrives, false);
  // the driver's link says they also have an office login; a plain driver's doesn't
  assert.equal((await asDriver(d.token)('GET', '/api/drivers/link-info')).body.office, true);
  // signed in as the owner-operator: their own driver record (and only theirs)
  db.prepare('UPDATE users SET passHash = (SELECT passHash FROM users WHERE email = ?), mustChangePassword = 0 WHERE email = ?').run('ship@test.example', 'owner.op@test.example');
  const me = (await (await login('owner.op@test.example'))('GET', '/api/drivers/me')).body;
  assert.equal(me.driver.id, d.id);
  assert.equal((await api('GET', '/api/drivers/me')).body.driver, null, 'a login that does not drive has no driver');
  // an existing driver with the same email is linked, not duplicated
  const r2 = await api('POST', '/api/drivers', { name: 'Pat Two', email: 'pat2@test.example' });
  const before = db.prepare('SELECT COUNT(*) n FROM drivers WHERE orgId = ?').get(shipper).n;
  const r3 = await api('POST', '/api/users', { email: 'pat2@test.example', name: 'Pat Two', alsoDrives: true });
  assert.equal(r3.status, 201); assert.equal(db.prepare('SELECT COUNT(*) n FROM drivers WHERE orgId = ?').get(shipper).n, before);
  assert.equal(r3.body.driver.id, r2.body.driver.id);
});

test('connector: new team logins are emailed their set-up link; send_password_link resends one', async () => {
  const call = mcpToken('brk@test.example');
  const r = await call('add_team_logins', { logins: [{ email: 'New.Disp@test.example', name: 'New Disp' }] });
  assert.equal(r.err, false, JSON.stringify(r.out));
  assert.equal(r.out.logins[0].emailed, true);
  assert.equal(r.out.logins[0].setup_link, undefined, 'an emailed link is not handed back');
  assert.ok(db.prepare("SELECT 1 FROM login_links l JOIN users u ON u.id = l.userId WHERE u.email = 'new.disp@test.example'").get());
  const quiet = await call('add_team_logins', { logins: [{ email: 'quiet@test.example' }], send_invite: false });
  assert.match(quiet.out.logins[0].setup_link, /\/login-info\?t=/);
  assert.equal(quiet.out.logins[0].emailed, undefined);
  const re = await call('send_password_link', { login: 'New Disp' });
  assert.equal(re.err, false, JSON.stringify(re.out));
  assert.equal(re.out.emailed_to, 'new.disp@test.example'); assert.equal(re.out.setup_link, undefined);
  // only this account's logins
  assert.equal((await mcpToken('ship@test.example')('send_password_link', { login: 'new.disp@test.example' })).err, true);
});

test('ask the carrier who’s driving: the carrier answers on the form, the driver goes on the load and is texted the link, and the carrier gets its first login', async () => {
  createUser({ email: 'askdisp@test.example', name: 'Ask Dispatcher', role: 'dispatcher', password: PW, orgId: broker });
  const car = org('Ask Carrier LLC', 'carrier');
  const lid = id();
  db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, carrierId, carrierName, status, origin, consignee, createdAt) VALUES (?,?,?,?,?,?,'assigned',?,?,?)`)
    .run(lid, broker, '125302', '125302-0', car, 'Ask Carrier LLC', 'Joplin, MO', 'Dana Inc, Tulsa, OK', Date.now());
  const call = mcpToken('askdisp@test.example');
  const r = await call('ask_carrier_for_driver', { load: '125302', email: 'Dispatch@AskCarrier.example' });
  assert.equal(r.err, false, JSON.stringify(r.out));
  assert.equal(r.out.sent_to, 'dispatch@askcarrier.example'); assert.equal(r.out.carrier_admin_login_created, true);
  const admin = db.prepare('SELECT orgId, role FROM users WHERE email = ?').get('dispatch@askcarrier.example');
  assert.deepEqual([admin.orgId, admin.role], [car, 'admin'], 'carrier’s first login, its admin');
  const again = await call('ask_carrier_for_driver', { load: '125302', email: 'dispatch@askcarrier.example' });
  assert.equal(again.out.form_link, r.out.form_link, 'asked once a day, not twice');
  // the carrier's form (no sign-in)
  const t = new URL(r.out.form_link).searchParams.get('t');
  const page = await (await fetch(B + '/api/driver-request/' + t)).json();
  assert.deepEqual([page.broker, page.loadNumber, page.origin, page.destination, page.driver], ['Test Broker', '125302', 'Joplin, MO', 'Dana Inc, Tulsa, OK', null]);
  assert.equal((await fetch(B + '/driver-request?t=' + t)).status, 200);
  const post = (body) => fetch(B + '/api/driver-request/' + t, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, body: await x.json() }));
  assert.equal((await post({ name: 'Ned Driver', phone: '555-01' })).status, 400, 'needs a 10-digit cell');
  // the carrier didn't check "the driver agreed to texts": the driver goes on the load but isn't texted
  const noConsent = await post({ name: 'Ned Driver', phone: '(417) 260-5588' });
  assert.equal(noConsent.status, 200, JSON.stringify(noConsent.body));
  assert.deepEqual([noConsent.body.texted, noConsent.body.consent], [false, false], 'no text without consent');
  const before = smsSent.length;
  const ok = await post({ name: 'Ned Driver', phone: '(417) 260-5588', consent: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.texted, true);
  assert.equal(smsSent.length, before + 1, 'texted only once, after consent');
  assert.match(db.prepare('SELECT consentText, source FROM sms_consent WHERE phone = ?').get('4172605588').source, /^carrier-form:dispatch@askcarrier\.example$/);
  const d = db.prepare('SELECT * FROM drivers WHERE orgId = ? AND name = ?').get(car, 'Ned Driver');
  assert.equal(d.phone, '4172605588');
  const l = db.prepare('SELECT driverName, assignedDriverId FROM loads WHERE id = ?').get(lid);
  assert.deepEqual([l.driverName, l.assignedDriverId], ['Ned Driver', d.id]);
  assert.equal(smsSent[before].to, '+14172605588'); assert.match(smsSent[before].body, /Test Broker: here's your HaulProof driver app for load 125302 \(PO 125302-0\), Ned\./);
  // answering again with the same cell keeps the same driver (no duplicate)
  await post({ name: 'Ned D.', phone: '4172605588' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM drivers WHERE orgId = ?').get(car).n, 1);
  // only the broker's own loads; a bad link says so
  assert.equal((await mcpToken('ship@test.example')('ask_carrier_for_driver', { load: '125302', email: 'x@y.example' })).err, true);
  assert.equal((await fetch(B + '/api/driver-request/nope')).status, 404);
  const hist = db.prepare('SELECT detail FROM load_events WHERE loadId = ? ORDER BY createdAt').all(lid).map(e => e.detail).join('\n');
  assert.match(hist, /Asked Ask Carrier LLC \(dispatch@askcarrier\.example\) for the driver's name and cell #; set up dispatch@askcarrier\.example/);
  assert.match(hist, /Driver Ned Driver \(417-260-5588\) given by Ask Carrier LLC; HaulProof link texted/);
});


test('pickup and delivery: city/state and each end’s own PO # are saved on the load (portal and connector) and logged', async () => {
  const brk = await login('brk@test.example');
  const l = (await brk('POST', '/api/loads', { poNumber: 'STOPS-1', origin: 'Osceola, AR', destination: 'Catoosa, OK', pickupPo: 'BRS-7781' })).body.load;
  assert.deepEqual([l.origin, l.destination, l.pickupPo, l.deliveryPo], ['Osceola, AR', 'Catoosa, OK', 'BRS-7781', null]);
  const u = (await brk('PUT', '/api/loads/' + l.id, { destination: 'Tulsa, OK', deliveryPo: 'KM-55', pickupPo: '' })).body.load;
  assert.deepEqual([u.destination, u.deliveryPo, u.pickupPo], ['Tulsa, OK', 'KM-55', null]);
  assert.match(db.prepare("SELECT detail FROM load_events WHERE loadId = ? AND detail LIKE 'Delivery city%'").get(l.id).detail, /Delivery city: Tulsa, OK; Pickup PO #: \(blank\); Delivery PO #: KM-55/);
  const call = mcpToken('brk@test.example');
  const c = await call('create_load', { po_number: 'STOPS-2', pickup_city: 'Riverside, MO', delivery_city: 'Tulsa, OK', delivery_po: 'COG-9' });
  assert.equal(c.err, false, JSON.stringify(c.out));
  assert.deepEqual([c.out.pickup_city, c.out.delivery_city, c.out.delivery_po, c.out.pickup_po], ['Riverside, MO', 'Tulsa, OK', 'COG-9', null]);
  const up = await call('update_load', { load: 'STOPS-2', pickup_po: 'SHIP-1' });
  assert.equal(up.out.pickup_po, 'SHIP-1');
  // the driver's Load info (stop addresses, contacts, appointments) from the connector; never any money
  const li = await call('update_load', { load: 'STOPS-2', load_info: { commodity: 'Lumber', notes: 'Pays $500', stops: [
    { type: 'pickup', name: 'Doman Lumber', addr: '612 S Walker Rd', city: 'Pleasant Hill', state: 'mo', zip: '64080', phone: '501-354-1503', contact: 'Clint Henderson', email: 'clint@doman.example', hours: '7:00 AM - 3:00 PM', refs: 'PO # 22398' },
    { type: 'delivery', name: 'Martin Metal', city: 'Versailles', state: 'MO', email: 'not an email', apptNeeded: true, appt: '12/9 7:00 AM' }] } });
  assert.equal(li.err, false, JSON.stringify(li.out));
  assert.deepEqual(li.out.load_info.stops.map(s => [s.name, s.state, s.contact]), [['Doman Lumber', 'MO', 'Clint Henderson'], ['Martin Metal', 'MO', null]]);
  assert.deepEqual(li.out.load_info.stops.map(s => s.email), ['clint@doman.example', null], 'the stop contact\'s email is kept for the driver; a bad one is dropped');
  assert.equal(li.out.load_info.notes, null, 'a money note is never kept');
  assert.equal(li.out.load_info.source, 'booking');
  assert.equal((await call('update_load', { load: 'STOPS-2', load_info: { stops: [] } })).err, true, 'needs stops');
  assert.equal((await call('update_load', { load: 'STOPS-2', load_info: 'none' })).out.load_info, null, 'removed');
});

test('Loads search finds a load by PO #, load #, carrier, driver, customer and destination', async () => {
  const lid = id();
  db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, carrierName, driverName, customer, destination, truck, status, createdAt) VALUES (?,?,?,?,?,?,?,?,?,'assigned',?)`)
    .run(lid, broker, '126500', '126500-0', 'Searchy Hauling LLC', 'Rita Wheeler', 'Acme Mill', 'Salina, KS', 'T-77', Date.now());
  const brk = await login('brk@test.example');
  for (const q of ['126500', '126500-0', 'searchy', 'Rita', 'acme', 'salina', 'T-77']) {
    assert.ok((await brk('GET', '/api/loads?q=' + encodeURIComponent(q))).body.results.some(l => l.id === lid), 'finds it by ' + q);
  }
});

test('master dashboard: jump to a load by load # or PO # across companies, and open a company\'s loads behind "Companies this week"', async () => {
  try { createUser({ email: 'master2@test.example', name: 'Master Two', role: 'superadmin', password: PW, orgId: null }); } catch (e) {}
  const co = org('Drill Down Co', 'broker'), other = org('Other Co', 'broker');
  const a = id(), b = id(), old = id();
  const ins = db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, driverName, origin, destination, status, createdAt) VALUES (?,?,?,?,?,?,?,'assigned',?)`);
  ins.run(a, co, '127701', '127701-0', 'Dan Driver', 'Kansas City, MO', 'Olathe, KS', Date.now());
  ins.run(b, other, '127702', '127702-0', null, null, null, Date.now());
  ins.run(old, co, '127703', '127703-0', null, null, null, Date.now() - 20 * 864e5);   // 20 days old, nothing open: not "this week"
  const m = await login('master2@test.example');
  let r = await m('GET', '/api/stats/find-load?q=127701');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.loads.map(l => l.id), [a], 'exact load # finds just that load');
  assert.equal(r.body.loads[0].orgName, 'Drill Down Co');
  r = await m('GET', '/api/stats/find-load?q=127702-0');
  assert.deepEqual(r.body.loads.map(l => l.id), [b], 'PO # works, in another company too');
  r = await m('GET', '/api/stats/find-load?q=12770');
  assert.ok([a, b, old].every(x => r.body.loads.some(l => l.id === x)), 'a partial number lists every match');
  r = await m('GET', '/api/stats/company-loads/' + co);
  assert.equal(r.body.org.name, 'Drill Down Co');
  assert.deepEqual(r.body.loads.map(l => l.id), [a], 'this week\'s loads only');
  assert.equal(r.body.loads[0].driver, 'Dan Driver');
  const sum = await m('GET', '/api/stats/summary');
  assert.ok(sum.body.companies.some(c => c.orgId === co), 'each company row carries its id so it can be opened');
  const brk = await login('brk@test.example');
  assert.equal((await brk('GET', '/api/stats/find-load?q=127701')).status, 403, 'company logins can\'t search every company');
  assert.equal((await brk('GET', '/api/stats/company-loads/' + co)).status, 403);
});

test('who’s driving: several loads asked of the same carrier email go out as ONE email, each load with its own form link', async () => {
  const car = org('Batch Carrier LLC', 'carrier');
  const mk = n => { const lid = id(); db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, carrierId, carrierName, status, createdAt) VALUES (?,?,?,?,?,?,'assigned',?)`)
    .run(lid, broker, n, n + '-0', car, 'Batch Carrier LLC', Date.now()); return lid; };
  const a = mk('126001'), b = mk('126002'), c = mk('126003');
  const call = mcpToken('brk@test.example');
  for (const n of ['126001', '126002', '126003']) assert.equal((await call('ask_carrier_for_driver', { load: n, email: 'disp@batchcarrier.example' })).err, false);
  const rows = () => db.prepare('SELECT loadId, emailedAt, link FROM driver_requests WHERE email = ?').all('disp@batchcarrier.example');
  assert.ok(rows().every(r => r.emailedAt === null && /\/driver-request\?t=/.test(r.link)), 'held a moment, links saved');
  await new Promise(r => setTimeout(r, 1200));
  const sent = rows();
  assert.equal(sent.length, 3); assert.ok(sent[0].emailedAt);
  assert.equal(new Set(sent.map(r => r.emailedAt)).size, 1, 'all three in the same email');
  assert.deepEqual(sent.map(r => r.loadId).sort(), [a, b, c].sort());
});

test('text delivery tracking: Twilio reports back (signed); a text that did not get through goes on the load and emails the dispatcher with the link', async () => {
  const car = org('Track Carrier LLC', 'carrier');
  const lid = id();
  db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, carrierId, carrierName, status, createdAt) VALUES (?,?,?,?,?,?,'assigned',?)`)
    .run(lid, broker, '125999', '125999-0', car, 'Track Carrier LLC', Date.now());
  const call = mcpToken('brk@test.example');
  const ask = await call('ask_carrier_for_driver', { load: '125999', email: 'office@trackcarrier.example', notify_email: 'disp@test.example' });
  assert.equal(ask.err, false, JSON.stringify(ask.out));
  const t = new URL(ask.out.form_link).searchParams.get('t');
  const before = smsSent.length;
  const ok = await fetch(B + '/api/driver-request/' + t, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Tess Track', phone: '913-555-0177', consent: true }) }).then(r => r.json());
  assert.equal(ok.texted, true);
  // the text asks Twilio to report its result to us
  const sent = smsSent[before];
  assert.equal(sent.statusCallback, B + '/api/twilio/status');
  const sid = 'SM' + (before + 1);
  const row = () => db.prepare('SELECT * FROM sms_log WHERE twilioSid = ?').get(sid);
  assert.equal(row().loadId, lid); assert.equal(row().notifyEmail, 'disp@test.example');
  const report = async (fields, sig) => {
    const url = B + '/api/twilio/status';
    const good = crypto.createHmac('sha1', 'tok-test').update(url + Object.keys(fields).sort().map(k => k + fields[k]).join('')).digest('base64');
    return (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig === undefined ? good : sig }, body: new URLSearchParams(fields).toString() })).status;
  };
  assert.equal(await report({ MessageSid: sid, MessageStatus: 'undelivered', ErrorCode: '30032' }, 'forged'), 403, 'only Twilio can report');
  assert.equal(row().status, 'queued');
  assert.equal(await report({ MessageSid: sid, MessageStatus: 'sent' }), 200);
  assert.equal(row().status, 'sent');
  assert.equal(await report({ MessageSid: sid, MessageStatus: 'undelivered', ErrorCode: '30032' }), 200);
  assert.deepEqual([row().status, row().errorCode], ['undelivered', '30032']);
  const hist = () => db.prepare('SELECT detail FROM load_events WHERE loadId = ? ORDER BY createdAt').all(lid).map(e => e.detail).join('\n');
  assert.match(hist(), /NOT delivered to Tess Track \(913-555-0177\): the HaulProof texting number is still waiting on Twilio’s toll-free verification\. Send the driver the link from your phone: http.*\/go\//);
  // a late repeat of the final status doesn't log twice
  await report({ MessageSid: sid, MessageStatus: 'undelivered', ErrorCode: '30032' });
  assert.equal((hist().match(/NOT delivered/g) || []).length, 1);
  assert.equal(await report({ MessageSid: 'SMnotours', MessageStatus: 'delivered' }), 200);
  // every driver text says to save the HaulProof number so the link turns blue
  assert.match(sent.body, /Link not blue\? Reply OK to this text \(or save this number, 888-401-7286, as HaulProof\) and it turns blue/);
  // the driver texts back: signed by Twilio, kept, put on the load, emailed to who sent the text, no auto-reply
  const inbound = async (fields, sig) => {
    const url = B + '/api/twilio/inbound';
    const good = crypto.createHmac('sha1', 'tok-test').update(url + Object.keys(fields).sort().map(k => k + fields[k]).join('')).digest('base64');
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig === undefined ? good : sig }, body: new URLSearchParams(fields).toString() });
    return { status: r.status, text: await r.text() };
  };
  const msg = { From: '+19135550177', To: '+18884017286', Body: 'Running late, there by 3', NumMedia: '0', MessageSid: 'SMin1' };
  assert.equal((await inbound(msg, 'forged')).status, 403, 'only Twilio can post a reply');
  const got = await inbound(msg);
  assert.equal(got.status, 200); assert.match(got.text, /<Response\/>/);
  const inRow = db.prepare('SELECT * FROM sms_inbox WHERE twilioSid = ?').get('SMin1');
  assert.equal(inRow.body, 'Running late, there by 3'); assert.equal(inRow.notified, 'disp@test.example'); assert.equal(inRow.loadId, lid);
  assert.match(hist(), /Text from Tess Track \(913-555-0177\) to the HaulProof number: "Running late, there by 3"/);
  // passed on from the FMS (Twilio signed the FMS's URL): accepted only from the trusted FMS address
  const relayed = async (signedUrl, fields) => {
    const s = crypto.createHmac('sha1', 'tok-test').update(signedUrl + Object.keys(fields).sort().map(k => k + fields[k]).join('')).digest('base64');
    return (await fetch(B + '/api/twilio/inbound', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': s, 'X-Twilio-Signed-Url': signedUrl }, body: new URLSearchParams(fields).toString() })).status;
  };
  const m2 = { From: '+19135550177', Body: 'Unloaded', NumMedia: '0', MessageSid: 'SMin2' };
  assert.equal(await relayed('https://haulprooffms.onrender.com/api/sms/incoming', m2), 200);
  assert.ok(db.prepare('SELECT 1 FROM sms_inbox WHERE twilioSid = ?').get('SMin2'));
  assert.equal(await relayed('https://evil.example/api/sms/incoming', { ...m2, MessageSid: 'SMin3' }), 403);
  assert.equal(await relayed('https://haulprooffms.onrender.com/other', { ...m2, MessageSid: 'SMin4' }), 403);
});

test('check-on list: pickup close and the driver not "On my way" (or no driver, or past pickup) lists the load with numbers to call; emailed once per reason', async () => {
  const CO = require('../checkon');
  // reading pickup times (Central)
  assert.equal(CO.parsePickup('11/20/2026 8:00 AM').at, Date.UTC(2026, 10, 20, 14, 0));
  assert.deepEqual(CO.parsePickup('11/20/2026 7-3'), { at: Date.UTC(2026, 10, 20, 13, 0), note: '7-3' });
  assert.deepEqual(CO.parsePickup('2026-11-20'), { at: Date.UTC(2026, 10, 20, 14, 0), note: 'date only' });
  assert.equal(CO.parsePickup('2026-11-20T14:30').at, Date.UTC(2026, 10, 20, 20, 30));
  assert.equal(CO.parsePickup('2026-07-01 0630').at, Date.UTC(2026, 6, 1, 11, 30), 'summer is CDT');
  assert.equal(CO.parsePickup('next tuesday'), null);
  const brk = await login('brk@test.example');
  const car = org('Check Carrier LLC', 'carrier');
  db.prepare('UPDATE orgs SET contactPhone = ? WHERE id = ?').run('8165550111', car);
  const drv = id();
  db.prepare('INSERT INTO drivers (id, orgId, name, phone, token, active, createdAt) VALUES (?,?,?,?,?,1,?)').run(drv, car, 'Carl Check', '9135550122', 'drv_' + id(), Date.now());
  const H = 3600e3, now = Date.now();
  const mk = async (po, pickup, withDriver) => {
    const l = (await brk('POST', '/api/loads', { poNumber: po, pickup })).body.load;
    db.prepare('UPDATE loads SET carrierId = ?, carrierName = ?, status = ? WHERE id = ?').run(car, 'Check Carrier LLC', 'assigned', l.id);
    if (withDriver) db.prepare('UPDATE loads SET driverName = ?, assignedDriverId = ? WHERE id = ?').run('Carl Check', drv, l.id);
    return l;
  };
  const soon = await mk('CHK-SOON', now + 1 * H, true);       // within 2h, not on the way
  const later = await mk('CHK-LATER', now + 5 * H, true);     // not yet
  const nod = await mk('CHK-NODRV', now + 3 * H, false);      // no driver, within 4h
  const late = await mk('CHK-LATE', now - 2 * H, true);       // past pickup, not picked up
  assert.ok(soon.pickupAt, 'pickup saved on create');
  const list = async () => (await brk('GET', '/api/loads/check-on')).body;
  let r = await list();
  const by = Object.fromEntries(r.items.map(i => [i.poNumber, i]));
  assert.equal(by['CHK-SOON'].stage, 'not_en_route'); assert.equal(by['CHK-SOON'].driverPhone, '913-555-0122'); assert.equal(by['CHK-SOON'].carrierPhone, '816-555-0111');
  assert.equal(by['CHK-NODRV'].stage, 'no_driver'); assert.equal(by['CHK-LATE'].stage, 'late_pickup');
  assert.equal(by['CHK-LATER'], undefined, 'five hours out is not due yet');
  assert.deepEqual(r.items.slice(0, 1).map(i => i.poNumber), ['CHK-LATE'], 'past pickup first');
  // the driver taps "On my way": off the list
  db.prepare('UPDATE loads SET enRouteAt = ? WHERE id = ?').run(Date.now(), soon.id);
  r = await list(); assert.ok(!r.items.some(i => i.poNumber === 'CHK-SOON'));
  // emails: set who gets them, then each due load is emailed once
  assert.equal((await brk('PUT', '/api/loads/check-on/settings', { emails: 'nope' })).status, 400);
  assert.deepEqual((await brk('PUT', '/api/loads/check-on/settings', { emails: 'Disp@Test.example, ops@test.example' })).body.emails, ['disp@test.example', 'ops@test.example']);
  const first = (await CO.tick(Date.now(), { anyHour: true })).find(s => s.org === 'Test Broker LLC');
  assert.ok(first && first.loads.includes('CHK-NODRV') && first.loads.includes('CHK-LATE'), JSON.stringify(first));
  const second = (await CO.tick(Date.now(), { anyHour: true })).find(s => s.org === 'Test Broker LLC');
  assert.equal(second, undefined, 'nothing new: no second email');
  assert.match(db.prepare("SELECT detail FROM load_events WHERE loadId = ? AND detail LIKE 'Check-on reminder%'").get(late.id).detail, /Past the pickup time and not picked up/);
  // on site too long: checked in at the receiver 2½ h ago, not checked out → flagged once; checked in 30 min ago → not yet
  const ons = await mk('CHK-ONSITE', now - 6 * H, true), ok30 = await mk('CHK-ON30', now - 6 * H, true);
  db.prepare('UPDATE loads SET pickedUpAt = ? WHERE id IN (?, ?)').run(now - 4 * H, ons.id, ok30.id);
  require('../stoptimes');
  const stIns = db.prepare("INSERT INTO stop_times (id, loadId, kind, stopNumber, inAt, updatedAt) VALUES (?, ?, 'delivery', 1, ?, ?)");
  stIns.run(id(), ons.id, now - 150 * 60e3, now); stIns.run(id(), ok30.id, now - 30 * 60e3, now);
  r = await list();
  const os = r.items.find(i => i.poNumber === 'CHK-ONSITE');
  assert.equal(os.stage, 'on_site'); assert.match(os.reason, /^At the receiver 2 h 30 m/);
  assert.ok(!r.items.some(i => i.poNumber === 'CHK-ON30'), '30 minutes is inside the free time');
  assert.equal(r.rules.onSiteMinutes, 120);
  const third = (await CO.tick(Date.now(), { anyHour: true })).find(s => s.org === 'Test Broker LLC');
  assert.deepEqual(third.loads, ['CHK-ONSITE'], 'only the new on-site load is emailed');
  // a 20-minute limit catches the other one; setting the limit alone keeps the emails
  assert.equal((await brk('PUT', '/api/loads/check-on/settings', { onSiteMinutes: 5 })).status, 400);
  const lim = (await brk('PUT', '/api/loads/check-on/settings', { onSiteMinutes: 20 })).body;
  assert.deepEqual([lim.onSiteMinutes, lim.emails], [20, ['disp@test.example', 'ops@test.example']]);
  assert.ok((await list()).items.some(i => i.poNumber === 'CHK-ON30'));
  // the driver checks out: off the list
  db.prepare("UPDATE stop_times SET outAt = ? WHERE loadId = ?").run(Date.now(), ons.id);
  assert.ok(!(await list()).items.some(i => i.poNumber === 'CHK-ONSITE'));
  // edit: change the pickup on the load; an unreadable one is refused
  assert.equal((await brk('PUT', '/api/loads/' + later.id, { pickup: 'whenever' })).status, 400);
  const ed = await brk('PUT', '/api/loads/' + later.id, { pickup: '', pickupNote: '' });
  assert.equal(ed.body.load.pickupAt, null);
});

test('back-to-back loads: a driver still on another load is only flagged when the drive time says he can’t make our pickup; another company’s load stays private', async () => {
  const CO = require('../checkon'), BB = require('../backtoback');
  require('../samsara'); require('../stoptimes');
  // window ends: "7-3" from 7 AM is 3 PM; no window is the appointment itself
  const seven = CO.parsePickup('11/20/2026 7-3');
  assert.equal(BB.windowEnd(seven.at, seven.note), Date.UTC(2026, 10, 20, 21, 0));
  assert.equal(BB.windowEnd(seven.at, null), seven.at);
  assert.equal(BB.driveMs(100), Math.round(2.4 * 3600e3), '100 mi straight = 120 road mi at 50 mph');
  // map points (the geocoder cache)
  const geo = db.prepare('INSERT OR REPLACE INTO geo_cache (q, lat, lng, approx, at) VALUES (?,?,?,1,?)');
  geo.run('C|shawnee, ks', 39.04, -94.72, Date.now()); geo.run('C|springfield, mo', 37.21, -93.29, Date.now());
  const brk = await login('brk@test.example');
  const car = org('Back To Back Carrier LLC', 'carrier'), other = org('Other Broker B2B LLC', 'broker');
  const H = 3600e3, now = Date.now();
  const drv = name => { const d = id(); db.prepare('INSERT INTO drivers (id, orgId, name, phone, token, active, createdAt) VALUES (?,?,?,?,?,1,?)').run(d, car, name, '9135550199', 'drv_' + id(), now); return d; };
  const dan = drv('Dan Double'), sam = drv('Sam Steady');
  const ours = async (po, pickupAt, d, name) => {
    const l = (await brk('POST', '/api/loads', { poNumber: po, pickup: pickupAt })).body.load;
    db.prepare('UPDATE loads SET origin = ?, carrierId = ?, carrierName = ?, driverName = ?, assignedDriverId = ?, status = ? WHERE id = ?').run('Springfield, MO', car, 'Back To Back Carrier LLC', name, d, 'assigned', l.id);
    return l;
  };
  const prior = (owner, d, name, dest, inAgo) => {
    const p = id();
    db.prepare("INSERT INTO loads (id, orgId, poNumber, destination, carrierId, carrierName, driverName, assignedDriverId, pickupAt, pickedUpAt, enRouteAt, status, createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,'assigned',?)")
      .run(p, owner, 'PRIOR-' + name, dest, car, 'Back To Back Carrier LLC', name, d, now - 10 * H, now - 9 * H, now - 11 * H, now - 12 * H);
    db.prepare("INSERT INTO stop_times (id, loadId, kind, stopNumber, inAt, updatedAt) VALUES (?, ?, 'delivery', 1, ?, ?)").run(id(), p, now - inAgo, now);
    return p;
  };
  // Dan is at a receiver in Shawnee (another broker's load): free in ~50 min, ~180 road miles to Springfield → can't make a pickup 2 h out
  prior(other, dan, 'Dan Double', 'Shawnee, KS', 10 * 60e3);
  const late = await ours('B2B-LATE', now + 2 * H, dan, 'Dan Double');
  // Sam is unloading in Springfield (our own load): free in ~10 min, right there → makes a pickup 1 h out, so he's NOT flagged
  prior(broker, sam, 'Sam Steady', 'Springfield, MO', 50 * 60e3);
  const ok = await ours('B2B-OK', now + 1 * H, sam, 'Sam Steady');
  const items = (await brk('GET', '/api/loads/check-on')).body.items;
  const l = items.find(i => i.poNumber === 'B2B-LATE');
  assert.equal(l.stage, 'late_risk', JSON.stringify(l));
  assert.match(l.reason, /^Driver may be late: still on another load; ~\d+ mi to our pickup → about .+ after the pickup/);
  assert.ok(!/Shawnee|PRIOR/.test(JSON.stringify(l)), 'another broker’s load: no city or load # shown');
  assert.ok(l.priorLoad.lateMinutes > 60 && l.priorLoad.lateMinutes < 240, String(l.priorLoad.lateMinutes));
  assert.ok(!items.some(i => i.poNumber === 'B2B-OK'), 'on another load but on time: not on the list');
  // once Sam's other load is delivered (checked out), the normal rule is back: 1 h out and not "On my way" → listed
  db.prepare("UPDATE stop_times SET outAt = ? WHERE loadId IN (SELECT id FROM loads WHERE poNumber = 'PRIOR-Sam Steady')").run(now);
  assert.equal((await brk('GET', '/api/loads/check-on')).body.items.find(i => i.poNumber === 'B2B-OK').stage, 'not_en_route');
  // emailed once as its own reason
  await brk('PUT', '/api/loads/check-on/settings', { emails: 'disp@test.example' });
  const sent = (await CO.tick(Date.now(), { anyHour: true })).find(s => s.org === 'Test Broker LLC');
  assert.ok(sent && sent.loads.includes('B2B-LATE'));
  assert.match(db.prepare("SELECT detail FROM load_events WHERE loadId = ? AND detail LIKE 'Check-on reminder%'").get(late.id).detail, /Driver may be late/);
  void ok;
});

test('add signed BOL: an already-signed paper BOL is filed on the stop as signed (upload link or portal), the unsigned BOL leaves the driver, nothing emailed; a second one is refused', async () => {
  const lid = id(), unsigned = id();
  db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, status, podMode, createdAt) VALUES (?,?,?,?,'assigned','epod',?)`).run(lid, broker, '125361', '125361', Date.now());
  db.prepare("INSERT INTO pods (id, orgId, loadId, poNumber, stopNumber, docType, filename, filepath, status, uploadedAt, fields) VALUES (?,?,?,?,1,'BOL','BOL 125361.pdf','/dev/null','prepared',?,'[]')").run(unsigned, broker, lid, '125361', Date.now());
  const call = mcpToken('brk@test.example');
  const link = await call('get_upload_link', { load: '125361', filename: '125361 MASONMADE.pdf', signed: true, signed_date: '2026-11-18', note: 'from the AP inbox' });
  assert.equal(link.err, false, JSON.stringify(link.out)); assert.match(link.out.files_as, /signed paper BOL \(not emailed\)/);
  const pdf = Buffer.from('%PDF-1.4\n% signed BOL\n%%EOF\n');
  const up = await fetch(link.out.upload_url, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdf }).then(async r => ({ status: r.status, body: await r.json() }));
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.deepEqual([up.body.status, up.body.unsigned_set_aside, up.body.emailed], ['signed', 1, false]);
  const pods = db.prepare('SELECT id, status, paperSigned, signedAt FROM pods WHERE loadId = ? ORDER BY uploadedAt').all(lid);
  assert.equal(pods.find(p => p.id === unsigned).status, 'not_used', 'the unsigned ePOD BOL is set aside');
  const signed = pods.find(p => p.id !== unsigned);
  assert.deepEqual([signed.status, signed.paperSigned, signed.signedAt], ['signed', 1, Date.UTC(2026, 10, 18, 18)]);
  const hist = db.prepare('SELECT detail FROM load_events WHERE loadId = ?').all(lid).map(e => e.detail).join('\n');
  assert.match(hist, /Signed BOL filed by the office: 125361 MASONMADE\.pdf · from the AP inbox · the unsigned BOL on this stop was set aside as not used · not emailed/);
  // the same stop again is refused, from the portal too
  const brk = await login('brk@test.example');
  const again = await fetch(B + '/api/pods/office-signed', { method: 'POST', headers: { cookie: (await (await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'brk@test.example', password: PW }) })).headers.get('set-cookie')).split(';')[0],
    'Content-Type': 'application/pdf', 'X-Load': lid, 'X-No-Email': '1' }, body: pdf });
  assert.equal(again.status, 409);
  // portal: stop 2 works; not a PDF is refused; another company can't
  const cookie = (await (await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'brk@test.example', password: PW }) })).headers.get('set-cookie')).split(';')[0];
  const post = (body, extra, ck = cookie) => fetch(B + '/api/pods/office-signed', { method: 'POST', headers: Object.assign({ cookie: ck, 'Content-Type': 'application/pdf', 'X-Load': lid, 'X-No-Email': '1' }, extra || {}), body }).then(r => r.status);
  assert.equal(await post(Buffer.from('not a pdf'), { 'X-Stop': '2' }), 415);
  assert.equal(await post(pdf, { 'X-Stop': '2' }), 200);
  const shipCk = (await (await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'ship@test.example', password: PW }) })).headers.get('set-cookie')).split(';')[0];
  assert.equal(await post(pdf, { 'X-Stop': '3' }, shipCk), 404);
  assert.ok(brk);
});

test('connector: the carrier on a broker’s load files its signed BOL (add_signed_bol / signed upload link); unsigned attach and other carriers stay blocked', async () => {
  createUser({ email: 'cory.signed@test.example', name: 'Cory', role: 'admin', password: PW, orgId: carrier });
  const other = org('Other Hauler LLC', 'carrier');
  createUser({ email: 'other.signed@test.example', name: 'Other', role: 'admin', password: PW, orgId: other });
  const lid = id();
  db.prepare(`INSERT INTO loads (id, orgId, carrierId, loadNumber, poNumber, status, podMode, createdAt) VALUES (?,?,?,?,?,'assigned','paper',?)`).run(lid, broker, carrier, '125990', '125990-0', Date.now());
  const pdf = Buffer.from('%PDF-1.4\n% signed BOL\n%%EOF\n').toString('base64');
  const cory = mcpToken('cory.signed@test.example');
  // unsigned attach is still the owner's job, but the error points at the signed-BOL tool
  const att = await cory('attach_document', { load: '125990-0', file_base64: pdf });
  assert.equal(att.err, true); assert.match(String(att.out), /add_signed_bol/);
  const r = await cory('add_signed_bol', { load: '125990-0', file_base64: pdf, filename: '125990 signed.pdf', note: 'from the driver' });
  assert.equal(r.err, false, JSON.stringify(r.out)); assert.equal(r.out.filed, true);
  const p = db.prepare(`SELECT orgId, status, paperSigned FROM pods WHERE loadId = ?`).get(lid);
  assert.deepEqual([p.orgId, p.status, p.paperSigned], [broker, 'signed', 1], 'filed on the broker’s load');
  const hist = db.prepare('SELECT detail FROM load_events WHERE loadId = ?').all(lid).map(e => e.detail).join('\n');
  assert.match(hist, /sent by Test Carrier Inc · from the driver/);
  // stop 2 through a signed upload link works too
  const link = await cory('get_upload_link', { load: '125990-0', stop_number: 2, signed: true });
  assert.equal(link.err, false, JSON.stringify(link.out));
  const up = await fetch(link.out.upload_url, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: Buffer.from(pdf, 'base64') });
  assert.equal(up.status, 200);
  // an unsigned upload link is refused; a carrier that isn't on the load can't file
  assert.equal((await cory('get_upload_link', { load: '125990-0' })).err, true);
  const o = await mcpToken('other.signed@test.example')('add_signed_bol', { load: lid, file_base64: pdf, stop_number: 3 });
  assert.equal(o.err, true);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM pods WHERE loadId = ?`).get(lid).n, 2);
});

test('connector: add_pickup_photos adds emailed photos (JPEG or upload link) to a load’s pickup photos; not-a-photo, too many and other carriers are refused', async () => {
  const other = org('Photo Other Hauler', 'carrier');
  createUser({ email: 'other.photo@test.example', name: 'Other', role: 'admin', password: PW, orgId: other });
  const lid = id();
  db.prepare(`INSERT INTO loads (id, orgId, carrierId, loadNumber, poNumber, status, podMode, createdAt) VALUES (?,?,?,?,?,'assigned','paper',?)`).run(lid, broker, carrier, '125936', '125936-T', Date.now());
  const jpg = (n) => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.from('photo ' + n), Buffer.from([0xFF, 0xD9])]);
  const brkCall = mcpToken('brk@test.example');
  const r = await brkCall('add_pickup_photos', { load: '125936-T', taken_at: '2026-12-17T10:18', note: 'OnTrack email: seal 1107405',
    files: [{ file_base64: jpg(1).toString('base64') }, { file_base64: 'data:image/jpeg;base64,' + jpg(2).toString('base64') }] });
  assert.equal(r.err, false, JSON.stringify(r.out));
  assert.deepEqual([r.out.added, r.out.pickup_photos_on_load, r.out.marked_picked_up], [2, 2, true]);
  const L = () => db.prepare('SELECT pickedUpAt, pickedUpPhotos FROM loads WHERE id = ?').get(lid);
  const ph = JSON.parse(L().pickedUpPhotos);
  assert.equal(L().pickedUpAt, Date.UTC(2026, 11, 17, 16, 18), '10:18 AM Central');
  assert.ok(fs.readFileSync(path.join(DATA_DIR, 'pickup-photos', ph[0].id + '.jpg')).equals(jpg(1)));
  assert.match(db.prepare("SELECT detail FROM load_events WHERE loadId = ? AND type = 'picked_up'").get(lid).detail, /2 pickup photos added by brk@test\.example · OnTrack email: seal 1107405/);
  // the carrier adds one through an upload link; picked-up time stays
  const cory = mcpToken('cory.signed@test.example');
  const link = await cory('get_upload_link', { load: '125936-T', doc_type: 'PICKUP_PHOTO' });
  assert.equal(link.err, false, JSON.stringify(link.out));
  const bad = await fetch(link.out.upload_url, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: Buffer.from('\x89PNG nope') });
  assert.equal(bad.status, 415, 'not a JPEG — and the link still works after');
  const up = await fetch(link.out.upload_url, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: jpg(3) }).then(async x => ({ status: x.status, body: await x.json() }));
  assert.equal(up.status, 200, JSON.stringify(up.body)); assert.equal(up.body.pickup_photos_on_load, 3);
  assert.equal(L().pickedUpAt, Date.UTC(2026, 11, 17, 16, 18));
  // at most 12; another carrier can't; no documents were made
  const many = await brkCall('add_pickup_photos', { load: '125936-T', files: Array.from({ length: 10 }, (_, i) => ({ file_base64: jpg(10 + i).toString('base64') })) });
  assert.equal(many.err, true); assert.match(String(many.out), /at most 12/);
  assert.equal((await mcpToken('other.photo@test.example')('add_pickup_photos', { load: lid, files: [{ file_base64: jpg(9).toString('base64') }] })).err, true);
  assert.equal(JSON.parse(L().pickedUpPhotos).length, 3);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM pods WHERE loadId = ?').get(lid).n, 0);
});

test('a phone photo of a signed BOL filed by the office is cropped and sharpened; the original is kept and staff can switch back and forth', async () => {
  const { photo, photoPdf } = require('./photo-fixture');
  const lid = id();
  db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, status, podMode, createdAt) VALUES (?,?,?,?,'assigned','paper',?)`).run(lid, broker, '125362', '125362', Date.now());
  const cookie = (await (await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'brk@test.example', password: PW }) })).headers.get('set-cookie')).split(';')[0];
  const pdf = await photoPdf(photo());
  const r = await fetch(B + '/api/pods/office-signed', { method: 'POST', headers: { cookie, 'Content-Type': 'application/pdf', 'X-Load': lid, 'X-No-Email': '1', 'X-Filename': 'IMG_2231.pdf' }, body: pdf });
  assert.equal(r.status, 200);
  const pod = db.prepare('SELECT * FROM pods WHERE loadId = ?').get(lid);
  assert.ok(pod.photoOrigFile && fs.existsSync(pod.photoOrigFile)); assert.equal(pod.photoCleaned, 1);
  assert.ok(fs.readFileSync(pod.photoOrigFile).equals(pdf), 'the original is kept as it came');
  assert.ok(!fs.readFileSync(pod.filepath).equals(pdf), 'the filed copy is the cleaned one');
  assert.match(db.prepare('SELECT detail FROM load_events WHERE loadId = ?').all(lid).map(e => e.detail).join('\n'), /photo cleaned up \(cropped to the page and sharpened; the original is kept\)/);
  const d = (await (await fetch(B + '/api/loads/' + lid, { headers: { cookie } })).json()).pods[0];
  assert.deepEqual([!!d.hasPhotoOrig, d.photoUsingOrig], [true, 0]);
  const sw = (body) => fetch(B + '/api/pods/' + pod.id + '/photo-original', { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, body: await x.json() }));
  assert.deepEqual((await sw({})).body, { ok: true, usingOriginal: true });
  assert.ok(fs.readFileSync(pod.filepath).equals(pdf), 'now the document is the photo as it came');
  assert.deepEqual((await sw({ cleaned: true })).body, { ok: true, usingOriginal: false });
  assert.ok(!fs.readFileSync(pod.filepath).equals(pdf));
  // a typed PDF isn't touched and has nothing to switch to
  const plain = Buffer.from('%PDF-1.4\n% signed BOL\n%%EOF\n');
  assert.equal((await fetch(B + '/api/pods/office-signed', { method: 'POST', headers: { cookie, 'Content-Type': 'application/pdf', 'X-Load': lid, 'X-No-Email': '1', 'X-Stop': '2' }, body: plain })).status, 200);
  const p2 = db.prepare('SELECT * FROM pods WHERE loadId = ? AND stopNumber = 2').get(lid);
  assert.equal(p2.photoOrigFile, null); assert.ok(fs.readFileSync(p2.filepath).equals(plain));
  assert.equal((await fetch(B + '/api/pods/' + p2.id + '/photo-original', { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: '{}' })).status, 404);
});

test('call notes: a note on a load shows as its latest note (connector and check-on list) and stays in the history; empty clears it', async () => {
  const lid = id();
  db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, status, pickupAt, createdAt) VALUES (?,?,?,?,'assigned',?,?)`).run(lid, broker, '125999N', '125999N-0', Date.now() - 2 * 3600e3, Date.now());
  const call = mcpToken('brk@test.example');
  const r = await call('add_load_note', { load: '125999N', note: 'Called Kenny at J5, driver is Mike, ETA 2 PM' });
  assert.equal(r.err, false, JSON.stringify(r.out)); assert.match(r.out.last_note, /^Called Kenny at J5, driver is Mike, ETA 2 PM \(Broker, /);
  const brk = await login('brk@test.example');
  const item = (await brk('GET', '/api/loads/check-on')).body.items.find(i => i.poNumber === '125999N-0');
  assert.equal(item.lastNote, 'Called Kenny at J5, driver is Mike, ETA 2 PM');
  assert.match(db.prepare("SELECT detail FROM load_events WHERE loadId = ? AND type = 'note'").get(lid).detail, /📝 Called Kenny/);
  // a second note doesn't replace the first: both are kept, newest first, and the list counts them
  await brk('POST', '/api/loads/' + lid + '/note', { note: 'Mike texted, running 30 min late' });
  const all = (await brk('GET', '/api/loads/' + lid + '/notes')).body.notes;
  assert.deepEqual(all.map(n => n.text), ['Mike texted, running 30 min late', 'Called Kenny at J5, driver is Mike, ETA 2 PM']);
  assert.equal(all[0].by, 'Broker Admin');
  assert.equal((await brk('GET', '/api/loads/check-on')).body.items.find(i => i.poNumber === '125999N-0').noteCount, 2);
  assert.equal((await (await login('ship@test.example'))('GET', '/api/loads/' + lid + '/notes')).status, 404, 'another company can’t read them');
  await brk('POST', '/api/loads/' + lid + '/note', { note: '' });
  assert.equal(db.prepare('SELECT lastNote FROM loads WHERE id = ?').get(lid).lastNote, null);
  assert.equal((await (await login('ship@test.example'))('POST', '/api/loads/' + lid + '/note', { note: 'x' })).status, 404, 'another company can’t');
});

test('call notes are the writing company’s own: the carrier on the load never sees the broker’s notes, and the other way round', async () => {
  const lid = id();
  db.prepare(`INSERT INTO loads (id, orgId, carrierId, carrierName, loadNumber, poNumber, status, createdAt) VALUES (?,?,?,?,?,?,'assigned',?)`)
    .run(lid, broker, carrier, 'Test Carrier Inc', '125998P', '125998P-0', Date.now());
  const brk = await login('brk@test.example'), car = await login('cdisp2@test.example');
  await brk('POST', '/api/loads/' + lid + '/note', { note: 'Carrier slow to answer, asked again for a driver' });
  // the broker sees it on the load, in the list, in the notes and in the history
  assert.equal((await brk('GET', '/api/loads/' + lid)).body.load.lastNote, 'Carrier slow to answer, asked again for a driver');
  assert.equal((await brk('GET', '/api/loads?q=125998P')).body.results.find(l => l.id === lid).noteCount, 1);
  // the carrier sees none of it
  const cl = (await car('GET', '/api/loads/' + lid)).body.load;
  assert.equal(cl.lastNote, null); assert.equal(cl.lastNoteBy, null); assert.equal(cl.lastNoteOrg, undefined);
  const row = (await car('GET', '/api/loads?q=125998P')).body.results.find(l => l.id === lid);
  assert.equal(row.lastNote, null); assert.equal(row.noteCount, 0);
  assert.ok(!row.lastEvent || !/slow to answer/.test(row.lastEvent.detail || ''), 'not as the list’s latest event either');
  assert.deepEqual((await car('GET', '/api/loads/' + lid + '/notes')).body.notes, []);
  assert.ok(!(await car('GET', '/api/loads/' + lid + '/history')).body.events.some(e => /slow to answer/.test(e.detail || '')), 'not in the carrier’s history');
  // the carrier writes its own: the broker still sees its own newest note, the carrier only its own
  await car('POST', '/api/loads/' + lid + '/note', { note: 'Driver Jo picks up at 3' });
  assert.equal((await brk('GET', '/api/loads/' + lid)).body.load.lastNote, 'Carrier slow to answer, asked again for a driver');
  assert.deepEqual((await brk('GET', '/api/loads/' + lid + '/notes')).body.notes.map(n => n.text), ['Carrier slow to answer, asked again for a driver']);
  assert.equal((await car('GET', '/api/loads/' + lid)).body.load.lastNote, 'Driver Jo picks up at 3');
  assert.deepEqual((await car('GET', '/api/loads/' + lid + '/notes')).body.notes.map(n => n.text), ['Driver Jo picks up at 3']);
  // the broker clearing its note doesn't wipe the carrier's newest one
  await brk('POST', '/api/loads/' + lid + '/note', { note: '' });
  assert.equal((await car('GET', '/api/loads/' + lid)).body.load.lastNote, 'Driver Jo picks up at 3');
});

test('a driver who asked not to be texted: Text link refuses and says so, until sent anyway (force)', async () => {
  const did = id();
  db.prepare(`INSERT INTO drivers (id, orgId, name, phone, token, active, createdAt) VALUES (?,?,?,?,?,1,?)`)
    .run(did, broker, 'Keith Notext', '417-555-0198', 'tok' + crypto.randomBytes(8).toString('hex'), Date.now());
  const brk = await login('brk@test.example');
  const up = await brk('PUT', '/api/drivers/' + did, { noText: true, noTextNote: 'Asked 12/2 via Michelle' });
  assert.equal(up.body.driver.noText, true); assert.equal(up.body.driver.noTextNote, 'Asked 12/2 via Michelle');
  const before = smsSent.length;
  const no = await brk('POST', '/api/drivers/' + did + '/text-link', {});
  assert.equal(no.status, 409); assert.equal(no.body.code, 'no_text');
  assert.match(no.body.error, /^NO_TEXT: Keith Notext asked not to be texted the link \(Asked 12\/2 via Michelle\)/);
  assert.equal(smsSent.length, before, 'nothing went out');
  const c = await mcpToken('brk@test.example')('text_driver_link', { driver: 'Keith Notext' });
  assert.equal(c.err, true); assert.match(JSON.stringify(c.out), /asked not to be texted/);
  assert.equal(smsSent.length, before);
  const yes = await brk('POST', '/api/drivers/' + did + '/text-link', { force: true });
  assert.equal(yes.status, 200); assert.equal(smsSent.length, before + 1);
  // editing other fields keeps the flag; unticking clears it and its note
  await brk('PUT', '/api/drivers/' + did, { email: 'keith@x.example' });
  assert.equal(db.prepare('SELECT noText FROM drivers WHERE id = ?').get(did).noText, 1);
  const off = await brk('PUT', '/api/drivers/' + did, { noText: false });
  assert.equal(off.body.driver.noText, false); assert.equal(off.body.driver.noTextNote, null);
});

test('the carrier on a load sees the company that dispatched it as the customer; the dispatcher sees the real one', async () => {
  const lid = id();
  db.prepare(`INSERT INTO loads (id, orgId, carrierId, carrierName, loadNumber, poNumber, customer, origin, status, createdAt) VALUES (?,?,?,?,?,?,?,?,'assigned',?)`)
    .run(lid, broker, carrier, 'Test Carrier Inc', '125997P', '125997P-0', 'BIG RIVER STEEL', 'Osceola AR', Date.now());
  const brk = await login('brk@test.example'), car = await login('cdisp2@test.example');
  assert.equal((await brk('GET', '/api/loads/' + lid)).body.load.customer, 'BIG RIVER STEEL');
  assert.equal((await brk('GET', '/api/loads?q=125997P')).body.results.find(l => l.id === lid).customer, 'BIG RIVER STEEL');
  const cl = (await car('GET', '/api/loads/' + lid)).body.load;
  assert.equal(cl.customer, 'Test Broker LLC'); assert.equal(cl.customerId, null);
  assert.equal(cl.origin, 'Osceola AR', 'the pickup stays');
  const row = (await car('GET', '/api/loads?q=125997P')).body.results.find(l => l.id === lid);
  assert.equal(row.customer, 'Test Broker LLC'); assert.equal(row.customerName, 'Test Broker LLC');
  assert.ok(!JSON.stringify(row).includes('BIG RIVER'), 'the real customer is nowhere in the carrier’s row');
});

test('HaulProof Driver Text Alerts: public opt-in page with terms, consent required and recorded', async () => {
  for (const p of ['/sms', '/sms-terms']) {
    const r = await fetch(B + p); assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /HaulProof Driver Text Alerts/); assert.match(html, /Callahan Transportation, Inc\./);
    assert.match(html, /Reply <b>STOP<\/b>/); assert.match(html, /Message and data rates may apply/);
    assert.match(html, /do not sell, rent or share your mobile number/);
  }
  const optin = body => fetch(B + '/api/sms/optin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, body: await x.json() }));
  assert.equal((await optin({ name: 'Opt Driver', phone: '816-555-0142' })).status, 400, 'the box must be checked');
  assert.equal((await optin({ name: 'Opt Driver', phone: '555', consent: true })).status, 400);
  const ok = await optin({ name: 'Opt Driver', phone: '+1 (816) 555-0142', consent: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.phone, '8165550142');
  const row = db.prepare('SELECT * FROM sms_consent WHERE phone = ?').get('8165550142');
  assert.equal(row.source, 'sms-page'); assert.match(row.consentText, /Reply STOP to opt out/);
});

test('Google: robots.txt lets search engines see only the public pages, and the sitemap lists them', async () => {
  const robots = await (await fetch(B + '/robots.txt')).text();
  assert.match(robots, /^Disallow: \/$/m); assert.match(robots, /^Allow: \/\$$/m); assert.match(robots, /^Allow: \/request\$$/m);
  assert.match(robots, /^Sitemap: https:\/\/haulproofepod\.com\/sitemap\.xml$/m);
  assert.match(robots, /^Allow: \/sitemap\.xml\$$/m);   // Google won't read a sitemap that robots.txt blocks
  assert.doesNotMatch(robots, /Allow: \/(driver|api)/);
  // /app and /prepare may be fetched (exact path only) so Google sees their noindex header and drops them from results
  assert.match(robots, /^Allow: \/app\$$/m); assert.match(robots, /^Allow: \/prepare\$$/m);
  for (const p of ['/app', '/prepare', '/api/health']) assert.equal((await fetch(B + p)).headers.get('x-robots-tag'), 'noindex', p);
  for (const p of ['/', '/help', '/request', '/privacy']) assert.equal((await fetch(B + p)).headers.get('x-robots-tag'), null, p);
  const ep = await fetch(B + '/electronic-proof-of-delivery'); assert.equal(ep.status, 200); assert.equal(ep.headers.get('x-robots-tag'), null);
  assert.match(await ep.text(), /<h1>Electronic Proof of Delivery \(ePOD\)/);
  assert.match(robots, /^Allow: \/electronic-proof-of-delivery\$$/m);
  const rd = await fetch(B + '/epod', { redirect: 'manual' }); assert.equal(rd.status, 301); assert.equal(rd.headers.get('location'), '/electronic-proof-of-delivery');
  const r = await fetch(B + '/sitemap.xml'); assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /xml/);
  const xml = await r.text();
  // audience pages, guides and Help topics (seopages.js): served, indexable, in the sitemap and allowed in robots.txt
  for (const p of require('../seopages').PATHS) {
    const r2 = await fetch(B + p); assert.equal(r2.status, 200, p); assert.equal(r2.headers.get('x-robots-tag'), null, p);
    assert.ok(xml.includes(`<loc>https://haulproofepod.com${p}</loc>`), 'sitemap ' + p); assert.ok(robots.includes(`Allow: ${p}$`), 'robots ' + p);
    assert.match(await r2.text(), new RegExp(`<link rel="canonical" href="https://haulproofepod.com${p}">`), p);
  }
  assert.match(await (await fetch(B + '/help/drivers-sign-bol-on-phone')).text(), /Check in at pickup/);   // the Help topic carries help.html's own section
  // marketing pages share a prospect-facing preview card; the driver card stays for driver links
  // Google's AI mixed HaulProof ePOD up with HaulProof AI: every marketing page says they aren't affiliated
  for (const p of ['/', '/electronic-proof-of-delivery', '/for-brokers', '/guides/clean-pod', '/help/dispatchers'])
    assert.match(await (await fetch(B + p)).text(), /isn.{1,8}t affiliated with HaulProof AI/, p);
  const mc = await fetch(B + '/icons/marketing-card.png'); assert.equal(mc.status, 200); assert.match(mc.headers.get('content-type'), /png/);
  for (const p of ['/', '/electronic-proof-of-delivery', '/paper-bol', '/guides', '/help', '/help/dispatchers', '/request'])
    assert.match(await (await fetch(B + p)).text(), /og:image" content="https:\/\/haulproofepod\.com\/icons\/marketing-card\.png"/, p);
  const img = await fetch(B + '/assets/landing-dashboard.webp'); assert.equal(img.status, 200); assert.match(img.headers.get('content-type'), /webp/);
  for (const p of ['/', '/request', '/help', '/sms', '/sms-terms', '/privacy', '/electronic-proof-of-delivery']) assert.ok(xml.includes(`<loc>https://haulproofepod.com${p}</loc>`), p);
  for (const p of ['/sms', '/sms-terms', '/request', '/help']) assert.equal((await fetch(B + p)).status, 200, p);
});

test('picked-up email: only the customer contacts who asked for it, once per load; the setting is saved per contact', async () => {
  const api = await login('ship@test.example');
  const c = (await api('POST', '/api/customers', { name: 'Pickup Notice Co', contacts: [
    { name: 'Ann', email: 'ann@pickup.example', receivePickup: true },
    { name: 'Bob', email: 'bob@pickup.example' } ] })).body.customer;
  assert.deepEqual(c.contacts.map(x => [x.email, x.receiveDocs, x.receivePickup]), [['ann@pickup.example', true, true], ['bob@pickup.example', true, false]]);
  const d = (await api('POST', '/api/drivers', { name: 'Pickup Driver' })).body.driver;
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  const l = (await api('POST', '/api/loads', { poNumber: 'PU-NOTE-1' })).body.load;
  db.prepare("UPDATE loads SET customerId = ?, origin = 'Cameron, OK', destination = 'Festus, MO' WHERE id = ?").run(c.id, l.id);
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id })).status, 200);
  const drv = asDriver(tok);
  const notices = async () => { await new Promise(r => setTimeout(r, 400)); return db.prepare("SELECT detail FROM load_events WHERE loadId = ? AND type = 'emailed' AND detail LIKE 'Pickup email%'").all(l.id).map(r => r.detail); };
  assert.equal((await drv('POST', `/api/drivers/my-loads/${l.id}/pickup`, {})).status, 200);
  let n = await notices();
  assert.equal(n.length, 1); assert.match(n[0], /ann@pickup\.example/); assert.doesNotMatch(n[0], /bob@pickup\.example/);
  // an Undo and a second tap don't email the customer again
  assert.equal((await drv('POST', `/api/drivers/my-loads/${l.id}/pickup/undo`, {})).status, 200);
  assert.equal((await drv('POST', `/api/drivers/my-loads/${l.id}/pickup`, {})).status, 200);
  n = await notices(); assert.equal(n.length, 1);
});

test('"always this driver": putting a one-driver carrier on a load with no driver puts their driver on it', async () => {
  const api = await login('brk@test.example');
  const one = org('One Driver Trucking LLC', 'carrier');
  const stan = { id: id() }, other = { id: id() };
  db.prepare('INSERT INTO drivers (id, orgId, name, phone, token, active, createdAt) VALUES (?,?,?,?,?,1,?)').run(stan.id, one, 'Stan Regular', '660-555-0105', 'drv_' + id(), Date.now());
  db.prepare('INSERT INTO drivers (id, orgId, name, phone, token, active, createdAt) VALUES (?,?,?,?,?,1,?)').run(other.id, carrier, 'Not His Driver', '555-0199', 'drv_' + id(), Date.now());
  // only a driver of that carrier can be the rule
  assert.equal((await api('PUT', `/api/carriers/regular-drivers/${one}`, { driverId: other.id })).status, 400);
  const set = await api('PUT', `/api/carriers/regular-drivers/${one}`, { driverId: stan.id });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.rules.map(r => [r.carrierName, r.driverName]), [['One Driver Trucking LLC', 'Stan Regular']]);
  // an earlier load gives him his usual truck/trailer
  const prev = (await api('POST', '/api/loads', { poNumber: 'ALWAYS-0' })).body.load;
  await api('POST', `/api/loads/${prev.id}/assign-carrier`, { carrierId: one });
  assert.equal((await api('POST', `/api/loads/${prev.id}/assign-driver`, { driverId: stan.id, truck: '334', trailer: 'SD1' })).status, 200);
  const l = (await api('POST', '/api/loads', { poNumber: 'ALWAYS-1' })).body.load;
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-carrier`, { carrierId: one })).status, 200);
  let row = db.prepare('SELECT driverName, truck, trailer, assignedDriverId FROM loads WHERE id = ?').get(l.id);
  assert.deepEqual([row.driverName, row.truck, row.trailer, row.assignedDriverId], ['Stan Regular', '334', 'SD1', stan.id]);
  assert.ok((await api('GET', `/api/loads/${l.id}/history`)).body.events.some(e => /always this driver for One Driver Trucking/.test(e.detail)));
  // a driver someone already chose is never replaced
  const mine = (await api('POST', '/api/loads', { poNumber: 'ALWAYS-2' })).body.load;
  await api('POST', `/api/loads/${mine.id}/assign-driver`, { driverName: 'Typed In Driver' });
  await api('POST', `/api/loads/${mine.id}/assign-carrier`, { carrierId: one });
  assert.equal(db.prepare('SELECT driverName FROM loads WHERE id = ?').get(mine.id).driverName, 'Typed In Driver');
  // cleared rule: no driver added
  assert.equal((await api('PUT', `/api/carriers/regular-drivers/${one}`, { driverId: null })).body.rules.length, 0);
  const l3 = (await api('POST', '/api/loads', { poNumber: 'ALWAYS-3' })).body.load;
  await api('POST', `/api/loads/${l3.id}/assign-carrier`, { carrierId: one });
  assert.equal(db.prepare('SELECT driverName FROM loads WHERE id = ?').get(l3.id).driverName, null);
});

test('the assigned driver\'s phone shows on the load and in the loads list', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Phone Shown Driver', phone: '(417) 555-0142' })).body.driver;
  const l = (await api('POST', '/api/loads', { poNumber: 'DPH-1' })).body.load;
  assert.equal((await api('GET', `/api/loads/${l.id}`)).body.load.driverPhone, null, 'no driver, no phone');
  assert.equal((await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id })).status, 200);
  assert.equal((await api('GET', `/api/loads/${l.id}`)).body.load.driverPhone, '417-555-0142');
  const listed = ((await api('GET', '/api/loads')).body.results || []).find(x => x.id === l.id);
  assert.equal(listed && listed.driverPhone, '417-555-0142');
});

test('a broker never gets drivers on its own list: they go under the carrier', async () => {
  const api = await login('brk@test.example');
  const add = await api('POST', '/api/drivers', { name: 'Raul', phone: '347-555-0191' });
  assert.equal(add.status, 409); assert.match(add.body.error, /^BROKER_OWN_DRIVER/);
  assert.equal((await api('POST', '/api/drivers', { name: 'Raul', allowDuplicateName: true })).status, 409, '"add anyway" doesn\'t get round it');
  assert.equal((await api('POST', '/api/drivers', { name: 'Raul', ownDriver: true })).status, 409, 'only the master admin can add a broker\'s own driver');
  assert.equal((await api('POST', '/api/drivers/import', { records: [{ name: 'Raul' }] })).status, 409);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM drivers WHERE orgId = ? AND name = ?').get(broker, 'Raul').n, 0);
  // a shipper or carrier still adds its own drivers
  assert.equal((await (await login('ship@test.example'))('POST', '/api/drivers', { name: 'Own Fleet Olga' })).status, 201);
});

test('a carrier enters a load for a broker that approved it: it lands in the broker’s account as the broker’s own load', async () => {
  const brk = org('Relay Broker Inc', 'broker'), car = org('Hauls For Brokers LLC', 'carrier'), stranger = org('Never Approved LLC', 'broker');
  createUser({ email: 'rb@test.example', name: 'RB Admin', role: 'admin', password: PW, orgId: brk });
  createUser({ email: 'hfb@test.example', name: 'HFB Dispatch', role: 'admin', password: PW, orgId: car });
  const LF = require('../loadfields');
  LF.setLabel(brk, 'poNumber', 'Load #', 'test'); LF.setLabel(brk, 'loadNumber', 'PO #', 'test');   // Callahan-style numbering
  const cust = id(); db.prepare('INSERT INTO customers (id, ownerOrgId, name, createdAt) VALUES (?,?,?,?)').run(cust, brk, 'Relay Broker Inc', Date.now());
  const carApi = await login('hfb@test.example'), brkApi = await login('rb@test.example');
  assert.deepEqual((await carApi('GET', '/api/loads/create-for')).body.companies, [], 'nobody approved it yet');
  assert.equal((await carApi('POST', '/api/loads', { poNumber: '125890', forOrgId: brk })).status, 403, 'not on the approved list');
  db.prepare('INSERT INTO broker_carriers (brokerId, carrierId, createdAt) VALUES (?,?,?)').run(brk, car, Date.now());
  assert.deepEqual((await carApi('GET', '/api/loads/create-for')).body.companies.map(c => c.name), ['Relay Broker Inc']);
  assert.equal((await carApi('POST', '/api/loads', { poNumber: '1', forOrgId: stranger })).status, 403, 'only brokers that approved it');
  assert.equal((await brkApi('POST', '/api/loads', { poNumber: '2', forOrgId: brk })).status, 403, 'only carriers use it');

  const c = await carApi('POST', '/api/loads', { poNumber: '125890', loadNumber: '8442780 / 2088831', customer: 'relay broker inc', forOrgId: brk, podMode: 'paper', origin: 'Plumerville, AR', destination: 'Pacific, MO' });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const row = db.prepare('SELECT * FROM loads WHERE id = ?').get(c.body.load.id);
  assert.deepEqual([row.orgId, row.carrierId, row.carrierName, row.status, row.poNumber, row.customerId, row.podMode],
    [brk, car, 'Hauls For Brokers LLC', 'assigned', '125890-0', cust, 'paper'], 'the broker’s load, its "-0" numbering, its customer');
  assert.equal(row.pickupPo, '8442780 / 2088831', 'the broker’s "PO #" is the pickup PO');
  const ev = db.prepare('SELECT type, detail FROM load_events WHERE loadId = ? ORDER BY createdAt').all(row.id);
  assert.ok(ev.some(e => e.type === 'created' && /entered by the carrier Hauls For Brokers LLC for Relay Broker Inc/.test(e.detail)), JSON.stringify(ev));
  // Both see it; the broker owns it (can edit), the carrier sees it as its hauled load
  assert.ok((await brkApi('GET', '/api/loads?po=125890')).body.results.some(l => l.id === row.id), 'in the broker’s list');
  assert.ok((await carApi('GET', '/api/loads?po=125890')).body.results.some(l => l.id === row.id), 'in the carrier’s list');
  assert.equal((await brkApi('PUT', '/api/loads/' + row.id, { consignee: 'Pacific DC' })).status, 200, 'broker edits it as its own');
  // Customer: the broker sees its shipper; the carrier's office and its driver see the broker
  db.prepare('UPDATE loads SET customer = ? WHERE id = ?').run('DOMAN LUMBER', row.id);
  assert.equal((await brkApi('GET', '/api/loads/' + row.id)).body.load.customer, 'DOMAN LUMBER');
  assert.equal((await carApi('GET', '/api/loads/' + row.id)).body.load.customer, 'Relay Broker Inc');
  const d = (await carApi('POST', '/api/drivers', { name: 'Hfb Driver' })).body.driver;
  assert.equal((await carApi('POST', `/api/loads/${row.id}/assign-driver`, { driverId: d.id })).status, 200);
  const drv = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token);
  const card = (await drv('GET', '/api/drivers/my-loads')).body.loads.find(x => x.loadId === row.id);
  assert.deepEqual([card && card.customerName, card && card.customerId], ['Relay Broker Inc', null], 'driver’s phone shows the broker');
  // No duplicates: the carrier again (either form), or the broker/its system sending 125890-0, gets the same load
  const again = await carApi('POST', '/api/loads', { poNumber: '125890-0', forOrgId: brk });
  assert.deepEqual([again.body.existed, again.body.load.id], [true, row.id]);
  const fms = await brkApi('POST', '/api/loads', { poNumber: '125890-0' });
  assert.deepEqual([fms.body.existed, fms.body.load.id], [true, row.id], 'the broker’s own create finds it');
  const bare = await brkApi('POST', '/api/loads', { poNumber: '125890' });
  assert.deepEqual([bare.body.existed, bare.body.load.id], [true, row.id], 'with or without -0');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM loads WHERE orgId = ? AND poNumber LIKE ?').get(brk, '125890%').n, 1);
  // A load the broker already has with nobody (or someone else) on it can't be claimed by typing its number
  const own = await brkApi('POST', '/api/loads', { poNumber: '125891-0' });
  const claim = await carApi('POST', '/api/loads', { poNumber: '125891', forOrgId: brk });
  assert.equal(claim.status, 409); assert.match(claim.body.error, /already has load 125891-0/);
  assert.equal(db.prepare('SELECT carrierId FROM loads WHERE id = ?').get(own.body.load.id).carrierId, null, 'untouched');
  // The carrier's own loads still work as before
  const mine = await carApi('POST', '/api/loads', { poNumber: 'OWN-1' });
  assert.deepEqual([db.prepare('SELECT orgId, carrierId FROM loads WHERE id = ?').get(mine.body.load.id)].map(r => [r.orgId, r.carrierId])[0], [car, car]);
  // Connector: for_company by name or MC #
  db.prepare('UPDATE orgs SET mcNumber = ? WHERE id = ?').run('MC555123', brk);
  const call = mcpToken('hfb@test.example');
  const t = await call('create_load', { po_number: '125892', for_company: 'MC 555123', customer: 'Relay Broker Inc', delivery: 'paper' });
  assert.equal(t.err, false, JSON.stringify(t.out));
  const r2 = db.prepare('SELECT orgId, carrierId, poNumber, customerId FROM loads WHERE poNumber = ?').get('125892-0');
  assert.deepEqual([r2.orgId, r2.carrierId, r2.customerId], [brk, car, cust]);
  const bad = await call('create_load', { po_number: '125893', for_company: 'Nobody Freight' });
  assert.equal(bad.err, true); assert.match(JSON.stringify(bad.out), /Relay Broker Inc/);
});

test('driver PINs off: Claude’s tools say so, and a driver who tapped their link counts as having opened it', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Allan Nopin', phone: '816-555-0192' })).body.driver;
  assert.deepEqual([d.pinsOn, d.openedLink], [false, false], 'not tapped yet');
  const call = mcpToken('ship@test.example');
  assert.equal((await call('list_drivers', { search: 'Allan Nopin' })).out.drivers[0].opened_link, false);
  const go = await fetch(B + '/go/' + d.link.split('/go/')[1], { redirect: 'manual' });
  await fetch(B + go.headers.get('location'));
  const ld = (await call('list_drivers', { search: 'Allan Nopin' })).out.drivers[0];
  assert.equal(ld.opened_link, true, 'a tap is an open: there is no PIN to make');
  assert.ok(ld.link_first_tapped);
  assert.equal((await api('GET', '/api/drivers')).body.drivers.find(x => x.id === d.id).openedLink, true);
  // The tool text and server instructions tell Claude there is no PIN
  const mcpSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'mcp.js'), 'utf8');
  assert.ok(!/opened_link = they opened their link and made their PIN/.test(mcpSrc), 'old PIN wording gone');
  const listed = await (async () => {
    const u = db.prepare('SELECT id FROM users WHERE email = ?').get('ship@test.example');
    const t = 'test_' + crypto.randomBytes(12).toString('hex');
    db.prepare("INSERT INTO oauth_tokens (tokenHash, kind, clientId, userId, expiresAt, createdAt) VALUES (?, 'access', ?, ?, ?, ?)").run(crypto.createHash('sha256').update(t).digest('hex'), 'test-client-pins', u.id, Date.now() + 3600e3, Date.now());
    const h = { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    const init = await (await fetch(B + '/mcp', { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) })).json();
    const tools = await (await fetch(B + '/mcp', { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) })).json();
    return { instructions: init.result.instructions, tools: tools.result.tools };
  })();
  assert.match(listed.instructions, /Driver PINs are OFF/);
  const desc = n => listed.tools.find(t => t.name === n).description;
  assert.match(desc('list_drivers'), /PINs are OFF/); assert.match(desc('list_drivers'), /Never tell the user a driver is stuck on/);
  assert.doesNotMatch(desc('add_drivers'), /set their own PIN/);
  assert.doesNotMatch(desc('update_driver'), /reset their PIN \(own drivers only\)/);
});

test('the shipper’s BOL scanned from a load’s card goes on that load, not a new "PO.1" load; another company’s load is refused', async () => {
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.create(); doc.addPage([612, 792]); const pdf = Buffer.from(await doc.save());
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Shipper Bol Driver' })).body.driver;
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  const l = (await api('POST', '/api/loads', { poNumber: 'SBOL-1' })).body.load;
  await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id });
  const send = (loadId, cid) => fetch(B + '/api/pods/ingest', { method: 'POST', body: pdf, headers: { 'X-Api-Key': tok, 'Content-Type': 'application/pdf',
    'X-POD-PO': 'SBOL-1', 'X-POD-Status': 'prepared', 'X-POD-Build': 'dispatch', 'X-POD-LoadId': loadId, 'X-POD-ClientId': cid, 'X-POD-Name': 'PO SBOL-1' } }).then(r => r.json());
  const r = await send(l.id, 'sbol-1');
  assert.deepEqual([r.loadId, r.poNumber, r.poRenamed], [l.id, 'SBOL-1', false], JSON.stringify(r));
  assert.equal(db.prepare('SELECT status FROM pods WHERE id = ?').get(r.podId).status, 'awaiting_build');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM loads WHERE poNumber LIKE 'SBOL-1.%'").get().n, 0, 'no PO.1 load');
  // a load id from a company this driver isn't on: falls back to the old new-load hand-off, never onto that load
  const other = id(); db.prepare(`INSERT INTO loads (id, orgId, poNumber, status, createdAt) VALUES (?,?,?,'open',?)`).run(other, broker, 'SBOL-1', Date.now());
  const r2 = await send(other, 'sbol-2');
  assert.notEqual(r2.loadId, other);
  // without a load id (Upload BOL for dispatch from the home screen) a taken PO still becomes its own load
  const r3 = await fetch(B + '/api/pods/ingest', { method: 'POST', body: Buffer.concat([pdf, Buffer.from(' ')]), headers: { 'X-Api-Key': tok, 'Content-Type': 'application/pdf',
    'X-POD-PO': 'SBOL-1', 'X-POD-Status': 'prepared', 'X-POD-Build': 'dispatch', 'X-POD-ClientId': 'sbol-3', 'X-POD-Name': 'PO SBOL-1' } }).then(x => x.json());
  assert.equal(r3.poRenamed, true);
});

test('a driver upload renamed to "PO.1" that still lands on the existing load (by load #) keeps that load’s PO, and the driver card shows the load’s PO', async () => {
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.create(); doc.addPage([612, 792]); const pdf = Buffer.from(await doc.save());
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Load Number Driver' })).body.driver;
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  const l = (await api('POST', '/api/loads', { poNumber: 'LNUM-1', loadNumber: 'LN-TEST-9' })).body.load;
  await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id });
  const r = await fetch(B + '/api/pods/ingest', { method: 'POST', body: pdf, headers: { 'X-Api-Key': tok, 'Content-Type': 'application/pdf',
    'X-POD-PO': 'LNUM-1', 'X-POD-Load': 'LN-TEST-9', 'X-POD-Status': 'prepared', 'X-POD-Build': 'dispatch', 'X-POD-ClientId': 'lnum-1', 'X-POD-Name': 'PO LNUM-1' } }).then(x => x.json());
  assert.equal(r.loadId, l.id, 'matched the existing load by its load #');
  assert.deepEqual([r.poNumber, r.poRenamed], ['LNUM-1', false], 'on the existing load: its PO, not "renamed"');
  assert.equal(db.prepare('SELECT poNumber FROM pods WHERE id = ?').get(r.podId).poNumber, 'LNUM-1');
  // a document carrying another PO on the load: the card still shows the load's own PO
  db.prepare('UPDATE pods SET poNumber = ? WHERE loadId = ?').run('LNUM-1.1', l.id);
  const mine = await fetch(B + '/api/drivers/my-loads', { headers: { 'X-Api-Key': tok } }).then(x => x.json());
  const rowsForLoad = (mine.loads || []).filter(x => x.loadId === l.id);
  assert.ok(rowsForLoad.length, JSON.stringify(mine).slice(0, 300));
  assert.ok(rowsForLoad.every(x => x.poNumber === 'LNUM-1'), JSON.stringify(rowsForLoad.map(x => x.poNumber)));
});

test('a driver issue on a broker’s load alerts the broker and the carrier’s dispatchers, never the broker’s customer', () => {
  const { issueRecipients } = require('../drivers');
  const cust = shipper, brk = broker, car = carrier;
  if (!db.prepare('SELECT 1 FROM users WHERE email = ?').get('car-iss@test.example')) createUser({ email: 'car-iss@test.example', name: 'Carrier Dispatch', role: 'admin', password: PW, orgId: carrier });
  const keep = db.prepare('SELECT id, checkOnEmails FROM orgs WHERE id IN (?,?,?)').all(cust, brk, car);
  const setCO = (o, v) => db.prepare('UPDATE orgs SET checkOnEmails = ? WHERE id = ?').run(v, o);
  setCO(cust, 'shipper-desk@cust.example'); setCO(brk, 'checkon@broker.example'); setCO(car, 'office@carrier.example');
  const l = id();
  db.prepare(`INSERT INTO loads (id, orgId, brokerId, carrierId, poNumber, status, createdAt) VALUES (?,?,?,?,?,'assigned',?)`).run(l, cust, brk, car, 'ISS-BRK-1', Date.now());
  const addD = (org, email) => { const u = db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
    db.prepare('INSERT INTO load_dispatchers (loadId, orgId, userId, setBy, setAt) VALUES (?,?,?,?,?)').run(l, org, u, 'test', Date.now()); };
  addD(cust, 'ship@test.example'); addD(brk, 'brk@test.example'); addD(car, 'car-iss@test.example');
  try {
    const to = issueRecipients(db.prepare('SELECT * FROM loads WHERE id = ?').get(l)).sort();
    assert.deepEqual(to, ['brk@test.example', 'car-iss@test.example', 'checkon@broker.example'].sort(), JSON.stringify(to));
    // a company's own load (no broker): its own check-on contacts
    const own = id();
    db.prepare(`INSERT INTO loads (id, orgId, poNumber, status, createdAt) VALUES (?,?,?,'assigned',?)`).run(own, brk, 'ISS-OWN-1', Date.now());
    assert.deepEqual(issueRecipients(db.prepare('SELECT * FROM loads WHERE id = ?').get(own)), ['checkon@broker.example']);
  } finally { keep.forEach(k => setCO(k.id, k.checkOnEmails)); }
});

test('the driver’s full photo: sent after the document with its client id, opened by dispatch, deleted after 60 days', async () => {
  const { PDFDocument } = require('pdf-lib');
  const mk = async () => { const d = await PDFDocument.create(); d.addPage([300, 400]); return Buffer.from(await d.save()); };
  const pdf = await mk(), full = Buffer.concat([await mk(), Buffer.from('\n%full')]);
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Full Photo Driver' })).body.driver;
  const tok = db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token;
  const up = await fetch(B + '/api/pods/ingest', { method: 'POST', body: pdf, headers: { 'X-Api-Key': tok, 'Content-Type': 'application/pdf',
    'X-POD-PO': 'FULL-1', 'X-POD-Status': 'prepared', 'X-POD-ClientId': 'full-cid-1', 'X-POD-Name': 'PO FULL-1' } }).then(r => r.json());
  const send = (cid, body = full) => fetch(B + '/api/pods/' + up.podId + '/full-photo', { method: 'POST', body, headers: { 'X-Api-Key': tok, 'Content-Type': 'application/pdf', 'X-POD-ClientId': cid } });
  assert.equal((await send('someone-else')).status, 404, 'only the phone that sent the document');
  assert.equal((await send('full-cid-1', Buffer.from('not a pdf at all, just text here for the check'))).status, 400);
  assert.equal((await send('full-cid-1')).status, 200);
  const row = db.prepare('SELECT photoFullFile, photoFullAt FROM pods WHERE id = ?').get(up.podId);
  assert.ok(row.photoFullFile && fs.existsSync(row.photoFullFile));
  // dispatch sees it on the load and can open it; a driver link can't
  const one = (await api('GET', `/api/loads/${up.loadId}`)).body;
  assert.equal(one.pods.find(p => p.id === up.podId).hasFullPhoto, 1);
  const cookie = (await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'ship@test.example', password: PW }) })).headers.get('set-cookie');
  const got = await fetch(B + '/api/pods/' + up.podId + '/full-photo', { headers: { cookie } });
  assert.equal(got.status, 200); assert.ok(Buffer.from(await got.arrayBuffer()).equals(full));
  assert.equal((await fetch(B + '/api/pods/' + up.podId + '/full-photo', { headers: { 'X-Api-Key': tok } })).status, 401);
  // 60 days on: gone
  const { purgeFullPhotos } = require('../pods');
  assert.ok(purgeFullPhotos(Date.now() + 61 * 86400000) >= 1);
  assert.equal(fs.existsSync(row.photoFullFile), false);
  assert.equal(db.prepare('SELECT photoFullFile FROM pods WHERE id = ?').get(up.podId).photoFullFile, null);
});

test('Text link that the driver’s phone company refuses shows as not delivered: on the button (text-status) and under the driver on the load', async () => {
  const brk = await login('brk@test.example');
  const drv = id(), lid = id();
  db.prepare('INSERT INTO drivers (id, orgId, name, phone, token, active, createdAt) VALUES (?,?,?,?,?,1,?)').run(drv, broker, 'Kip Refused', '515-555-0142', 'drv_' + id(), Date.now());
  db.prepare(`INSERT INTO loads (id, orgId, loadNumber, poNumber, status, assignedDriverId, driverName, createdAt) VALUES (?,?,?,?,'assigned',?,?,?)`)
    .run(lid, broker, '125868T', '125868T-0', drv, 'Kip Refused', Date.now());
  const r = await brk('POST', '/api/drivers/' + drv + '/text-link', {});
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.sid, 'the button gets the text id to check on');
  const st = () => brk('GET', '/api/drivers/text-status/' + r.body.sid);
  assert.deepEqual([(await st()).body.final, (await st()).body.failed], [false, false], 'still on its way');
  // the load screen says it was texted and is waiting
  assert.equal((await brk('GET', '/api/loads/' + lid)).body.driverInfo.lastText.status, 'queued');
  // Twilio: their phone company refused it (30003)
  const url = B + '/api/twilio/status', fields = { MessageSid: r.body.sid, MessageStatus: 'undelivered', ErrorCode: '30003' };
  const sig = crypto.createHmac('sha1', 'tok-test').update(url + Object.keys(fields).sort().map(k => k + fields[k]).join('')).digest('base64');
  assert.equal((await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig }, body: new URLSearchParams(fields).toString() })).status, 200);
  const t = (await st()).body;
  assert.equal(t.final, true); assert.equal(t.failed, true); assert.equal(t.delivered, false);
  assert.match(t.why, /blocks texts from toll-free numbers/);
  const lt = (await brk('GET', '/api/loads/' + lid)).body.driverInfo.lastText;
  assert.equal(lt.failed, true); assert.match(lt.why, /phone company didn’t accept it/);
  // the load history still gets the line
  assert.match(db.prepare('SELECT detail FROM load_events WHERE loadId = ? ORDER BY createdAt DESC').get(lid).detail, /NOT delivered to Kip Refused \(515-555-0142\)/);
  // another company can't read how our text went
  assert.equal((await (await login('ship@test.example'))('GET', '/api/drivers/text-status/' + r.body.sid)).status, 404);
  assert.equal((await brk('GET', '/api/drivers/text-status/SMnope')).status, 404);
});

test('paper BOL for the driver: dispatch puts it on a paper load, only that load\'s driver opens it from Load info; not on ePOD loads', async () => {
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.create(); doc.addPage([612, 792]); const pdf = Buffer.from(await doc.save());
  const api = await login('ship@test.example');
  const lr = await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'ship@test.example', password: PW }) });
  const cookie = (lr.headers.get('set-cookie') || '').split(';')[0];
  const put = (loadId, body, name) => fetch(B + `/api/loads/${loadId}/paper-bol`, { method: 'PUT', body, headers: { cookie, 'Content-Type': 'application/pdf', 'X-Filename': encodeURIComponent(name || 'BOL 900.pdf') } });
  const d = (await api('POST', '/api/drivers', { name: 'Bol Driver' })).body.driver, other = (await api('POST', '/api/drivers', { name: 'Other Driver' })).body.driver;
  const tok = id => db.prepare('SELECT token FROM drivers WHERE id = ?').get(id).token;
  const l = (await api('POST', '/api/loads', { poNumber: 'PBOL-1', podMode: 'paper' })).body.load;
  await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id });
  const mine = async () => (await asDriver(tok(d.id))('GET', '/api/drivers/my-loads')).body.loads.find(x => x.loadId === l.id);
  assert.equal((await mine()).paperBolUrl, null, 'none yet');
  assert.equal((await put(l.id, Buffer.from('not a pdf'))).status, 400, 'PDFs only');
  const ok = await put(l.id, pdf); assert.equal(ok.status, 200); assert.equal((await ok.json()).name, 'BOL 900.pdf');
  const url = (await mine()).paperBolUrl;
  assert.equal(url, `/api/drivers/my-loads/${l.id}/bol.pdf`);
  // the driver opens it with their link's cookie (a plain link on the phone) or the app's key
  const open = await fetch(B + url, { headers: { cookie: 'hp_driver_key=' + tok(d.id) } });
  assert.equal(open.status, 200); assert.equal(open.headers.get('content-type'), 'application/pdf'); assert.equal(Buffer.from(await open.arrayBuffer()).length, pdf.length);
  assert.match((await fetch(B + url + '?download=1', { headers: { 'X-Api-Key': tok(d.id) } })).headers.get('content-disposition'), /^attachment; filename="BOL 900\.pdf"/);
  assert.equal((await fetch(B + url, { headers: { 'X-Api-Key': tok(other.id) } })).status, 404, 'another driver can\'t open it');
  assert.equal((await fetch(B + url)).status, 401, 'no link, no BOL');
  assert.ok((await api('GET', `/api/loads/${l.id}/history`)).body.events.some(e => /BOL added for the driver/.test(e.detail)), 'noted on the load');
  // a second load gets its own BOL, never this one's
  const l2 = (await api('POST', '/api/loads', { poNumber: 'PBOL-2', podMode: 'paper' })).body.load;
  await api('POST', `/api/loads/${l2.id}/assign-driver`, { driverId: d.id });
  const doc2 = await PDFDocument.create(); doc2.addPage([300, 300]); doc2.addPage([300, 300]); const pdf2 = Buffer.from(await doc2.save());
  assert.equal((await put(l2.id, pdf2, 'BOL two.pdf')).status, 200);
  assert.equal(Buffer.from(await (await fetch(B + url, { headers: { 'X-Api-Key': tok(d.id) } })).arrayBuffer()).length, pdf.length, 'the first load still has its own');
  assert.equal(Buffer.from(await (await fetch(B + `/api/drivers/my-loads/${l2.id}/bol.pdf`, { headers: { 'X-Api-Key': tok(d.id) } })).arrayBuffer()).length, pdf2.length);
  // taken off: gone from the phone
  assert.equal((await fetch(B + `/api/loads/${l.id}/paper-bol`, { method: 'DELETE', headers: { cookie } })).status, 200);
  assert.equal((await mine()).paperBolUrl, null);
  assert.equal((await fetch(B + url, { headers: { 'X-Api-Key': tok(d.id) } })).status, 404);
  // an ePOD load's BOL is set up for signatures instead
  const e = (await api('POST', '/api/loads', { poNumber: 'PBOL-E', podMode: 'epod' })).body.load;
  assert.equal((await put(e.id, pdf)).status, 400);
  // another company can't put one on our load
  const brk = await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'brk@test.example', password: PW }) });
  assert.equal((await fetch(B + `/api/loads/${l.id}/paper-bol`, { method: 'PUT', body: pdf, headers: { cookie: (brk.headers.get('set-cookie') || '').split(';')[0], 'Content-Type': 'application/pdf' } })).status, 404);
});

// Instant updates for HaulProofFMS: a nudge right after a load changes (hooks.js)
const hookHits = [];
const HOOK_PORT = PORT + 1500;
const hookFake = http.createServer((req, res) => { let body = ''; req.on('data', c => body += c); req.on('end', () => { hookHits.push({ sig: req.headers['x-haulproof-signature'], body }); res.writeHead(200); res.end('{}'); }); }).listen(HOOK_PORT, '127.0.0.1');
test.after(() => hookFake.close());
test('instant updates: a connected app registers its address and gets one signed "load changed" nudge per burst, without load data', async () => {
  const api = await login('brk@test.example');
  const url = `http://127.0.0.1:${HOOK_PORT}/hp`, secret = crypto.randomBytes(24).toString('hex');
  assert.equal((await api('PUT', '/api/hooks', { url: 'http://evil.example/x', secret })).status, 400, 'https only');
  assert.equal((await api('PUT', '/api/hooks', { url, secret: 'short' })).status, 400, 'a real secret');
  const reg = await api('PUT', '/api/hooks', { url, secret }); assert.equal(reg.status, 200, JSON.stringify(reg.body));
  const l = (await api('POST', '/api/loads', { poNumber: 'HOOK-1' })).body.load;
  await api('PUT', `/api/loads/${l.id}`, { instructions: 'Call ahead' });
  for (let i = 0; i < 40 && !hookHits.length; i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 400));
  const mine = hookHits.filter(h => JSON.parse(h.body).loadId === l.id);
  assert.equal(mine.length, 1, 'one nudge for the burst');
  const b = JSON.parse(mine[0].body);
  assert.equal(b.event, 'load.changed'); assert.equal(b.poNumber, 'HOOK-1');
  assert.deepEqual(Object.keys(b).sort(), ['at', 'event', 'loadId', 'poNumber', 'types']);
  assert.equal(mine[0].sig, 'sha256=' + crypto.createHmac('sha256', secret).update(mine[0].body).digest('hex'), 'signed with the app\'s secret');
  // another company's load: no nudge to this company
  const ship = await login('ship@test.example');
  hookHits.length = 0;
  await ship('POST', '/api/loads', { poNumber: 'HOOK-OTHER' });
  await new Promise(r => setTimeout(r, 600));
  assert.equal(hookHits.length, 0);
  assert.equal((await api('GET', '/api/hooks')).body.hooks.length, 1);
  assert.equal((await api('DELETE', '/api/hooks', { url })).body.removed, 1);
});

test('driver load list carries each load\'s pickup and delivery dates, so the phone shows them and lists loads by pickup', async () => {
  const api = await login('ship@test.example');
  const d = (await api('POST', '/api/drivers', { name: 'Dated Driver' })).body.driver;
  const drv = asDriver(db.prepare('SELECT token FROM drivers WHERE id = ?').get(d.id).token);
  const later = (await api('POST', '/api/loads', { poNumber: 'DATE-LATER', podMode: 'paper' })).body.load;
  const sooner = (await api('POST', '/api/loads', { poNumber: 'DATE-SOONER', podMode: 'paper' })).body.load;
  db.prepare('UPDATE loads SET pickupAt = ?, deliveryDate = ? WHERE id = ?').run(Date.UTC(2026, 11, 20, 14), '2026-12-21', later.id);
  db.prepare('UPDATE loads SET pickupAt = ?, deliveryDate = ? WHERE id = ?').run(Date.UTC(2026, 11, 18, 14), '2026-12-18', sooner.id);
  for (const l of [later, sooner]) await api('POST', `/api/loads/${l.id}/assign-driver`, { driverId: d.id });
  const mine = (await drv('GET', '/api/drivers/my-loads')).body.loads;
  const s = mine.find(x => x.loadId === sooner.id), l2 = mine.find(x => x.loadId === later.id);
  assert.equal(s.pickupAt, Date.UTC(2026, 11, 18, 14)); assert.equal(s.deliveryDate, '2026-12-18');
  assert.equal(l2.deliveryDate, '2026-12-21');
  // the phone draws the dates and sorts by pickup (haulproof_driver.html)
  const app = fs.readFileSync(path.join(__dirname, '..', 'haulproof_driver.html'), 'utf8');
  assert.match(app, /function ldDates\(g\)/); assert.match(app, /groups\.sort\(function\(a,b\)\{ if\(a\._sent!==b\._sent\)/);
});

test('shared signed BOLs: a view-only company sees only signed BOLs on the owner\'s loads that match the rule, only while it is on, and can change nothing', async () => {
  const brk = await login('brk@test.example'), shp = await login('ship@test.example');
  const file = path.join(DATA_DIR, 'shared-bol.pdf'); fs.writeFileSync(file, '%PDF-1.4\n% shared\n%%EOF\n');
  const mkLoad = (owner, po, customer, origin, status) => {
    const l = id(), p = id();
    db.prepare(`INSERT INTO loads (id, orgId, poNumber, customer, origin, destination, status, createdAt) VALUES (?,?,?,?,?,'Le Sueur, MN','assigned',?)`).run(l, owner, po, customer, origin, Date.now());
    db.prepare("INSERT INTO pods (id, orgId, loadId, poNumber, stopNumber, docType, filename, filepath, status, signedAt, uploadedAt, fields) VALUES (?,?,?,?,1,'BOL','b.pdf',?,?,?,?,'[]')").run(p, owner, l, po, file, status, Date.now(), Date.now());
    return p;
  };
  const yes = mkLoad(broker, 'SH-DSM', 'BIMEDA INC', 'Des Moines, IA', 'signed');
  const otherCity = mkLoad(broker, 'SH-LEX', 'BIMEDA INC', 'Lexington, KY', 'signed');
  const otherCust = mkLoad(broker, 'SH-OTH', 'SOMEONE ELSE', 'Des Moines, IA', 'signed');
  const unsigned = mkLoad(broker, 'SH-UNS', 'BIMEDA INC', 'Des Moines, IA', 'prepared');
  const notOurs = mkLoad(shipper, 'SH-NOT', 'BIMEDA INC', 'Des Moines, IA', 'signed');
  // a rule needs a customer, pickup or delivery
  assert.equal((await brk('POST', '/api/doc-shares', { company: 'Diamond Animal Health' })).status, 400);
  // only admins write rules
  const made = await brk('POST', '/api/doc-shares', { company: 'Diamond Animal Health', customer: 'bimeda inc', pickup: 'des moines', logins: [{ email: 'ninette@diamond.example', name: 'Ninette' }] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.companyCreated, true); assert.equal(made.body.logins[0].emailed, true);
  assert.equal(made.body.share.documents, 1);
  const viewerOrg = db.prepare("SELECT * FROM orgs WHERE name = 'Diamond Animal Health'").get();
  assert.equal(viewerOrg.kind, 'viewer');
  db.prepare('UPDATE users SET passHash = ?, mustChangePassword = 0 WHERE email = ?').run(require('bcryptjs').hashSync(PW, 4), 'ninette@diamond.example');
  const view = await login('ninette@diamond.example');
  const docs = (await view('GET', '/api/doc-shares/documents')).body.results;
  assert.deepEqual(docs.map(d => d.poNumber), ['SH-DSM']);
  const fileOf = async (pid) => (await fetch(B + '/api/pods/' + pid + '/file', { headers: { cookie: (await (await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'ninette@diamond.example', password: PW }) })).headers.get('set-cookie')).split(';')[0] } })).status;
  assert.equal(await fileOf(yes), 200);
  for (const p of [otherCity, otherCust, unsigned, notOurs]) assert.equal(await fileOf(p), 404, 'not shared: ' + p);
  // view-only: no loads of its own, and it can't change anything
  assert.equal(((await view('GET', '/api/loads')).body.results || []).length, 0);
  assert.equal((await view('POST', '/api/loads', { poNumber: 'NOPE' })).status, 403);
  assert.equal((await view('POST', '/api/doc-shares', { company: 'X', customer: 'BIMEDA INC' })).status, 403);
  // another company can't see or touch the rule
  assert.equal((await shp('PUT', '/api/doc-shares/' + made.body.share.id, { active: false })).status, 404);
  assert.equal(((await shp('GET', '/api/doc-shares')).body.shares || []).length, 0);
  // the connector lists it; turned off, access stops right away
  const call = mcpToken('brk@test.example');
  const listed = await call('list_bol_shares', {});
  assert.equal(listed.err, false, JSON.stringify(listed.out)); assert.equal(listed.out.rules[0].company, 'Diamond Animal Health'); assert.equal(listed.out.rules[0].pickup, 'des moines');
  const off = await call('change_bol_share', { rule: 'Diamond Animal Health', active: false });
  assert.equal(off.err, false, JSON.stringify(off.out)); assert.equal(off.out.rule.on, false);
  assert.equal((await view('GET', '/api/doc-shares/documents')).body.results.length, 0);
  assert.equal(await fileOf(yes), 404);
  // a start date after the BOL was signed hides it too
  await call('change_bol_share', { rule: 'Diamond Animal Health', active: true, from: '2099-01-01' });
  assert.equal((await view('GET', '/api/doc-shares/documents')).body.results.length, 0);
  await call('change_bol_share', { rule: 'Diamond Animal Health', from: '' });
  assert.equal((await view('GET', '/api/doc-shares/documents')).body.results.length, 1);
  const hist = db.prepare("SELECT detail FROM load_events WHERE orgId = ? AND detail LIKE '%Diamond%'").all(broker).map(e => e.detail).join('\n');
  assert.match(hist, /Signed BOLs shared with Diamond Animal Health: customer bimeda inc, pickup "des moines"/);
});
