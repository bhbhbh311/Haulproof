// Call notes on a load ("Called Jeana, no answer, will try again at 2") are the writing company's own: a broker's notes
// never show to the carrier or the customer on the same load, and a carrier's notes never show to the broker.
// Each note is a load_events row (type 'note', detail '📝 …') stamped with the company that wrote it (actorOrg).
// The load keeps the newest note in lastNote/At/By plus the company that wrote it (lastNoteOrg), so lists stay quick.
// Notes saved before actorOrg existed count as the dispatching company's (the broker, else the load's owner).
const { db } = require('./db');

for (const sql of ['ALTER TABLE load_events ADD COLUMN actorOrg TEXT', 'ALTER TABLE loads ADD COLUMN lastNote TEXT',
  'ALTER TABLE loads ADD COLUMN lastNoteAt INTEGER', 'ALTER TABLE loads ADD COLUMN lastNoteBy TEXT', 'ALTER TABLE loads ADD COLUMN lastNoteOrg TEXT']) {
  try { db.exec(sql); } catch (e) {}
}

const legacyOrg = l => (l && (l.brokerId || l.orgId)) || null;
const ownerOf = l => (l && l.lastNoteOrg) || legacyOrg(l);
const NOTE_WHERE = `loadId = ? AND type = 'note' AND detail LIKE '📝 %' AND (actorOrg = ? OR (actorOrg IS NULL AND ? IS ?))`;
const args = (l, org) => [l.id, org, legacyOrg(l), org];

// The company whose notes a viewer sees. undefined = everyone's (a master admin who isn't working inside a company).
function viewerOrg(req) {
  if (!req || !req.user) return undefined;   // the server's own use (no viewer)
  if (req.user.role === 'superadmin' && !req.user.orgId) return undefined;
  return req.user.orgId || null;
}

const firstName = s => String(s || '').trim().split(/\s+/)[0] || '';
function whoWrote(actor) {
  if (actor && actor.includes('@')) {
    try { const u = db.prepare(`SELECT name FROM users WHERE email = ? COLLATE NOCASE`).get(actor); if (u && u.name) return { first: firstName(u.name), full: u.name }; } catch (e) {}
  }
  return { first: firstName(actor), full: actor || '' };
}

// Every note this company wrote on the load, newest first.
function listFor(l, org) {
  const rows = org === undefined
    ? db.prepare(`SELECT detail, actor, createdAt FROM load_events WHERE loadId = ? AND type = 'note' AND detail LIKE '📝 %' ORDER BY createdAt DESC LIMIT 200`).all(l.id)
    : db.prepare(`SELECT detail, actor, createdAt FROM load_events WHERE ${NOTE_WHERE} ORDER BY createdAt DESC LIMIT 200`).all(...args(l, org));
  return rows.map(e => ({ text: e.detail.replace(/^📝 /, ''), by: whoWrote(e.actor).full, at: e.createdAt }));
}
function countFor(l, org) {
  try {
    return org === undefined
      ? db.prepare(`SELECT COUNT(*) AS n FROM load_events WHERE loadId = ? AND type = 'note' AND detail LIKE '📝 %'`).get(l.id).n
      : db.prepare(`SELECT COUNT(*) AS n FROM load_events WHERE ${NOTE_WHERE}`).get(...args(l, org)).n;
  } catch (e) { return 0; }
}

// The newest note this company may see on the load: { lastNote, lastNoteAt, lastNoteBy, noteCount }.
function visibleNote(l, org) {
  const none = { lastNote: null, lastNoteAt: null, lastNoteBy: null, noteCount: 0 };
  if (!l || !l.id) return none;
  if (l.lastNote && (org === undefined || ownerOf(l) === org)) {
    return { lastNote: l.lastNote, lastNoteAt: l.lastNoteAt || null, lastNoteBy: l.lastNoteBy || null, noteCount: countFor(l, org) };
  }
  if (org === undefined) return none;
  // Another company wrote the newest note: show this company's own newest one instead (if it has any).
  let e = null;
  try { e = db.prepare(`SELECT detail, actor, createdAt FROM load_events WHERE ${NOTE_WHERE} ORDER BY createdAt DESC LIMIT 1`).get(...args(l, org)); } catch (err) {}
  if (!e) return none;
  return { lastNote: e.detail.replace(/^📝 /, ''), lastNoteAt: e.createdAt, lastNoteBy: whoWrote(e.actor).first, noteCount: countFor(l, org) };
}
// Put the viewer's own note fields on a serialized load (replacing whatever the row carried).
function withNote(o, l, org) { return Object.assign(o, visibleNote(l, org)); }

// A history event this company may see (another company's notes are left out).
function eventVisible(e, l, org) {
  if (!e || e.type !== 'note' || !String(e.detail || '').startsWith('📝 ') || org === undefined) return true;
  return (e.actorOrg || legacyOrg(l)) === org;
}

module.exports = { viewerOrg, visibleNote, withNote, listFor, countFor, eventVisible, whoWrote };
