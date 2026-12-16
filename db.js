// SQLite data layer. One file DB for the whole service (swap for Postgres in prod).
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(path.join(DATA_DIR, 'pods'), { recursive: true });

const db = new Database(path.join(DATA_DIR, 'app.db'));
db.pragma('journal_mode = WAL');

db.exec(`
-- A customer (tenant). HaulProof is sold to many carriers; each is fully walled off.
CREATE TABLE IF NOT EXISTS orgs (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'customer',  -- 'customer' | 'carrier'
  deviceKey    TEXT UNIQUE NOT NULL,             -- drivers of this org authenticate with this key
  mcNumber     TEXT,                             -- carrier MC/docket number
  dotNumber    TEXT,                             -- carrier USDOT number
  fmcsaVerified INTEGER NOT NULL DEFAULT 0,      -- 1 = confirmed against FMCSA, 0 = manual/override
  allowedToOperate TEXT,                         -- FMCSA "allowed to operate" (Y/N) at time of verification
  contactName  TEXT,
  contactEmail TEXT,
  contactPhone TEXT,
  address      TEXT,
  active       INTEGER NOT NULL DEFAULT 1,
  createdAt    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,
  orgId      TEXT,                                 -- which customer this login belongs to (NULL = platform super-admin)
  email      TEXT UNIQUE NOT NULL,
  name       TEXT,
  role       TEXT NOT NULL DEFAULT 'dispatcher',   -- 'superadmin' | 'admin' | 'dispatcher' | 'sales'
  passHash   TEXT NOT NULL,
  createdAt  INTEGER NOT NULL
);

-- A load is identified by our loadNumber AND/OR the customer's PO number.
CREATE TABLE IF NOT EXISTS loads (
  id          TEXT PRIMARY KEY,
  orgId       TEXT,
  loadNumber  TEXT,
  poNumber    TEXT,
  customer    TEXT,
  consignee   TEXT,
  origin      TEXT,
  destination TEXT,
  status      TEXT NOT NULL DEFAULT 'open',
  carrierId   TEXT,                               -- assigned carrier (orgs.id where kind='carrier')
  carrierName TEXT,                               -- snapshot of the carrier name at assignment
  driverName  TEXT,                               -- driver the carrier put on this load
  truck       TEXT,
  trailer     TEXT,
  createdBy   TEXT,
  createdAt   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_loads_po      ON loads(poNumber);
CREATE INDEX IF NOT EXISTS idx_loads_load    ON loads(loadNumber);
-- (idx_loads_carrier is created after migrations, once the carrierId column is guaranteed to exist)

-- A timeline of everything that happened to a load / PO#, for the admin's recorded history.
CREATE TABLE IF NOT EXISTS load_events (
  id         TEXT PRIMARY KEY,
  orgId      TEXT NOT NULL,                        -- the customer org that owns the load
  loadId     TEXT,
  poNumber   TEXT,
  type       TEXT NOT NULL,                        -- created | document_uploaded | prepared | carrier_assigned | driver_assigned | signed | note
  detail     TEXT,                                 -- human-readable detail
  actor      TEXT,                                 -- who did it (email or driver/carrier name)
  createdAt  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_load ON load_events(loadId);
CREATE INDEX IF NOT EXISTS idx_events_po   ON load_events(poNumber);

-- A POD is a document uploaded/prepared by dispatch and signed by a driver.
CREATE TABLE IF NOT EXISTS pods (
  id          TEXT PRIMARY KEY,
  orgId       TEXT,
  loadId      TEXT,
  loadNumber  TEXT,
  poNumber    TEXT,
  consignee   TEXT,
  docType     TEXT DEFAULT 'POD',
  filename    TEXT,
  filepath    TEXT NOT NULL,
  sizeBytes   INTEGER,
  gps         TEXT,
  signedAt    INTEGER,
  recipients  TEXT,
  driver      TEXT,
  fields      TEXT,
  status      TEXT NOT NULL DEFAULT 'received',
  uploadedAt  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pods_po        ON pods(poNumber);
CREATE INDEX IF NOT EXISTS idx_pods_load      ON pods(loadNumber);
CREATE INDEX IF NOT EXISTS idx_pods_consignee ON pods(consignee);

-- A named driver on a customer's roster. Drivers don't log into the portal; each gets a personal
-- token baked into their driver-app link, so signing is attributed to them and they can be revoked alone.
CREATE TABLE IF NOT EXISTS drivers (
  id         TEXT PRIMARY KEY,
  orgId      TEXT NOT NULL,
  name       TEXT NOT NULL,
  phone      TEXT,
  token      TEXT UNIQUE NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1,
  createdAt  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drivers_org   ON drivers(orgId);
CREATE INDEX IF NOT EXISTS idx_drivers_token ON drivers(token);

-- Reusable signature-box layouts a customer approves for a standard form (Phase 2: auto-apply).
CREATE TABLE IF NOT EXISTS templates (
  id         TEXT PRIMARY KEY,
  orgId      TEXT NOT NULL,
  name       TEXT NOT NULL,
  docType    TEXT DEFAULT 'POD',
  fields     TEXT,                                 -- JSON signature/date field layout
  createdBy  TEXT,
  createdAt  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_templates_org ON templates(orgId);

-- Notices shown to a driver in their app (e.g. dispatch removed a document they were waiting on).
CREATE TABLE IF NOT EXISTS driver_notices (
  id         TEXT PRIMARY KEY,
  driverId   TEXT NOT NULL,
  orgId      TEXT,
  kind       TEXT,
  poNumber   TEXT,
  loadNumber TEXT,
  message    TEXT,
  actorName  TEXT,
  actorEmail TEXT,
  seen       INTEGER NOT NULL DEFAULT 0,
  createdAt  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_driver_notices_driver ON driver_notices(driverId);
`);

