// The master admin's connector must not freeze the server: a burst of calls once ran the slow password check on every
// call, and every start ran it once per company before opening (Render restarted the server 12/21 and 12/22/26).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-help-'));
process.env.HAULPROOF_HELP_PASSWORD = 'help-' + crypto.randomBytes(9).toString('hex');
const bcrypt = require('bcryptjs');
let slow = 0;
const realCompare = bcrypt.compareSync; bcrypt.compareSync = (...a) => { slow++; return realCompare(...a); };
const { db } = require('../db');
const { ensureSupportAdmin, backfillSupportAdmins } = require('../auth');

const PW = process.env.HAULPROOF_HELP_PASSWORD;
const org = name => { const o = crypto.randomUUID(); db.prepare('INSERT INTO orgs (id, name, kind, deviceKey, createdAt) VALUES (?,?,?,?,?)').run(o, name, 'carrier', 'dk_' + o, Date.now()); return o; };
const hashOf = u => db.prepare('SELECT passHash FROM users WHERE id = ?').get(u.id).passHash;

test('help login: the slow password check runs once, not on every call', () => {
  const o = org('Acme Hauling'), u = ensureSupportAdmin(o);
  slow = 0;
  for (let i = 0; i < 50; i++) assert.equal(ensureSupportAdmin(o).id, u.id);
  assert.ok(slow <= 1, 'checked ' + slow + ' times');
});

test('help login: a hash that no longer matches is still put back on the shared password', () => {
  const o = org('Widget Freight'), u = ensureSupportAdmin(o);
  ensureSupportAdmin(o);
  db.prepare('UPDATE users SET passHash = ? WHERE id = ?').run(bcrypt.hashSync('something else', 4), u.id);
  ensureSupportAdmin(o);
  assert.ok(realCompare(PW, hashOf(u)));
});

test('help login: the start-up pass creates missing logins and fixes old passwords without blocking', async () => {
  const fresh = org('New Carrier'), old = org('Old Carrier'), u = ensureSupportAdmin(old);
  db.prepare('UPDATE users SET passHash = ? WHERE id = ?').run(bcrypt.hashSync('last year', 4), u.id);
  const done = backfillSupportAdmins();
  assert.ok(done instanceof Promise);
  await done;
  const made = db.prepare('SELECT * FROM users WHERE orgId = ?').get(fresh);
  assert.ok(made && realCompare(PW, made.passHash));
  assert.ok(realCompare(PW, hashOf(u)));
});
