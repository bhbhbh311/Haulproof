// Samsara truck GPS: a carrier's token is saved (checked, encrypted), the load's truck is matched from its Truck #, and
// the poll turns the truck's position into arrive / leave times at the pickup and the delivery. Samsara and the
// geocoders are faked locally. Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { spawn } = require('child_process');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-samsara-'));
process.env.DATA_DIR = DATA_DIR;
const PORT = 4100 + Math.floor(Math.random() * 400);
const FAKE = PORT + 600;
const B = `http://127.0.0.1:${PORT}`;
const PW = crypto.randomBytes(9).toString('hex');
const GOOD = 'samsara_api_' + crypto.randomBytes(16).toString('hex');

// Fake Samsara + Census geocoder
const SPRINGFIELD = { lat: 37.2090, lng: -93.2923 }, JOPLIN = { lat: 37.0842, lng: -94.5133 }, TULSA = { lat: 36.154, lng: -95.993 };
let truck = { ...TULSA, speed: 55 };
const calls = [];
const fake = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  calls.push(u.pathname);
  const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/geocoder/locations/onelineaddress') {
    const a = u.searchParams.get('address') || '';
    const p = /Main/.test(a) ? SPRINGFIELD : /Elm/.test(a) ? JOPLIN : null;
    return json(200, { result: { addressMatches: p ? [{ coordinates: { x: p.lng, y: p.lat } }] : [] } });
  }
  if (u.pathname === '/search') return json(200, []);
  if (req.headers.authorization !== 'Bearer ' + GOOD) return json(401, { message: 'unauthorized' });
  if (u.pathname === '/fleet/vehicles') return json(200, { data: [{ id: '281', name: 'Truck 1042', licensePlate: 'MO1' }, { id: '282', name: '1043' }], pagination: { hasNextPage: false } });
  if (u.pathname === '/fleet/vehicles/locations') {
    const ids = (u.searchParams.get('vehicleIds') || '').split(',');
    return json(200, { data: ids.filter(i => i === '281' || i === '282').map(id => ({ id, name: id, location: { time: new Date().toISOString(), latitude: truck.lat, longitude: truck.lng, speed: truck.speed, reverseGeo: { formattedLocation: 'Somewhere, OK' } } })) });
  }
  json(404, {});
}).listen(FAKE, '127.0.0.1');

const { db } = require('../db');
const { createUser } = require('../auth');
const id = () => crypto.randomUUID();
function org(name, kind) { const o = id(); db.prepare('INSERT INTO orgs (id, name, kind, deviceKey, createdAt) VALUES (?,?,?,?,?)').run(o, name, kind, 'dk_' + crypto.randomBytes(12).toString('hex'), Date.now()); return o; }
const shipper = org('Sam Shipper', 'customer');
const other = org('Other Broker', 'broker');
const carrier = org('Sam Carrier', 'carrier');
createUser({ email: 'sam@test.example', name: 'Sam Admin', role: 'admin', password: PW, orgId: shipper });
createUser({ email: 'other@test.example', name: 'Other', role: 'admin', password: PW, orgId: other });
createUser({ email: 'root@test.example', name: 'Root', role: 'superadmin', password: PW, orgId: null });

let server;
test.before(async () => {
  server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), stdio: 'ignore',
    env: { ...process.env, DATA_DIR, PORT: String(PORT), JWT_SECRET: 'test-only-' + PW, SAMSARA_BASE: 'http://127.0.0.1:' + FAKE, GEOCODER_BASE: 'http://127.0.0.1:' + FAKE, NOMINATIM_BASE: 'http://127.0.0.1:' + FAKE, SAMSARA_POLL_MS: '3600000' } });
  for (let i = 0; i < 160; i++) { try { const r = await fetch(B + '/api/app-version'); if (r.ok) return; } catch (e) {} await new Promise(r => setTimeout(r, 250)); }
  throw new Error('server did not start');
});
test.after(() => { if (server) server.kill(); fake.close(); });

async function login(email) {
  const r = await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: PW }) });
  assert.equal(r.status, 200, 'login');
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return async (method, url, body) => {
    const x = await fetch(B + url, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: x.status, body: await x.json().catch(() => ({})) };
  };
}

