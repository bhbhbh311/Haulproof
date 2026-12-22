// AI connector: lets AI apps (Claude's "Add custom connector", and other MCP clients) work with HaulProof.
//
//  • Sign-in is standard OAuth 2.1 (dynamic client registration + PKCE). The person connecting signs in with their
//    own HaulProof login and approves the connection; the AI then acts as THAT login — same permissions, same
//    company walls. Tokens are opaque random strings; only their SHA-256 hashes are stored.
//  • /mcp speaks the Model Context Protocol (Streamable HTTP, stateless JSON responses).
//  • Every tool calls HaulProof's own REST API in-process (with a short session token for the connected login), so
//    the AI goes through exactly the same rules, history entries, and driver notifications as the portal.
//  • /api/ai-connections lets a login see and disconnect the AI apps it has connected.
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { db } = require('./db');
const { requireAuth, signToken, JWT_SECRET, ensureSupportAdmin } = require('./auth');

const router = express.Router();
const PORT = process.env.PORT || 4000;
const SCOPE = 'haulproof';
const ACCESS_TTL = 60 * 60 * 1000;               // 1 hour
const REFRESH_TTL = 60 * 24 * 60 * 60 * 1000;    // 60 days (rotated on every use)
const CODE_TTL = 10 * 60 * 1000;                 // 10 minutes
const aidocs = require('./aidocs');
const aiplace = require('./aiplace');
// Driver PINs are off unless DRIVER_PINS=on (drivers.js); the tool text follows that, so Claude never says a driver
// needs or is stuck on a PIN when there is none.
const PINS_ON = String(process.env.DRIVER_PINS || '').toLowerCase() === 'on';
const openedLink = d => d.openedLink !== undefined ? !!d.openedLink : (PINS_ON ? !!d.hasPin : !!(d.linkOpenedAt || d.hasPin));
const MAX_DOC_BYTES = 20 * 1024 * 1024;   // base64 of 20 MB still fits the 28 MB /mcp body limit
const UPLOAD_LINK_MS = 30 * 60 * 1000;   // get_upload_link links last 30 minutes and work once

db.exec(`
-- One-time upload links from the get_upload_link tool: POST a PDF to /u/<token> to attach it to a load's stop.
CREATE TABLE IF NOT EXISTS upload_links (
  tokenHash    TEXT PRIMARY KEY,
  userId       TEXT NOT NULL,
  loadId       TEXT NOT NULL,
  stopNumber   INTEGER NOT NULL DEFAULT 1,
  docType      TEXT,
  filename     TEXT,
  expiresAt    INTEGER NOT NULL,
  usedAt       INTEGER
);
CREATE TABLE IF NOT EXISTS oauth_clients (
  id           TEXT PRIMARY KEY,
  secretHash   TEXT,                 -- NULL for public (PKCE-only) clients
  name         TEXT,
  redirectUris TEXT NOT NULL,        -- JSON array
  createdAt    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  codeHash     TEXT PRIMARY KEY,
  clientId     TEXT NOT NULL,
  userId       TEXT NOT NULL,
  redirectUri  TEXT NOT NULL,
  challenge    TEXT NOT NULL,
  expiresAt    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mcp_master_ctx (   -- which company a master admin's AI connection is working in
  userId    TEXT NOT NULL,
  clientId  TEXT NOT NULL,
  orgId     TEXT NOT NULL,
  updatedAt INTEGER NOT NULL,
  PRIMARY KEY (userId, clientId)
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  tokenHash    TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,        -- 'access' | 'refresh'
  clientId     TEXT NOT NULL,
  userId       TEXT NOT NULL,
  expiresAt    INTEGER NOT NULL,
  createdAt    INTEGER NOT NULL,
  lastUsedAt   INTEGER
);
`);
// Upload links can file the PDF as the stop's already-signed BOL (signed = 1), with its signed date and no email
for (const c of ['signed INTEGER', 'signedAt INTEGER', 'noEmail INTEGER', 'note TEXT']) { try { db.exec(`ALTER TABLE upload_links ADD COLUMN ${c}`); } catch (e) {} }

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomToken = (prefix) => prefix + b64url(crypto.randomBytes(32));
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
// Public base URL as the caller reached us (Render terminates TLS, so trust its forwarded proto).
function baseUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  return proto + '://' + req.get('host');
}
function clientRow(id) { return id ? db.prepare(`SELECT * FROM oauth_clients WHERE id = ?`).get(id) : null; }
function redirectAllowed(client, uri) {
  try { return JSON.parse(client.redirectUris || '[]').indexOf(uri) >= 0; } catch (e) { return false; }
}
// A login that may connect: exists, and (if it belongs to a company) that company is active.
function userRow(id) {
  const u = id ? db.prepare(`SELECT * FROM users WHERE id = ?`).get(id) : null;
  if (!u) return null;
  if (u.orgId) { const o = db.prepare(`SELECT active FROM orgs WHERE id = ?`).get(u.orgId); if (o && !o.active) return null; }
  return u;
}
function sessionUser(req) {
  const tok = req.cookies && req.cookies.hp_session;
  if (!tok) return null;
  try { return userRow(jwt.verify(tok, JWT_SECRET).sub); } catch (e) { return null; }
}
function orgName(orgId) { const o = orgId ? db.prepare(`SELECT name FROM orgs WHERE id = ?`).get(orgId) : null; return o ? o.name : null; }

// ======================================= OAuth discovery + endpoints =======================================
const formParser = express.urlencoded({ extended: false });

function protectedResourceMeta(req, res) {
  const base = baseUrl(req);
  res.json({ resource: base + '/mcp', authorization_servers: [base], scopes_supported: [SCOPE], bearer_methods_supported: ['header'], resource_name: 'HaulProof' });
}
router.get('/.well-known/oauth-protected-resource', protectedResourceMeta);
router.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMeta);
router.get('/.well-known/oauth-authorization-server', (req, res) => {
  const base = baseUrl(req);
  res.json({
    issuer: base,
    authorization_endpoint: base + '/oauth/authorize',
    token_endpoint: base + '/oauth/token',
    registration_endpoint: base + '/oauth/register',
    revocation_endpoint: base + '/oauth/revoke',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: [SCOPE],
  });
});

// Dynamic client registration (RFC 7591). Redirect URIs must be https, or http on localhost for desktop tools.
router.post('/oauth/register', (req, res) => {
  const b = req.body || {};
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
  const okUri = (u) => { try { const x = new URL(u); return x.protocol === 'https:' || (x.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(x.hostname)); } catch (e) { return false; } };
  if (!uris.length || !uris.every(okUri)) return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https (or http://localhost)' });
  const method = b.token_endpoint_auth_method || 'none';
  if (['none', 'client_secret_post', 'client_secret_basic'].indexOf(method) < 0) return res.status(400).json({ error: 'invalid_client_metadata', error_description: 'unsupported token_endpoint_auth_method' });
  const id = 'hpc_' + b64url(crypto.randomBytes(12));
  const secret = method === 'none' ? null : randomToken('hps_');
  const name = String(b.client_name || 'AI app').slice(0, 80);
  db.prepare(`INSERT INTO oauth_clients (id, secretHash, name, redirectUris, createdAt) VALUES (?,?,?,?,?)`)
    .run(id, secret ? sha(secret) : null, name, JSON.stringify(uris), Date.now());
  const out = { client_id: id, client_name: name, redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: method, client_id_issued_at: Math.floor(Date.now() / 1000) };
  if (secret) { out.client_secret = secret; out.client_secret_expires_at = 0; }
  res.status(201).json(out);
});

// Signed form token for the consent page, so an approval can only come from the page we rendered for this login.
function consentSig(userId, q) {
  return crypto.createHmac('sha256', JWT_SECRET)
    .update([userId, q.client_id, q.redirect_uri, q.code_challenge, q.state || ''].join('|')).digest('hex');
}
function authorizeError(res, msg) {
  res.status(400).type('html').send(page('Can’t connect', '<p>' + esc(msg) + '</p><p class="sub">Close this window and try connecting again from your AI app.</p>'));
}
function redirectWith(res, redirectUri, params) {
  const u = new URL(redirectUri);
  Object.keys(params).forEach(k => { if (params[k] != null) u.searchParams.set(k, params[k]); });
  res.redirect(u.toString());
}

router.get('/oauth/authorize', (req, res) => {
  const q = req.query;
  const client = clientRow(q.client_id);
  if (!client) return authorizeError(res, 'This AI app isn’t registered with HaulProof.');
  if (!q.redirect_uri || !redirectAllowed(client, q.redirect_uri)) return authorizeError(res, 'The return address for this AI app doesn’t match its registration.');
  if (q.response_type !== 'code') return redirectWith(res, q.redirect_uri, { error: 'unsupported_response_type', state: q.state });
  if (!q.code_challenge || (q.code_challenge_method || 'plain') !== 'S256') return redirectWith(res, q.redirect_uri, { error: 'invalid_request', error_description: 'PKCE S256 is required', state: q.state });

  const user = sessionUser(req);
  const appName = esc(client.name || 'An AI app');
  if (!user) {
    // Not signed in: a compact sign-in form that sets the normal portal session, then reloads this page.
    return res.type('html').send(page('Connect ' + appName + ' to HaulProof',
      '<p><b>' + appName + '</b> wants to connect to your HaulProof account. Sign in to continue.</p>' +
      '<p class="sub">Use your HaulProof <b>dispatch login</b> (the email and password you use for the portal). Driver links can’t connect AI apps — if you don’t have a login, ask your company’s admin to add you under Team logins.</p>' +
      '<form id="f"><label>Email<input id="em" type="email" autocomplete="username" required></label>' +
      '<label>Password<input id="pw" type="password" autocomplete="current-password" required></label>' +
      '<div id="msg" class="err"></div><button class="btn" type="submit">Sign in</button></form>' +
      '<script>document.getElementById("f").addEventListener("submit",function(e){e.preventDefault();var m=document.getElementById("msg");m.textContent="";' +
      'fetch("/api/auth/login",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:document.getElementById("em").value,password:document.getElementById("pw").value})})' +
      '.then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||"Sign-in failed");location.reload();});}).catch(function(err){m.textContent=err.message;});});</script>'));
  }
  if (!user.orgId && user.role === 'superadmin') {
    const hiddenM = ['client_id', 'redirect_uri', 'code_challenge', 'state', 'scope', 'resource']
      .map(k => '<input type="hidden" name="' + k + '" value="' + esc(q[k] || '') + '">').join('');
    return res.type('html').send(page('Connect ' + appName + ' as Master Admin',
      '<p><b>' + appName + '</b> wants to work in HaulProof as <b>' + esc(user.email) + '</b>, the Master Admin.</p>' +
      '<p class="sub">It can list every company and, when you ask it to work in one (“work in Show Me Trucking”), acts there as that company’s <b>HaulProof Help</b> login — the same as Open as HaulProof Help in the portal. It names the company before making any change, and you can switch companies in the same chat.</p>' +
      '<form method="post" action="/oauth/authorize">' + hiddenM +
      '<input type="hidden" name="sig" value="' + consentSig(user.id, q) + '">' +
      '<div class="row"><button class="btn ghost" name="decision" value="deny" type="submit">Cancel</button>' +
      '<button class="btn" name="decision" value="allow" type="submit">Allow</button></div></form>'));
  }
  if (!user.orgId) {
    return res.type('html').send(page('Use a company login',
      '<p>You’re signed in as <b>' + esc(user.email) + '</b>, a Master Admin login that isn’t tied to a company, so an AI couldn’t create loads with it.</p>' +
      '<p class="sub">Sign in with a company login, or use <b>HaulProof Help</b> to switch into the company first, then connect again.</p>'));
  }
  const company = esc(orgName(user.orgId) || 'your company');
  const hidden = ['client_id', 'redirect_uri', 'code_challenge', 'state', 'scope', 'resource']
    .map(k => '<input type="hidden" name="' + k + '" value="' + esc(q[k] || '') + '">').join('');
  res.type('html').send(page('Connect ' + appName + ' to HaulProof',
    '<p><b>' + appName + '</b> wants to work in HaulProof as <b>' + esc(user.name || user.email) + '</b> at <b>' + company + '</b>.</p>' +
    '<p class="sub">It gets the same permissions as your login and only sees ' + company + '’s data. It will be able to:</p>' +
    '<ul><li>Look up loads, customers and drivers</li><li>Create loads and change their PO #, load # and customer</li>' +
    '<li>Assign drivers (which sends the load to their phone)</li><li>Add customers</li><li>Attach BOL/POD PDFs to a load’s stops</li></ul>' +
    '<p class="sub">You can disconnect it any time from <b>Settings → AI connections</b> in HaulProof.</p>' +
    '<form method="post" action="/oauth/authorize">' + hidden +
    '<input type="hidden" name="sig" value="' + consentSig(user.id, q) + '">' +
    '<div class="row"><button class="btn ghost" name="decision" value="deny" type="submit">Cancel</button>' +
    '<button class="btn" name="decision" value="allow" type="submit">Allow</button></div></form>' +
    '<p class="sub small">Not ' + esc(user.email) + '? Sign out of HaulProof in this browser, then connect again.</p>'));
});

router.post('/oauth/authorize', formParser, (req, res) => {
  const q = req.body || {};
  const client = clientRow(q.client_id);
  if (!client || !q.redirect_uri || !redirectAllowed(client, q.redirect_uri)) return authorizeError(res, 'This connection request is no longer valid.');
  const user = sessionUser(req);
  if (!user || (!user.orgId && user.role !== 'superadmin')) return authorizeError(res, 'Your HaulProof sign-in expired. Start connecting again.');
  const expected = consentSig(user.id, q);
  if (!q.sig || q.sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(q.sig), Buffer.from(expected))) return authorizeError(res, 'This connection request is no longer valid.');
  if (q.decision !== 'allow') return redirectWith(res, q.redirect_uri, { error: 'access_denied', state: q.state });
  const code = randomToken('hpa_');
  db.prepare(`INSERT INTO oauth_codes (codeHash, clientId, userId, redirectUri, challenge, expiresAt) VALUES (?,?,?,?,?,?)`)
    .run(sha(code), client.id, user.id, q.redirect_uri, q.code_challenge, Date.now() + CODE_TTL);
  redirectWith(res, q.redirect_uri, { code, state: q.state });
});