// --- Migrations for databases created before multi-customer support ---
function hasColumn(table, col) {
  try { return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col); }
  catch { return false; }
}
function addColumn(table, col, decl) {
  if (!hasColumn(table, col)) { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`); } catch (e) {} }
}
addColumn('users', 'orgId', 'TEXT');
addColumn('users', 'lastLoginAt', 'INTEGER');   // last time this login signed in (master admin's All logins cleanup view)
addColumn('users', 'capabilities', 'TEXT');   // JSON array of extra capabilities an admin granted this login
addColumn('users', 'betaAccess', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'signedCopies', 'INTEGER NOT NULL DEFAULT 1');   // admins and dispatchers get every signed BOL / POD unless they turn it off   // master-admin-granted "tester" flag: sees the not-yet-rolled-out sections behind a toggle
addColumn('loads', 'orgId', 'TEXT');
addColumn('pods',  'orgId', 'TEXT');
addColumn('pods',  'fields', 'TEXT');   // older DBs predate the signature template column
// Signed-copy email delivery: 'sent' | 'partial' (some recipients failed) | 'failed'. Failed addresses are retried
// on a backoff (emailretry.js) and can be resent from the portal.
// Paid AI features, per company (master admin sets these): on/off, a monthly spending cap, and the price you charge
// per AI-handled document (for the usage report's charge / margin columns).
addColumn('orgs',  'aiEnabled', 'INTEGER NOT NULL DEFAULT 0');
addColumn('orgs',  'aiMonthlyCapUsd', 'REAL');
addColumn('orgs',  'aiPricePerDocUsd', 'REAL');
// AI plan: NULL/'trial' = free trial credit (default for everyone), 'paid' = on with the monthly cap and price,
// 'unlimited' = internal / test account (never capped or charged), 'off'. aiFreeCreditUsd NULL means the default $10.
addColumn('orgs',  'aiPlan', 'TEXT');
addColumn('orgs',  'aiFreeCreditUsd', 'REAL');
// Subscription (what HaulProof charges the company each month; tracked here, collected outside the app).
// billingPlan: 'trial' | 'paid' | 'free' (no charge, e.g. our own/test accounts) | 'paused'. NULL = trial from createdAt.
addColumn('orgs',  'billingPlan', 'TEXT');
addColumn('orgs',  'trialEndsAt', 'INTEGER');      // NULL = createdAt + the default trial length
addColumn('orgs',  'priceUsd', 'REAL');            // monthly price; NULL = the default
addColumn('orgs',  'includedDrivers', 'INTEGER');  // drivers included in the price; NULL = the default
addColumn('orgs',  'extraDriverUsd', 'REAL');      // per active driver over the included number; NULL = the default
addColumn('orgs',  'billingNote', 'TEXT');
addColumn('orgs',  'paidSince', 'INTEGER');
addColumn('orgs',  'taxExempt', 'INTEGER');      // 1 = customer gave us a sales-tax exemption certificate
addColumn('orgs',  'taxRatePct', 'REAL');        // sales-tax rate on their HaulProof bill (see salestax.js); NULL = none
// One bill for a company's locations: a location (orgs.parentId set) is billed through its parent unless billToParent = 0.
// The parent can set a lower price per location after the first volumeFrom locations.
addColumn('orgs',  'billToParent', 'INTEGER');
addColumn('orgs',  'volumeFrom', 'INTEGER');
addColumn('orgs',  'volumePriceUsd', 'REAL');          // first switched to Paid (starts the referral clock)
// Referrals: every company has a permanent invite link (?ref=referralCode). A company that joins through it is
// tagged referredBy; 30 days after it goes Paid, the inviter earns one free month (a row in referral_credits).
addColumn('orgs',  'referralCode', 'TEXT');
addColumn('orgs',  'referredBy', 'TEXT');
addColumn('orgs',  'referralRewardedAt', 'INTEGER');
addColumn('access_requests', 'refOrgId', 'TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS referral_credits (
  id TEXT PRIMARY KEY, orgId TEXT NOT NULL, fromOrgId TEXT, earnedAt INTEGER NOT NULL, usedMonth TEXT
)`);
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_orgs_refcode ON orgs(referralCode)`);
// Paying online with Stripe (stripe.js): the company's Stripe customer and subscription, and its status.
addColumn('orgs',  'stripeCustomerId', 'TEXT');
addColumn('orgs',  'stripeSubscriptionId', 'TEXT');
addColumn('orgs',  'stripeStatus', 'TEXT');        // trialing, active, past_due, unpaid, canceled …
addColumn('orgs',  'stripePlanDrivers', 'INTEGER'); // the plan they picked: up to this many drivers
addColumn('orgs',  'stripeLastPaidAt', 'INTEGER');
addColumn('orgs',  'stripeTest', 'INTEGER');        // 1 = set up with Stripe test keys (fake card)
addColumn('orgs',  'aiRequestedAt', 'INTEGER');        // when the company admin last asked for more AI
addColumn('pods',  'emailStatus', 'TEXT');
addColumn('pods',  'emailError', 'TEXT');
addColumn('pods',  'emailFailedTo', 'TEXT');          // JSON array of addresses that still need the copy
addColumn('pods',  'emailAttempts', 'INTEGER NOT NULL DEFAULT 0');
addColumn('pods',  'emailNextRetryAt', 'INTEGER');
// Carrier + assignment columns (added to existing installs).
addColumn('orgs',  'kind', "TEXT NOT NULL DEFAULT 'customer'");
addColumn('orgs',  'mcNumber', 'TEXT');
addColumn('orgs',  'dotNumber', 'TEXT');
addColumn('orgs',  'fmcsaVerified', 'INTEGER NOT NULL DEFAULT 0');
addColumn('orgs',  'allowedToOperate', 'TEXT');
addColumn('loads', 'carrierId', 'TEXT');
addColumn('loads', 'carrierName', 'TEXT');
addColumn('loads', 'driverName', 'TEXT');
addColumn('loads', 'truck', 'TEXT');
addColumn('loads', 'trailer', 'TEXT');
addColumn('loads', 'brokerId', 'TEXT');    // a customer can hand a load to a broker, who then assigns the carrier
addColumn('loads', 'brokerName', 'TEXT');
addColumn('loads', 'customerId', 'TEXT');
addColumn('loads', 'pickupPo', 'TEXT');     // the shipper's own PO # for the pickup, if it has one (origin = pickup "City, ST")
addColumn('loads', 'deliveryPo', 'TEXT');   // the receiver's own PO # for the delivery, if it has one (destination = "City, ST")
addColumn('pods', 'missingSteps', 'TEXT');   // required delivery steps the driver skipped (the signed doc is kept; dispatch is told)  // link to the owner org's own customer-list entry (customers.id)
// Customer-list entries gained more detail + a contacts list (added to installs that already have the table).
addColumn('customers', 'contactPhone', 'TEXT');
addColumn('customers', 'address', 'TEXT');
addColumn('customers', 'contacts', 'TEXT');   // JSON array of {name,email,receiveDocs} — signed-doc recipients
addColumn('drivers', 'email', 'TEXT');   // optional driver email (for sending their link)
addColumn('drivers', 'pinHash', 'TEXT'); // optional per-driver PIN (bcrypt) that gates their link
// Carrier → customer document hand-off: a carrier-owned doc can be offered to a customer who then accepts it.
addColumn('pods', 'assignedDriverId', 'TEXT');   // a prepared doc can be assigned to a specific driver
addColumn('pods', 'assignedDriverName', 'TEXT');
addColumn('pods', 'clientId', 'TEXT');   // the phone's stable id per document, so a retried upload can't create a duplicate
addColumn('users', 'mustChangePassword', 'INTEGER NOT NULL DEFAULT 0');  // force a password reset on first login
addColumn('drivers', 'mustChangePin', 'INTEGER NOT NULL DEFAULT 0');     // force the driver to set their own PIN on first use
addColumn('pods', 'assignedFulfilledAt', 'INTEGER');   // set when the assigned prepared doc gets signed → drops off "Your loads"
addColumn('pods', 'signedByDriverId', 'TEXT');   // which driver (personal token) signed this → powers "your recent documents"
addColumn('pods', 'offeredToOrgId', 'TEXT');
addColumn('pods', 'claimStatus', 'TEXT');   // null/'none' | 'offered' | 'accepted' | 'declined'
addColumn('pods', 'offeredFromOrgId', 'TEXT'); // on the customer's accepted copy: which carrier sent it
// Multi-role orgs (an org can be e.g. both a customer AND a receiver) + parent/child locations.
addColumn('orgs', 'roles', 'TEXT');       // JSON array of roles, e.g. ["customer","receiver"]; backfilled from kind
addColumn('orgs', 'parentId', 'TEXT');    // optional parent org (a location rolls up to its parent company)
// Structured address for receivers (address = street line; city/state/zip separate).
addColumn('orgs', 'city', 'TEXT');
addColumn('orgs', 'mergedInto', 'TEXT');                 // a duplicate receiver merged into another (kept inactive for history)
addColumn('orgs', 'state', 'TEXT');
addColumn('orgs', 'zip', 'TEXT');
addColumn('orgs', 'externalId', 'TEXT');  // e.g. "hubspot:12345" — for import de-dupe / sync
addColumn('orgs', 'notifyEmails', 'TEXT'); // comma-separated addresses that ALWAYS get a copy of every completed stop on this org's loads (dispatch copies)
// Receiver/consignee link on a signed document, so a receiver can look up what was delivered to them
// even when the load was created by a different customer.
addColumn('pods', 'receiverId', 'TEXT');
addColumn('pods', 'receiverName', 'TEXT');
addColumn('pods', 'stopNumber', 'INTEGER');   // multi-stop loads: 1st stop, 2nd stop, … under the same PO/Load
addColumn('pods', 'salesRepUserId', 'TEXT');  // team login who reps this stop → notified when the stop completes
addColumn('pods', 'originalHash', 'TEXT');    // SHA-256 fingerprint of the pre-signature original (integrity/dispute proof)
addColumn('pods', 'dupWarn', 'INTEGER NOT NULL DEFAULT 0');  // driver uploaded a doc whose PO already had one waiting for setup → flag for dispatch to confirm/discard
addColumn('pods', 'gpsSource', 'TEXT');    // how the signing location was obtained: 'gps' (precise) | 'network' (WiFi/cell, approximate) | 'arrival' (fix taken on arrival at the stop)
addColumn('pods', 'gpsAcc', 'INTEGER');    // approximate accuracy of the location fix, in meters
addColumn('pods', 'readyNotifiedTo', 'TEXT');   // driverId we already emailed "ready to sign" for this doc → don't re-email the same driver
// Dispatcher rejected a page of a driver upload and asked them to re-shoot it. When rejectedPage is set the
// document goes back to the driver's phone flagged for re-upload; cleared once they send the corrected version.
addColumn('pods', 'rejectedPage', 'INTEGER');   // 1-based page the dispatcher asked to be re-shot (NULL = not rejected)
addColumn('pods', 'rejectReason', 'TEXT');      // why it was rejected (shown to the driver)
addColumn('pods', 'rejectedAt', 'INTEGER');     // when it was rejected
addColumn('pods', 'rejectedBy', 'TEXT');        // dispatcher email who rejected it
// "Set aside" — when the dispatcher sends a page back to the driver to re-shoot, a snapshot of the current
// document can be kept on the load as a parked copy (status='parked'). It's never sent to a driver and isn't an
// active option; the dispatcher must restore it to put it back in play if the re-shoot isn't usable.
addColumn('pods', 'parkedReason', 'TEXT');      // why it was set aside (dispatcher's note / the reject reason)
addColumn('pods', 'parkedAt', 'INTEGER');       // when it was set aside
addColumn('pods', 'parkedFromPodId', 'TEXT');   // the live pod this snapshot was taken from (the one sent back to the driver)
addColumn('loads', 'completeNotifiedAt', 'INTEGER');   // when the "load fully complete" status email went out → send it only once
addColumn('loads', 'pickupNoticeAt', 'INTEGER');       // when the customer's "Picked up" email went out → send it only once
addColumn('loads', 'pickedUpAt', 'INTEGER');    // driver tapped "Pickup complete" — ms epoch (no signature needed)
addColumn('loads', 'pickedUpGps', 'TEXT');      // JSON {lat,lng,acc} captured at the moment of pickup
addColumn('loads', 'enRouteAt', 'INTEGER');     // driver tapped "On my way to pickup" — ms epoch
addColumn('loads', 'enRouteGps', 'TEXT');       // JSON {lat,lng,acc} where the driver was when they set off
addColumn('loads', 'pickedUpPhotos', 'TEXT');   // JSON array of pickup proof-photo refs: [{id, at}] (files on disk)
addColumn('loads', 'deliveredPhotos', 'TEXT');  // JSON array of delivery proof-photo refs: [{id, at, stopNumber}] (files on disk)
addColumn('loads', 'instructions', 'TEXT');     // the shipper's / broker's special instructions, shown on the driver's load card
addColumn('pods', 'paperSigned', 'INTEGER');    // 1 = a photo of a BOL the receiver signed on paper (not signed in the app)
addColumn('loads', 'podMode', 'TEXT');
addColumn('loads', 'podModeAuto', 'INTEGER');   // 1 = podMode came from the company / customer default (follows a customer change); 0/NULL = set by hand
addColumn('orgs', 'defaultPodMode', 'TEXT');    // how drivers deliver on this company's new loads: 'paper' | 'epod' | NULL (not set)
addColumn('customers', 'podMode', 'TEXT');      // this customer's own choice, ahead of the company default: 'paper' | 'epod' | NULL (use the company's)          // how the driver delivers: 'paper' (photo of the signed paper BOL) | 'epod' (signs on the phone) | NULL (not set)
addColumn('loads', 'paperStops', 'INTEGER');    // paper loads: how many delivery stops need a signed-BOL photo (stays on the driver's list until then)
addColumn('loads', 'assignedDriverId', 'TEXT'); // the driver RECORD dispatch gave the load to: it shows on their phone before any paperwork exists
// Relay loads: one driver picks up, another delivers. deliveryDriver* is the driver who takes over once the pickup
// driver taps "Pickup complete" (or dispatch hands it off); at that moment the load moves to them (assignedDriverId)
// and pickupDriver* keeps who had it at pickup. The pickup time, GPS and photos stay on the load either way.
addColumn('loads', 'deliveryDriverId', 'TEXT');
addColumn('loads', 'deliveryDriverName', 'TEXT');
addColumn('loads', 'deliveryTruck', 'TEXT');
addColumn('loads', 'deliveryTrailer', 'TEXT');
addColumn('loads', 'pickupDriverId', 'TEXT');
addColumn('loads', 'pickupDriverName', 'TEXT');
addColumn('loads', 'pickupTruck', 'TEXT');
addColumn('loads', 'handedOffAt', 'INTEGER');
addColumn('orgs', 'uiFlags', 'TEXT');   // JSON of per-org "Simple mode" field flags (which optional inputs are shown)
// Provenance when a BROKER adds a driver into a carrier's roster on their behalf (the carrier allows it via
// the allowBrokerDrivers flag). The driver belongs to the carrier's org as normal; these just record who added it.
addColumn('drivers', 'addedByOrgId', 'TEXT');   // broker org that created this driver for the carrier (NULL = the carrier added it themselves)
addColumn('drivers', 'addedByName',  'TEXT');
addColumn('drivers', 'shortCode', 'TEXT');       // the short /go/<code> link texted to the driver (see driverlink.js)
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_drivers_shortcode ON drivers(shortCode)`);   // that broker org's name, for a friendly "added by …" note
// Backfill roles for existing orgs from their single kind.
try {
  const _needRoles = db.prepare(`SELECT id, kind FROM orgs WHERE roles IS NULL OR roles = ''`).all();
  const _setRoles = db.prepare(`UPDATE orgs SET roles = ? WHERE id = ?`);
  for (const o of _needRoles) { _setRoles.run(JSON.stringify([o.kind || 'customer']), o.id); }
} catch (e) { console.error('roles backfill failed', e.message); }

