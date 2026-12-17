// Text messages through Twilio — sent by the server, so "Text link" works from a PC, not just a phone.
// On only when TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM (or TWILIO_MESSAGING_SERVICE_SID) are set in Render.
// Until then the portal keeps its old behaviour: "Text link" opens Messages on the device with the text filled in.
// Every attempt is logged in sms_log (who sent it, to which number, Twilio's id or the error).
const crypto = require('crypto');
const { db } = require('./db');

db.exec(`CREATE TABLE IF NOT EXISTS sms_log (
  id TEXT PRIMARY KEY, orgId TEXT, driverId TEXT, toNumber TEXT NOT NULL, body TEXT, status TEXT NOT NULL,
  twilioSid TEXT, error TEXT, sentBy TEXT, at INTEGER NOT NULL)`);

// Delivery tracking: each text asks Twilio to report its final status (delivered / undelivered / failed) back to
// /api/twilio/status. loadId and notifyEmail say which load's history gets the result and who hears when it fails.
for (const c of ['loadId TEXT', 'notifyEmail TEXT', 'errorCode TEXT', 'link TEXT', 'driverName TEXT', 'updatedAt INTEGER']) {
  try { db.exec(`ALTER TABLE sms_log ADD COLUMN ${c}`); } catch (e) {}
}

const API = () => (process.env.TWILIO_API_BASE || 'https://api.twilio.com').replace(/\/+$/, '');
const configured = () => !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && (process.env.TWILIO_FROM || process.env.TWILIO_MESSAGING_SERVICE_SID));

// US numbers only: 816-555-0100, (816) 555-0100, 1-816… and +1… all become +18165550100
function toE164(phone) {
  let n = String(phone || '').replace(/\D/g, '');
  if (n.length === 10) n = '1' + n;
  return (n.length === 11 && n[0] === '1') ? '+' + n : null;
}

class SmsError extends Error {}

// iPhones and many Androids don't make links tappable in a text from an unknown number. Every driver text says so:
// save the HaulProof number and the link turns blue.
const fromDisplay = () => { const n = String(process.env.TWILIO_FROM || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); return n.length === 10 ? n.replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3') : ''; };
// Replying is the quickest fix (one word, no contacts screen): once you've texted a number back, the phone treats it
// as known and the link turns tappable. Saving the number still works too.
// lang: the driver's language (es, ru); anything else is English. OK and STOP stay in English: they're the words the
// phone company and Twilio act on.
const saveNumberLine = (lang) => {
  const n = fromDisplay() ? ', ' + fromDisplay() : '';
  if (lang === 'es') return '¿El enlace no está azul? Responda OK a este mensaje (o guarde este número' + n + ', como HaulProof) y se pone azul para que lo pueda tocar.';
  if (lang === 'ru') return 'Ссылка не синяя? Ответьте OK на это сообщение (или сохраните этот номер' + n + ' как HaulProof), и она станет синей — её можно будет нажать.';
  return 'Link not blue? Reply OK to this text (or save this number' + n + ', as HaulProof) and it turns blue so you can tap it.';
};

// callbackBase: the site's own address (https://haulproofepod.com); Twilio posts the delivery result there.
// logBody: what goes in the text log instead of body (e.g. a temporary PIN blanked out)
async function sendText({ to, body, logBody = null, orgId = null, driverId = null, sentBy = null, loadId = null, notifyEmail = null, link = null, driverName = null, callbackBase = null }, { fetchFn = fetch } = {}) {
  if (!configured()) throw new SmsError('Texting isn’t set up yet (Twilio settings in Render)');
  const num = toE164(to);
  if (!num) throw new SmsError('That phone number doesn’t look like a US mobile number');
  const form = new URLSearchParams({ To: num, Body: body });
  if (process.env.TWILIO_MESSAGING_SERVICE_SID) form.set('MessagingServiceSid', process.env.TWILIO_MESSAGING_SERVICE_SID);
  else form.set('From', process.env.TWILIO_FROM);
  if (callbackBase) form.set('StatusCallback', callbackBase.replace(/\/+$/, '') + '/api/twilio/status');
  const log = (status, sid, error) => db.prepare(`INSERT INTO sms_log (id, orgId, driverId, toNumber, body, status, twilioSid, error, sentBy, at, loadId, notifyEmail, link, driverName)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(crypto.randomUUID(), orgId, driverId, num, logBody || body, status, sid || null, error || null, sentBy, Date.now(), loadId, notifyEmail, link, driverName);
  let r, j = {};
  try {
    r = await fetchFn(`${API()}/2010-04-01/Accounts/${encodeURIComponent(process.env.TWILIO_ACCOUNT_SID)}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(process.env.TWILIO_ACCOUNT_SID + ':' + process.env.TWILIO_AUTH_TOKEN).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString() });
    j = await r.json().catch(() => ({}));
  } catch (e) { log('failed', null, e.message); throw new SmsError('Couldn’t reach Twilio: ' + e.message); }
  if (!r.ok) {
    const msg = j.message || ('Twilio ' + r.status);
    log('failed', null, msg);
    // 30032/30034 and friends: the number isn't verified/registered for texting yet
    throw new SmsError(/verif|regist|30032|30034|21610|21408/i.test(msg + ' ' + (j.code || '')) ? 'Twilio refused it: ' + msg + ' (the sending number may still be waiting on Twilio’s toll-free verification)' : 'Twilio refused it: ' + msg);
  }
  log(j.status || 'queued', j.sid, null);
  return { sid: j.sid, to: num, status: j.status || 'queued' };
}

