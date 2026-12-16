// Sends the consignee their copy of the signed POD.
// If SMTP isn't configured, it logs what it *would* send (safe for dev/demo).
const nodemailer = require('nodemailer');
const graph = require('./graphmail');
const resend = require('./resendmail');
const { unsubToken, unsubTokenCat, filterOptedOut, filterStatusOptedOut } = require('./optout');

// Base URL for links in emails (unsubscribe, "view/join"). Same source of truth as the portal.
function portalUrl() {
  return (process.env.PORTAL_URL || 'https://haulproofepod.com').replace(/\/+$/, '');
}
// Where "still need help" requests are routed. Configurable so it can move off Brian's inbox later
// without a code change; defaults to his address for now.
function helpEmail() {
  return (process.env.HELP_EMAIL || 'Brian@haulproofepod.com').trim();
}
function unsubUrl(email) { return portalUrl() + '/unsubscribe?t=' + unsubToken(email); }
function unsubUrlCat(email, cat) { return portalUrl() + '/unsubscribe?t=' + unsubTokenCat(email, cat); }
// Footer for STATUS (stage) notification emails — a separate unsubscribe from the signed-document copies.
function statusFooterText(email) {
  return `\n\n— — —\nThis is a HaulProof status update (separate from your signed-document emails).\nStop just these status updates: ${unsubUrlCat(email, 'status')}`;
}
function statusFooterHtml(email) {
  return `<hr style="border:none;border-top:1px solid #dde3ec;margin:22px 0 14px">`
    + `<p style="font:12px system-ui,Arial,sans-serif;color:#8a94a6;margin:0">`
    + `This is a HaulProof status update (separate from your signed-document emails). `
    + `<a href="${unsubUrlCat(email, 'status')}" style="color:#8a94a6">Stop just these status updates</a>.</p>`;
}

// Small footer appended to every emailed document: a one-click unsubscribe and a "view/join" invite.
function footerText(email) {
  return `\n\n— — —\nSigned with HaulProof ePOD. Get signed BOLs and PODs like this on your own loads: https://haulproofepod.com\n\nView and manage your delivery documents anytime — join HaulProof (free to view): ${portalUrl()}\n\nDon't want these emails? Unsubscribe: ${unsubUrl(email)}`;
}
function footerHtml(email) {
  const base = portalUrl();
  return `<hr style="border:none;border-top:1px solid #dde3ec;margin:22px 0 14px">`
    + `<p style="font:13px system-ui,Arial,sans-serif;color:#5a6577;margin:0 0 8px">`
    + `Signed with <a href="https://haulproofepod.com" style="color:#1f6feb;font-weight:600;text-decoration:none">HaulProof ePOD</a>. Get signed BOLs and PODs like this on your own loads.</p>`
    + `<p style="font:13px system-ui,Arial,sans-serif;color:#5a6577;margin:0 0 8px">`
    + `View and manage your delivery documents anytime — <a href="${base}" style="color:#1f6feb;font-weight:600;text-decoration:none">join HaulProof</a> (free to view).</p>`
    + `<p style="font:12px system-ui,Arial,sans-serif;color:#8a94a6;margin:0">`
    + `Don't want these emails? <a href="${unsubUrl(email)}" style="color:#8a94a6">Unsubscribe</a>.</p>`;
}

// Sending is on when Resend (preferred), Microsoft Graph or SMTP is configured; otherwise emails are only logged.
function mailConfigured() { return resend.resendConfigured() || graph.graphConfigured() || !!process.env.SMTP_HOST; }
function fromAddr() {
  if (resend.resendConfigured()) return resend.fromAddr();
  if (graph.graphConfigured()) return process.env.MS_SENDER || process.env.MAIL_FROM;   // the mailbox Graph sends as
  return process.env.MAIL_FROM || process.env.MS_SENDER || 'documents@haulproofepod.com';
}
let transport;
function getTransport() {
  if (resend.resendConfigured()) return resend;
  if (graph.graphConfigured()) return graph;
  if (transport) return transport;
  if (process.env.SMTP_HOST) {
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  } else {
    // No SMTP configured — "stream" transport just logs the message.
    transport = nodemailer.createTransport({ streamTransport: true, newline: 'unix', buffer: true });
  }
  return transport;
}