// Org indexes are created AFTER the columns are guaranteed to exist (legacy DBs add orgId above).
db.exec(`
CREATE INDEX IF NOT EXISTS idx_loads_org     ON loads(orgId);
CREATE INDEX IF NOT EXISTS idx_pods_org      ON pods(orgId);
CREATE INDEX IF NOT EXISTS idx_loads_carrier ON loads(carrierId);
CREATE INDEX IF NOT EXISTS idx_loads_broker  ON loads(brokerId);
CREATE TABLE IF NOT EXISTS broker_carriers (
  brokerId  TEXT NOT NULL,
  carrierId TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  PRIMARY KEY (brokerId, carrierId)
);
-- Which receivers a given customer/carrier/broker works with. The receiver record itself is
-- global (shared, deduped), but a customer only sees the receivers they have linked here.
CREATE TABLE IF NOT EXISTS customer_receivers (
  orgId      TEXT NOT NULL,
  receiverId TEXT NOT NULL,
  createdAt  INTEGER NOT NULL,
  PRIMARY KEY (orgId, receiverId)
);
CREATE INDEX IF NOT EXISTS idx_custrecv_org ON customer_receivers(orgId);
-- A customer's saved roster of approved carriers / brokers (partnerKind = 'carrier' | 'broker').
CREATE TABLE IF NOT EXISTS approved_partners (
  ownerOrgId   TEXT NOT NULL,
  partnerOrgId TEXT NOT NULL,
  partnerKind  TEXT NOT NULL,
  createdAt    INTEGER NOT NULL,
  PRIMARY KEY (ownerOrgId, partnerOrgId)
);
CREATE INDEX IF NOT EXISTS idx_approved_owner ON approved_partners(ownerOrgId);
-- People at a receiver. receiveBol = 1 means email them the completed BOL/POD when it's signed.
CREATE TABLE IF NOT EXISTS receiver_contacts (
  id         TEXT PRIMARY KEY,
  receiverId TEXT NOT NULL,
  name       TEXT,
  email      TEXT,
  phone      TEXT,
  receiveBol INTEGER NOT NULL DEFAULT 0,
  createdAt  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rcontacts_recv ON receiver_contacts(receiverId);
-- Who gets update emails. Per-load subscribers (this load only) and the account-wide master list.
CREATE TABLE IF NOT EXISTS load_subscribers (
  loadId    TEXT NOT NULL,
  userId    TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  PRIMARY KEY (loadId, userId)
);
CREATE INDEX IF NOT EXISTS idx_loadsubs_load ON load_subscribers(loadId);
-- The dispatcher handling a load, per company: the broker, the customer and the carrier on the same load each pick
-- one of their OWN team logins, so a carrier like J5 can split its loads between its dispatchers and filter "My loads".
CREATE TABLE IF NOT EXISTS load_dispatchers (
  loadId    TEXT NOT NULL,
  orgId     TEXT NOT NULL,
  userId    TEXT NOT NULL,
  setBy     TEXT,
  setAt     INTEGER NOT NULL,
  PRIMARY KEY (loadId, orgId)
);
CREATE INDEX IF NOT EXISTS idx_loaddisp_org ON load_dispatchers(orgId, userId);
CREATE TABLE IF NOT EXISTS org_notify (
  orgId     TEXT NOT NULL,
  userId    TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  PRIMARY KEY (orgId, userId)
);
CREATE INDEX IF NOT EXISTS idx_orgnotify_org ON org_notify(orgId);
-- A driver's "Report an issue / breakdown" from the driver app (breakdown, accident, delay, load problem, other).
-- Open until someone in the office marks it resolved; shown as a red banner on the load.
CREATE TABLE IF NOT EXISTS load_issues (
  id          TEXT PRIMARY KEY,
  loadId      TEXT NOT NULL,
  orgId       TEXT,
  driverId    TEXT,
  driverName  TEXT,
  kind        TEXT NOT NULL,
  note        TEXT,
  gpsLat      REAL,
  gpsLng      REAL,
  createdAt   INTEGER NOT NULL,
  resolvedAt  INTEGER,
  resolvedBy  TEXT
);
CREATE INDEX IF NOT EXISTS idx_loadissues_load ON load_issues(loadId);
-- A shareable "here's your login" link for a portal user: the page it points to shows their email plus a
-- one-time temporary password (which we also set as their real password). Single active link per user.
CREATE TABLE IF NOT EXISTS login_links (
  token        TEXT PRIMARY KEY,
  userId       TEXT NOT NULL,
  tempPassword TEXT NOT NULL,     -- plaintext temp password shown on the link page; the user changes it after signing in
  expiresAt    INTEGER NOT NULL,
  viewedAt     INTEGER,
  createdAt    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_loginlinks_user ON login_links(userId);
CREATE TABLE IF NOT EXISTS access_requests (
  id TEXT PRIMARY KEY,
  code TEXT,
  kind TEXT,            -- 'company' | 'driver'
  orgType TEXT,         -- 'customer' | 'carrier' | 'broker' (company requests)
  contactName TEXT,
  email TEXT,
  phone TEXT,
  company TEXT,
  mcNumber TEXT,
  dotNumber TEXT,
  targetCompany TEXT,   -- driver requests: which company they want to join (free text)
  note TEXT,
  status TEXT DEFAULT 'pending',   -- pending | granted | denied
  thread TEXT DEFAULT '[]',
  createdOrgId TEXT,
  createdDriverId TEXT,
  createdAt INTEGER,
  decidedAt INTEGER
);
CREATE INDEX IF NOT EXISTS idx_reqs_status ON access_requests(status);
CREATE INDEX IF NOT EXISTS idx_reqs_code   ON access_requests(code);
-- Each carrier/broker/customer org keeps its OWN private list of customers (companies it hauls for).
-- Separate from customer tenant accounts; linkedOrgId optionally ties an entry to a real account later.
CREATE TABLE IF NOT EXISTS customers (
  id           TEXT PRIMARY KEY,
  ownerOrgId   TEXT NOT NULL,     -- the org whose private list this belongs to
  name         TEXT NOT NULL,
  mcNumber     TEXT,
  dotNumber    TEXT,
  contactName  TEXT,
  contactEmail TEXT,
  contactPhone TEXT,
  address      TEXT,
  contacts     TEXT,              -- JSON array of {name,email,receiveDocs} — signed-doc recipients
  note         TEXT,
  linkedOrgId  TEXT,              -- (future) a real customer tenant this entry is confirmed to be
  createdAt    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_customers_owner ON customers(ownerOrgId);
-- Which team logins (sales reps) are assigned to a customer. A customer can have several reps; a rep can
-- cover several customers. Reps see their customers' loads by default and are notified when their stops
-- complete. (Many-to-many between customers.id and users.id.)
CREATE TABLE IF NOT EXISTS customer_reps (
  customerId TEXT NOT NULL,
  userId     TEXT NOT NULL,
  createdAt  INTEGER,
  PRIMARY KEY (customerId, userId)
);
CREATE INDEX IF NOT EXISTS idx_customer_reps_user ON customer_reps(userId);
CREATE INDEX IF NOT EXISTS idx_customer_reps_cust ON customer_reps(customerId);
-- Reusable signature layouts: a saved set of signature fields for a given customer + document type, so
-- dispatch can apply the same layout to every matching document instead of placing fields by hand each time.
-- One layout per (owner org, customer, document type); re-saving replaces it.
CREATE TABLE IF NOT EXISTS sig_templates (
  id         TEXT PRIMARY KEY,
  ownerOrgId TEXT NOT NULL,
  customerId TEXT NOT NULL,
  docType    TEXT NOT NULL,
  fields     TEXT NOT NULL,   -- JSON array of field defs, same shape as pods.fields
  updatedAt  INTEGER,
  updatedBy  TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sigtpl_key ON sig_templates(ownerOrgId, customerId, docType);
-- Recipients who have opted out of receiving emailed documents. Legal (CAN-SPAM) compliance: once an
-- address is here we never email it a document again. Email is stored lower-cased as the primary key.
CREATE TABLE IF NOT EXISTS email_optouts (
  email     TEXT PRIMARY KEY,
  createdAt INTEGER,
  source    TEXT,        -- 'unsubscribe-link' | 'admin' | 'reply' etc.
  note      TEXT
);
-- Separate opt-out list for STAGE/STATUS notification emails (driver uploaded, ready to sign, load complete).
-- Kept distinct from email_optouts so someone can stop status updates WITHOUT losing their signed-document copies.
CREATE TABLE IF NOT EXISTS status_optouts (
  email     TEXT PRIMARY KEY,
  createdAt INTEGER,
  source    TEXT,
  note      TEXT
);
-- Per-user archived loads: each portal user can hide loads from their OWN Loads list to clean up their
-- view, without affecting what anyone else sees. Keyed by (userId, loadId); deleting the row un-archives.
-- This is only a personal view filter — the load and its documents are never touched or deleted.
CREATE TABLE IF NOT EXISTS load_archives (
  userId    TEXT NOT NULL,
  loadId    TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  PRIMARY KEY (userId, loadId)
);
CREATE INDEX IF NOT EXISTS idx_loadarch_user ON load_archives(userId);
-- Recoverable delete ("recovery bin"): when a document or a whole load is deleted, its full row is
-- snapshotted here as JSON and the PDF file is KEPT on disk, so an admin can restore it exactly. Rows past
-- purgeAfter are permanently purged (row removed + file unlinked). Retention window is set by the app.
CREATE TABLE IF NOT EXISTS deleted_docs (
  id          TEXT PRIMARY KEY,      -- the original pods.id
  loadId      TEXT,
  orgId       TEXT,
  poNumber    TEXT,
  loadNumber  TEXT,
  docType     TEXT,
  filename    TEXT,
  filepath    TEXT,                  -- the kept PDF on disk (not unlinked until permanent purge)
  stopNumber  INTEGER,
  status      TEXT,                  -- the status the doc had when it was deleted
  snapshot    TEXT NOT NULL,         -- JSON of the full pods row, for an exact restore
  deletedKind TEXT NOT NULL,         -- 'doc' (deleted on its own) | 'load' (removed as part of a load delete)
  deletedAt   INTEGER NOT NULL,
  deletedBy   TEXT,
  purgeAfter  INTEGER NOT NULL       -- deletedAt + retention window; auto-purged after this moment
);
CREATE INDEX IF NOT EXISTS idx_deldocs_org  ON deleted_docs(orgId);
CREATE INDEX IF NOT EXISTS idx_deldocs_load ON deleted_docs(loadId);
CREATE TABLE IF NOT EXISTS deleted_loads (
  id         TEXT PRIMARY KEY,       -- the original loads.id
  orgId      TEXT,
  poNumber   TEXT,
  loadNumber TEXT,
  snapshot   TEXT NOT NULL,          -- JSON of the full loads row
  docCount   INTEGER NOT NULL DEFAULT 0,
  deletedAt  INTEGER NOT NULL,
  deletedBy  TEXT,
  purgeAfter INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delloads_org ON deleted_loads(orgId);
CREATE INDEX IF NOT EXISTS idx_pods_receiver ON pods(receiverId);
CREATE INDEX IF NOT EXISTS idx_orgs_parent   ON orgs(parentId);
`);
addColumn('receiver_contacts', 'ownerOrgId', 'TEXT');
addColumn('login_links', 'pendingReset', 'INTEGER');
// A carrier/broker an admin added without active FMCSA authority carries a warning until a later check finds it active.
addColumn('orgs', 'authWarning', 'TEXT');        // e.g. "No carrier authority on file with FMCSA" — NULL when verified active
addColumn('orgs', 'authCheckedAt', 'INTEGER');   // last FMCSA authority check
// "Ask HaulProof to approve": a company asking to save a carrier/broker without active FMCSA authority (kind='authority').
addColumn('access_requests', 'requestOrgId', 'TEXT');   // the company asking
addColumn('access_requests', 'requestList', 'TEXT');    // where it goes: 'roster' (customer carriers/brokers) or 'approved' (broker's carriers)
addColumn('access_requests', 'address', 'TEXT');
// The FMCSA snapshot last seen for a saved carrier/broker (USDOT status, authority, insurance on file, safety, fleet).
addColumn('orgs', 'fmcsaSnapshot', 'TEXT');      // JSON
addColumn('orgs', 'fmcsaSnapshotAt', 'INTEGER');
// A company's "always this driver" rule for a one-driver carrier (Rockin JH → Stanley): whenever that company puts the
// carrier on a load that has no driver yet, this driver goes on it. Per company, since it's that company's call.
db.exec(`CREATE TABLE IF NOT EXISTS carrier_regular_drivers (
  ownerOrgId TEXT NOT NULL,
  carrierId  TEXT NOT NULL,
  driverId   TEXT NOT NULL,
  setBy      TEXT,
  updatedAt  INTEGER NOT NULL,
  PRIMARY KEY (ownerOrgId, carrierId)
)`);
// Weekly FMCSA monitoring: a saved carrier/broker that changed on FMCSA (went bad, or cleared), per company that uses it.
db.exec(`CREATE TABLE IF NOT EXISTS carrier_alerts (
  id          TEXT PRIMARY KEY,
  ownerOrgId  TEXT NOT NULL,      -- the customer/broker that has it on its list or on an open load
  carrierId   TEXT NOT NULL,      -- orgs.id of the carrier/broker
  carrierName TEXT,
  kind        TEXT,               -- 'carrier' | 'broker'
  type        TEXT NOT NULL,      -- 'flagged' | 'cleared'
  problems    TEXT,               -- what FMCSA's snapshot shows, in words
  loads       TEXT,               -- JSON [{ id, po, onRoad }] — this company's open loads with it
  createdAt   INTEGER NOT NULL,
  ackAt       INTEGER,
  ackBy       TEXT,
  emailedAt   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_calerts_owner ON carrier_alerts(ownerOrgId, ackAt);`);