// ---- Twilio's delivery report: POST /api/twilio/status (form fields MessageSid, MessageStatus, ErrorCode) ----
// Only Twilio can post it: the X-Twilio-Signature header must be the HMAC-SHA1 (auth token) of the URL plus the sorted
// fields. The final result goes on the text's sms_log row and the load's history; a text that didn't get through also
// emails whoever should hear (the dispatcher) with the driver's link to send from their own phone.
const FINAL = new Set(['delivered', 'undelivered', 'failed']);
const WHY = {
  30032: 'the HaulProof texting number is still waiting on Twilio’s toll-free verification',
  30034: 'the HaulProof texting number isn’t registered for texting yet',
  // 30003 also comes back when the driver's phone company won't take texts from a toll-free number (Keith, 515-…, 12/16:
  // six HaulProof texts refused while a text from Brian's own cell got through a minute later).
  30003: 'their phone company didn’t accept it (the phone may be off, or their carrier blocks texts from toll-free numbers like HaulProof’s)', 30005: 'that number doesn’t exist or isn’t a cell phone',
  30006: 'that number can’t get texts (landline or blocked)', 30007: 'the phone company filtered it as spam',
  30008: 'unknown error from the phone company', 21610: 'the driver had replied STOP to our texts',
};
function signatureOk(url, params, sig) {
  const tok = process.env.TWILIO_AUTH_TOKEN || '';
  if (!tok || !sig) return false;
  const data = url + Object.keys(params).sort().map(k => k + params[k]).join('');
  const want = crypto.createHmac('sha1', tok).update(Buffer.from(data, 'utf8')).digest('base64');
  const a = Buffer.from(want), b = Buffer.from(String(sig));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const whyFor = code => code ? (WHY[code] || 'Twilio error ' + code) : '';
// The latest text HaulProof sent a driver and how it went (for the load screen and the Text link button).
function textResult(row) {
  if (!row) return null;
  const st = String(row.status || '').toLowerCase();
  return { sid: row.twilioSid || null, status: st, final: FINAL.has(st) || st === 'failed', delivered: st === 'delivered',
    failed: st === 'undelivered' || st === 'failed', why: whyFor(row.errorCode) || (st === 'failed' && row.error ? row.error : ''), at: row.updatedAt || row.at };
}
function lastTextFor(driverId) {
  if (!driverId) return null;
  return textResult(db.prepare(`SELECT * FROM sms_log WHERE driverId = ? ORDER BY at DESC LIMIT 1`).get(driverId));
}
const fmtPhone = n => String(n || '').replace(/^\+1/, '').replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3');
function statusRoute(originOf) {
  const express = require('express');
  const router = express.Router();
  router.post('/status', express.urlencoded({ extended: false }), (req, res) => {
    const p = req.body || {};
    if (!signatureOk(originOf(req) + req.originalUrl, p, req.get('X-Twilio-Signature'))) return res.status(403).send('bad signature');
    const row = p.MessageSid ? db.prepare(`SELECT * FROM sms_log WHERE twilioSid = ?`).get(String(p.MessageSid)) : null;
    if (!row) return res.status(200).send('ok');   // not one of ours (or already gone): nothing to do
    const status = String(p.MessageStatus || p.SmsStatus || '').toLowerCase();
    const code = p.ErrorCode ? String(p.ErrorCode) : null;
    const wasFinal = FINAL.has(row.status);
    db.prepare(`UPDATE sms_log SET status = ?, errorCode = COALESCE(?, errorCode), updatedAt = ? WHERE id = ?`).run(status || row.status, code, Date.now(), row.id);
    if (!FINAL.has(status) || wasFinal) return res.status(200).send('ok');   // still on its way, or already reported
    const who = row.driverName || 'the driver', ph = fmtPhone(row.toNumber);
    const why = whyFor(code);
    const load = row.loadId ? db.prepare(`SELECT id, orgId, poNumber, loadNumber FROM loads WHERE id = ?`).get(row.loadId) : null;
    if (load) {
      try {
        require('./events').logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'note', actor: 'Twilio',
          detail: status === 'delivered' ? `Text with the HaulProof link delivered to ${who} (${ph})`
            : `Text with the HaulProof link NOT delivered to ${who} (${ph})${why ? ': ' + why : ''}. Send the driver the link from your phone` + (row.link ? ': ' + row.link : '') });
      } catch (e) {}
    }
    if (status !== 'delivered' && row.notifyEmail) {
      const what = load ? `load ${load.loadNumber && load.loadNumber !== load.poNumber ? load.loadNumber + ' (PO ' + load.poNumber + ')' : load.poNumber}` : 'their load';
      require('./mailer').sendMail({ to: row.notifyEmail, subject: `Text didn't reach ${who} for ${what}: send the HaulProof link yourself`,
        text: `HaulProof's text to ${who} (${ph}) with their driver link for ${what} was not delivered${why ? ': ' + why : ''}.\n\n` +
          `Please text or call ${who} and send this link from your own phone:\n${row.link || '(open the driver in HaulProof and use Copy link)'}\n\n` +
          `They tap it, pick a PIN, and the load is there.` }).catch(() => {});
    }
    res.status(200).send('ok');
  });

  // ---- A driver texts the HaulProof number back: POST /api/twilio/inbound (Twilio's "A message comes in" webhook) ----
  // Signed like the delivery report. The reply is emailed to whoever last texted that number from HaulProof (else the
  // master admin), goes on the driver's latest load history, and is kept in sms_inbox. STOP / HELP and the like are
  // answered by Twilio itself; we log them and tell the sender, but don't reply. The empty <Response/> = no auto-reply.
  router.post('/inbound', express.urlencoded({ extended: false }), (req, res) => {
    const p = req.body || {};
    // Twilio posts replies to the FMS (the number's one webhook), which passes them on here with Twilio's signature and
    // the URL Twilio signed. Accept that only for an FMS address we trust and its incoming-text path.
    const sig = req.get('X-Twilio-Signature');
    let ok = signatureOk(originOf(req) + req.originalUrl, p, sig);
    if (!ok && req.get('X-Twilio-Signed-Url')) {
      try {
        const u = new URL(req.get('X-Twilio-Signed-Url'));
        const trusted = (process.env.TWILIO_RELAY_ORIGINS || 'https://haulprooffms.onrender.com').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
        if (trusted.includes(u.origin) && u.pathname === '/api/sms/incoming') ok = signatureOk(u.href, p, sig);
      } catch (e) {}
    }
    if (!ok) return res.status(403).send('bad signature');
    const from = toE164(p.From) || String(p.From || '');
    const body = String(p.Body || '').trim();
    const media = []; for (let i = 0; i < Math.min(10, Number(p.NumMedia) || 0); i++) if (p['MediaUrl' + i]) media.push(String(p['MediaUrl' + i]));
    const last = db.prepare(`SELECT * FROM sms_log WHERE toNumber = ? ORDER BY at DESC LIMIT 1`).get(from);
    const ten = from.replace(/\D/g, '').slice(-10);
    const drv = db.prepare(`SELECT id, name, orgId FROM drivers WHERE REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(phone,''),'-',''),' ',''),'(',''),')',''),'.','') LIKE ? ORDER BY active DESC LIMIT 1`).get('%' + ten);
    const who = (drv && drv.name) || (last && last.driverName) || 'Unknown sender';
    const ph = fmtPhone(from);
    const load = (drv && db.prepare(`SELECT id, orgId, poNumber, loadNumber FROM loads WHERE assignedDriverId = ? ORDER BY createdAt DESC LIMIT 1`).get(drv.id))
      || (last && last.loadId ? db.prepare(`SELECT id, orgId, poNumber, loadNumber FROM loads WHERE id = ?`).get(last.loadId) : null);
    const keyword = /^(stop|stopall|unsubscribe|cancel|end|quit|start|unstop|yes|help|info)$/i.test(body);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS sms_inbox (id TEXT PRIMARY KEY, fromNumber TEXT, body TEXT, media TEXT, driverId TEXT, driverName TEXT, loadId TEXT, notified TEXT, twilioSid TEXT, at INTEGER NOT NULL)`);
    } catch (e) {}
    // Who sent the text (else the master admin), plus anyone in SMS_REPLY_CC (comma-separated) on every reply.
    const first = [last && last.notifyEmail, process.env.SUPERADMIN_EMAIL].filter(Boolean)[0] || null;
    const cc = String(process.env.SMS_REPLY_CC || '').split(',').map(s => s.trim()).filter(Boolean);
    const toList = [...new Set([first, ...cc].filter(Boolean).map(s => s.toLowerCase()))];
    const to = toList.length ? toList : null;
    try {
      db.prepare(`INSERT INTO sms_inbox (id, fromNumber, body, media, driverId, driverName, loadId, notified, twilioSid, at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(crypto.randomUUID(), from, body, media.length ? JSON.stringify(media) : null, drv ? drv.id : null, who, load ? load.id : null, toList.join(', ') || null, p.MessageSid ? String(p.MessageSid) : null, Date.now());
    } catch (e) { console.error('sms inbox', e.message); }
    const what = load ? `load ${load.loadNumber && load.loadNumber !== load.poNumber ? load.loadNumber + ' (PO ' + load.poNumber + ')' : load.poNumber}` : '';
    if (load) {
      try { require('./events').logEvent({ orgId: load.orgId, loadId: load.id, poNumber: load.poNumber, type: 'note', actor: who,
        detail: `Text from ${who} (${ph}) to the HaulProof number: "${body.slice(0, 300)}"` + (media.length ? ` (+${media.length} picture${media.length === 1 ? '' : 's'})` : '') }); } catch (e) {}
    }
    if (to) {
      require('./mailer').sendMail({ to, subject: `Text from ${who} (${ph})${what ? ' about ' + what : ''}: ${body.slice(0, 60) || '(picture)'}`,
        text: `${who} (${ph}) texted the HaulProof number:\n\n"${body || '(no text)'}"\n` + (media.length ? `\nPictures:\n${media.join('\n')}\n` : '') +
          (keyword ? `\n(That's an automatic keyword: Twilio answers STOP/HELP/START on its own. After STOP, HaulProof can't text this number until they text START.)\n` : '') +
          (what ? `\nTheir latest load in HaulProof: ${what}.\n` : '') +
          `\nTo answer, text or call ${who} at ${ph} from your phone. Replies to this email don't reach the driver.` }).catch(() => {});
    }
    res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response/>');
  });
  return router;
}

module.exports = { configured, toE164, sendText, SmsError, statusRoute, signatureOk, saveNumberLine, textResult, lastTextFor };