test('Samsara: token checked and kept encrypted, truck matched from Truck #, arrive/leave times filled from GPS', async () => {
  const api = await login('sam@test.example'), root = await login('root@test.example'), oth = await login('other@test.example');
  const l = (await api('POST', '/api/loads', { poNumber: 'SAM-1' })).body.load;
  db.prepare(`UPDATE loads SET carrierId = ?, carrierName = 'Sam Carrier', truck = '1042' WHERE id = ?`).run(carrier, l.id);
  const info = await api('PUT', '/api/loads/' + l.id + '/load-info', { loadInfo: { stops: [
    { type: 'pickup', name: 'Shipper', addr: '100 Main St', city: 'Springfield', state: 'MO', zip: '65801' },
    { type: 'delivery', name: 'Receiver', addr: '200 Elm St', city: 'Joplin', state: 'MO', zip: '64801' }] } });
  assert.equal(info.status, 200);

  // Not connected yet; the load's company may connect it
  let s = (await api('GET', '/api/samsara/loads/' + l.id)).body;
  assert.equal(s.connected, false); assert.equal(s.canConnect, true);
  // A wrong token is turned down and nothing is saved
  const bad = await api('PUT', '/api/samsara/carriers/' + carrier, { token: 'samsara_api_' + 'x'.repeat(30) });
  assert.equal(bad.status, 400); assert.match(bad.body.error, /turned this token down/);
  const ok = await api('PUT', '/api/samsara/carriers/' + carrier, { token: GOOD });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.connected, true); assert.equal(ok.body.trucks, 2);
  const row = db.prepare(`SELECT * FROM samsara_tokens WHERE carrierId = ?`).get(carrier);
  assert.equal(row.ownerOrgId, shipper); assert.ok(!row.tokenEnc.includes(GOOD.slice(12, 30)), 'token stored encrypted');
  // Another company can't see or use it
  assert.equal((await oth('GET', '/api/samsara/carriers/' + carrier)).status, 404);
  assert.equal((await oth('GET', '/api/samsara/loads/' + l.id)).status, 404);

  // Poll 1: truck far away (Tulsa). Matched from Truck # "1042" → "Truck 1042"; miles to the pickup shown, no times
  let p = (await root('POST', '/api/samsara/poll')).body;
  assert.equal(p.matched, 1, JSON.stringify(p));
  let ld = (await api('GET', '/api/loads/' + l.id)).body;
  assert.equal(ld.load.samsaraVehicleName, 'Truck 1042');
  assert.equal(ld.load.samsaraPos.next.kind, 'pickup'); assert.ok(ld.load.samsaraPos.next.miles > 100);
  assert.equal(ld.load.samsaraState, undefined);
  assert.equal((ld.stopTimes || []).length, 0);

  // A delivery isn't counted before the pickup: drive past the receiver first
  truck = { ...JOPLIN, speed: 0 };
  await root('POST', '/api/samsara/poll');
  ld = (await api('GET', '/api/loads/' + l.id)).body;
  assert.equal((ld.stopTimes || []).length, 0, 'no delivery time before the pickup');

  // At the shipper, stopped → arrived; then gone → left
  truck = { lat: SPRINGFIELD.lat + 0.001, lng: SPRINGFIELD.lng, speed: 0 };
  await root('POST', '/api/samsara/poll');
  truck = { lat: SPRINGFIELD.lat + 0.3, lng: SPRINGFIELD.lng, speed: 60 };
  await root('POST', '/api/samsara/poll');
  ld = (await api('GET', '/api/loads/' + l.id)).body;
  const pu = ld.stopTimes.find(t => t.kind === 'pickup');
  assert.ok(pu && pu.inAt && pu.outAt && pu.outAt >= pu.inAt, JSON.stringify(ld.stopTimes));
  assert.equal(pu.outSource, 'samsara');
  assert.equal(ld.load.samsaraPos.next.kind, 'delivery');

  // Dispatch already put in a time in at the receiver: GPS fills only the time out
  const typed = Date.now() - 10 * 60000;
  await api('PUT', '/api/loads/' + l.id + '/stop-times', { kind: 'delivery', stopNumber: 1, inAt: typed });
  truck = { ...JOPLIN, speed: 0 };
  await root('POST', '/api/samsara/poll');
  truck = { ...TULSA, speed: 60 };
  await root('POST', '/api/samsara/poll');
  ld = (await api('GET', '/api/loads/' + l.id)).body;
  const d1 = ld.stopTimes.find(t => t.kind === 'delivery');
  assert.equal(Math.floor(d1.inAt / 60000), Math.floor(typed / 60000), 'dispatch time kept');
  assert.ok(d1.outAt > typed); assert.equal(d1.outSource, 'samsara');
  const hist = db.prepare(`SELECT detail FROM load_events WHERE loadId = ? ORDER BY createdAt`).all(l.id).map(e => e.detail).join('\n');
  assert.match(hist, /Samsara truck matched from Truck #: Truck 1042/);
  assert.match(hist, /Arrived at pickup/); assert.match(hist, /Left Stop 1/);

  // Picking a truck by hand, then clearing it (no re-match afterwards)
  const pick = await api('PUT', '/api/samsara/loads/' + l.id + '/vehicle', { vehicleId: '1043' });
  assert.equal(pick.status, 200, JSON.stringify(pick.body)); assert.equal(pick.body.vehicleName, '1043');
  await api('PUT', '/api/samsara/loads/' + l.id + '/vehicle', { vehicleId: '' });
  p = (await root('POST', '/api/samsara/poll')).body;
  assert.equal(p.matched, 0);
  assert.equal(db.prepare(`SELECT samsaraVehicleId FROM loads WHERE id = ?`).get(l.id).samsaraVehicleId, null);

  // Removing the token
  assert.equal((await api('PUT', '/api/samsara/carriers/' + carrier, { token: '' })).body.connected, false);
});