function tokenError(res, status, error, desc) { res.status(status).set('Cache-Control', 'no-store').json({ error, error_description: desc }); }
// Authenticate the client at the token endpoint: public clients send only client_id; confidential ones prove the secret.
function tokenClient(req) {
  const b = req.body || {};
  let id = b.client_id, secret = b.client_secret;
  const h = req.headers.authorization || '';
  if (h.startsWith('Basic ')) {
    const dec = Buffer.from(h.slice(6), 'base64').toString('utf8'); const i = dec.indexOf(':');
    id = decodeURIComponent(dec.slice(0, i)); secret = decodeURIComponent(dec.slice(i + 1));
  }
  const c = clientRow(id);
  if (!c) return null;
  if (c.secretHash && (!secret || sha(secret) !== c.secretHash)) return null;
  return c;
}
function issueTokens(clientId, userId) {
  const access = randomToken('hpat_'), refresh = randomToken('hprt_'), now = Date.now();
  const ins = db.prepare(`INSERT INTO oauth_tokens (tokenHash, kind, clientId, userId, expiresAt, createdAt) VALUES (?,?,?,?,?,?)`);
  ins.run(sha(access), 'access', clientId, userId, now + ACCESS_TTL, now);
  ins.run(sha(refresh), 'refresh', clientId, userId, now + REFRESH_TTL, now);
  return { access_token: access, token_type: 'Bearer', expires_in: Math.floor(ACCESS_TTL / 1000), refresh_token: refresh, scope: SCOPE };
}
router.post('/oauth/token', formParser, (req, res) => {
  const b = req.body || {};
  const client = tokenClient(req);
  if (!client) return tokenError(res, 401, 'invalid_client', 'Unknown client or bad client secret');
  db.prepare(`DELETE FROM oauth_tokens WHERE expiresAt < ?`).run(Date.now());
  if (b.grant_type === 'authorization_code') {
    const row = b.code ? db.prepare(`SELECT * FROM oauth_codes WHERE codeHash = ?`).get(sha(b.code)) : null;
    if (row) db.prepare(`DELETE FROM oauth_codes WHERE codeHash = ?`).run(row.codeHash);   // single use
    if (!row || row.clientId !== client.id || row.expiresAt < Date.now()) return tokenError(res, 400, 'invalid_grant', 'Code is invalid or expired');
    if (b.redirect_uri && b.redirect_uri !== row.redirectUri) return tokenError(res, 400, 'invalid_grant', 'redirect_uri mismatch');
    if (!b.code_verifier || b64url(crypto.createHash('sha256').update(String(b.code_verifier)).digest()) !== row.challenge) return tokenError(res, 400, 'invalid_grant', 'PKCE verification failed');
    if (!userRow(row.userId)) return tokenError(res, 400, 'invalid_grant', 'Login no longer active');
    return res.set('Cache-Control', 'no-store').json(issueTokens(client.id, row.userId));
  }
  if (b.grant_type === 'refresh_token') {
    const row = b.refresh_token ? db.prepare(`SELECT * FROM oauth_tokens WHERE tokenHash = ? AND kind = 'refresh'`).get(sha(b.refresh_token)) : null;
    if (!row || row.clientId !== client.id || row.expiresAt < Date.now()) return tokenError(res, 400, 'invalid_grant', 'Refresh token is invalid or expired');
    // Check the login first, so a company that's switched off and back on keeps its AI connection.
    if (!userRow(row.userId)) return tokenError(res, 400, 'invalid_grant', 'Login no longer active');
    db.prepare(`DELETE FROM oauth_tokens WHERE tokenHash = ?`).run(row.tokenHash);       // rotate
    return res.set('Cache-Control', 'no-store').json(issueTokens(client.id, row.userId));
  }
  return tokenError(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
});
router.post('/oauth/revoke', formParser, (req, res) => {
  const t = (req.body && req.body.token) || '';
  if (t) db.prepare(`DELETE FROM oauth_tokens WHERE tokenHash = ?`).run(sha(t));
  res.status(200).json({});
});

// ======================================= "AI connections" (portal) =======================================
router.get('/api/ai-connections', requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT t.clientId, c.name, MIN(t.createdAt) AS connectedAt, MAX(COALESCE(t.lastUsedAt, t.createdAt)) AS lastUsedAt
    FROM oauth_tokens t LEFT JOIN oauth_clients c ON c.id = t.clientId
    WHERE t.userId = ? AND t.kind = 'refresh' AND t.expiresAt > ? GROUP BY t.clientId ORDER BY lastUsedAt DESC`).all(req.user.sub, Date.now());
  res.json({ connections: rows.map(r => ({ clientId: r.clientId, name: r.name || 'AI app', connectedAt: r.connectedAt, lastUsedAt: r.lastUsedAt })) });
});
router.delete('/api/ai-connections/:clientId', requireAuth, (req, res) => {
  const n = db.prepare(`DELETE FROM oauth_tokens WHERE userId = ? AND clientId = ?`).run(req.user.sub, req.params.clientId).changes;
  res.json({ ok: true, removed: n });
});

// ============================================== MCP endpoint ==============================================
class ToolError extends Error {}
// Resolve the bearer token to the connected login. Records last use so the portal can show it.
function mcpUser(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  const row = db.prepare(`SELECT * FROM oauth_tokens WHERE tokenHash = ? AND kind = 'access'`).get(sha(h.slice(7).trim()));
  if (!row || row.expiresAt < Date.now()) return null;
  const u = userRow(row.userId);
  if (!u) return null;
  const now = Date.now();
  db.prepare(`UPDATE oauth_tokens SET lastUsedAt = ? WHERE userId = ? AND clientId = ? AND kind = 'refresh'`).run(now, row.userId, row.clientId);
  if (u.role !== 'superadmin') return u;
  // Master admin: work as the HaulProof Help login of the company picked with use_company (same as Open as
  // HaulProof Help in the portal). Until one is picked, only whoami / list_companies / use_company work.
  const master = { id: u.id, email: u.email, name: u.name, clientId: row.clientId };
  const ctx = db.prepare(`SELECT orgId FROM mcp_master_ctx WHERE userId = ? AND clientId = ?`).get(u.id, row.clientId);
  const org = ctx ? db.prepare(`SELECT id, active FROM orgs WHERE id = ?`).get(ctx.orgId) : null;
  if (org && org.active !== 0) {
    let help = null; try { help = ensureSupportAdmin(org.id); } catch (e) {}
    if (help) return Object.assign({}, help, { _master: master });
  }
  return Object.assign({}, u, { _master: master });
}
// Call HaulProof's own REST API as the connected login.
async function api(user, method, path, opts) {
  opts = opts || {};
  const headers = Object.assign({ Authorization: 'Bearer ' + signToken(user) }, opts.headers || {});
  let body = opts.body;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
  const r = await fetch('http://127.0.0.1:' + PORT + path, { method, headers, body });
  let data = {}; try { data = await r.json(); } catch (e) {}
  if (!r.ok) throw new ToolError(data.error || ('HaulProof returned an error (' + r.status + ')'));
  return data;
}
const FMCSA_NOTE = 'FMCSA snapshot only — what FMCSA reported when HaulProof checked. Not a guarantee of a company’s authority, insurance, safety or identity.';
async function checkCarrierRows(user, companies) {
  const rows = (companies || []).slice(0, 500).map(c => ({ mc: String(c.mc || '').replace(/\D/g, ''), dot: String(c.dot || '').replace(/\D/g, ''), kind: c.type === 'broker' ? 'broker' : 'carrier', input: (c.dot ? 'DOT ' + c.dot : 'MC ' + (c.mc || '')) }));
  const out = [];
  for (let i = 0; i < rows.length; i += 25) out.push(...((await api(user, 'POST', '/api/carriers/import/check', { json: { rows: rows.slice(i, i + 25) } })).results || []));
  return out;
}
function carrierRowOut(r) {
  return { input: r.input, status: r.status, type: r.kind, name: r.name || null, mc: r.mcNumber || null, dot: r.dotNumber || null,
    problems: r.problems && r.problems.length ? r.problems : undefined, message: r.message || undefined,
    checked: r.checkedAt ? new Date(r.checkedAt).toISOString().slice(0, 10) + (r.source === 'haulproof' ? ' (HaulProof list)' : ' (FMCSA)') : undefined };
}
const norm = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || '').trim());
// Pick one item by id or by name: exact, then normalized, then a single partial match. Ambiguity is an error.
function pickOne(list, ref, label, nameOf) {
  const r = String(ref || '').trim();
  if (!r) throw new ToolError('No ' + label + ' given.');
  const byId = list.find(x => x.id === r); if (byId) return byId;
  const n = norm(r);
  const exact = list.filter(x => norm(nameOf(x)) === n);
  if (exact.length === 1) return exact[0];
  const partial = exact.length ? exact : list.filter(x => norm(nameOf(x)).indexOf(n) >= 0);
  if (partial.length === 1) return partial[0];
  if (!partial.length) throw new ToolError('No ' + label + ' matches "' + r + '".' + (list.length ? ' Known: ' + list.slice(0, 30).map(nameOf).join(', ') + '.' : ''));
  throw new ToolError('"' + r + '" matches more than one ' + label + ': ' + partial.slice(0, 10).map(nameOf).join(', ') + '. Be more specific or use the id.');
}
async function customers(user) { return (await api(user, 'GET', '/api/customers')).customers || []; }
async function drivers(user) { return ((await api(user, 'GET', '/api/drivers')).drivers || []).filter(d => d.active !== false && d.active !== 0); }
// When a driver tapped their link (Central), for list_drivers
const noTxt = d => d.noText ? { do_not_text: true, do_not_text_note: d.noTextNote || null } : {};   // asked not to be texted their link
const tapped = (d) => { const f = ms => ms ? require('./checkon').fmtCT(ms) + ' CT' : null;
  return { link_first_tapped: f(d.linkOpenedAt), link_last_tapped: f(d.linkLastOpenedAt) }; };
const driverLabel = (d) =>d.name + (d.phone ? ' (' + d.phone + ')' : (d.email ? ' (' + d.email + ')' : ''));
// Carriers this login can put on a load: a broker's approved roster, otherwise every active carrier.
async function carrierList(user) {
  if (user.orgKind === 'broker' || orgKindOf(user) === 'broker') return (await api(user, 'GET', '/api/brokers/my-carriers')).carriers || [];
  return (await api(user, 'GET', '/api/carriers')).carriers || [];
}
function orgKindOf(user) { try { const o = user.orgId ? db.prepare(`SELECT kind FROM orgs WHERE id = ?`).get(user.orgId) : null; return o ? o.kind : null; } catch (e) { return null; } }
async function resolveCarrier(user, ref) {
  const list = await carrierList(user), r = String(ref || '').trim(), digits = r.replace(/\D/g, '');
  if (digits.length >= 5 && digits === r.replace(/^(mc|dot|usdot)\s*#?\s*/i, '')) {
    const hit = list.filter(c => String(c.mcNumber || '').replace(/\D/g, '') === digits || String(c.dotNumber || '').replace(/\D/g, '') === digits);
    if (hit.length === 1) return hit[0];
  }
  return pickOne(list, ref, 'carrier', c => c.name);
}
// A broker working on one of its approved carriers' rosters (drivers / team logins), same as the portal's
// Approved carriers → Drivers & logins. The server checks the carrier is on the approved list and allows it.
const CARRIER_OPT = 'Optional: a carrier on your approved list (name, MC # or DOT #) — work on THAT carrier’s people instead of your own account';
const PICKUP_DESC = 'Pickup appointment, Central time: e.g. "11/20 8:00 AM", "11/20 7-3" (window, checked from its start), "11/20" (date only, checked from 8 AM) or "2026-11-20T08:00". Puts the load on the check-on list when the driver isn’t “On my way” close to it.';
async function carrierDrivers(user, car) {
  return ((await api(user, 'GET', '/api/drivers/for-carrier/' + encodeURIComponent(car.id))).drivers || []);
}
function pickDriver(list, ref) {
  const r = String(ref || '').trim(), digits = r.replace(/\D/g, '');
  if (digits.length >= 7) { const byPhone = list.filter(d => String(d.phone || '').replace(/\D/g, '').endsWith(digits.slice(-10))); if (byPhone.length === 1) return byPhone[0]; }
  return pickOne(list, ref, 'driver', d => d.name);
}
async function putCarrier(user, loadId, carrier) {
  await api(user, 'POST', '/api/loads/' + loadId + '/assign-carrier', { json: { carrierId: carrier.id } });
  return api(user, 'GET', '/api/loads/' + loadId);
}
async function resolveCustomer(user, ref) { return pickOne(await customers(user), ref, 'customer', c => c.name); }
// Drivers that can go on a load: this account's own, plus (when the load has a carrier) that carrier's drivers —
// the same set the assign-driver endpoint accepts.
async function resolveDriver(user, ref, load) {
  let list = await drivers(user);
  if (load && load.carrierId && String(load.carrierId) !== String(user.orgId || '')) {
    const own = db.prepare(`SELECT id, name, phone, email, active FROM drivers WHERE orgId = ? AND active = 1 ORDER BY name`).all(load.carrierId)
      .map(d => Object.assign(d, { carrier: load.carrierName || null }));
    list = list.concat(own);
  }
  const r = String(ref || '').trim(), digits = r.replace(/\D/g, '');
  if (digits.length >= 7) { const byPhone = list.filter(d => String(d.phone || '').replace(/\D/g, '').endsWith(digits.slice(-10))); if (byPhone.length === 1) return byPhone[0]; }
  return pickOne(list, ref, 'driver', d => d.name);
}
// A load by id, PO #, or load # (case-insensitive exact match).
async function resolveLoad(user, ref) {
  const r = String(ref || '').trim();
  if (!r) throw new ToolError('No load given — pass its PO # or id.');
  if (isUuid(r)) return api(user, 'GET', '/api/loads/' + r);
  const rows = (await api(user, 'GET', '/api/loads?q=' + encodeURIComponent(r))).results || [];
  let hit = rows.filter(l => norm(l.poNumber) === norm(r));
  if (!hit.length) hit = rows.filter(l => norm(l.loadNumber) === norm(r));
  if (!hit.length) throw new ToolError('No load with PO # or load # "' + r + '".' + (rows.length ? ' Close matches: ' + rows.slice(0, 8).map(l => l.poNumber || l.loadNumber).join(', ') + '.' : ''));
  if (hit.length > 1) throw new ToolError('More than one load matches "' + r + '". Use the load id.');
  return api(user, 'GET', '/api/loads/' + hit[0].id);
}
function shareOut(s) {
  if (!s) return null;
  return { id: s.id, company: s.company, on: !!s.active, customer: s.customer || 'any', pickup: s.pickup || 'any', delivery: s.delivery || 'any', signed_from: s.from || 'all dates',
    signed_bols_shared_now: s.documents, logins: (s.logins || []).map(l => ({ email: l.email, name: l.name || null, signed_in: !!l.lastLoginAt })) };
}
function loadSummary(l) {
  return { id: l.id, po_number: l.poNumber || null, load_number: l.loadNumber || null, customer: l.customer || null,
    driver: l.driverName || null, truck: l.truck || null, trailer: l.trailer || null, carrier: l.carrierName || null,
    status: l.status || null, created_at: l.createdAt ? new Date(l.createdAt).toISOString() : null };
}
const DOC_STATUS = { awaiting_build: 'needs signature setup', received: 'received', prepared: 'ready to sign', signed: 'signed', emailed: 'signed and emailed', needs_reupload: 'needs re-upload', parked: 'set aside' };
function loadDetail(d, base) {
  return Object.assign(loadSummary(d.load), {
    portal_link: base + '/app?load=' + encodeURIComponent(d.load.id),
    delivery: d.load.podMode === 'paper' ? 'paper BOL (driver sends a photo of the signed BOL' + ((d.load.paperStops || 1) > 1 ? ', ' + d.load.paperStops + ' stops' : '') + ')' : d.load.podMode === 'epod' ? 'ePOD (signed on the phone)' : 'not set',
    pickup: d.load.pickupAt ? require('./checkon').fmtCT(d.load.pickupAt) + ' Central' + (d.load.pickupNote ? ' (' + d.load.pickupNote + ')' : '') : 'not set',
    pickup_city: d.load.origin || null, pickup_po: d.load.pickupPo || null,
    delivery_city: d.load.destination || null, delivery_po: d.load.deliveryPo || null, delivery_date: d.load.deliveryDate || null,
    tracking_link: d.load.trackingUrl || null,
    // Samsara truck GPS (samsara.js): the truck being read and where it was last, with miles to the next stop
    samsara: d.load.samsaraVehicleName ? { truck: d.load.samsaraVehicleName, where: d.load.samsaraPos ? require('./samsara').posText(d.load.samsaraPos) : 'no location yet', as_of: d.load.samsaraPos ? require('./checkon').fmtCT(d.load.samsaraPos.at) + ' Central' : null } : null,
    // the driver's Load info (stops, phones, hours, PU #s) from the rate con or the booking; null = not added yet
    load_info: d.load.loadInfo || null,
    last_note: d.load.lastNote ? d.load.lastNote + ' (' + (d.load.lastNoteBy || '') + ', ' + require('./checkon').fmtCT(d.load.lastNoteAt) + ')' : null,
    // the driver's pickup photos: which one is the BOL signed at pickup (cleaned up), the rest freight/seal photos
    pickup_photos: (() => { let l = []; try { l = (typeof d.load.pickedUpPhotos === 'string' ? JSON.parse(d.load.pickedUpPhotos) : d.load.pickedUpPhotos) || []; } catch (e) {} return l.length ? l.map(p => p && p.kind === 'bol' ? 'Signed BOL at pickup' + (p.cleaned ? ' (cleaned up)' : '') : 'photo').join(', ') : null; })(),
    driver_status: d.load.pickedUpAt ? 'picked up ' + require('./checkon').fmtCT(d.load.pickedUpAt) : d.load.enRouteAt ? 'on the way since ' + require('./checkon').fmtCT(d.load.enRouteAt) : 'not on the way yet',
    // the company's own load fields (Release #, Trailer #…) with this load's values
    load_fields: (d.loadFields || []).length ? Object.fromEntries(d.loadFields.map(f => [f.name, f.value || (f.required ? '(missing, required)' : '')])) : undefined,
    documents: (d.pods || []).filter(p => p.status !== 'parked' && p.status !== 'not_used').map(p => ({ id: p.id, stop: p.stopNumber, type: p.docType, filename: p.filename, status: (DOC_STATUS[p.status] || p.status) + (p.paperSigned ? ' (photo of the paper BOL)' : ''), receiver: p.receiverName || null, signature_setup_link: base + '/prepare?id=' + p.id })),
    // Driver check-in / check-out per stop (when the account records in/out times).
    in_out_times: (d.stopTimes || []).map(t => {
      const iso = (ms) => ms ? new Date(ms).toISOString() : null;
      return { stop: t.kind === 'pickup' ? 'pickup' : 'stop ' + t.stopNumber, time_in: iso(t.inAt), time_out: iso(t.outAt),
        minutes_on_site: (t.inAt && t.outAt) ? Math.round((t.outAt - t.inAt) / 60000) : null, out_recorded_by: t.outSource };
    }),
  });
}
// Same buckets as the dispatch Dashboard: needs setup → done → on the road → ready for the driver → open.
function loadCat(l) {
  if (l.needsSetup) return 'setup';
  if (l.redoOut || l.pickPending) return 'road';
  if (l.stopsTotal > 0 && l.stopsDone >= l.stopsTotal) return 'done';
  if (l.pickedUpAt || l.stopsDone > 0) return 'road';
  if (l.readyToSign) return 'ready';
  return 'open';
}
// A 7-day download link for one signed document, openable without signing in (for billing / sending to someone).
function downloadLink(base, pod) { return base + '/d/' + jwt.sign({ k: 'dl', p: pod.id }, JWT_SECRET, { expiresIn: '7d' }); }
const isSigned = (p) => (p.status === 'signed' || p.status === 'emailed') && !p.pickPending;   // a copy waiting on dispatch's pick isn't final yet
// ?orgId= for routes that read it from the query when the caller is the master admin working in a company.
const orgQ = user => user.orgId ? '?orgId=' + encodeURIComponent(user.orgId) : '';
function needCompany(user) { if (!user.orgId) throw new ToolError('This login isn’t tied to a company, so it can’t change loads. Reconnect with a company login.'); }
// Only the owning company files documents (uploads land under the uploader's company).
function needOwner(user, load) { if ((load.orgId || null) !== (user.orgId || null)) throw new ToolError('Load ' + (load.poNumber || load.id) + ' belongs to another company, so documents can’t be attached from this login.'
  + (sharesLoad(user, load) ? ' If it’s the BOL the receiver already signed, file it with add_signed_bol (or get_upload_link with signed: true).' : '')); }
// The carrier or broker on someone else's load may file the BOL the receiver already signed, as in the portal
// (pods /office-signed): their dispatcher has the delivered paperwork. Cory's BOL was blocked here 12/15.
const sharesLoad = (user, load) => !!user.orgId && (load.carrierId === user.orgId || load.brokerId === user.orgId);
function needSignedFiler(user, load) {
  if ((load.orgId || null) === (user.orgId || null)) return null;
  if (!sharesLoad(user, load)) needOwner(user, load);
  if (!['admin', 'dispatcher', 'superadmin'].includes(user.role)) throw new ToolError('Only an admin or dispatcher login can file a signed BOL.');
  return 'sent by ' + (orgName(user.orgId) || 'the carrier');   // shows in the load's history who sent it
}

// Fetch a PDF from a public https URL. Blocks private/internal addresses so the server can't be pointed at itself.
async function fetchPdfFromUrl(url) {
  let u; try { u = new URL(url); } catch (e) { throw new ToolError('file_url is not a valid URL.'); }
  if (u.protocol !== 'https:') throw new ToolError('file_url must start with https://');
  const addrs = await require('dns').promises.lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length) throw new ToolError('Couldn’t find the server in file_url.');
  const priv = (a) => /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(a) || /^(::1$|::$|f[cd]|fe80|::ffff:(10|127|169\.254|192\.168)\.)/i.test(a);
  if (addrs.some(a => priv(a.address))) throw new ToolError('file_url points to a private network address.');
  const r = await fetch(u.toString(), { redirect: 'error' }).catch(() => null);
  if (!r || !r.ok) throw new ToolError('Couldn’t download file_url' + (r ? ' (HTTP ' + r.status + ')' : '') + '.');
  const len = Number(r.headers.get('content-length') || 0);
  if (len > MAX_DOC_BYTES) throw new ToolError('That file is too large (max 20 MB).');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_DOC_BYTES) throw new ToolError('That file is too large (max 20 MB).');
  return buf;
}

// add_pickup_photos taken_at: an ISO time with a zone as given, "YYYY-MM-DDTHH:MM" as Central time, else now.
function parseTakenAt(v) {
  const s = String(v || '').trim(); if (!s) return Date.now();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})$/);
  const t = m ? require('./checkon').ctToEpoch(+m[1], +m[2], +m[3], +m[4], +m[5]) : Date.parse(s);
  if (!Number.isFinite(t)) throw new ToolError('taken_at isn’t a time I can read — use e.g. "2026-12-17T10:18".');
  return Math.min(t, Date.now());
}

const str = (description) => ({ type: 'string', description });
// Where the load picks up and delivers, and each end's own PO # (the shipper's / receiver's), shown on the load page
const STOP_PROPS = {
  pickup_city: str('Pickup city and state, e.g. "Osceola, AR"'), delivery_city: str('Delivery city and state, e.g. "Catoosa, OK"'),
  pickup_po: str('The shipper’s PO # for the pickup, if it has one'), delivery_po: str('The receiver’s PO # for the delivery, if it has one'),
  delivery_date: str('Delivery date, e.g. "12/2" or "2026-12-02" ("none" clears it)') };
const TOOLS = [
  { name: 'whoami', title: 'Who am I connected as',
    description: 'Shows which HaulProof login and company this connection acts as, and what it can do.',
    inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true },
    run: async (user) => user._master
      ? { connected_as: user._master.email, role: 'master admin', working_in: orgName(user.orgId) || null, acting_as: user.orgId ? 'HaulProof Help' : null,
          note: user.orgId ? 'Changes are made in ' + orgName(user.orgId) + '. Use use_company to switch.' : 'No company picked yet — use list_companies and use_company.' }
      : ({ name: user.name || null, email: user.email, role: user.role, company: orgName(user.orgId) }) },

  { name: 'list_companies', title: 'List companies (master admin)', masterOnly: true,
    description: 'Master admin only: lists every company on HaulProof (customers, carriers, brokers, receivers). Optionally filter by name.',
    inputSchema: { type: 'object', properties: { search: str('Part of a company name') } }, annotations: { readOnlyHint: true },
    run: async (user, a) => { const n = norm(a.search);
      const rows = db.prepare(`SELECT id, name, kind, active FROM orgs ORDER BY name COLLATE NOCASE`).all().filter(o => !n || norm(o.name).indexOf(n) >= 0);
      return { working_in: orgName(user.orgId) || null, companies: rows.map(o => ({ id: o.id, name: o.name, type: o.kind, active: o.active !== 0 })) }; } },

  { name: 'list_receivers', title: 'List receivers (master admin)', masterOnly: true,
    description: 'Master admin only: lists receivers (delivery locations) with address, contacts, parent company, how many documents were delivered to each and which customers use it — for spotting and cleaning up duplicates. Optionally filter by name.',
    inputSchema: { type: 'object', properties: { search: str('Part of a receiver name'),
      include_merged: { type: 'boolean', description: 'true = also list old entries already merged into another receiver (they are turned off), with what they were merged into' } } }, annotations: { readOnlyHint: true },
    run: async (user, a) => { const n = norm(a.search);
      const rows = db.prepare(`SELECT * FROM orgs WHERE (roles LIKE '%"receiver"%' OR kind = 'receiver')` + (a.include_merged ? '' : ` AND mergedInto IS NULL`) + ` ORDER BY name COLLATE NOCASE`).all().filter(o => !n || norm(o.name).indexOf(n) >= 0);
      const docs = db.prepare(`SELECT COUNT(*) n FROM pods WHERE receiverId = ?`), custs = db.prepare(`SELECT o.name FROM customer_receivers cr JOIN orgs o ON o.id = cr.orgId WHERE cr.receiverId = ?`);
      const contacts = db.prepare(`SELECT name, email, receiveBol FROM receiver_contacts WHERE receiverId = ?`), parent = db.prepare(`SELECT name FROM orgs WHERE id = ?`);
      return { total: rows.length, receivers: rows.slice(0, 300).map(o => ({ id: o.id, name: o.name, active: o.active !== 0,
        address: [o.address, o.city, o.state, o.zip].filter(Boolean).join(', ') || null, contact: [o.contactName, o.contactEmail, o.contactPhone].filter(Boolean).join(' · ') || null,
        parent: o.parentId ? ((parent.get(o.parentId) || {}).name || null) : null,
        ...(o.mergedInto ? { merged_into: (parent.get(o.mergedInto) || {}).name || o.mergedInto } : {}), documents_delivered: docs.get(o.id).n,
        used_by: custs.all(o.id).map(r => r.name), bol_contacts: contacts.all(o.id).map(c => c.email + (c.receiveBol ? ' (gets BOL)' : '')) })) }; } },

  { name: 'recent_problems', title: 'What went wrong lately (master admin)', masterOnly: true,
    description: 'Master admin only: the HaulProof problem log across every company — errors on drivers’ phones, on desktop pages and on the server, freezes and restarts, and what people sent with “Report a problem”. Use it for “is HaulProof working?”, “any errors today?” or when a driver or carrier says it didn’t work. times = how often the same problem repeated.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 60, description: 'How many days back (default 1)' }, search: str('Only problems mentioning this driver, company, PO # or text') } }, annotations: { readOnlyHint: true },
    run: async (_user, a) => {
      const P = require('./problems'), q = String(a.search || '').trim().toLowerCase(), days = Math.min(60, Math.max(1, Number(a.days) || 1));
      const rows = P.list(days).filter(p => !q || [p.who, p.company, p.po, p.message].join(' ').toLowerCase().includes(q));
      return { days, total: rows.length, problems: rows.slice(0, 100).map(p => ({ last: P.when(p.lastAt) + ' Central', first: P.when(p.firstAt) + ' Central', times: p.times, where: P.WHERE[p.source] || p.source,
        kind: p.kind, message: p.message, po: p.po || null, who: p.who || null, company: p.company || null, page: p.page || null, device: p.device || null })) };
    } },
  { name: 'use_company', title: 'Work in a company (master admin)', masterOnly: true,
    description: 'Master admin only: switch this connection to work in one company. Everything after this (loads, drivers, documents, needs_attention) happens in that company as its HaulProof Help login, until you switch again. Tell the user which company you are now working in.',
    inputSchema: { type: 'object', properties: { company: str('Company name or id') }, required: ['company'] },
    run: async (user, a) => {
      const all = db.prepare(`SELECT id, name, kind, active FROM orgs`).all();
      const o = pickOne(all, a.company, 'company', x => x.name);
      if (o.active === 0) throw new ToolError(o.name + ' is turned off in HaulProof, so it can’t be used.');
      if (!ensureSupportAdmin(o.id)) throw new ToolError('Couldn’t prepare the HaulProof Help login for ' + o.name + '.');
      db.prepare(`INSERT INTO mcp_master_ctx (userId, clientId, orgId, updatedAt) VALUES (?,?,?,?) ON CONFLICT(userId, clientId) DO UPDATE SET orgId = excluded.orgId, updatedAt = excluded.updatedAt`)
        .run(user._master.id, user._master.clientId, o.id, Date.now());
      console.log('[mcp] master admin ' + user._master.email + ' now working in ' + o.name);
      return { now_working_in: o.name, type: o.kind, acting_as: 'HaulProof Help', note: 'Changes from here on are made in ' + o.name + '.' };
    } },

  { name: 'merge_companies', title: 'Merge a duplicate company (master admin)', masterOnly: true,
    description: 'Master admin only: when the same company has two HaulProof accounts (e.g. a carrier added by MC # and again by its dispatcher’s access request), '
      + 'moves the duplicate’s team logins and drivers into the real account and turns the duplicate off (kept for history). Refuses if the duplicate already has loads or documents. '
      + 'Use list_companies to get both ids (names repeat). Confirm with the user first.',
    inputSchema: { type: 'object', properties: { duplicate: str('The duplicate company’s id (it gets turned off)'), keep: str('The real company’s id (everything moves here)') }, required: ['duplicate', 'keep'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => {
      const { mergeCompanyInto, MergeError } = require('./merge');
      try { const r = mergeCompanyInto(String(a.duplicate || '').trim(), String(a.keep || '').trim());
        console.log('[mcp] master admin ' + user._master.email + ' merged ' + r.from + ' into ' + r.into);
        return r; }
      catch (e) { if (e instanceof MergeError) throw new ToolError(e.message); throw e; }
    } },

  { name: 'move_login', title: 'Move a team login to another company (master admin)', masterOnly: true,
    description: 'Master admin only: moves one team login (by email) into another company, e.g. a login that ended up in a stray duplicate account. '
      + 'Its password and connected apps (an FMS connection made with it) keep working and act in the new company from then on. '
      + 'Without company it just shows which company the login is in. Master admin and HaulProof Help logins can’t be moved. Confirm with the user first.',
    inputSchema: { type: 'object', properties: { email: str('The login’s email'), company: str('Company name or id to move it into (from list_companies); leave out to only look'),
      role: { type: 'string', enum: ['admin', 'dispatcher', 'sales'], description: 'Optional: its role in the new company (default: keep)' } }, required: ['email'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => {
      const u = db.prepare(`SELECT id, email, name, role, orgId FROM users WHERE LOWER(email) = LOWER(?)`).get(String(a.email || '').trim());
      if (!u) throw new ToolError('No login with that email');
      const orgOf = id => id ? db.prepare(`SELECT id, name, kind, active FROM orgs WHERE id = ?`).get(id) : null;
      const cur = orgOf(u.orgId);
      const now = { email: u.email, name: u.name, role: u.role, company: cur ? cur.name : null, company_type: cur ? cur.kind : null, company_id: u.orgId || null };
      if (!a.company) return now;
      if (u.role === 'superadmin' || /^haulproofhelp\+/i.test(u.email)) throw new ToolError('Master admin and HaulProof Help logins can’t be moved');
      const to = pickOne(db.prepare(`SELECT id, name, kind, active FROM orgs`).all(), a.company, 'company', x => x.name);
      if (!to.active) throw new ToolError(to.name + ' is turned off; move the login into an active company');
      if (to.id === u.orgId) return Object.assign(now, { changed: false, note: 'Already in ' + to.name });
      const role = a.role || u.role;
      db.prepare(`UPDATE users SET orgId = ?, role = ? WHERE id = ?`).run(to.id, role, u.id);
      console.log('[mcp] master admin ' + user._master.email + ' moved login ' + u.email + ' from ' + (cur ? cur.name : 'no company') + ' to ' + to.name);
      return { email: u.email, moved_from: cur ? cur.name + ' (' + cur.kind + ')' : null, moved_to: to.name + ' (' + to.kind + ')', role, changed: true,
        note: 'Signed-in sessions pick up the new company at the next sign-in; connected apps (FMS) act in it right away.' };
    } },

  { name: 'set_company_active', title: 'Turn a company off or on (master admin)', masterOnly: true,
    description: 'Master admin only: turns a company (customer, carrier, broker or receiver) off or back on, the same as Deactivate / Reactivate in Master Admin. '
      + 'Off locks out its logins and driver links and hides it from carrier and customer pick lists; nothing is deleted, and turning it back on restores everything. '
      + 'Use list_companies first to get the right one (names can repeat across types). Confirm with the user first.',
    inputSchema: { type: 'object', properties: { company: str('Company name or id from list_companies'), active: { type: 'boolean', description: 'false = turn off, true = turn back on' } }, required: ['company', 'active'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => {
      const all = db.prepare(`SELECT id, name, kind, active FROM orgs`).all();
      const o = pickOne(all, a.company, 'company', x => x.name);
      const on = !!a.active;
      if ((o.active !== 0) === on) return { company: o.name, type: o.kind, active: on, changed: false, note: o.name + ' was already ' + (on ? 'on' : 'off') + '.' };
      db.prepare(`UPDATE orgs SET active = ? WHERE id = ?`).run(on ? 1 : 0, o.id);
      console.log('[mcp] master admin ' + user._master.email + ' turned ' + o.name + ' (' + o.kind + ') ' + (on ? 'on' : 'off'));
      const ctx = db.prepare(`SELECT orgId FROM mcp_master_ctx WHERE userId = ? AND clientId = ?`).get(user._master.id, user._master.clientId);
      return { company: o.name, type: o.kind, active: on, changed: true,
        note: on ? o.name + ' is back on: its logins and driver links work again.' : o.name + ' is off: its logins and driver links stop working; nothing was deleted.'
          + (ctx && ctx.orgId === o.id ? ' This connection was working in it, so pick another company with use_company.' : '') };
    } },

  { name: 'rename_company', title: 'Rename a company (master admin)', masterOnly: true,
    description: 'Master admin only: changes a company’s name, e.g. a carrier HaulProof named from its FMCSA legal (owner) name that goes by its DBA '
      + '("JIM JOHNSON" → "JIM-MAR TRANSPORTATION"). For a carrier, the carrier name on its loads changes too. MC # and DOT # stay the same. '
      + 'Use list_companies first to get the right one. Confirm the new name with the user first.',
    inputSchema: { type: 'object', properties: { company: str('Company name or id from list_companies'), name: str('The new name') }, required: ['company', 'name'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => {
      const all = db.prepare(`SELECT id, name, kind FROM orgs`).all();
      const o = pickOne(all, a.company, 'company', x => x.name);
      const name = String(a.name || '').trim().slice(0, 120);
      if (!name) throw new ToolError('Give the new name');
      if (name === o.name) return { company: o.name, type: o.kind, changed: false, note: 'It already has that name.' };
      const loads = db.transaction(() => {
        db.prepare(`UPDATE orgs SET name = ? WHERE id = ?`).run(name, o.id);
        return o.kind === 'carrier' ? db.prepare(`UPDATE loads SET carrierName = ? WHERE carrierId = ?`).run(name, o.id).changes : 0;
      })();
      console.log('[mcp] master admin ' + user._master.email + ' renamed ' + o.name + ' (' + o.kind + ') to ' + name);
      return { was: o.name, now: name, type: o.kind, changed: true, loads_updated: loads };
    } },

  { name: 'delete_load', title: 'Delete a load',
    description: 'Deletes one load and its documents, the same as Delete in Documents / Loads: recoverable, a master admin can restore it from the recovery bin. '
      + 'If only the carrier cancelled and the load still runs, use unassign_carrier instead — never delete the load for that. '
      + 'Only the company that owns the load can delete it. Call it first without confirm to see what would go (PO #, documents, how many are signed), '
      + 'tell the user, and call again with confirm true only after they say yes.',
    inputSchema: { type: 'object', properties: { load: str('PO #, load #, or load id'), confirm: { type: 'boolean', description: 'true = delete it now (only after the user agreed)' } }, required: ['load'] },
    annotations: { readOnlyHint: false, destructiveHint: true },
    run: async (user, a) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load);
      const docs = db.prepare(`SELECT status FROM pods WHERE loadId = ?`).all(d.load.id);
      const signedN = docs.filter(x => x.status === 'signed' || x.status === 'emailed').length;
      const what = { po_number: d.load.poNumber, load_number: d.load.loadNumber || null, documents: docs.length, signed_documents: signedN };
      if (!a.confirm) return Object.assign({ would_delete: true }, what,
        { note: 'Nothing deleted yet. ' + (signedN ? signedN + ' signed document(s) would go too (recoverable). ' : '') + 'Ask the user, then call again with confirm true.' });
      const r = await api(user, 'DELETE', '/api/loads/' + encodeURIComponent(d.load.id));
      return Object.assign({ deleted: true }, what, { documents_deleted: r.deletedPods != null ? r.deletedPods : docs.length,
        note: 'Deleted. It can be restored from the recovery bin by a master admin.' });
    } },

  { name: 'file_signed_bol', title: 'File a driver’s upload as another load’s signed BOL',
    description: 'For a driver who started his own load and uploaded the BOL the receiver already signed, instead of sending the photo from the load he was given. '
      + 'Moves that document onto the right load (it must be assigned to the same carrier) as the stop’s signed paper BOL, keeping the upload’s time and GPS; '
      + 'switches that load to paper BOL, shows it completed, emails the signed copy to the usual list, and deletes the driver’s now-empty load (recoverable). '
      + 'Work in the carrier’s company (use_company) when the stray load is the carrier’s own. Confirm the document and the load with the user first.',
    inputSchema: { type: 'object', properties: { document: str('Id of the driver’s uploaded document (from get_load)'), load: str('PO #, load #, or load id it is the signed BOL for'),
      stop: { type: 'integer', minimum: 1, description: 'Stop number on that load (default 1)' } }, required: ['document', 'load'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load);
      const r = await api(user, 'POST', '/api/pods/' + encodeURIComponent(String(a.document).trim()) + '/file-as-signed', { json: { loadId: d.load.id, stopNumber: a.stop || 1 } });
      return { filed: true, po_number: r.poNumber, stop: r.stop, removed_empty_load: r.removedLoad || null, emailing_to: r.recipients || [],
        note: 'Filed as the signed paper BOL. The signed copy is emailing in the background; the load history shows the result.' };
    } },

  { name: 'file_pickup_photo', title: 'File a driver’s upload as another load’s pickup photo',
    description: 'For a driver who started his own load to send a photo taken at PICKUP (e.g. the shipper’s BOL before the receiver signed, or the loaded freight), '
      + 'instead of adding it from the load he was given. Moves the photo(s) into that load’s pickup photos (it must be assigned to the same carrier), keeping the upload time; '
      + 'removes the stray document and the driver’s now-empty load (both recoverable). Nothing is emailed and the load is not marked delivered. '
      + 'If the receiver already signed it, use file_signed_bol instead. Work in the carrier’s company (use_company) when the stray load is the carrier’s own. '
      + 'Also: a photo already filed as a stop’s signed paper BOL on this SAME load that was really taken at pickup (before the receiver signed) — give that document and the same load: '
      + 'it moves to the pickup photos and the stop goes back to waiting for the signed BOL (its automatic check-out time is cleared). Confirm with the user first.',
    inputSchema: { type: 'object', properties: { document: str('Id of the driver’s uploaded document (from get_load)'), load: str('PO #, load #, or load id it is the pickup photo for') }, required: ['document', 'load'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load);
      const r = await api(user, 'POST', '/api/pods/' + encodeURIComponent(String(a.document).trim()) + '/file-as-pickup-photo', { json: { loadId: d.load.id } });
      return { filed: true, po_number: r.poNumber, photos_added: r.photos, pickup_photos_on_load: r.totalPickupPhotos, removed_empty_load: r.removedLoad || null };
    } },

  { name: 'add_pickup_photos', title: 'Add pickup photos from an email or file',
    description: 'Adds photos taken at PICKUP that came in some other way than the driver app (the carrier emailed the seal, reefer setting, temperature reading or loaded freight) '
      + 'to a load’s pickup photos, where they show on the load and travel with the signed BOL. Each file is a JPEG photo, or a PDF whose pages are photos; '
      + 'give them as files (each file_base64 or a public https file_url). For files on disk, use get_upload_link with doc_type PICKUP_PHOTO and POST each JPEG (Content-Type: image/jpeg) instead. '
      + 'A load keeps at most 12 pickup photos. If the load wasn’t picked up yet it shows as picked up at taken_at (default now). Nothing is emailed. '
      + 'The carrier or broker on another company’s load can add them too. Skip a photo that is already on the load (e.g. the BOL).',
    inputSchema: { type: 'object', properties: { load: str('PO #, load #, or load id'),
      files: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', properties: { file_base64: str('The JPEG (or PDF of photos), base64-encoded'), file_url: str('Public https link to it') } } },
      taken_at: str('When they were taken, e.g. "2026-12-17T10:18" Central or ISO time (default now)'),
      note: str('Where they came from / what they show, e.g. "OnTrack email 10:18: seal 1107405, reefer 44°F, pulp 40.8°F"') }, required: ['load', 'files'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a, base) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load); const from = needSignedFiler(user, d.load);
      const bufs = [];
      for (const f of a.files || []) {
        if (f && f.file_base64) { const b = Buffer.from(String(f.file_base64).replace(/^data:[^,]*,/, ''), 'base64'); if (b.length > MAX_DOC_BYTES) throw new ToolError('A file is too large (max 20 MB).'); bufs.push(b); }
        else if (f && f.file_url) bufs.push(await fetchPdfFromUrl(f.file_url));
        else throw new ToolError('Each file needs file_base64 or file_url — or use get_upload_link with doc_type PICKUP_PHOTO.');
      }
      const at = parseTakenAt(a.taken_at);
      try {
        const r = await require('./pods').addPickupPhotos({ load: d.load, files: bufs, at, who: user.email || user.name || 'dispatch', note: [from, a.note].filter(Boolean).join(' · ') });
        return { added: r.photos, pickup_photos_on_load: r.totalPickupPhotos, marked_picked_up: r.markedPickedUp, po_number: d.load.poNumber, portal_link: base + '/app?load=' + d.load.id };
      } catch (e) { if (e.status) throw new ToolError(e.message); throw e; }
    } },

  { name: 'restore_load', title: 'Restore a deleted load',
    description: 'Brings a deleted load and the documents deleted with it back from the recovery bin. Works in the company the load belonged to (use_company). '
      + 'Give the PO # / load # as it was, or the load id. Without a match, lists what is in this company’s recovery bin.',
    inputSchema: { type: 'object', properties: { load: str('PO #, load #, or load id of the deleted load') }, required: ['load'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => {
      needCompany(user);
      const bin = await api(user, 'GET', '/api/trash');
      const q = String(a.load || '').trim().toLowerCase();
      const hit = (bin.loads || []).find(l => [l.id, l.poNumber, l.loadNumber].some(v => v && String(v).toLowerCase() === q));
      if (!hit) return { restored: false, note: 'Not in this company’s recovery bin.', in_bin: (bin.loads || []).slice(0, 25).map(l => ({ id: l.id, po_number: l.poNumber, load_number: l.loadNumber, documents: l.docCount, deleted_at: new Date(l.deletedAt).toISOString() })) };
      const r = await api(user, 'POST', '/api/trash/load/' + encodeURIComponent(hit.id) + '/restore');
      return { restored: true, load_id: hit.id, po_number: hit.poNumber, documents_restored: r.restoredDocs };
    } },

  { name: 'remove_document', title: 'Remove a document from a load',
    description: 'Takes one document off a load, the same as Delete on the document in HaulProof: it goes to the recovery bin (restore_document brings it back). '
      + 'Use it for a file put on the wrong load, a duplicate, or a pickup BOL filed as the signed delivery BOL — removing the signed BOL puts the stop back to waiting. '
      + 'If a driver was waiting to sign it, they get a notice that dispatch removed it. Nothing is emailed. '
      + 'Call it first without confirm to see the document (load, stop, file name, status), tell the user, and call again with confirm true only after they say yes.',
    inputSchema: { type: 'object', properties: {
      document: str('Document id (from get_load). Or give load (+ stop) instead'),
      load: str('Or: PO #, load #, or load id — used when the load has one document on that stop'),
      stop: { type: 'integer', minimum: 1, description: 'Stop number with load (default: the only document on the load)' },
      confirm: { type: 'boolean', description: 'true = remove it now (only after the user agreed)' } } },
    annotations: { readOnlyHint: false, destructiveHint: true },
    run: async (user, a) => {
      needCompany(user);
      let doc;
      if (a.document) {
        doc = db.prepare(`SELECT * FROM pods WHERE id = ?`).get(String(a.document).trim());
        if (!doc) throw new ToolError('No document with that id. Use get_load to see the load’s documents.');
        await resolveLoad(user, doc.loadId);   // access check: the load must be visible to this login
      } else if (a.load) {
        const d = await resolveLoad(user, a.load);
        let docs = db.prepare(`SELECT * FROM pods WHERE loadId = ? ORDER BY uploadedAt`).all(d.load.id);
        if (a.stop) docs = docs.filter(x => (x.stopNumber || 1) === a.stop);
        if (!docs.length) throw new ToolError('That load has no document' + (a.stop ? ' on stop ' + a.stop : '') + '.');
        if (docs.length > 1) return { removed: false, note: 'More than one document — pick one by id and call again.',
          documents: docs.map(x => ({ id: x.id, stop: x.stopNumber || null, type: x.docType || 'BOL', filename: x.filename, status: x.status })) };
        doc = docs[0];
      } else throw new ToolError('Give document (its id) or load.');
      const what = { document: doc.id, po_number: doc.poNumber, stop: doc.stopNumber || null, type: doc.docType || 'BOL', filename: doc.filename, status: doc.status };
      if (!a.confirm) return Object.assign({ would_remove: true }, what, { note: 'Nothing removed yet. '
        + (doc.status === 'signed' || doc.status === 'emailed' ? 'It is signed — removing it puts that stop back to waiting for a signed BOL. ' : '')
        + 'Ask the user, then call again with confirm true.' });
      await api(user, 'DELETE', '/api/pods/' + encodeURIComponent(doc.id));
      return Object.assign({ removed: true }, what, { note: 'Removed. It is in the recovery bin; restore_document brings it back.' });
    } },

  { name: 'restore_document', title: 'Restore a removed document',
    description: 'Puts a document that was removed on its own (remove_document, or Delete in HaulProof) back on its load from the recovery bin. '
      + 'Give the document id, or the PO # / load # to see what is in the bin for that load. Admin logins only.',
    inputSchema: { type: 'object', properties: { document: str('Removed document id'), load: str('Or: PO # / load # to list its removed documents') } },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => {
      needCompany(user);
      const bin = await api(user, 'GET', '/api/trash');
      const q = String(a.load || '').trim().toLowerCase();
      const docs = (bin.docs || []).filter(x => a.document ? x.id === String(a.document).trim()
        : [x.poNumber, x.loadNumber, x.loadId].some(v => v && String(v).toLowerCase().replace(/-0$/, '') === q.replace(/-0$/, '')));
      const list = docs.map(x => ({ id: x.id, po_number: x.poNumber, stop: x.stopNumber || null, filename: x.filename, status: x.status, removed_at: new Date(x.deletedAt).toISOString(), removed_by: x.deletedBy }));
      if (docs.length !== 1 || !a.document) return { restored: false, note: docs.length ? 'Call again with document set to the one to restore.' : 'Nothing matching in this company’s recovery bin.', in_bin: list.slice(0, 25) };
      await api(user, 'POST', '/api/trash/doc/' + encodeURIComponent(docs[0].id) + '/restore');
      return Object.assign({ restored: true }, list[0]);
    } },

  { name: 'list_customers', title: 'List customers',
    description: 'Lists the companies on this account’s customer list (the customer a load is for). Optionally filter by name.',
    inputSchema: { type: 'object', properties: { search: str('Part of a customer name to filter by') } }, annotations: { readOnlyHint: true },
    run: async (user, a) => { const n = norm(a.search); return { customers: (await customers(user)).filter(c => !n || norm(c.name).indexOf(n) >= 0).map(c => ({ id: c.id, name: c.name })) }; } },

  { name: 'add_customer', title: 'Add a customer',
    description: 'Adds a company to this account’s customer list. If one with the same name already exists, returns it instead of adding a duplicate. Check list_customers first.',
    inputSchema: { type: 'object', properties: { name: str('Company name, e.g. "Dannar Outdoor Solutions LLC"') }, required: ['name'] },
    run: async (user, a) => { needCompany(user); const r = await api(user, 'POST', '/api/customers', { json: { name: String(a.name || '').trim() } }); return { customer: { id: r.customer.id, name: r.customer.name }, already_existed: !!r.existed }; } },

  // ---- the company's own load fields and names for the standard ones ----
  { name: 'list_load_fields', title: 'See your load fields',
    description: 'Lists what this company calls its standard fields (PO #, Load #, Customer, Delivered to, Sales rep, Driver, Truck) and the load fields it added itself, with whether each is required and shown to drivers.',
    inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true },
    run: async (user) => { needCompany(user); const r = await api(user, 'GET', '/api/load-fields');
      return { standard_fields: Object.keys(r.defaults).map(k => ({ field: r.defaults[k], called: r.labels[k] })), own_fields: r.fields.map(f => ({ name: f.name, type: f.kind, required: f.required, driver_sees_it: f.showDriver })) }; } },

  { name: 'rename_field', title: 'Rename a standard field',
    description: 'Calls a standard field something else for everyone on this company’s account (screens, lists, driver app), e.g. "PO #" → "BOL #", "Load #" → "Trip #", "Truck" → "Unit". Empty name goes back to the usual name. Admin logins only. Confirm with the user first.',
    inputSchema: { type: 'object', properties: { field: { type: 'string', enum: ['PO #', 'Load #', 'Customer', 'Delivered to', 'Sales rep', 'Driver', 'Truck'] }, new_name: str('What to call it ("" = the usual name)') }, required: ['field', 'new_name'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => { needCompany(user); const r0 = await api(user, 'GET', '/api/load-fields');
      const key = Object.keys(r0.defaults).find(k => r0.defaults[k] === a.field || r0.labels[k] === a.field); if (!key) throw new ToolError('Pick one of the standard fields.');
      const r = await api(user, 'PUT', '/api/load-fields/label', { json: { field: key, label: a.new_name } , headers: { 'X-HP-Via': 'connector' } }); return { saved: true, field: r0.defaults[key], now_called: r.labels[key] }; } },

  { name: 'add_load_field', title: 'Add a load field',
    description: 'Adds a field the company names itself that stays with every load, e.g. "Release #", "Trailer #", "Pickup #". Choose text, number or date; required (the load shows it missing) and whether the driver sees it. Admin logins only. Confirm with the user first.',
    inputSchema: { type: 'object', properties: { name: str('Field name'), type: { type: 'string', enum: ['text', 'number', 'date'] }, required: { type: 'boolean' }, driver_sees_it: { type: 'boolean' } }, required: ['name'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => { needCompany(user);
      await api(user, 'POST', '/api/load-fields', { json: { name: a.name, kind: a.type || 'text', required: !!a.required, showDriver: !!a.driver_sees_it } , headers: { 'X-HP-Via': 'connector' } });
      return { added: String(a.name).trim(), type: a.type || 'text', required: !!a.required, driver_sees_it: !!a.driver_sees_it }; } },

  { name: 'change_load_field', title: 'Change or remove a load field',
    description: 'Renames one of the company’s own load fields, makes it required or optional, shows or hides it for drivers, or removes it (values already on loads stay in their history). Admin logins only. Confirm with the user first.',
    inputSchema: { type: 'object', properties: { field: str('The field’s current name'), new_name: str('Optional new name'), required: { type: 'boolean' }, driver_sees_it: { type: 'boolean' }, remove: { type: 'boolean' } }, required: ['field'] },
    annotations: { readOnlyHint: false, destructiveHint: true },
    run: async (user, a) => { needCompany(user); const r0 = await api(user, 'GET', '/api/load-fields');
      const f = pickOne(r0.fields, a.field, 'load field', x => x.name);
      if (a.remove) { await api(user, 'DELETE', '/api/load-fields/' + encodeURIComponent(f.id), { headers: { 'X-HP-Via': 'connector' } }); return { removed: f.name }; }
      const body = {}; if (a.new_name != null) body.name = a.new_name; if (a.required != null) body.required = a.required; if (a.driver_sees_it != null) body.showDriver = a.driver_sees_it;
      if (!Object.keys(body).length) throw new ToolError('Nothing to change.');
      await api(user, 'PUT', '/api/load-fields/' + encodeURIComponent(f.id), { json: body , headers: { 'X-HP-Via': 'connector' } }); return { saved: true, field: a.new_name || f.name }; } },

  // ---- what drivers must do: Off / Optional / Required, per company with exceptions per customer, plus named steps ----
  { name: 'get_driver_steps', title: 'See what drivers must do',
    description: 'Lists the driver steps (On my way, check in/out times, pickup photos, delivery photos, and this company’s own named steps) with each one’s level: off, optional or required. Give a customer to see what applies to that customer’s loads, including exceptions.',
    inputSchema: { type: 'object', properties: { customer: str('Optional: customer name or id, to see that customer’s rules') } }, annotations: { readOnlyHint: true },
    run: async (user, a) => { needCompany(user);
      let q = ''; if (a.customer) { const c = pickOne(await customers(user), a.customer, 'customer', x => x.name); q = '?customerId=' + encodeURIComponent(c.id); }
      const r = await api(user, 'GET', '/api/driver-steps' + q);
      return { steps: r.steps.map(x => ({ id: x.id, name: x.name, when: x.when, level: x.level, own_step: !x.builtin })),
        customer_exceptions: r.exceptions.map(x => ({ customer: x.customerName, step: (r.steps.find(s => s.id === x.step) || {}).name || x.step, level: x.level })),
        for_customer: r.forCustomer ? { levels: r.forCustomer.levels, own_steps: r.forCustomer.custom.map(x => ({ name: x.name, when: x.when, level: x.level })) } : undefined }; } },

  { name: 'set_driver_step', title: 'Change what drivers must do',
    description: 'Sets one driver step to off, optional or required for the whole company, or (with customer) for one customer’s loads only. For a customer, level "company" removes the exception. Admin logins only. Confirm with the user first.',
    inputSchema: { type: 'object', properties: { step: str('Step name or id, e.g. "On my way to pickup", "Check in / check out times", "Pickup photos", "Delivery photos", or one of the company’s own steps'),
      level: { type: 'string', enum: ['off', 'optional', 'required', 'company'] }, customer: str('Optional: only for this customer (name or id)') }, required: ['step', 'level'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => { needCompany(user);
      const cur = await api(user, 'GET', '/api/driver-steps');
      const st = pickOne(cur.steps, a.step, 'step', x => x.name);
      let customerId = null, customerName = null;
      if (a.customer) { const c = pickOne(await customers(user), a.customer, 'customer', x => x.name); customerId = c.id; customerName = c.name; }
      else if (a.level === 'company') throw new ToolError('"company" only applies to a customer exception.');
      await api(user, 'PUT', '/api/driver-steps', { json: { step: st.id, level: a.level, customerId }, headers: { 'X-HP-Via': 'connector' } });
      return { saved: true, step: st.name, level: a.level, for: customerName || 'the whole company' }; } },

  { name: 'add_driver_step', title: 'Add your own driver step',
    description: 'Adds a step the company names itself, e.g. "Seal #", "Trailer temperature", "Straps checked". Choose when (pickup or delivery), how the driver answers (check, text, number) and the level (optional or required). Admin logins only. Confirm with the user first.',
    inputSchema: { type: 'object', properties: { name: str('What the driver sees, e.g. "Seal #"'), when: { type: 'string', enum: ['pickup', 'delivery'] },
      answer: { type: 'string', enum: ['check', 'text', 'number'], description: 'check = a check box; text = short answer; number' }, level: { type: 'string', enum: ['optional', 'required', 'off'] } }, required: ['name', 'when', 'answer'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => { needCompany(user);
      const r = await api(user, 'POST', '/api/driver-steps/custom', { json: { name: a.name, when: a.when, kind: a.answer, level: a.level || 'optional' }, headers: { 'X-HP-Via': 'connector' } });
      return { added: true, id: r.id, name: String(a.name).trim(), when: a.when, level: a.level || 'optional' }; } },

  { name: 'remove_driver_step', title: 'Remove one of your own driver steps',
    description: 'Removes a step the company added (answers already given stay on those loads). Built-in steps can’t be removed; set them to off instead. Admin logins only. Confirm with the user first.',
    inputSchema: { type: 'object', properties: { step: str('The step’s name or id') }, required: ['step'] }, annotations: { readOnlyHint: false, destructiveHint: true },
    run: async (user, a) => { needCompany(user);
      const cur = await api(user, 'GET', '/api/driver-steps');
      const st = pickOne(cur.steps.filter(x => !x.builtin), a.step, 'step', x => x.name);
      await api(user, 'DELETE', '/api/driver-steps/custom/' + encodeURIComponent(st.id), { headers: { 'X-HP-Via': 'connector' } });
      return { removed: st.name }; } },

  { name: 'list_drivers', title: 'List drivers',
    description: 'Lists this account’s active drivers, or (with carrier) an approved carrier’s drivers with each one’s personal link, so the user can text it from their own phone. ' + (PINS_ON ? 'opened_link = they opened their link and got past the PIN screen; link_first_tapped / link_last_tapped = when they tapped their link (Central), even if they stopped at the PIN.' : 'Driver PINs are OFF: a link opens straight to the driver’s loads on any phone, with no PIN screen. opened_link = they have tapped their link at least once; link_first_tapped / link_last_tapped = when (Central). Never tell the user a driver is stuck on, needs or has to make a PIN.') + ' Optionally filter by name or phone.',
    inputSchema: { type: 'object', properties: { search: str('Part of a driver name or phone number'), carrier: str(CARRIER_OPT) } }, annotations: { readOnlyHint: true },
    run: async (user, a) => { const n = norm(a.search), dg = String(a.search || '').replace(/\D/g, '');
      const match = d => !n || norm(d.name).indexOf(n) >= 0 || (dg.length >= 3 && String(d.phone || '').replace(/\D/g, '').indexOf(dg) >= 0);
      if (a.carrier) { needCompany(user); const car = await resolveCarrier(user, a.carrier);
        return { carrier: car.name, drivers: (await carrierDrivers(user, car)).filter(match).map(d => ({ id: d.id, name: d.name, phone: d.phone || null, email: d.email || null, active: !!d.active, link: d.link || null, added_by: d.addedByName || null,
          opened_link: openedLink(d), ...tapped(d), ...noTxt(d) })),
          note: 'Each link is that driver’s own. Share it only with that driver. do_not_text = the driver asked not to be texted their link: don’t text it or make tap-to-text links unless the user says to anyway.' }; }
      return { drivers: (await drivers(user)).filter(match).map(d => ({ id: d.id, name: d.name, phone: d.phone || null, email: d.email || null, opened_link: openedLink(d), ...tapped(d), ...noTxt(d) })) }; } },

  { name: 'update_driver', title: 'Change a driver',
    description: 'Changes one of this account’s drivers (or, with carrier, an approved carrier’s driver): name, phone, email, turn them off/on (carrier only)' + (PINS_ON ? ', or reset their PIN (own drivers only) so they pick a new one next time they open their link.' : '. (Driver PINs are off, so there is no PIN to reset: links open on any phone.)') + ' Their link and loads stay the same. Confirm the change with the user first.',
    inputSchema: { type: 'object', properties: { driver: str('Current driver name, phone, or id from list_drivers'), name: str('New full name'), phone: str('New phone ("" clears it)'),
      email: str('New email ("" clears it)'), reset_pin: { type: 'boolean', description: PINS_ON ? 'true = the driver picks a new PIN next time' : 'Only matters if driver PINs are turned back on (they are off now)' },
      active: { type: 'boolean', description: 'Carrier drivers only: false turns the driver off, true back on' },
      do_not_text: { type: 'boolean', description: 'true = the driver asked not to be texted their link; every Text link then stops and asks first. false clears it.' },
      do_not_text_note: str('Why / who asked (e.g. "Michelle at Summertime asked 12/2")'), carrier: str(CARRIER_OPT) }, required: ['driver'] },
    run: async (user, a) => {
      needCompany(user);
      const noText = body => { if (a.do_not_text != null) body.noText = !!a.do_not_text; if (a.do_not_text_note != null) body.noTextNote = String(a.do_not_text_note); };
      if (a.carrier) {
        const car = await resolveCarrier(user, a.carrier), drv = pickDriver(await carrierDrivers(user, car), a.driver), body = {};
        if (a.reset_pin) throw new ToolError('A carrier driver’s PIN can only be reset by the carrier.');
        if (a.name != null) { if (!String(a.name).trim()) throw new ToolError('The new name can’t be empty.'); body.name = String(a.name).trim(); }
        if (a.phone != null) body.phone = String(a.phone).trim();
        if (a.email != null) body.email = String(a.email).trim();
        if (a.active != null) body.active = !!a.active;
        noText(body);
        if (!Object.keys(body).length) throw new ToolError('Nothing to change — pass name, phone, email, active or do_not_text.');
        const d = (await api(user, 'PUT', '/api/drivers/for-carrier/' + encodeURIComponent(car.id) + '/' + encodeURIComponent(drv.id), { json: body })).driver || {};
        return { updated: true, carrier: car.name, was: driverLabel(drv), now: { name: d.name, phone: d.phone || null, email: d.email || null, active: !!d.active, do_not_text: !!d.noText, do_not_text_note: d.noTextNote || null, link: d.link || null } };
      }
      const drv = await resolveDriver(user, a.driver), body = {};
      if (a.name != null) { if (!String(a.name).trim()) throw new ToolError('The new name can’t be empty.'); body.name = String(a.name).trim(); }
      if (a.phone != null) body.phone = String(a.phone).trim();
      if (a.email != null) body.email = String(a.email).trim();
      if (a.reset_pin) body.resetPin = true;
      noText(body);
      if (!Object.keys(body).length) throw new ToolError('Nothing to change — pass name, phone, email, reset_pin or do_not_text.');
      const r = await api(user, 'PUT', '/api/drivers/' + drv.id, { json: body });
      const d = r.driver || {};
      return { updated: true, was: driverLabel(drv), now: { name: d.name, phone: d.phone || null, email: d.email || null, has_pin: !!d.hasPin, do_not_text: !!d.noText, do_not_text_note: d.noTextNote || null, link: d.link } };
    } },

  { name: 'text_driver_link', title: 'Text a driver their link',
    description: 'Texts one of this account’s drivers (or, with carrier, an approved carrier’s driver) their personal HaulProof link through Twilio (same as Text link in HaulProof). Needs the driver’s phone # and Twilio set up. If texting fails, give the user the link from list_drivers (with carrier) to send from their own phone. Confirm with the user first. ' +
      'A driver marked do_not_text ASKED NOT TO BE TEXTED: the text is refused with that message. Tell the user, and also don’t give them tap-to-text links for that driver; send it only if the user then says to text anyway (force: true).',
    inputSchema: { type: 'object', properties: { driver: str('Driver name, phone, or id from list_drivers'), carrier: str(CARRIER_OPT),
      force: { type: 'boolean', description: 'Only after the user was told the driver asked not to be texted and still said to send it' } }, required: ['driver'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => {
      needCompany(user);
      const body = a.force === true ? { force: true } : {};
      const send = async (path) => {
        try { return await api(user, 'POST', path, { json: body }); }
        catch (e) { if (/^NO_TEXT:/.test(e.message || '')) throw new ToolError(e.message.replace(/^NO_TEXT:\s*/, '') + ' Don’t text them (or give tap-to-text links) unless the user says to anyway; then call again with force: true.'); throw e; }
      };
      if (a.carrier) {
        const car = await resolveCarrier(user, a.carrier), drv = pickDriver(await carrierDrivers(user, car), a.driver);
        const r = await send('/api/drivers/for-carrier/' + encodeURIComponent(car.id) + '/' + encodeURIComponent(drv.id) + '/text-link');
        return { texted: driverLabel(drv), carrier: car.name, to: r.sentTo, status: r.status };
      }
      const drv = await resolveDriver(user, a.driver);
      const r = await send('/api/drivers/' + drv.id + '/text-link');
      return { texted: driverLabel(drv), to: r.sentTo, status: r.status };
    } },

  { name: 'text_driver_message', title: 'Text a driver a message',
    description: 'Texts one of this account’s drivers (or, with carrier, an approved carrier’s driver) a message you write, through Twilio: e.g. asking which language they want, or a change to a stop. The text starts with your company name and ends with how to opt out; replies come back to the office like any reply to our number. Write it in the driver’s language (both English and Spanish when unsure). Up to 600 characters. Never put rates or pay in it. Confirm the words with the user first. ' +
      'A driver marked do_not_text ASKED NOT TO BE TEXTED: the text is refused; tell the user and send only if they then say to anyway (force: true).',
    inputSchema: { type: 'object', properties: { driver: str('Driver name, phone, or id from list_drivers'), carrier: str(CARRIER_OPT), message: str('What to text the driver (up to 600 characters)'),
      force: { type: 'boolean', description: 'Only after the user was told the driver asked not to be texted and still said to send it' } }, required: ['driver', 'message'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => {
      needCompany(user);
      const message = String(a.message || '').trim();
      if (!message) throw new ToolError('Write the message to send.');
      const body = { message }; if (a.force === true) body.force = true;
      const send = async (path) => {
        try { return await api(user, 'POST', path, { json: body }); }
        catch (e) { if (/^NO_TEXT:/.test(e.message || '')) throw new ToolError(e.message.replace(/^NO_TEXT:\s*/, '') + ' Don’t text them unless the user says to anyway; then call again with force: true.'); throw e; }
      };
      if (a.carrier) {
        const car = await resolveCarrier(user, a.carrier), drv = pickDriver(await carrierDrivers(user, car), a.driver);
        const r = await send('/api/drivers/for-carrier/' + encodeURIComponent(car.id) + '/' + encodeURIComponent(drv.id) + '/text-message');
        return { texted: driverLabel(drv), carrier: car.name, to: r.sentTo, status: r.status };
      }
      const drv = await resolveDriver(user, a.driver);
      const r = await send('/api/drivers/' + drv.id + '/text-message');
      return { texted: driverLabel(drv), to: r.sentTo, status: r.status };
    } },

  { name: 'add_drivers', title: 'Add drivers',
    description: 'Adds one or more drivers to this account (same as the portal\'s Drivers → Import), or with carrier, to an approved carrier\'s account (same as Approved carriers → Drivers & logins). A broker (like Callahan) must always pass carrier: its drivers go under the carrier they drive for, never on the broker\'s own list, and HaulProof refuses that. A driver whose name is already on the roster is skipped. Each new driver gets a personal link to open on their phone' + (PINS_ON ? '; they set their own PIN on first use.' : ' (no PIN: it opens straight to their loads).') + ' Confirm the list with the user before adding.',
    inputSchema: { type: 'object', properties: { drivers: { type: 'array', minItems: 1, maxItems: 200, description: 'Drivers to add',
      items: { type: 'object', properties: { name: str('Driver full name'), phone: str('Phone (optional)'), email: str('Email (optional) — lets dispatch email them their link') }, required: ['name'] } }, carrier: str(CARRIER_OPT) }, required: ['drivers'] },
    run: async (user, a) => { needCompany(user);
      const records = (a.drivers || []).map(d => ({ name: String(d.name || '').trim(), phone: d.phone ? String(d.phone).trim() : '', email: d.email ? String(d.email).trim() : '' })).filter(d => d.name);
      if (a.carrier) {
        const car = await resolveCarrier(user, a.carrier), out = [], errors = []; let skipped = 0;
        for (const rec of records) {
          try { const d = (await api(user, 'POST', '/api/drivers/for-carrier/' + encodeURIComponent(car.id), { json: rec })).driver || {};
            out.push({ name: d.name, phone: d.phone || null, email: d.email || null, link: d.link || null }); }
          catch (e) { if (/DUPLICATE_NAME/.test(e.message || '')) skipped++; else if (errors.length < 8) errors.push(rec.name + ': ' + e.message); }
        }
        return { carrier: car.name, added: out.length, skipped, errors, drivers: out,
          note: 'Skipped = a driver with that name is already on ' + car.name + '’s roster. Send each driver their own link privately (text_driver_link with carrier, or from your phone).' };
      }
      const r = await api(user, 'POST', '/api/drivers/import', { json: { records } });
      return { added: r.created || 0, skipped: r.skipped || 0, errors: r.errors || [],
        drivers: (r.drivers || []).map(d => ({ name: d.name, email: d.email || null, link: d.link || null })),
        note: 'Send each driver their own link privately (or use Email next to their name in HaulProof → Drivers).' }; } },

  { name: 'add_team_logins', title: 'Add team logins',
    description: 'Creates portal logins for people on this account (same as Team logins → Import). Role is dispatcher (default), sales, or admin — admins and dispatchers get a copy of every signed document (each can turn that off under Team logins → Signed BOLs), and admins can manage the account, so only use admin when the user asks for it. Existing emails are skipped (use send_password_link for them). HaulProof emails each new person their own link to choose their password; pass send_invite false to get the links back instead. Confirm the list and roles with the user before creating.',
    inputSchema: { type: 'object', properties: { logins: { type: 'array', minItems: 1, maxItems: 200, description: 'Logins to create',
      items: { type: 'object', properties: { email: str('Work email'), name: str('Full name'), role: { type: 'string', enum: ['dispatcher', 'sales', 'admin'], description: 'Default dispatcher' } }, required: ['email'] } },
      send_invite: { type: 'boolean', description: 'Email each new person their set-up link (default true). false = return the links to hand out yourself.' },
      carrier: str(CARRIER_OPT + '. Roles there are admin or dispatcher; each new person is always emailed their link.') }, required: ['logins'] },
    run: async (user, a) => { needCompany(user);
      if (a.carrier) {
        const car = await resolveCarrier(user, a.carrier), out = [], errors = []; let skipped = 0;
        for (const l of (a.logins || [])) {
          const email = String(l.email || '').trim(); if (!email) continue;
          try { const r = await api(user, 'POST', '/api/users/for-carrier/' + encodeURIComponent(car.id), { json: { email, name: l.name ? String(l.name).trim() : '', role: l.role === 'admin' ? 'admin' : 'dispatcher' } });
            out.push({ email: r.user.email, name: r.user.name || null, role: r.user.role, emailed: true }); }
          catch (e) { if (/already has a login/i.test(e.message || '')) skipped++; else if (errors.length < 8) errors.push(email + ': ' + e.message); }
        }
        return { carrier: car.name, created: out.length, skipped, errors, logins: out,
          note: 'Each new person at ' + car.name + ' was emailed a link to choose their password. Skipped = that email already has a HaulProof login.' };
      }
      const send = a.send_invite !== false;
      const records = (a.logins || []).map(l => ({ email: String(l.email || '').trim(), name: l.name ? String(l.name).trim() : '', role: l.role || 'dispatcher' })).filter(l => l.email);
      const r = await api(user, 'POST', '/api/users/import', { json: { records, sendEmail: send } });
      return { created: r.created || 0, skipped: r.skipped || 0, errors: r.errors || [],
        // An emailed link isn't handed back (it lets someone set a password); one that failed to send is, so it can be passed on.
        logins: (r.links || []).map(l => Object.assign({ email: l.email, name: l.name || null, role: l.role },
          send ? { emailed: !!l.emailed } : {}, (!send || !l.emailed) ? { setup_link: l.link } : {})),
        note: send ? 'Each new person was emailed their own link to choose their password (check "emailed"). Existing emails were skipped; use send_password_link for them.'
                   : 'Send each person their own set-up link privately; it lets them choose their password. Existing emails were skipped.' }; } },

  { name: 'share_signed_bols', title: 'Share signed BOLs with another company',
    description: 'Gives another company (e.g. the plant that ships the freight, or a customer\'s parent company) a view-only HaulProof login to look up SIGNED BOLs on this company\'s loads that match a rule: the customer on the load, text in the pickup city/shipper, text in the delivery city/receiver, and a signed-on-or-after date (blank parts match any load; at least one of customer, pickup or delivery is needed). They never see unsigned paperwork, rates or anything else, and lose access as soon as the rule is turned off. Creates the view-only company if it is new; each login is emailed a link to choose a password. Admin logins only. Confirm the company, rule and emails with the user first.',
    inputSchema: { type: 'object', properties: { company: str('Company that gets the view-only login, e.g. "Diamond Animal Health"'), customer: str('Customer on the load, e.g. "BIMEDA INC"'),
      pickup: str('Text in the pickup city or shipper name, e.g. "Des Moines"'), delivery: str('Text in the delivery city or receiver name'), from: str('Only BOLs signed on or after this date, YYYY-MM-DD'),
      logins: { type: 'array', maxItems: 25, items: { type: 'object', properties: { email: str('Email'), name: str('Name') }, required: ['email'] } } }, required: ['company'] },
    run: async (user, a) => { needCompany(user);
      const r = await api(user, 'POST', '/api/doc-shares', { json: { company: a.company, customer: a.customer, pickup: a.pickup, delivery: a.delivery, from: a.from, logins: a.logins || [] } });
      return { rule: shareOut(r.share), company_created: !!r.companyCreated, logins: r.logins || [],
        note: 'Logins with emailed: true were sent a link to choose a password. They see only signed BOLs that match this rule.' }; } },

  { name: 'list_bol_shares', title: 'List who can look up signed BOLs',
    description: 'Lists the companies this company shares its signed BOLs with: each rule (customer, pickup, delivery, start date), whether it is on, how many signed BOLs it shares now, and the view-only logins.',
    inputSchema: { type: 'object', properties: {} },
    run: async (user) => { needCompany(user); return { rules: ((await api(user, 'GET', '/api/doc-shares')).shares || []).map(shareOut) }; } },

  { name: 'change_bol_share', title: 'Change who can look up signed BOLs',
    description: 'Changes one signed-BOL sharing rule (see list_bol_shares): turn it on or off, change its customer/pickup/delivery/start date ("" clears one), add view-only logins (each emailed a password link), remove a login, or delete the rule. Confirm with the user first.',
    inputSchema: { type: 'object', properties: { rule: str('Rule id, or the company name when it has one rule'), active: { type: 'boolean', description: 'false = turn off (access stops right away), true = on' },
      customer: str('New customer ("" = any)'), pickup: str('New pickup text ("" = any)'), delivery: str('New delivery text ("" = any)'), from: str('New start date YYYY-MM-DD ("" = all)'),
      add_logins: { type: 'array', maxItems: 25, items: { type: 'object', properties: { email: str('Email'), name: str('Name') }, required: ['email'] } },
      remove_login: str('Email of a view-only login to remove'), delete: { type: 'boolean', description: 'true = delete the rule' } }, required: ['rule'] },
    run: async (user, a) => { needCompany(user);
      const all = (await api(user, 'GET', '/api/doc-shares')).shares || [];
      const ref = String(a.rule || '').trim();
      let s = all.find(x => x.id === ref);
      if (!s) { const hit = all.filter(x => norm(x.company) === norm(ref)); if (hit.length > 1) throw new ToolError(ref + ' has ' + hit.length + ' rules. Pass the rule id from list_bol_shares.'); s = hit[0]; }
      if (!s) throw new ToolError('No sharing rule for "' + ref + '". See list_bol_shares.');
      if (a.delete) { await api(user, 'DELETE', '/api/doc-shares/' + s.id); return { deleted: true, company: s.company }; }
      const body = {}; ['active', 'customer', 'pickup', 'delivery', 'from'].forEach(k => { if (a[k] !== undefined) body[k] = a[k]; });
      let out = { rule: shareOut(s) };
      if (Object.keys(body).length) out.rule = shareOut((await api(user, 'PUT', '/api/doc-shares/' + s.id, { json: body })).share);
      if (a.add_logins && a.add_logins.length) { const r = await api(user, 'POST', '/api/doc-shares/' + s.id + '/logins', { json: { logins: a.add_logins } }); out.logins_added = r.logins; out.rule = shareOut(r.share); }
      if (a.remove_login) { const l = (out.rule.logins || []).find(x => norm(x.email) === norm(a.remove_login));
        if (!l) throw new ToolError(a.remove_login + ' is not one of ' + s.company + '\'s view-only logins.');
        await api(user, 'DELETE', '/api/doc-shares/' + s.id + '/logins/' + l.id); out.login_removed = l.email;
        out.rule = shareOut(((await api(user, 'GET', '/api/doc-shares')).shares || []).find(x => x.id === s.id) || s); }
      return out; } },

  { name: 'send_password_link', title: 'Send a password link',
    description: 'Emails someone who already has a login on this account a link to choose their password (same as Team → Send password link). Use it for people added earlier who never got their link, or who forgot their password. Their current password keeps working until they use it. Confirm with the user first.',
    inputSchema: { type: 'object', properties: { login: str('Their email or name'), email_it: { type: 'boolean', description: 'Email the link to them (default true). false = only return the link, to text it yourself.' } }, required: ['login'] },
    run: async (user, a) => { needCompany(user);
      const list = ((await api(user, 'GET', '/api/users')).users || []).filter(u => !/^haulproofhelp\+/i.test(u.email || ''));
      const ref = String(a.login || '').trim().toLowerCase();
      const u = list.find(x => String(x.email || '').toLowerCase() === ref) || pickOne(list, a.login, 'login', x => (x.name || x.email));
      const send = a.email_it !== false;
      const r = await api(user, 'POST', '/api/users/' + u.id + '/login-link', { json: { email: send } });
      return send ? { emailed_to: r.email, name: u.name || null, expires: new Date(r.expiresAt).toISOString().slice(0, 10) }
                  : { email: r.email, name: u.name || null, setup_link: r.link, note: 'Not emailed — send it to them privately.' }; } },

  { name: 'check_carriers', title: 'Check carriers/brokers on FMCSA',
    description: 'Checks a list of carriers or brokers (by MC# or DOT#) the way the portal\'s Carriers / Brokers → Import list does, without saving anything. Each row comes back ok (nothing FMCSA reports blocks it), flagged (needs HaulProof\'s approval — the reasons are listed), exists (already on this account\'s list), or notfound. Show the user the results before calling add_carriers. Results are an FMCSA snapshot only, not a guarantee.',
    inputSchema: { type: 'object', properties: { companies: { type: 'array', minItems: 1, maxItems: 500, description: 'Carriers/brokers to check',
      items: { type: 'object', properties: { mc: str('MC number (optional if DOT given)'), dot: str('USDOT number (optional if MC given)'), type: { type: 'string', enum: ['carrier', 'broker'], description: 'Save as carrier (default) or broker. Broker accounts can only save carriers.' } } } } }, required: ['companies'] },
    annotations: { readOnlyHint: true },
    run: async (user, a) => { needCompany(user); return { results: (await checkCarrierRows(user, a.companies)).map(carrierRowOut), disclaimer: FMCSA_NOTE }; } },

  { name: 'add_carriers', title: 'Add carriers/brokers',
    description: 'Adds a list of carriers or brokers (by MC# or DOT#) to this account\'s list — the portal\'s Carriers / Brokers → Import. Rows FMCSA shows clean are added; ones already on the list are skipped; flagged ones are NOT added — with ask_haulproof true they are sent to HaulProof for approval instead (only HaulProof can approve those). Run check_carriers and confirm the list with the user first.',
    inputSchema: { type: 'object', properties: { companies: { type: 'array', minItems: 1, maxItems: 500, description: 'Carriers/brokers to add',
      items: { type: 'object', properties: { mc: str('MC number (optional if DOT given)'), dot: str('USDOT number (optional if MC given)'), type: { type: 'string', enum: ['carrier', 'broker'], description: 'Carrier (default) or broker' } } } },
      ask_haulproof: { type: 'boolean', description: 'Send the flagged ones to HaulProof for approval (default false)' }, reason: str('Why they need the flagged ones (optional, for HaulProof)') }, required: ['companies'] },
    run: async (user, a) => { needCompany(user);
      const rows = await checkCarrierRows(user, a.companies);
      const org = db.prepare('SELECT kind FROM orgs WHERE id = ?').get(user.orgId) || {}, broker = org.kind === 'broker', added = [], failed = [];
      for (const r of rows.filter(x => x.status === 'ok')) {
        try {
          await api(user, 'POST', broker ? '/api/brokers/my-carriers' : '/api/carriers/roster', { json: { name: r.name, mcNumber: r.mcNumber, dotNumber: r.dotNumber, address: r.address, allowedToOperate: r.allowedToOperate, fmcsaVerified: true, kind: r.kind } });
          added.push(r);
        } catch (e) { failed.push({ company: r.name || r.input, error: e.message }); }
      }
      const flagged = rows.filter(x => x.status === 'flagged');
      let asked = 0;
      if (a.ask_haulproof && flagged.length) {
        const q = await api(user, 'POST', '/api/carriers/authority-request', { json: { rows: flagged.map(r => ({ name: r.name, mcNumber: r.mcNumber, dotNumber: r.dotNumber, address: r.address, kind: r.kind })), reason: a.reason || 'From an imported list' } });
        asked = q.sent || 0;
      }
      return { added: added.map(carrierRowOut), already_on_list: rows.filter(x => x.status === 'exists').map(carrierRowOut),
        needs_haulproof_approval: flagged.map(carrierRowOut), sent_to_haulproof: asked, not_found: rows.filter(x => x.status === 'notfound' || x.status === 'error').map(carrierRowOut), failed, disclaimer: FMCSA_NOTE }; } },

  { name: 'needs_attention', title: 'What needs attention',
    description: 'The dispatch Dashboard as data: counts of loads by status and the list of what is waiting on dispatch right now — documents needing signature setup, signed copies whose email failed, loads with no driver — plus who is on the road. Use it for "what needs my attention?" or "what is happening today?".',
    inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true },
    run: async (user, a, base) => {
      const loads = (await api(user, 'GET', '/api/loads')).results || [];
      const day0 = new Date(); day0.setHours(0, 0, 0, 0);
      const item = (l, extra) => Object.assign({ po_number: l.poNumber || l.loadNumber || null, customer: l.customer || l.customerName || null, driver: l.driverName || null,
        stops: l.stopsTotal ? (l.stopsDone + ' of ' + l.stopsTotal + ' signed') : null, portal_link: base + '/app?load=' + encodeURIComponent(l.id) }, extra || {});
      const by = (k) => loads.filter(l => loadCat(l) === k);
      const noDriver = loads.filter(l => !l.driverName && ['ready', 'open'].indexOf(loadCat(l)) >= 0);
      const failed = loads.filter(l => l.emailFailed > 0);
      return {
        counts: { needs_signature_setup: by('setup').length, ready_for_driver: by('ready').length, on_the_road: by('road').length, waiting_on_paperwork: by('open').length,
          completed: by('done').length, email_failed: failed.length, pick_signed_copy: loads.filter(l => l.pickPending > 0).length, no_driver: noDriver.length, signed_today: loads.filter(l => l.lastSignedAt && l.lastSignedAt >= day0.getTime()).length },
        needs_attention: [
          ...loads.filter(l => l.pickPending > 0).map(l => item(l, { issue: 'A stop was signed twice — pick which signed copy to keep in HaulProof (the customer copy is on hold)' })),
          ...failed.map(l => item(l, { issue: 'Signed copy email failed — use send_signed_copy to resend' })),
          ...by('setup').map(l => item(l, { issue: 'Signature boxes not placed — the driver can’t sign yet (place_signatures)' })),
          ...noDriver.map(l => item(l, { issue: 'No driver assigned (assign_driver)' })),
        ].slice(0, 40),
        on_the_road: by('road').slice(0, 25).map(l => item(l, { picked_up_at: l.pickedUpAt ? new Date(l.pickedUpAt).toISOString() : null })),
        carrier_alerts: await (async () => { try { return ((await api(user, 'GET', '/api/carriers/alerts')).alerts || []).map(x => ({ carrier: x.name, type: x.type === 'flagged' ? 'changed on FMCSA' : 'cleared on FMCSA', problems: x.problems || undefined, open_loads: (x.loads || []).map(l => l.po) })); } catch (e) { return undefined; } })(),
        note: loads.length >= 200 ? 'Only the 200 most recent loads were checked.' : undefined,
      };
    } },

  { name: 'send_signed_copy', title: 'Send or resend a signed copy',
    description: 'Emails signed documents. With "to": sends the signed copy of a load (all signed stops, or one stop) to those addresses — e.g. a customer asking for the POD. Without "to": resends signed copies whose email failed — for one load, or for every load with a failed email when no load is given. Confirm the addresses with the user before sending.',
    inputSchema: { type: 'object', properties: { load: str('PO #, load #, or load id (optional when resending all failed emails)'), stop: { type: 'integer', minimum: 1, description: 'Only this stop (optional)' },
      to: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Email addresses to send to (leave out to resend failed emails)' } } },
    run: async (user, a) => {
      const to = (a.to || []).map(e => String(e).trim()).filter(Boolean);
      let loadsToDo = [];
      if (a.load) loadsToDo = [await resolveLoad(user, a.load)];
      else if (to.length) throw new ToolError('Say which load to send (PO #).');
      else { const rows = ((await api(user, 'GET', '/api/loads')).results || []).filter(l => l.emailFailed > 0); for (const l of rows) loadsToDo.push(await api(user, 'GET', '/api/loads/' + l.id)); }
      const results = [];
      for (const d of loadsToDo) {
        let pods = (d.pods || []).filter(isSigned);
        if (a.stop) pods = pods.filter(p => Number(p.stopNumber || 1) === Number(a.stop));
        if (!to.length) pods = pods.filter(p => p.emailStatus === 'failed' || p.emailStatus === 'partial');
        for (const p of pods) {
          const label = { po_number: d.load.poNumber, stop: p.stopNumber || 1 };
          try {
            const r = to.length ? await api(user, 'POST', '/api/pods/' + p.id + '/send', { json: { emails: to } })
                                : await api(user, 'POST', '/api/pods/' + p.id + '/resend-email', { json: {} });
            const failed = r.failed || [], sentTo = r.sentTo || [];
            const ok = !failed.length && (r.ok === true || r.sent === true) && (sentTo.length > 0 || r.sent === true);
            results.push(Object.assign(label, r.simulated ? { result: 'not sent — email isn’t set up on the server' }
              : ok ? { result: 'sent', sent_to: sentTo.length ? sentTo : to, skipped_unsubscribed: (r.blocked && r.blocked.length) ? r.blocked : undefined }
              : { result: 'failed', not_sent_to: failed.length ? failed : to, error: r.error || 'The email service refused it — check the email setup.' }));
          } catch (e) { results.push(Object.assign(label, { result: 'failed', error: e.message })); }
        }
      }
      if (!results.length) return { sent: 0, note: to.length ? 'That load has no signed documents' + (a.stop ? ' for stop ' + a.stop : '') + ' yet.' : 'No failed emails to resend.' };
      return { sent: results.filter(r => r.result === 'sent').length, failed: results.filter(r => r.result !== 'sent').length, results };
    } },

  { name: 'get_signed_documents', title: 'Get signed documents',
    description: 'Lists signed documents (BOLs/PODs) with a download link for each PDF — for billing, invoicing or sending to someone. Filter by customer, PO #, and/or signed date range. Download links work for 7 days without signing in, so only share them with people who should see the document.',
    inputSchema: { type: 'object', properties: { customer: str('Customer name (optional)'), po_number: str('PO # or part of it (optional)'),
      signed_from: str('Earliest signed date, YYYY-MM-DD (optional)'), signed_to: str('Latest signed date, YYYY-MM-DD (optional)'), limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max documents (default 50)' } } },
    annotations: { readOnlyHint: true },
    run: async (user, a, base) => {
      const from = a.signed_from ? Date.parse(a.signed_from + 'T00:00:00') : null, to = a.signed_to ? Date.parse(a.signed_to + 'T23:59:59') : null;
      if ((a.signed_from && isNaN(from)) || (a.signed_to && isNaN(to))) throw new ToolError('Dates must look like 2026-10-28.');
      const loads = (await api(user, 'GET', '/api/loads' + (a.po_number ? '?q=' + encodeURIComponent(a.po_number) : ''))).results || [];
      const custOf = {}; loads.forEach(l => { custOf[l.id] = l.customer || l.customerName || null; });
      const pods = ((await api(user, 'GET', '/api/pods' + (a.po_number ? '?po=' + encodeURIComponent(a.po_number) : ''))).results || []).filter(isSigned);
      const cn = norm(a.customer);
      const rows = pods.filter(p => (!from || (p.signedAt && p.signedAt >= from)) && (!to || (p.signedAt && p.signedAt <= to)) && (!cn || norm(custOf[p.loadId]).indexOf(cn) >= 0))
        .sort((x, y) => (y.signedAt || 0) - (x.signedAt || 0)).slice(0, Math.min(Number(a.limit) || 50, 200));
      return { total: rows.length, documents: rows.map(p => ({ po_number: p.poNumber || null, load_number: p.loadNumber || null, customer: custOf[p.loadId] || null, stop: p.stopNumber || 1,
        type: p.docType || null, consignee: p.consignee || p.receiverName || null, driver: p.driver || null, signed_at: p.signedAt ? new Date(p.signedAt).toISOString() : null,
        download_link: downloadLink(base, p) })),
        note: (cn && !loads.length) ? 'No loads found to match that customer.' : 'Download links expire in 7 days.' };
    } },

  { name: 'find_loads', title: 'Find loads',
    description: 'Searches loads by PO #, load #, customer, consignee or carrier. With no search, returns the most recent loads.',
    inputSchema: { type: 'object', properties: { search: str('PO #, load #, customer name, etc.'), limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max results (default 25)' } } }, annotations: { readOnlyHint: true },
    run: async (user, a) => { const r = await api(user, 'GET', '/api/loads' + (a.search ? '?q=' + encodeURIComponent(a.search) : '')); const rows = r.results || []; return { total: rows.length, loads: rows.slice(0, Math.min(Number(a.limit) || 25, 100)).map(loadSummary) }; } },

  { name: 'get_load', title: 'Get a load',
    description: 'Gets one load with its documents (each stop’s BOL/POD and whether it still needs signature setup, is ready to sign, or is signed).',
    inputSchema: { type: 'object', properties: { load: str('PO #, load #, or load id') }, required: ['load'] }, annotations: { readOnlyHint: true },
    run: async (user, a, base) => loadDetail(await resolveLoad(user, a.load), base) },

  { name: 'create_load', title: 'Create a load',
    description: 'Creates a load identified by its customer PO #. Optionally sets the load #, the customer (must already be on the customer list — use add_customer first if needed) and the driver (sends the load to their phone). If a load with that PO # already exists, it is returned unchanged. A CARRIER hauling for a broker that approved it (e.g. Callahan) passes for_company: the load is created in that broker’s account as the broker’s own load, with the carrier already on it; customer is then just the name on the load.',
    inputSchema: { type: 'object', properties: {
      po_number: str('Customer PO # (required, unique per account)'), load_number: str('Your load #'),
      for_company: str('Carriers only: the broker/customer you are hauling it for (name, MC #, DOT # or id), when it has your company on its approved carriers. The load goes into their account.'),
      customer: str('Customer name or id from list_customers'),
      carrier: str('Carrier hauling it: name, MC #, DOT # or id (a broker picks from its approved carriers)'),
      driver: str('Driver name, phone, or id — your own driver, or the carrier’s driver when carrier is set'),
      truck: str('Truck #'), trailer: str('Trailer #'),
      delivery: { type: 'string', enum: ['paper', 'epod', 'none'], description: 'How the driver delivers: paper = taps updates and sends a photo of the BOL the receiver signed on paper; epod = the BOL is signed on the phone; none = not set' },
      delivery_stops: { type: 'integer', minimum: 1, description: 'Paper BOL: how many delivery stops need a signed-BOL photo (default 1)' },
      pickup: str(PICKUP_DESC), ...STOP_PROPS }, required: ['po_number'] },
    run: async (user, a, base) => {
      needCompany(user);
      const po = String(a.po_number || '').trim(); if (!po) throw new ToolError('po_number is required.');
      if (a.pickup && !require('./checkon').parsePickup(a.pickup)) throw new ToolError('Couldn’t read the pickup time "' + a.pickup + '". Use e.g. 11/20 8:00 AM, 11/20 7-3, or 2026-11-20T08:00 (Central).');
      // Resolve names first so a typo fails before anything is created.
      let forOrg = null;
      if (a.for_company) {
        const fc = String(a.for_company).trim(), digits = fc.replace(/^(MC|DOT)[\s#-]*/i, '').replace(/\D/g, '');
        const list = ((await api(user, 'GET', '/api/loads/create-for')).companies) || [];
        if (!list.length) throw new ToolError('No broker has your company on its approved carriers in HaulProof yet, so there is no one to enter a load for. Ask the broker to add you.');
        const hits = list.filter(o => o.id === fc || (digits && (String(o.mcNumber || '').replace(/\D/g, '') === digits || String(o.dotNumber || '').replace(/\D/g, '') === digits)) || o.name.toLowerCase().includes(fc.toLowerCase()));
        if (hits.length !== 1) throw new ToolError((hits.length ? 'More than one company matches "' : 'No company matches "') + fc + '". You can enter loads for: ' + list.map(o => o.name).join(', ') + '.');
        forOrg = hits[0];
      }
      const cust = a.customer && !forOrg ? await resolveCustomer(user, a.customer) : null;
      const car = a.carrier && !forOrg ? await resolveCarrier(user, a.carrier) : null;
      const drv = a.driver && !car ? await resolveDriver(user, a.driver) : null;
      const c = await api(user, 'POST', '/api/loads', { json: { poNumber: po, loadNumber: String(a.load_number || '').trim() || undefined,
        forOrgId: forOrg ? forOrg.id : undefined, customer: forOrg && a.customer ? String(a.customer).trim() : undefined,
        podMode: a.delivery === 'paper' || a.delivery === 'epod' ? a.delivery : undefined, deliveryStops: a.delivery_stops || undefined, pickup: a.pickup || undefined,
        origin: a.pickup_city || undefined, destination: a.delivery_city || undefined, pickupPo: a.pickup_po || undefined, deliveryPo: a.delivery_po || undefined, deliveryDate: a.delivery_date || undefined } });
      if (c.existed) return Object.assign({ already_existed: true, note: 'A load with this PO # already exists; nothing was changed. Use update_load or assign_driver to change it.' }, loadDetail(await api(user, 'GET', '/api/loads/' + c.load.id), base));
      let custNote = null;
      if (cust) { const r = await api(user, 'PUT', '/api/loads/' + c.load.id, { json: { customerId: cust.id } });
        if ((r.load && r.load.customerId || '') !== cust.id) custNote = 'The load was created, but this login can’t set a customer on loads, so ' + cust.name + ' was not added.'; }
      let carNote = null, drv2 = drv;
      if (car) {
        try { const d2 = await putCarrier(user, c.load.id, car); if (a.driver) drv2 = await resolveDriver(user, a.driver, d2.load); }
        catch (e) { carNote = 'The load was created, but ' + (e.message || 'the carrier or driver could not be set') + ' Fix it with assign_carrier / assign_driver.'; drv2 = null; }
      }
      if (drv2) await api(user, 'POST', '/api/loads/' + c.load.id + '/assign-driver', { json: { driverId: drv2.id, truck: a.truck || '', trailer: a.trailer || '' } });
      if (carNote) custNote = (custNote ? custNote + ' ' : '') + carNote;
      return Object.assign({ created: true }, custNote ? { warning: custNote } : {}, loadDetail(await api(user, 'GET', '/api/loads/' + c.load.id), base));
    } },

  { name: 'update_load', title: 'Update a load',
    description: 'Changes a load’s PO #, load #, customer, delivery type (paper BOL photo or ePOD), the driver’s Load info (stop addresses, phones, contacts, hours, appointments), or the company’s own load fields (see list_load_fields). Pass customer "none" to clear it. Only the company that owns the load can change these.',
    inputSchema: { type: 'object', properties: { load: str('Current PO #, load #, or load id'), po_number: str('New PO #'), load_number: str('New load #'), customer: str('Customer name or id, or "none"'),
      delivery: { type: 'string', enum: ['paper', 'epod', 'none'], description: 'How the driver delivers: paper = taps updates and sends a photo of the BOL the receiver signed on paper; epod = the BOL is signed on the phone; none = not set' },
      delivery_stops: { type: 'integer', minimum: 1, description: 'Paper BOL: how many delivery stops need a signed-BOL photo (default 1)' },
      fields: { type: 'object', description: 'The company’s own load fields by name, e.g. {"Release #": "R-4471"}; "" clears one', additionalProperties: { type: 'string' } },
      tracking_link: str('The truck’s live tracking link (e.g. a Samsara Live Share link, https://…). Shown on the load and put in the signed-POD email. "none" removes it. The load’s carrier or broker can set this too.'),
      samsara_truck: str('The carrier’s Samsara truck to read GPS from (its name/number as in Samsara, e.g. "1042"); fills arrive/leave times at each stop. Needs the carrier connected to Samsara on a load in the portal first. "none" stops it.'),
      pickup: str(PICKUP_DESC + ' "none" clears it.'), ...STOP_PROPS,
      load_info: { description: 'The driver’s Load info: every stop in order with address, phone, contact, hours, appointment and the #s to give there, plus equipment, commodity, weight, miles and instructions. Replaces what is there (send all the stops). "none" removes it. Never put rates or pay in it.',
        anyOf: [{ type: 'string', enum: ['none'] }, { type: 'object', properties: {
          stops: { type: 'array', items: { type: 'object', properties: {
            type: { type: 'string', enum: ['pickup', 'delivery'] }, name: str('Company / facility name'), addr: str('Street address'), city: str('City'), state: str('2-letter state'), zip: str('ZIP'),
            phone: str('Stop phone'), contact: str('Contact name (and email), up to 80 characters'), date: str('MM/DD/YYYY'), time: str('Time or window, e.g. "7:00 AM"'), hours: str('Dock / shipping / receiving hours'),
            apptNeeded: { type: 'boolean' }, appt: str('Appointment time and #'), refs: str('#s the driver gives here: PO #, pickup #, B/L #, conf #'), notes: str('Stop instructions for the driver') }, required: ['type'] } },
          equipment: str('Equipment'), commodity: str('Commodity'), weight: str('Weight with units'), miles: str('Miles'), notes: str('Special instructions for the driver') } }] } }, required: ['load'] },
    run: async (user, a, base) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load);
      if (a.load_info != null) {
        const off = typeof a.load_info === 'string' && /^(none|null|)$/i.test(a.load_info.trim());
        if (!off && (typeof a.load_info !== 'object' || !Array.isArray(a.load_info.stops) || !a.load_info.stops.length)) throw new ToolError('load_info needs a stops list (or "none" to remove it).');
        const r = await api(user, 'PUT', '/api/loads/' + d.load.id + '/load-info', { json: { loadInfo: off ? null : { ...a.load_info, source: 'booking' } }, headers: { 'X-HP-Via': 'connector' } });
        if (!off && !r.loadInfo) throw new ToolError('That load info had no usable stops (each needs a name, city or address).');
      }
      if (a.tracking_link != null) await api(user, 'PUT', '/api/loads/' + d.load.id + '/tracking', { json: { trackingUrl: /^(none|null)$/i.test(String(a.tracking_link).trim()) ? '' : String(a.tracking_link).trim() }, headers: { 'X-HP-Via': 'connector' } });
      if (a.samsara_truck != null) await api(user, 'PUT', '/api/samsara/loads/' + d.load.id + '/vehicle', { json: { vehicleId: /^(none|null|)$/i.test(String(a.samsara_truck).trim()) ? '' : String(a.samsara_truck).trim() } });
      const body = {};
      if (a.po_number != null) body.poNumber = String(a.po_number).trim();
      if (a.load_number != null) body.loadNumber = String(a.load_number).trim();
      if (a.customer != null) body.customerId = /^(none|null|)$/i.test(String(a.customer).trim()) ? '' : (await resolveCustomer(user, a.customer)).id;
      if (a.delivery != null) { body.podMode = a.delivery === 'paper' || a.delivery === 'epod' ? a.delivery : ''; if (a.delivery_stops) body.deliveryStops = a.delivery_stops; }
      else if (a.delivery_stops) { body.podMode = d.load.podMode || 'paper'; body.deliveryStops = a.delivery_stops; }
      if (a.pickup != null) body.pickup = /^(none|null|)$/i.test(String(a.pickup).trim()) ? '' : String(a.pickup).trim();
      [['pickup_city', 'origin'], ['delivery_city', 'destination'], ['pickup_po', 'pickupPo'], ['delivery_po', 'deliveryPo'], ['delivery_date', 'deliveryDate']].forEach(([k, f]) => {
        if (a[k] != null) body[f] = /^(none|null)$/i.test(String(a[k]).trim()) ? '' : String(a[k]).trim(); });
      const hasFields = a.fields && typeof a.fields === 'object' && Object.keys(a.fields).length;
      if (!Object.keys(body).length && !hasFields && a.tracking_link == null && a.load_info == null && a.samsara_truck == null) throw new ToolError('Nothing to change — pass po_number, load_number, customer, delivery, pickup, pickup_city, delivery_city, pickup_po, delivery_po, delivery_date, tracking_link, samsara_truck, load_info or fields.');
      if (hasFields) await api(user, 'PUT', '/api/loads/' + d.load.id + '/fields', { json: { values: a.fields } , headers: { 'X-HP-Via': 'connector' } });
      if (!Object.keys(body).length) return Object.assign({ updated: true }, loadDetail(await api(user, 'GET', '/api/loads/' + d.load.id), base));
      const r = await api(user, 'PUT', '/api/loads/' + d.load.id, { json: body });
      if (body.customerId !== undefined && (r.load.customerId || '') !== (body.customerId || '')) throw new ToolError('This login can’t change the customer on that load.');
      return Object.assign({ updated: true }, loadDetail(await api(user, 'GET', '/api/loads/' + d.load.id), base));
    } },

  { name: 'assign_carrier', title: 'Assign a carrier',
    description: 'Puts a carrier on a load (a broker picks from its approved carriers; see list_carriers). Then assign_driver can pick one of that carrier’s drivers.',
    inputSchema: { type: 'object', properties: { load: str('PO #, load #, or load id'), carrier: str('Carrier name, MC #, DOT # or id') }, required: ['load', 'carrier'] },
    run: async (user, a, base) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load), car = await resolveCarrier(user, a.carrier);
      const d2 = await putCarrier(user, d.load.id, car);
      const drvs = db.prepare(`SELECT name FROM drivers WHERE orgId = ? AND active = 1 ORDER BY name`).all(car.id).map(x => x.name);
      return Object.assign({ assigned_carrier: car.name, carrier_drivers: drvs }, loadDetail(d2, base));
    } },
  { name: 'check_on_drivers', title: 'Loads to check on',
    description: 'The check-on list: loads whose pickup appointment is within 2 hours (or past) where the driver hasn’t tapped “On my way” in HaulProof, loads an hour past pickup time not picked up, loads within 4 hours of pickup with no driver, and (up to a day ahead) loads whose driver is still running another load first and, by his delivery time plus the drive to our pickup, likely can’t make the pickup window (a driver busy on another load who can still make it is NOT listed: that’s expected). Each has the pickup time (Central), why, and the carrier and driver phone numbers to call. Loads only show here once they have a pickup time (create_load / update_load pickup). Also says who gets the check-on emails.',
    inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true },
    run: async (user, a, base) => {
      needCompany(user);
      const r = await api(user, 'GET', '/api/loads/check-on');
      return { count: r.items.length, emails_go_to: r.emails, rules: r.rules,
        loads: r.items.map(i => ({ load: i.loadNumber || i.poNumber, po_number: i.poNumber, customer: i.customer, pickup: i.pickupText, why: i.reason,
          minutes_until_pickup: i.minutesUntilPickup, driver_other_load: i.priorLoad ? { delivering_in: i.priorLoad.deliveryCity || null, load: i.priorLoad.loadNumber || i.priorLoad.poNumber || null, estimated_arrival_at_our_pickup: i.priorLoad.etaText || null, minutes_late: i.priorLoad.lateMinutes == null ? null : i.priorLoad.lateMinutes, using_app_on_it: !!i.priorLoad.usingApp } : null, carrier: i.carrier, carrier_phone: i.carrierPhone, driver: i.driver, driver_phone: i.driverPhone, last_note: i.lastNote || null,
          portal_link: base + '/app?load=' + encodeURIComponent(i.id) })) };
    } },
  { name: 'add_load_note', title: 'Save a call note on a load',
    description: 'Saves a short note on a load, e.g. what the carrier said on a check call ("Called Kenny at J5, driver is Mike, ETA 2 PM"). It shows as the load’s latest note on the Dashboard and the check-on list/email, and is kept in the load’s history. note "" clears the latest note.',
    inputSchema: { type: 'object', properties: { load: str('PO #, load #, or load id'), note: str('The note (up to 500 characters)') }, required: ['load', 'note'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a, base) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load);
      await api(user, 'POST', '/api/loads/' + d.load.id + '/note', { json: { note: String(a.note || '') } });
      return Object.assign({ saved: true }, loadDetail(await api(user, 'GET', '/api/loads/' + d.load.id), base));
    } },
  { name: 'set_check_on_emails', title: 'Who gets the check-on emails',
    description: 'Sets who is emailed the check-on list as loads become due (pickup close and the driver not “On my way”, or the driver checked in at a shipper/receiver past the on-site limit). Pass one or more emails; an empty list turns the emails off. on_site_minutes alone changes only the on-site limit (default 120). Confirm with the user first.',
    inputSchema: { type: 'object', properties: { emails: { type: 'array', items: { type: 'string' }, description: 'Email addresses' },
      on_site_minutes: { type: 'integer', description: 'Flag a driver checked in at a stop this many minutes without checking out (15–1440; default 120)' } } },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => {
      needCompany(user);
      if (a.emails === undefined && a.on_site_minutes === undefined) throw new Error('Pass emails and/or on_site_minutes');
      const body = {}; if (a.emails !== undefined) body.emails = a.emails || []; if (a.on_site_minutes !== undefined) body.onSiteMinutes = a.on_site_minutes;
      const r = await api(user, 'PUT', '/api/loads/check-on/settings', { json: body });
      return { emails_go_to: r.emails, on_site_minutes: r.onSiteMinutes };
    } },
  { name: 'ask_carrier_for_driver', title: 'Ask the carrier who’s driving',
    description: 'For a load with a carrier but no driver: emails the carrier (their dispatch / rate con email) that we need their driver to run this load through HaulProof, with a short form for the driver’s name and cell #. When they answer, the driver is added under the carrier, put on the load and texted their HaulProof link, and you get an email. If the carrier has no HaulProof login yet, that email also becomes the carrier’s admin login. Dispatchers can use it. Confirm the email with the user first.',
    inputSchema: { type: 'object', properties: { load: str('PO #, load #, or load id'), email: str('Carrier’s email to ask (dispatch or rate con email)'),
      notify_email: str('Who gets the answer (default: your login’s email)') }, required: ['load', 'email'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load);
      if (!d.load.carrierId) throw new ToolError('That load has no carrier yet. Use assign_carrier first.');
      const r = await api(user, 'POST', '/api/loads/' + d.load.id + '/request-driver', { json: { email: a.email, notifyEmail: a.notify_email || undefined } });
      return { asked: r.carrier, sent_to: r.sentTo, carrier_admin_login_created: !!r.adminCreated, form_link: r.link, load: d.load.poNumber,
        next: 'When the carrier answers, the driver is put on the load and texted the link. find_loads / get_load shows the driver.' };
    } },
  { name: 'unassign_carrier', title: 'Take the carrier off a load',
    description: 'When a carrier cancels: takes the carrier off the load, with its driver, truck and trailer, and pulls the unsigned documents off that driver’s phone. The load, its customer and its documents stay, ready for a new carrier (assign_carrier). Use this, not delete_load, when only the carrier changes. Confirm with the user first.',
    inputSchema: { type: 'object', properties: { load: str('PO #, load #, or load id') }, required: ['load'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a, base) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load);
      if (!d.load.carrierId) throw new ToolError('That load has no carrier on it.');
      const was = d.load.carrierName;
      await api(user, 'POST', '/api/loads/' + d.load.id + '/unassign-carrier', { json: {} });
      return Object.assign({ removed_carrier: was }, loadDetail(await api(user, 'GET', '/api/loads/' + d.load.id), base));
    } },
  { name: 'list_carriers', title: 'List carriers',
    description: 'Lists the carriers this account can put on a load (a broker’s approved carriers) with their drivers. Optionally filter by name, MC # or DOT #.',
    inputSchema: { type: 'object', properties: { search: str('Part of a carrier name, MC # or DOT #') } }, annotations: { readOnlyHint: true },
    run: async (user, a) => {
      needCompany(user);
      const q = norm(a.search || ''), qd = String(a.search || '').replace(/\D/g, '');
      const list = (await carrierList(user)).filter(c => !q || norm(c.name).indexOf(q) >= 0 || (qd && (String(c.mcNumber || '') === qd || String(c.dotNumber || '') === qd)));
      const always = {};
      try { ((await api(user, 'GET', '/api/carriers/regular-drivers' + orgQ(user))).rules || []).forEach(r => { always[r.carrierId] = r.driverName; }); } catch (e) {}
      return { carriers: list.slice(0, 100).map(c => ({ id: c.id, name: c.name, mc: c.mcNumber || null, dot: c.dotNumber || null,
        always_driver: always[c.id] || null,
        drivers: db.prepare(`SELECT name, phone FROM drivers WHERE orgId = ? AND active = 1 ORDER BY name`).all(c.id).map(x => x.name + (x.phone ? ' (' + x.phone + ')' : '')) })) };
    } },
  { name: 'set_always_driver', title: 'Always use this driver for a carrier',
    description: 'For a carrier that only has one driver: saves "always this driver", so whenever this company puts that carrier on a load that has no driver yet (in HaulProof, from FMS, or with create_load/assign_carrier), the driver goes on it automatically, with their last truck/trailer. driver "" clears the rule. Loads that already have a driver are never changed.',
    inputSchema: { type: 'object', properties: { carrier: str('The carrier (name, MC #, DOT # or id)'), driver: str('One of that carrier’s drivers (name, phone or id); "" to clear') }, required: ['carrier', 'driver'] },
    run: async (user, a) => {
      needCompany(user);
      const c = await resolveCarrier(user, a.carrier);
      let driverId = null, label = null;
      if (String(a.driver || '').trim()) {
        const drivers = db.prepare(`SELECT id, name, phone FROM drivers WHERE orgId = ? AND active = 1 ORDER BY name`).all(c.id);
        const ref = String(a.driver).trim(), digits = ref.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
        const byPhone = digits.length === 10 ? drivers.filter(d => String(d.phone || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '') === digits) : [];
        const d = byPhone.length === 1 ? byPhone[0] : pickOne(drivers, ref, c.name + ' driver', x => x.name);
        driverId = d.id; label = d.name;
      }
      const r = await api(user, 'PUT', '/api/carriers/regular-drivers/' + c.id + orgQ(user), { json: { driverId } });
      return { carrier: c.name, always_driver: label, cleared: !label,
        all_rules: (r.rules || []).map(x => ({ carrier: x.carrierName, driver: x.driverName })) };
    } },

  { name: 'assign_driver', title: 'Assign a driver',
    description: 'Puts a driver (and optionally truck/trailer) on a load. The driver can be one of your own or a driver of the carrier on the load; pass carrier to put that carrier on the load first. Its ready-to-sign documents go to that driver’s phone.',
    inputSchema: { type: 'object', properties: { load: str('PO #, load #, or load id'), driver: str('Driver name, phone, or id'),
      carrier: str('Optional: carrier to put on the load first (name, MC #, DOT # or id)'), truck: str('Truck #'), trailer: str('Trailer #') }, required: ['load', 'driver'] },
    run: async (user, a, base) => {
      needCompany(user);
      let d = await resolveLoad(user, a.load);
      if (a.carrier) d = await putCarrier(user, d.load.id, await resolveCarrier(user, a.carrier));
      const drv = await resolveDriver(user, a.driver, d.load);
      // The assign endpoint overwrites truck/trailer, so keep the load's current ones unless new ones were given.
      const truck = a.truck != null ? a.truck : (d.load.truck || ''), trailer = a.trailer != null ? a.trailer : (d.load.trailer || '');
      await api(user, 'POST', '/api/loads/' + d.load.id + '/assign-driver', { json: { driverId: drv.id, truck, trailer } });
      return Object.assign({ assigned: driverLabel(drv) }, loadDetail(await api(user, 'GET', '/api/loads/' + d.load.id), base));
    } },
  { name: 'set_delivery_driver', title: 'Set a different delivery driver',
    description: 'Relay load: one driver picks up, another delivers. Names the driver who takes over for delivery; the load stays on the pickup driver (the one already on the load) until they tap "Pickup complete", then moves to this driver\'s phone. The pickup time, GPS and photos stay recorded under the pickup driver. If the load is already picked up it is handed off right away. driver "" removes the delivery driver (one driver does the whole load). now: true hands it off immediately.',
    inputSchema: { type: 'object', properties: { load: str('PO #, load #, or load id'), driver: str('Delivery driver name, phone, or id ("" to remove)'),
      truck: str('Optional: the delivery driver\'s truck #'), trailer: str('Optional: trailer # if it changes'), now: { type: 'boolean', description: 'Hand off now, before pickup is tapped' } }, required: ['load', 'driver'] },
    run: async (user, a, base) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load);
      const drv = String(a.driver || '').trim() ? await resolveDriver(user, a.driver, d.load) : null;
      await api(user, 'POST', '/api/loads/' + d.load.id + '/delivery-driver', { json: { driverId: drv ? drv.id : '', truck: a.truck || '', trailer: a.trailer || '', now: !!a.now } });
      const l = await api(user, 'GET', '/api/loads/' + d.load.id);
      const ld = l.load || l;
      return Object.assign({ delivery_driver: ld.deliveryDriverName || null, picked_up_by: ld.pickupDriverName || null, driver_now: ld.driverName || null }, loadDetail(l, base));
    } },

  { name: 'attach_document', title: 'Attach a document',
    description: 'Attaches a BOL/POD PDF to a stop on a load, given as base64 (file_base64) or a public https link (file_url). The document lands as "needs signature setup": someone places the signature boxes in HaulProof (signature_setup_link) before the driver can sign it.',
    inputSchema: { type: 'object', properties: {
      load: str('PO #, load #, or load id'), file_base64: str('The PDF, base64-encoded'), file_url: str('Public https link to the PDF'),
      filename: str('File name, e.g. "BOL-4821.pdf"'), stop_number: { type: 'integer', minimum: 1, description: 'Stop number (default 1)' },
      doc_type: { type: 'string', enum: ['BOL', 'POD', 'LUMPER', 'OTHER'], description: 'Document type (default BOL)' } }, required: ['load'] },
    run: async (user, a, base) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load); needOwner(user, d.load);
      let buf;
      if (a.file_base64) { buf = Buffer.from(String(a.file_base64).replace(/^data:[^,]*,/, ''), 'base64'); if (buf.length > MAX_DOC_BYTES) throw new ToolError('That file is too large (max 20 MB).'); }
      else if (a.file_url) buf = await fetchPdfFromUrl(a.file_url);
      else throw new ToolError('Pass the PDF as file_base64 or file_url — or use get_upload_link to upload the file directly.');
      return attachPdf(user, d.load, buf, { stop: a.stop_number, docType: a.doc_type, filename: a.filename }, base);
    } },
  { name: 'get_upload_link', title: 'Get a document upload link',
    description: 'Makes a one-time link (good for 30 minutes) for attaching a BOL/POD PDF to a stop on a load — use it when the PDF is a file you have but can\'t pass as file_url. Send the PDF bytes to upload_url with an HTTP POST (Content-Type: application/pdf), or give the link to the user to open and pick the file. The document lands as "needs signature setup". With doc_type PICKUP_PHOTO the link instead takes ONE photo taken at pickup (a JPEG, Content-Type: image/jpeg, or a PDF of photos) and adds it to the load\'s pickup photos (see add_pickup_photos); make one link per photo.',
    inputSchema: { type: 'object', properties: {
      load: str('PO #, load #, or load id'), filename: str('File name, e.g. "BOL-4821.pdf"'),
      stop_number: { type: 'integer', minimum: 1, description: 'Stop number (default 1)' },
      doc_type: { type: 'string', enum: ['BOL', 'POD', 'LUMPER', 'OTHER', 'PICKUP_PHOTO'], description: 'Document type (default BOL). PICKUP_PHOTO = a photo taken at pickup, added to the load\'s pickup photos' },
      signed: { type: 'boolean', description: 'true = the PDF is a BOL that is ALREADY SIGNED (a paper copy the carrier sent in): it is filed as the stop’s signed paper BOL instead of “needs signature setup”, and an unsigned BOL on that stop is set aside as not used. Confirm with the user first.' },
      signed_date: str('With signed: the date it was signed/delivered, YYYY-MM-DD (default today)'),
      email: { type: 'boolean', description: 'With signed: email the signed copy to the load’s contacts as usual (default false: AP already has it)' },
      note: str('With signed: where it came from, e.g. "from the AP inbox, BOL\'s/(OTHER) MISC BOLs"') }, required: ['load'] },
    run: async (user, a, base) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load);
      const photo = a.doc_type === 'PICKUP_PHOTO';
      if (photo && a.signed) throw new ToolError('A pickup photo isn’t a signed BOL: leave out signed.');
      const from = (a.signed || photo) ? needSignedFiler(user, d.load) : needOwner(user, d.load);
      const note = [from, a.note ? String(a.note) : ''].filter(Boolean).join(' · ');
      const token = crypto.randomBytes(24).toString('base64url'), exp = Date.now() + UPLOAD_LINK_MS;
      const sd = String(a.signed_date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
      db.prepare(`INSERT INTO upload_links (tokenHash, userId, loadId, stopNumber, docType, filename, expiresAt, signed, signedAt, noEmail, note) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(sha(token), user.id, d.load.id, Math.max(1, parseInt(a.stop_number, 10) || 1), a.doc_type || 'BOL', String(a.filename || 'document.pdf').slice(0, 120), exp,
          a.signed ? 1 : 0, sd ? Date.UTC(+sd[1], +sd[2] - 1, +sd[3], 18) : null, a.email ? 0 : 1, note ? note.slice(0, 200) : null);
      return { upload_url: base + '/u/' + token, expires_at: new Date(exp).toISOString(), po_number: d.load.poNumber,
        files_as: photo ? 'a pickup photo (JPEG or PDF of photos)' : a.signed ? 'the stop’s signed paper BOL' + (a.email ? ' (emailed)' : ' (not emailed)') : 'needs signature setup',
        how_to_use: photo ? 'POST the photo to upload_url with Content-Type: image/jpeg (one file, one use). Or open upload_url in a browser to choose it.' : 'POST the PDF to upload_url with Content-Type: application/pdf (one file, max 20 MB, one use). Or open upload_url in a browser to choose the file.' };
    } },
  { name: 'add_signed_bol', title: 'File an already-signed BOL',
    description: 'Files a BOL that was ALREADY SIGNED (the paper copy a carrier sent to AP, a scan) on a load’s stop as its signed paper BOL, given as file_base64 or a public file_url. For a file on disk, use get_upload_link with signed: true instead. An unsigned BOL still on that stop is set aside as not used (it leaves the driver’s phone); a stop that already has a signed copy is refused. Not emailed unless email: true. The carrier or broker on another company’s load can file its signed BOL too. Confirm with the user first.',
    inputSchema: { type: 'object', properties: { load: str('PO #, load #, or load id'), file_base64: str('The PDF, base64-encoded'), file_url: str('Public https link to the PDF'),
      filename: str('File name'), stop_number: { type: 'integer', minimum: 1, description: 'Stop number (default 1)' }, signed_date: str('Date signed/delivered, YYYY-MM-DD (default today)'),
      email: { type: 'boolean', description: 'Email the signed copy to the load’s contacts (default false)' }, note: str('Where it came from') }, required: ['load'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (user, a, base) => {
      needCompany(user);
      const d = await resolveLoad(user, a.load); const from = needSignedFiler(user, d.load);
      let buf;
      if (a.file_base64) { buf = Buffer.from(String(a.file_base64).replace(/^data:[^,]*,/, ''), 'base64'); if (buf.length > MAX_DOC_BYTES) throw new ToolError('That file is too large (max 20 MB).'); }
      else if (a.file_url) buf = await fetchPdfFromUrl(a.file_url);
      else throw new ToolError('Pass the PDF as file_base64 or file_url, or use get_upload_link with signed: true.');
      const sd = String(a.signed_date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
      try {
        const out = await require('./pods').fileSignedBol({ load: d.load, buf, stop: a.stop_number, filename: a.filename, signedAt: sd ? Date.UTC(+sd[1], +sd[2] - 1, +sd[3], 18) : null,
          note: [from, a.note].filter(Boolean).join(' · ') || undefined, actor: user.email || user.name, email: !!a.email });
        return Object.assign({ filed: true, stop: out.stop, unsigned_set_aside: out.setAside, emailed: out.emailed }, loadDetail(await api(user, 'GET', '/api/loads/' + d.load.id), base));
      } catch (e) { if (e.status) throw new ToolError(e.message); throw e; }
    } },
  { name: 'review_pages', title: 'Review a document’s pages',
    description: 'Reads every page of a document on a load and labels it (bill of lading, terms, mill/material certificate, invoice…), and suggests which pages to keep for the driver to sign. Changes nothing — show the user the plan, then call trim_document with the pages they approve. Uses AI (about 1–3¢ per document).',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {
      document: str('Document id (from get_load / attach_document)'), load: str('Or: PO #, load #, or load id …'),
      stop_number: { type: 'integer', minimum: 1, description: '… with the stop number (default 1)' } } },
    run: async (user, a, base) => {
      const { pod, buf } = await docForEdit(user, a);
      const info = await aidocs.pageInfo(buf);
      const acc = aiplace.aiAccess(pod.orgId);
      if (!acc.ok) return { document_id: pod.id, pages: info.numPages, ai: 'unavailable', note: acc.message + ' Look at the document (signature_setup_link) and call trim_document with the pages to keep.', signature_setup_link: base + '/prepare?id=' + pod.id };
      const r = await aidocs.reviewPages({ user }, pod.id, buf, info);
      if (r.error) throw new ToolError('The AI couldn’t read this document (' + r.error + '). Look at it in HaulProof and call trim_document with the pages to keep.');
      return { document_id: pod.id, po_number: pod.poNumber, stop: pod.stopNumber, total_pages: info.numPages, pages: r.pages, suggested_keep_pages: r.keep_pages, note: r.note,
        next_step: 'Confirm with the user, then call trim_document with keep_pages (or stops to split it).', ai_cost_usd: r.costUsd != null ? Math.round(r.costUsd * 10000) / 10000 : null };
    } },
  { name: 'trim_document', title: 'Trim or split a document',
    description: 'Keeps only the chosen pages of a document that hasn’t been signed yet — and can split it into several stops at once. Give keep_pages (1-based, in order) for one document, or stops: [{stop_number, pages}] to split. The original is kept in HaulProof’s recovery bin. Confirm the pages with the user first (review_pages suggests them). Signature boxes must be placed again afterwards (place_signatures).',
    inputSchema: { type: 'object', properties: {
      document: str('Document id'), load: str('Or: PO #, load #, or load id …'),
      stop_number: { type: 'integer', minimum: 1, description: '… with the stop number (default 1)' },
      keep_pages: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Pages to keep, 1-based, in the order wanted' },
      stops: { type: 'array', items: { type: 'object', properties: { stop_number: { type: 'integer', minimum: 1 }, pages: { type: 'array', items: { type: 'integer', minimum: 1 } } }, required: ['stop_number', 'pages'] }, description: 'Split into stops instead: each stop gets these pages' } } },
    run: async (user, a, base) => {
      const { pod, buf } = await docForEdit(user, a);
      const n = (await aidocs.pageInfo(buf)).numPages;
      let groups;
      if (Array.isArray(a.stops) && a.stops.length) groups = a.stops.map(g => ({ stop: parseInt(g.stop_number, 10), pages: (g.pages || []).map(Number) }));
      else if (Array.isArray(a.keep_pages) && a.keep_pages.length) groups = [{ stop: pod.stopNumber || 1, pages: a.keep_pages.map(Number) }];
      else throw new ToolError('Say which pages to keep (keep_pages) or how to split it (stops). review_pages can suggest them.');
      groups.forEach(g => {
        if (!(g.stop >= 1)) throw new ToolError('Every stop needs a stop_number of 1 or more.');
        if (!g.pages.length) throw new ToolError('Stop ' + g.stop + ' has no pages.');
        g.pages.forEach(p => { if (!(Number.isInteger(p) && p >= 1 && p <= n)) throw new ToolError('Page ' + p + ' doesn’t exist — the document has ' + n + ' page' + (n === 1 ? '' : 's') + '.'); });
      });
      if (new Set(groups.map(g => g.stop)).size !== groups.length) throw new ToolError('Each stop_number can appear only once.');
      const enc = (v) => encodeURIComponent(String(v));
      const baseName = String(pod.filename || 'document.pdf').replace(/\.pdf$/i, '');
      const made = [];
      for (const g of groups) {
        const bytes = await aidocs.subsetPdf(buf, g.pages);
        const name = groups.length > 1 ? baseName + ' - Stop ' + g.stop + '.pdf' : baseName + '.pdf';
        const r = await api(user, 'POST', '/api/pods/upload', { body: bytes, headers: {
          'Content-Type': 'application/pdf', 'X-POD-Enc': 'uri', 'X-PO': enc(pod.poNumber || ''), 'X-Load': enc(pod.loadNumber || ''),
          'X-Stop': String(g.stop), 'X-DocType': enc(pod.docType || 'BOL'), 'X-Filename': enc(name), 'X-Build': 'dispatch',
          'X-SalesRep': enc(pod.salesRepUserId || '') } });
        if (pod.assignedDriverId) { try { await api(user, 'POST', '/api/pods/' + r.id + '/assign-driver', { json: { driverId: pod.assignedDriverId } }); } catch (e) {} }
        made.push({ document_id: r.id, stop: g.stop, pages_kept: g.pages, page_count: g.pages.length, status: 'needs signature setup', signature_setup_link: base + '/prepare?id=' + r.id });
      }
      await api(user, 'DELETE', '/api/pods/' + pod.id + '?superseded=1');
      return { trimmed_from: { document_id: pod.id, pages: n, kept_in_recovery_bin: true }, documents: made,
        next_step: 'Call place_signatures for each new document so it goes to the driver.' };
    } },
  { name: 'place_signatures', title: 'Place signature boxes',
    description: 'Puts the signature, date and time boxes on a document that hasn’t been signed, then marks it ready to sign so it goes to the driver’s phone. Uses this customer’s saved layout when there is one (free); otherwise the AI places them (about 5¢ per page) — best on PDFs with real text; for phone photos, suggest the user checks the boxes in HaulProof (signature_setup_link). Set save_as_layout to remember an AI layout for this customer.',
    inputSchema: { type: 'object', properties: {
      document: str('Document id'), load: str('Or: PO #, load #, or load id …'),
      stop_number: { type: 'integer', minimum: 1, description: '… with the stop number (default 1)' },
      method: { type: 'string', enum: ['auto', 'saved_layout', 'ai'], description: 'auto (default): saved layout if one exists, else AI' },
      save_as_layout: { type: 'boolean', description: 'After an AI placement, save it as this customer’s layout for this document type' } } },
    run: async (user, a, base) => {
      const { pod, buf } = await docForEdit(user, a);
      const info = await aidocs.pageInfo(buf);
      const method = a.method || 'auto';
      let fields = [], source, note = '', cost = null;
      let tpl = null; try { tpl = await api(user, 'GET', '/api/pods/' + pod.id + '/template'); } catch (e) {}
      if (method !== 'ai' && tpl && tpl.exists && (tpl.fields || []).length) {
        fields = aidocs.layoutToFields(tpl.fields, info.numPages, info.pages.map(p => p.blank)); source = 'saved layout' + (tpl.customerName ? ' for ' + tpl.customerName : '') + ' · ' + (tpl.docType || 'BOL');
      } else if (method === 'saved_layout') {
        throw new ToolError('There’s no saved layout for this customer and document type yet. Use method "ai", or set it up once in HaulProof (signature_setup_link: ' + base + '/prepare?id=' + pod.id + ').');
      } else {
        const acc = aiplace.aiAccess(pod.orgId);
        if (!acc.ok) throw new ToolError('No saved layout for this customer, and AI placement isn’t available: ' + acc.message + ' Place the boxes in HaulProof: ' + base + '/prepare?id=' + pod.id);
        const r = await aidocs.aiFields({ user }, pod.id, buf, info);
        if (r.error || !(r.fields || []).length) throw new ToolError('The AI couldn’t place boxes on this document' + (r.error ? ' (' + r.error + ')' : '') + '. Place them in HaulProof: ' + base + '/prepare?id=' + pod.id);
        fields = r.fields; source = 'AI (' + (r.model || 'Claude') + ')'; note = r.note || ''; cost = r.costUsd;
      }
      const saved = await api(user, 'PUT', '/api/pods/' + pod.id + '/fields', { json: { fields } });
      let layoutSaved = false;
      if (a.save_as_layout && source.indexOf('AI') === 0) { try { await api(user, 'POST', '/api/pods/' + pod.id + '/save-template', { json: { fields } }); layoutSaved = true; } catch (e) {} }
      const summary = {}; fields.forEach(f => { const k = (f.role || '') + ' · ' + f.kind; summary[k] = (summary[k] || 0) + 1; });
      return { document_id: pod.id, stop: pod.stopNumber, status: saved.status === 'prepared' ? 'ready to sign — sent to the driver' : (saved.status || 'saved'),
        boxes_placed: fields.length, boxes: summary, placed_by: source, note, layout_saved: layoutSaved,
        review_link: base + '/prepare?id=' + pod.id, ai_cost_usd: cost != null ? Math.round(cost * 10000) / 10000 : null };
    } },
];

// A document the connected login may edit (not signed yet), by id or by load + stop, with its PDF bytes.
async function docForEdit(user, a) {
  needCompany(user);
  let id = String(a.document || '').trim();
  if (!id) {
    if (!a.load) throw new ToolError('Say which document: its id (document) or the load and stop_number.');
    const d = await resolveLoad(user, a.load); needOwner(user, d.load);
    const stop = Math.max(1, parseInt(a.stop_number, 10) || 1);
    const hits = (d.pods || []).filter(p => (p.stopNumber || 1) === stop && p.status !== 'parked' && p.status !== 'not_used');
    const open = hits.filter(p => p.status !== 'signed' && p.status !== 'emailed');
    if (!open.length) throw new ToolError(hits.length ? 'Stop ' + stop + ' is already signed.' : 'No document on stop ' + stop + ' of that load.');
    if (open.length > 1) throw new ToolError('Stop ' + stop + ' has more than one document — pass the document id: ' + open.map(p => p.id + ' (' + (p.filename || p.docType) + ')').join(', '));
    id = open[0].id;
  }
  const pod = await api(user, 'GET', '/api/pods/' + encodeURIComponent(id));
  if ((pod.orgId || null) !== (user.orgId || null)) throw new ToolError('That document belongs to another company.');
  if (pod.status === 'signed' || pod.status === 'emailed') throw new ToolError('That document is already signed, so it can’t be changed.');
  const row = db.prepare(`SELECT filepath FROM pods WHERE id = ?`).get(pod.id);
  let buf; try { buf = require('fs').readFileSync(row.filepath); } catch (e) { throw new ToolError('The document’s file isn’t available.'); }
  return { pod, buf };
}

// Attach a PDF to a load's stop as the connected login (shared by attach_document and upload links).
async function attachPdf(user, load, buf, o, base) {
  if (!buf || buf.slice(0, 5).toString('latin1') !== '%PDF-') throw new ToolError('That file isn’t a PDF.');
  if (buf.length > MAX_DOC_BYTES) throw new ToolError('That file is too large (max 20 MB).');
  const enc = (v) => encodeURIComponent(String(v));
  const stop = Math.max(1, parseInt(o.stop, 10) || 1);
  const r = await api(user, 'POST', '/api/pods/upload', { body: buf, headers: {
    'Content-Type': 'application/pdf', 'X-POD-Enc': 'uri', 'X-PO': enc(load.poNumber || ''), 'X-Load': enc(load.loadNumber || ''),
    'X-Stop': String(stop), 'X-DocType': enc(o.docType || 'BOL'), 'X-Filename': enc(o.filename || 'document.pdf'), 'X-Build': 'dispatch' } });
  return { attached: true, document_id: r.id, stop: r.stopNumber, po_number: r.poNumber, status: 'needs signature setup', signature_setup_link: base + '/prepare?id=' + r.id, load: loadDetail(await api(user, 'GET', '/api/loads/' + load.id), base) };
}
const TOOL_BY_NAME = {}; TOOLS.forEach(t => { TOOL_BY_NAME[t.name] = t; });

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = 'HaulProof is an electronic proof-of-delivery system for trucking. Loads are identified by the customer PO #. ' +
  (PINS_ON ? '' : 'Driver PINs are OFF: a driver’s link opens straight to their loads on any phone, with no PIN screen, so never suggest a driver is stuck on or needs a PIN. ') +
  'Before creating a load, check list_customers and list_drivers so names match; add_customer only when the company truly is not on the list. ' +
  'To get a document ready for the driver: attach it, call review_pages and confirm the pages with the user, trim_document, then place_signatures. To attach a PDF you hold as a file, use get_upload_link and POST the file to the link (or give the link to the user). Documents attached with attach_document or an upload link still need their signature boxes placed in HaulProof (signature_setup_link) before a driver can sign. ' +
  'Assigning a driver sends the load to their phone, so confirm the driver with the user when unsure. A broker puts one of its approved carriers on a load with create_load or assign_carrier (carrier = name, MC # or DOT #); after that, assign_driver can pick that carrier’s drivers (list_carriers shows them). ' +
  'For "what needs my attention" use needs_attention. To send a customer their signed POD or resend failed emails use send_signed_copy (confirm addresses first). For billing, get_signed_documents lists signed PDFs with 7-day download links. ' +
  'If you are connected as the Master Admin, call whoami first; use list_companies and use_company to pick the company, and always tell the user which company you are working in before creating or changing anything. ' +
  'To let another company (e.g. the plant that ships a customer\'s freight) look up signed BOLs on its own, use share_signed_bols (a view-only login and a rule for which loads); list_bol_shares and change_bol_share manage them. ' +
  'To set up an account in bulk, add_drivers and add_team_logins take a list (add_team_logins emails each new person their link; send_password_link resends one) (e.g. from a spreadsheet the user shares); confirm names, emails and roles first. ' +
  'A broker adds, changes or texts the drivers and team logins OF ONE OF ITS APPROVED CARRIERS by passing carrier (name, MC # or DOT #) to list_drivers, add_drivers, update_driver, text_driver_link, text_driver_message and add_team_logins — never add a carrier’s driver to the broker’s own roster; then assign_driver puts that driver on the load. ' +
  'Give each load its pickup appointment (create_load / update_load pickup, Central time). check_on_drivers then lists loads whose pickup is close or past and the driver hasn’t tapped “On my way” (or picked up), with phone numbers to call; set_check_on_emails picks who is emailed as loads become due. ' +
  'When a load has a carrier but no driver, use ask_carrier_for_driver with the carrier’s email: the carrier answers with the driver’s name and cell, and HaulProof puts the driver on the load and texts the link (it also sets up the carrier’s admin login if they have none). ' +
  'When a driver uploaded the BOL the receiver already signed on a load he started himself (an extra load with the receiver’s BL # and no customer) instead of the load he was given, follow the fix_stray_signed_bol prompt: file_signed_bol moves it onto the right load as the signed paper BOL with its GPS and emails it. ' +
  'For a list of carriers or brokers (MC# or DOT#), run check_carriers, show the user the results, then add_carriers; flagged ones need HaulProof\'s approval (ask_haulproof).' + ' What drivers must do (On my way, check-in times, photos, and the company’s own steps like a seal #) is set with get_driver_steps / set_driver_step / add_driver_step, for the whole company or as an exception for one customer. The company’s own load fields and names for standard fields: list_load_fields / rename_field / add_load_field / change_load_field; fill them on a load with update_load fields. Confirm changes with the user first.';

// Saved playbooks ("skills") for jobs that take several tools in a set order. Claude shows them as prompts the user can
// pick; the connector instructions point to them so Claude also follows them on its own.
const PROMPTS = [
  { name: 'fix_stray_signed_bol', title: 'File a driver’s stray signed BOL on the right load',
    description: 'A driver started his own load and uploaded the BOL the receiver already signed, instead of sending the photo from the load he was given. Put it on the right load as the completed paper BOL, with its GPS, and email it.',
    arguments: [{ name: 'carrier', description: 'The carrier (name, MC # or DOT #)', required: false }, { name: 'load', description: 'Our load # or PO # it belongs to, if known', required: false }],
    text: a => [
      'Fix a driver’s stray signed BOL in HaulProof' + (a.carrier ? ' for carrier ' + a.carrier : '') + (a.load ? ' (our load ' + a.load + ')' : '') + '. Steps:',
      '1. whoami. If you are the Master Admin, find the carrier with list_companies and use_company it (the stray load lives in the carrier’s own company). Tell the user which company you are in.',
      '2. find_loads with no search. The stray load is the one the driver started: usually the receiver’s BL # as its PO #, no customer, status open, a document "needs signature setup". get_load it to get the document id.',
      '3. review_pages on that document to read what it is (shipper, receiver, BL #, signed / stamped received). Match it to our load: find_loads by the customer or carrier, or use the load the user named. In the FMS, the load’s origin, destination and customer should agree with the BOL.',
      '4. Show the user: the stray load (PO #, driver, upload time), what the page is, and the load it belongs to. Ask before changing anything.',
      '5. On yes: file_signed_bol with the document id and our load (stop 1 unless it is a later stop). It switches that load to paper BOL, completes the stop with the upload’s time and GPS, emails the signed copy to the usual list (AP included), and deletes the empty stray load (recoverable).',
      '6. Report what the result says: the load, who it was emailed to, and that the stray load was removed. If you switched companies, use_company back to the user’s own company and say so.',
      'In the portal the same thing is the "Signed BOL for another load" button on that document.'
    ].join('\n') },
];
const PROMPT_BY_NAME = {}; PROMPTS.forEach(p => { PROMPT_BY_NAME[p.name] = p; });

async function handleRpc(msg, user, base) {
  const id = msg.id;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params && msg.params.protocolVersion;
      return ok({ protocolVersion: PROTOCOLS.indexOf(asked) >= 0 ? asked : PROTOCOLS[0], capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo: { name: 'haulproof', title: 'HaulProof', version: '1.0.0' }, instructions: INSTRUCTIONS });
    }
    case 'ping': return ok({});
    case 'prompts/list': return ok({ prompts: PROMPTS.map(p => ({ name: p.name, title: p.title, description: p.description, arguments: p.arguments })) });
    case 'prompts/get': {
      const p = PROMPT_BY_NAME[(msg.params && msg.params.name) || ''];
      if (!p) return fail(-32602, 'Unknown prompt');
      return ok({ description: p.description, messages: [{ role: 'user', content: { type: 'text', text: p.text((msg.params && msg.params.arguments) || {}) } }] });
    }
    case 'tools/list': return ok({ tools: TOOLS.filter(t => !t.masterOnly || user._master).map(t => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })) });
    case 'tools/call': {
      const p = msg.params || {}, tool = TOOL_BY_NAME[p.name];
      if (!tool || (tool.masterOnly && !user._master)) return fail(-32602, 'Unknown tool: ' + p.name);
      try {
        if (user._master && !user.orgId && tool.name !== 'whoami' && !tool.masterOnly)
          throw new ToolError('You’re connected as the Master Admin. Say which company to work in first (list_companies, then use_company).');
        const out = await tool.run(user, p.arguments || {}, base);
        return ok({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
      } catch (e) {
        if (!(e instanceof ToolError)) console.error('MCP tool error', p.name, e);
        return ok({ content: [{ type: 'text', text: e instanceof ToolError ? e.message : 'Something went wrong in HaulProof. Try again, or do this in the portal.' }], isError: true });
      }
    }
    default: return fail(-32601, 'Method not found: ' + msg.method);
  }
}