// "Send to driver again": a signed stop can be redone. The clean unsigned original is kept with the signed copy so a
// redo starts from it; while both signed copies exist dispatch picks one (pickPending) and the other becomes 'not_used'.
addColumn('pods', 'originalFile', 'TEXT');        // the unsigned original this signed copy was made from (kept for a redo)
addColumn('pods', 'originalFields', 'TEXT');      // that original's signature boxes (JSON)
addColumn('pods', 'redoOf', 'TEXT');              // on a redo: the signed copy it redoes
addColumn('pods', 'pickPending', 'INTEGER');      // 1 while two signed copies of a stop wait for dispatch to pick one
addColumn('pods', 'notUsedAt', 'INTEGER');        // when this signed copy was archived as not used (a mistake)
addColumn('pods', 'notUsedBy', 'TEXT');           // who archived it
addColumn('pods', 'photoOrigFile', 'TEXT');       // a phone photo cleaned up on the way in (scanclean.js): the file as it came
addColumn('pods', 'photoCleaned', 'INTEGER');     // how many photo pages were cleaned up
// The driver's whole camera picture of each page (shrunk), before the app trimmed it to the page: dispatch can look
// at it when the trim cut something off (125688, 12/15: the receiver's signature). Kept 60 days, then deleted.
addColumn('pods', 'photoFullFile', 'TEXT');
addColumn('pods', 'photoFullAt', 'INTEGER');
addColumn('pods', 'photoUsingOrig', 'INTEGER NOT NULL DEFAULT 0');   // 1 = staff switched back to the photo as it came
// One-time data changes: each key runs once per database, then is recorded so it never runs again.
db.exec(`CREATE TABLE IF NOT EXISTS app_once (key TEXT PRIMARY KEY, doneAt INTEGER)`);
function runOnce(key, fn) {
  if (db.prepare(`SELECT 1 FROM app_once WHERE key = ?`).get(key)) return;
  try { fn(); db.prepare(`INSERT INTO app_once (key, doneAt) VALUES (?, ?)`).run(key, Date.now()); }
  catch (e) { console.error('runOnce ' + key + ' failed', e.message); }
}
// 2026-11-18: for now every carrier lets the brokers it hauls for add/edit its drivers and team logins
// (allowBrokerDrivers ON). A carrier can still turn it off in Settings afterwards.
runOnce('2026-11-18-carriers-allow-broker-help', () => {
  const rows = db.prepare(`SELECT id, uiFlags FROM orgs WHERE kind = 'carrier' OR roles LIKE '%"carrier"%'`).all();
  const set = db.prepare(`UPDATE orgs SET uiFlags = ? WHERE id = ?`);
  for (const o of rows) {
    let f = {}; try { f = o.uiFlags ? (JSON.parse(o.uiFlags) || {}) : {}; } catch (e) { f = {}; }
    if (f.allowBrokerDrivers === false) { f.allowBrokerDrivers = true; set.run(JSON.stringify(f), o.id); }
  }
});
addColumn('pods', 'notUsedPrevStatus', 'TEXT');   // its status before ('signed' / 'emailed'), to restore it   // forgot-password link: the temp password only takes effect when the link is opened   // the customer whose contact this is; NULL = the receiver's own people (master admin)

module.exports = { db, DATA_DIR };
