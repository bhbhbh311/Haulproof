// One place to append to a load's recorded history timeline.
const crypto = require('crypto');
const { db } = require('./db');

// actorOrg: the company whose person did it (call notes stay that company's own; see notes.js)
try { db.exec('ALTER TABLE load_events ADD COLUMN actorOrg TEXT'); } catch (e) {}
function logEvent({ orgId, loadId, poNumber, type, detail, actor, actorOrg }) {
  try {
    db.prepare(`INSERT INTO load_events (id, orgId, loadId, poNumber, type, detail, actor, createdAt, actorOrg) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(crypto.randomUUID(), orgId || null, loadId || null, poNumber || null, type, detail || null, actor || null, Date.now(), actorOrg || null);
  } catch (e) { /* history is best-effort; never block the main action */ }
  // tell a connected app (HaulProofFMS) right away that this load changed (hooks.js)
  try { require('./hooks').loadChanged({ orgId, loadId, poNumber, type }); } catch (e) {}
}

module.exports = { logEvent };