router.post('/mcp', async (req, res) => {
  const user = mcpUser(req);
  if (!user) {
    return res.status(401).set('WWW-Authenticate', 'Bearer resource_metadata="' + baseUrl(req) + '/.well-known/oauth-protected-resource"')
      .set('Access-Control-Expose-Headers', 'WWW-Authenticate')
      .json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Sign in to HaulProof to use this connector.' } });
  }
  const msg = req.body;
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
  if (msg.id === undefined || msg.id === null) return res.status(202).end();   // a notification — nothing to answer
  res.json(await handleRpc(msg, user, baseUrl(req)));
});
// Stateless server: no server-initiated stream and no sessions to end.
router.get('/mcp', (_req, res) => res.status(405).set('Allow', 'POST').end());
router.delete('/mcp', (_req, res) => res.status(405).set('Allow', 'POST').end());

// ---- Upload links (get_upload_link): the link itself is the credential — one use, 30 minutes. ----
function uploadLink(token) {
  const row = db.prepare(`SELECT * FROM upload_links WHERE tokenHash = ?`).get(sha(String(token || '')));
  if (!row || row.usedAt || row.expiresAt < Date.now()) return null;
  return row;
}
// A signed document's download link from get_signed_documents (7 days, no sign-in needed).
router.get('/d/:token', async (req, res) => {
  let t; try { t = jwt.verify(req.params.token, JWT_SECRET); } catch (e) { return res.status(410).type('text').send('This download link has expired or is not valid. Ask for a new one.'); }
  if (!t || t.k !== 'dl') return res.status(404).type('text').send('Not found');
  const pod = db.prepare('SELECT * FROM pods WHERE id = ?').get(t.p);
  if (!pod || !pod.filepath || !require('fs').existsSync(pod.filepath) || (pod.status !== 'signed' && pod.status !== 'emailed')) return res.status(404).type('text').send('That document is no longer available.');
  const name = ((pod.poNumber ? 'PO ' + pod.poNumber : 'BOL') + (pod.stopNumber ? ' stop ' + pod.stopNumber : '')).replace(/[^\w.\- ]+/g, '_');
  res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', 'inline; filename="' + name + '.pdf"'); res.setHeader('Cache-Control', 'private, no-store');
  try { const b = await require('./pods').combinedPodBytes(pod); if (b && b.length) return res.end(Buffer.from(b)); } catch (e) {}
  require('fs').createReadStream(pod.filepath).pipe(res);
});
router.get('/u/:token', (req, res) => {
  const row = uploadLink(req.params.token);
  if (!row) return res.status(404).send(page('Link expired', '<p class="sub">This upload link has expired or was already used. Ask for a new one.</p>'));
  const load = db.prepare(`SELECT poNumber FROM loads WHERE id = ?`).get(row.loadId) || {};
  const isPhoto = row.docType === 'PICKUP_PHOTO';
  res.send(page(isPhoto ? 'Upload a pickup photo' : 'Upload a document', '<p class="sub">' + (isPhoto ? 'Add a pickup photo (JPEG) to <b>PO ' + esc(load.poNumber || '') + '</b>.' : 'Attach a PDF to <b>PO ' + esc(load.poNumber || '') + '</b> · Stop ' + row.stopNumber + ' (' + esc(row.docType || 'BOL') + ').') + '</p>' +
    '<input type="file" id="f" accept="' + (isPhoto ? 'image/jpeg,application/pdf' : 'application/pdf') + '" style="margin-top:10px"><div class="err" id="m"></div><div class="row"><button class="btn" id="go">Upload</button></div>' +
    '<script>document.getElementById("go").onclick=async function(){var f=document.getElementById("f").files[0],m=document.getElementById("m");if(!f){m.textContent="Choose a PDF first.";return;}this.disabled=true;m.style.color="#5c6b7a";m.textContent="Uploading…";' +
    'try{var r=await fetch(location.pathname,{method:"POST",headers:{"Content-Type":f.type||"application/pdf"},body:f});var j=await r.json().catch(function(){return{};});if(!r.ok)throw new Error(j.error||"Upload failed");m.style.color="#12784a";m.textContent="✓ Uploaded. You can close this page.";}catch(e){m.style.color="#c0392b";m.textContent=e.message;this.disabled=false;}};</script>'));
});
router.post('/u/:token', express.raw({ type: () => true, limit: '21mb' }), async (req, res) => {
  const row = uploadLink(req.params.token);
  if (!row) return res.status(404).json({ error: 'This upload link has expired or was already used.' });
  const user = userRow(row.userId), load = db.prepare(`SELECT * FROM loads WHERE id = ?`).get(row.loadId);
  if (!user || !load) return res.status(404).json({ error: 'That load is no longer available.' });
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  // Claim the link before uploading so it can't be used twice.
  const claim = db.prepare(`UPDATE upload_links SET usedAt = ? WHERE tokenHash = ? AND usedAt IS NULL`).run(Date.now(), row.tokenHash);
  if (!claim.changes) return res.status(404).json({ error: 'This upload link was already used.' });
  try {
    if (row.docType === 'PICKUP_PHOTO') {   // a photo taken at pickup: into the load's pickup photos
      const out = await require('./pods').addPickupPhotos({ load, files: [buf], at: Date.now(), who: user.email || user.name || 'dispatch', note: row.note });
      return res.json({ ok: true, po_number: load.poNumber, added: out.photos, pickup_photos_on_load: out.totalPickupPhotos });
    }
    if (row.signed) {   // an already-signed BOL: filed as the stop's signed paper BOL
      if (buf.length > MAX_DOC_BYTES) throw new ToolError('That file is too large (max 20 MB).');
      const out = await require('./pods').fileSignedBol({ load, buf, stop: row.stopNumber, filename: row.filename, signedAt: row.signedAt, note: row.note, actor: user.email || user.name, email: !row.noEmail });
      return res.json({ ok: true, document_id: out.podId, stop: out.stop, po_number: load.poNumber, status: 'signed', unsigned_set_aside: out.setAside, emailed: out.emailed });
    }
    const out = await attachPdf(user, load, buf, { stop: row.stopNumber, docType: row.docType, filename: row.filename }, baseUrl(req));
    res.json({ ok: true, document_id: out.document_id, stop: out.stop, po_number: out.po_number, status: out.status, signature_setup_link: out.signature_setup_link });
  } catch (e) {
    db.prepare(`UPDATE upload_links SET usedAt = NULL WHERE tokenHash = ?`).run(row.tokenHash);   // a bad file doesn't burn the link
    const known = e instanceof ToolError || e.status;
    res.status(known ? (e.status || 400) : 500).json({ error: known ? e.message : 'Upload failed' });
  }
});

