// Pickup photos of paperwork. A driver's pickup photo is often the shipper's BOL held up in the cab (signed at pickup).
// Each new pickup photo goes through the same clean-up as a BOL photo (scanclean.js: find the page, crop and square it
// up, brighten and sharpen). When a page is found, the cleaned page replaces the photo, the original is kept beside it
// (<id>.orig.jpg), and the photo is marked as the BOL signed at pickup (kind 'bol'), so the portal shows it as that
// instead of as one more photo. Photos with no page in them (freight, seal, reefer setting) stay exactly as they came.
// Dispatch can switch a photo to or from "Signed BOL at pickup" by hand (setKind). One photo at a time, on the
// cleaner's worker; never throws.
const fs = require('fs');
const path = require('path');
const { db, DATA_DIR } = require('./db');

const dir = () => path.join(DATA_DIR, 'pickup-photos');
const fileOf = id => path.join(dir(), id + '.jpg');
const origOf = id => path.join(dir(), id + '.orig.jpg');
const okId = id => /^[a-f0-9-]{36}$/i.test(String(id || ''));

function photosOf(loadId) {
  const l = db.prepare(`SELECT pickedUpPhotos FROM loads WHERE id = ?`).get(loadId);
  try { return (l && JSON.parse(l.pickedUpPhotos || '[]')) || []; } catch (e) { return []; }
}
// Change one photo's entry on the load (read fresh each time: other photos may have changed meanwhile)
function patch(loadId, id, fields) {
  const list = photosOf(loadId);
  const p = list.find(x => x && x.id === id);
  if (!p) return null;
  Object.assign(p, fields);
  Object.keys(p).forEach(k => { if (p[k] === undefined) delete p[k]; });
  db.prepare(`UPDATE loads SET pickedUpPhotos = ? WHERE id = ?`).run(JSON.stringify(list), loadId);
  return p;
}

// Clean one photo. Returns true when a page was found (the photo is now the cleaned page; the original is kept).
async function cleanOne(loadId, id) {
  if (!okId(id) || process.env.HP_PHOTO_CLEANUP === 'off') return false;
  let jpg; try { jpg = fs.readFileSync(fileOf(id)); } catch (e) { return false; }
  const r = await require('./scanclean').cleanPhotoInWorker(jpg);
  if (!r || !r.jpg) { patch(loadId, id, { checked: true }); return false; }
  try {
    if (!fs.existsSync(origOf(id))) fs.writeFileSync(origOf(id), jpg);
    fs.writeFileSync(fileOf(id), r.jpg);
  } catch (e) { console.error('pickup photo clean-up', id, e.message); return false; }
  patch(loadId, id, { checked: true, cleaned: true, kind: 'bol' });
  return true;
}

// Clean these photos of a load, one after another. Returns how many turned out to be paperwork.
async function cleanPickupPhotos(loadId, ids) {
  let n = 0;
  for (const id of ids || []) { try { if (await cleanOne(loadId, id)) n++; } catch (e) { console.error('pickup photo clean-up', e.message); } }
  if (n) {
    try {
      const l = db.prepare(`SELECT orgId, poNumber FROM loads WHERE id = ?`).get(loadId);
      require('./events').logEvent({ orgId: l && l.orgId, loadId, poNumber: l && l.poNumber, type: 'picked_up',
        detail: (n === 1 ? 'The pickup photo is the BOL signed at pickup' : n + ' pickup photos are the BOL signed at pickup') + ': cleaned up (cropped to the page and sharpened; the original is kept)', actor: 'HaulProof' });
    } catch (e) {}
  }
  return n;
}

// Dispatch says a photo is (or isn't) the BOL signed at pickup. Marking it cleans it up the first time.
async function setKind(loadId, id, bol) {
  if (!photosOf(loadId).some(p => p && p.id === id)) return null;
  if (bol) {
    const p = photosOf(loadId).find(x => x.id === id);
    if (!p.cleaned && !p.checked) await cleanOne(loadId, id);
    return patch(loadId, id, { kind: 'bol', notBol: undefined });
  }
  return patch(loadId, id, { kind: undefined, notBol: true });
}

// Pickup photos already on loads picked up in the last few days that were never looked at (taken before this came in):
// clean them in the background after a start, one at a time, so 12/17's loads get the same as new ones.
function cleanRecent({ days = 7, delayMs = 60000 } = {}) {
  setTimeout(async () => {
    try {
      const since = Date.now() - days * 864e5;
      const loads = db.prepare(`SELECT id, pickedUpPhotos FROM loads WHERE pickedUpAt >= ? AND pickedUpPhotos IS NOT NULL`).all(since);
      for (const l of loads) {
        let list = []; try { list = JSON.parse(l.pickedUpPhotos || '[]') || []; } catch (e) {}
        const todo = list.filter(p => p && okId(p.id) && !p.checked && !p.cleaned && !p.notBol).map(p => p.id);
        if (todo.length) await cleanPickupPhotos(l.id, todo);
      }
    } catch (e) { console.error('pickup photo clean-up (recent)', e.message); }
  }, delayMs).unref();
}

function removeFiles(photos) {
  (photos || []).forEach(p => { if (p && okId(p.id)) { try { fs.unlinkSync(origOf(p.id)); } catch (e) {} } });
}

module.exports = { cleanPickupPhotos, setKind, cleanRecent, removeFiles, origOf, fileOf };