// The built-in HaulProof Help logins (haulproofhelp+<company>@haulproofepod.com) are sign-in identities, not mailboxes:
// a signed copy sent to one bounces (550 5.1.10 RecipientNotFound). Never send them document copies.
const isHelpAddress = (e) => /^haulproofhelp\+/i.test(String(e || '').trim());
const ATTACH_SHRINK_OVER = 2.7 * 1024 * 1024;   // just under what graphmail.js can attach in one request
async function emailPodCopy({ to, pod, filePath, contentBytes }) {
  to = (to || []).filter(e => !isHelpAddress(e));
  if (!to.length) return { sent: false, reason: 'no recipients' };
  // Legal/CAN-SPAM: drop anyone who has opted out BEFORE sending. Each remaining recipient gets their
  // own message so their unsubscribe link and List-Unsubscribe header carry a token for their address.
  const { allowed, blocked } = filterOptedOut(to);
  if (!allowed.length) {
    console.log(`[mailer] POD ${pod.id}: all ${blocked.length} recipient(s) opted out — nothing sent`);
    return { sent: false, reason: 'all recipients opted out', blocked };
  }
  // A photo PDF too big to attach (over ~2.8 MB, e.g. a lossless phone scan) gets its photos re-saved smaller for the
  // email; the copy on file is untouched. If it still won't fit, the download-link fallback below takes over.
  try {
    const size = contentBytes ? contentBytes.length : (filePath ? require('fs').statSync(filePath).size : 0);
    if (size > ATTACH_SHRINK_OVER) {
      const orig = contentBytes ? Buffer.from(contentBytes) : require('fs').readFileSync(filePath);
      const r = await require('./pdfshrink').shrinkPdf(orig);
      if (r.changed) { console.log(`[mailer] POD ${pod.id}: photos shrunk for email ${(orig.length / 1048576).toFixed(1)} MB -> ${(r.bytes.length / 1048576).toFixed(1)} MB`); contentBytes = r.bytes; }
    }
  } catch (e) { console.error('[mailer] shrink POD', pod.id, e.message); }
  const from = fromAddr();
  const LF = require('./loadfields');
  const subject = `Signed delivery receipt — ${pod.poNumber ? LF.term(pod.orgId, 'poNumber', true) + ' ' + pod.poNumber : LF.term(pod.orgId, 'loadNumber', true) + ' ' + (pod.loadNumber || pod.id)}`;
  // The load's truck tracking link (e.g. Samsara Live Share), when dispatch or the carrier added one
  let track = null;
  try { const l = pod.loadId ? require('./db').db.prepare(`SELECT trackingUrl FROM loads WHERE id = ?`).get(pod.loadId) : null; if (l && /^https:\/\//i.test(l.trackingUrl || '')) track = l.trackingUrl; } catch (e) {}
  const escA = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const trackText = track ? `\n\nTruck tracking for this load: ${track}` : '';
  const trackHtml = track ? `<p style="font:15px system-ui,Arial,sans-serif;color:#1f2733">Truck tracking for this load: <a href="${escA(track)}" style="color:#1f6feb;font-weight:600">open the tracking map</a></p>` : '';
  const body = `Attached is the signed proof of delivery for ${pod.consignee || 'your shipment'}.${trackText}\n\nThank you,\nHaulProof ePOD`;

  if (!mailConfigured()) {
    console.log(`[mailer:simulated] would email POD ${pod.id} to ${allowed.join(', ')}` + (blocked.length ? ` (skipped opted-out: ${blocked.join(', ')})` : ''));
    return { sent: false, simulated: true, sentTo: allowed, blocked };
  }

  const results = [], failed = [];
  for (const rcpt of allowed) {
    try {
      const info = await getTransport().sendMail({
        from,
        to: rcpt,
        subject,
        text: body + footerText(rcpt),
        html: `<p style="font:15px system-ui,Arial,sans-serif;color:#1f2733">Attached is the signed proof of delivery for ${pod.consignee || 'your shipment'}.</p>${trackHtml}<p style="font:15px system-ui,Arial,sans-serif;color:#1f2733">Thank you,<br>HaulProof ePOD</p>` + footerHtml(rcpt),
        attachments: [{ filename: (pod.filename || 'POD') + '.pdf', ...(contentBytes ? { content: Buffer.from(contentBytes) } : { path: filePath }) }],
        headers: {
          'List-Unsubscribe': `<${unsubUrl(rcpt)}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      });
      results.push({ to: rcpt, messageId: info.messageId });
    } catch (e0) {
      let e = e0;
      // Too big to attach with this mailbox's permission: send the copy as a download link instead of failing.
      if (e0 && e0.code === 'ATTACH_TOO_BIG') {
        try {
          const jwt = require('jsonwebtoken'), { JWT_SECRET } = require('./auth');
          const link = portalUrl() + '/d/' + jwt.sign({ k: 'dl', p: pod.id }, JWT_SECRET, { expiresIn: '30d' });
          const info = await getTransport().sendMail({ from, to: rcpt, subject,
            text: `The signed proof of delivery for ${pod.consignee || 'your shipment'} is too large to attach. Download it here (link works for 30 days):\n${link}${trackText}\n\nThank you,\nHaulProof ePOD` + footerText(rcpt),
            html: `<p style="font:15px system-ui,Arial,sans-serif;color:#1f2733">The signed proof of delivery for ${pod.consignee || 'your shipment'} is too large to attach.</p><p style="font:15px system-ui,Arial,sans-serif"><a href="${link}" style="display:inline-block;background:#1655d1;color:#fff;font-weight:700;text-decoration:none;padding:10px 18px;border-radius:9px">Download the signed POD (PDF)</a></p><p style="font:13px system-ui,Arial,sans-serif;color:#5a6577">The link works for 30 days.</p>${trackHtml}<p style="font:15px system-ui,Arial,sans-serif;color:#1f2733">Thank you,<br>HaulProof ePOD</p>` + footerHtml(rcpt),
            headers: { 'List-Unsubscribe': `<${unsubUrl(rcpt)}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } });
          console.log('[mailer] POD ' + pod.id + ' too large to attach; sent ' + rcpt + ' a download link instead');
          results.push({ to: rcpt, messageId: info.messageId, asLink: true });
          continue;
        } catch (e2) { e = e2; }
      }
      console.error('emailPodCopy to', rcpt, e.message);
      failed.push({ to: rcpt, error: e.message });
    }
  }
  return { sent: results.length > 0, sentTo: results.map(r => r.to), blocked, results, failed,
    error: failed.length ? failed[0].error : undefined };
}