// A plain, self-contained page for the sign-in / approve screens.
function page(title, body) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + title + ' — HaulProof</title><style>' +
    ':root{--ink:#16202b;--muted:#5c6b7a;--line:#dde4ec;--primary:#1655d1;}' +
    '*{box-sizing:border-box}body{margin:0;background:#f2f4f8;color:var(--ink);font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5}' +
    '.card{max-width:460px;margin:48px auto;background:#fff;border:1px solid var(--line);border-radius:14px;padding:26px;box-shadow:0 10px 40px rgba(10,20,50,.08)}' +
    '.brand{font-weight:800;margin-bottom:14px}.brand b{color:var(--primary)}h1{font-size:20px;margin:0 0 10px}' +
    '.sub{color:var(--muted);font-size:14px}.small{font-size:12.5px;margin-top:16px}ul{padding-left:20px;margin:8px 0 12px}li{margin:3px 0}' +
    'label{display:block;font-size:13px;font-weight:600;color:var(--muted);margin:10px 0 0}input[type=email],input[type=password]{display:block;width:100%;margin-top:4px;font:inherit;padding:10px 12px;border:1px solid #cdd7e3;border-radius:8px}' +
    '.btn{font:inherit;font-weight:700;border:none;border-radius:9px;padding:10px 18px;background:var(--primary);color:#fff;cursor:pointer;margin-top:14px}.btn.ghost{background:#fff;color:var(--ink);border:1px solid #c6d0db}' +
    '.row{display:flex;gap:10px;justify-content:flex-end}.err{color:#c0392b;font-size:13px;min-height:18px;margin-top:8px}' +
    '@media(max-width:520px){.card{margin:16px;padding:20px}}</style></head><body><div class="card"><div class="brand">Haul<b>Proof</b></div><h1>' + title + '</h1>' + body + '</div></body></html>';
}

router.oauthUser = mcpUser;   // auth.js: connected apps can use the REST API as the approving login
module.exports = router;