// Generic transactional email (access requests, approvals, questions). Fails soft if SMTP isn't set.
async function sendMail({ to, cc, subject, text, html }) {
  const list = (Array.isArray(to) ? to : [to]).map(s => String(s || '').trim()).filter(Boolean);
  if (!list.length) return { sent: false, reason: 'no recipients' };
  // Optional CC. Drop any address already on the To line so nobody gets two copies.
  const lower = list.map(s => s.toLowerCase());
  const ccList = (Array.isArray(cc) ? cc : (cc ? [cc] : [])).map(s => String(s || '').trim()).filter(Boolean)
    .filter(s => lower.indexOf(s.toLowerCase()) < 0);
  const from = fromAddr();
  try {
    const msg = { from, to: list.join(', '), subject: subject || 'HaulProof', text, html };
    if (ccList.length) msg.cc = ccList.join(', ');
    const info = await getTransport().sendMail(msg);
    if (!mailConfigured()) { console.log(`[mailer:simulated] would email "${subject}" to ${list.join(', ')}${ccList.length ? ' (cc ' + ccList.join(', ') + ')' : ''}`); return { sent: false, simulated: true }; }
    return { sent: true, messageId: info.messageId };
  } catch (e) { console.error('sendMail', e.message); return { sent: false, error: e.message }; }
}

// Stage/status notification email (driver uploaded, ready to sign, load complete). Honors the SEPARATE
// status opt-out list, so unsubscribing here never affects signed-document copies. Fails soft without SMTP.
async function sendStatusNotice({ to, subject, text, html, attachments }) {
  const list = (Array.isArray(to) ? to : [to]).map(s => String(s || '').trim()).filter(Boolean);
  if (!list.length) return { sent: false, reason: 'no recipients' };
  const { allowed, blocked } = filterStatusOptedOut(list);
  if (!allowed.length) return { sent: false, reason: 'all recipients opted out of status updates', blocked };
  const from = fromAddr();
  if (!mailConfigured()) {
    console.log(`[mailer:simulated] status "${subject}" to ${allowed.join(', ')}` + (blocked.length ? ` (skipped opted-out: ${blocked.join(', ')})` : ''));
    return { sent: false, simulated: true, sentTo: allowed, blocked };
  }
  const results = [];
  for (const rcpt of allowed) {
    try {
      const info = await getTransport().sendMail({
        from, to: rcpt, subject: subject || 'HaulProof update',
        text: (text || '') + statusFooterText(rcpt),
        html: (html || '') + statusFooterHtml(rcpt),
        ...(attachments && attachments.length ? { attachments } : {}),
        headers: {
          'List-Unsubscribe': `<${unsubUrlCat(rcpt, 'status')}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      });
      results.push({ to: rcpt, messageId: info.messageId });
    } catch (e) { console.error('sendStatusNotice to', rcpt, e.message); }
  }
  return { sent: results.length > 0, sentTo: results.map(r => r.to), blocked, results };
}

// "Your HaulProof login is ready": the set-a-password email as a real email with a button (a bare URL in a
// plain-text email shows as a long raw link in Outlook). text stays as the plain-text fallback.
function loginInviteMail(intro, link) {
  const e = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const text = `${intro}\n\nOpen this link to choose your password and sign in:\n${link}\n\nThis link expires in 7 days.`;
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#0e1a2d;max-width:560px">`
    + `<p style="font-size:20px;font-weight:800;margin:0 0 14px;color:#1655d1">HaulProof</p>`
    + `<p style="font-size:15px;line-height:1.5;margin:0 0 18px">${e(intro)}</p>`
    + `<p style="margin:0 0 18px"><a href="${e(link)}" style="display:inline-block;background:#1655d1;color:#ffffff;font-size:16px;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:10px">Choose your password and sign in</a></p>`
    + `<p style="font-size:13px;color:#5a6b82;margin:0 0 6px">This link expires in 7 days.</p>`
    + `<p style="font-size:12px;color:#8a94a6;margin:0">If the button doesn't work, copy this into your browser:<br><a href="${e(link)}" style="color:#5a6b82;word-break:break-all">${e(link)}</a></p></div>`;
  return { text, html };
}

module.exports = { emailPodCopy, sendMail, sendStatusNotice, helpEmail, portalUrl, mailConfigured, loginInviteMail, footerText, footerHtml };
