// Public, search-engine-facing pages: one page per audience (carriers, brokers, shippers, 3PLs), short guides, and each
// Help topic as its own page. Everything here is plain HTML in one shared template so the look matches the ePOD page.
// server.js mounts the router and adds PATHS to robots.txt, the sitemap and the indexable list.
// Only describe what HaulProof actually does today: these pages are read by customers and quoted by search engines.
const express = require('express');
const fs = require('fs');
const path = require('path');

const SITE = 'https://haulproofepod.com';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------- audience pages ----------
const AUDIENCES = [
  {
    path: '/for-carriers', short: 'Carriers',
    title: 'ePOD App for Carriers: Signed BOLs & PODs From Your Drivers | HaulProof ePOD',
    description: 'Electronic proof of delivery for trucking carriers. Dispatch loads to drivers\' phones, get BOLs signed at every stop, and send the signed POD to your customer the moment the truck is unloaded.',
    eyebrow: 'Electronic proof of delivery for carriers',
    h1: 'Proof of delivery app for carriers: signed BOLs from every driver, every stop',
    lead: 'Stop waiting for drivers to scan paperwork at the end of the week. With HaulProof ePOD, the receiver signs the BOL on your driver\'s phone and the signed POD goes to your customer, your sales rep and anyone else you choose before the truck leaves the dock.',
    sections: [
      ['Dispatch straight to the driver\'s phone', '<p>Assign a load and it shows up on the driver\'s phone under the PO #, with every stop ready to sign. Drivers open a personal link. There\'s no app to download and no driver login to forget, and it keeps working without signal and uploads when the phone reconnects.</p>'],
      ['Every stop signed, time-stamped and located', '<p>The driver checks in at pickup and at each stop, and the receiver signs on the real document, right where the signature boxes are. Each signature carries the time, and the location is read at check-in and signing, so you can prove the load reached the right place. You can also have drivers add pickup or delivery photos.</p>'],
      ['Your own steps for your own customers', '<p>Decide what drivers must do on each load, like tapping "On my way", checking in, adding photos or entering a seal number, for the whole company or just for one customer.</p>'],
      ['Know which pickups need a phone call', '<p>The Dashboard lists loads whose pickup time is close or past where the driver hasn\'t tapped "On my way" yet, and loads with no driver. HaulProof can also email them to the people you choose as each one comes due, so someone calls the driver in time.</p>'],
      ['Signed PODs to your customers automatically', '<p>The moment a stop is signed, the signed BOL is emailed to the customer\'s document recipients, the sales rep for that stop and anyone subscribed to the load. If an email bounces, HaulProof retries it and flags it on the Dashboard with a one-click Resend.</p>'],
      ['Quick to set up', '<p>Import your drivers, team and customers from a spreadsheet, text each driver their link, and you\'re running. AI places the signature boxes on new documents, and a saved layout sets up every later load from the same customer instantly.</p>'],
    ],
  },
  {
    path: '/for-brokers', short: 'Freight brokers',
    title: 'ePOD for Freight Brokers: Get Signed PODs From Every Carrier | HaulProof ePOD',
    description: 'Electronic proof of delivery for freight brokers. Put your carrier on the load, get the driver\'s name and cell from the carrier, and receive the signed BOL and POD the moment each stop is delivered.',
    eyebrow: 'Electronic proof of delivery for freight brokers',
    h1: 'ePOD for freight brokers: signed PODs from your carriers\' drivers, without the chase',
    lead: 'As a broker, you\'re usually the last to get the signed BOL, after the driver, the carrier\'s office and a scan or two. HaulProof ePOD puts the signing on the carrier\'s driver\'s phone and sends the signed POD to you and your customer the moment the stop is complete.',
    sections: [
      ['Put your carrier on the load', '<p>Assign one of your approved carriers by name, MC # or DOT #. You can check a list of carriers by MC or DOT number before adding them. Once a carrier is on the load, you can pick from that carrier\'s drivers or add a new one.</p>'],
      ['"Who\'s driving it?" answered by the carrier', '<p>When a load has a carrier but no driver, HaulProof emails the carrier a short form asking for the driver\'s name and cell. When they answer, the driver is put on the load and texted their signing link. If the carrier has no HaulProof login yet, they get one from that same email.</p>'],
      ['Signed POD to you and your customer at once', '<p>The receiver signs on the driver\'s phone, and the signed BOL is emailed to your customer\'s recipients, the sales rep on the stop and anyone subscribed to the load, with the time and location of the signature on record.</p>'],
      ['Every party sees only its own loads', '<p>Brokers, carriers, shippers and receivers each get their own view. You see the customer behind every load, and your carriers see only the loads you\'ve put them on.</p>'],
      ['Know which pickups are at risk', '<p>The Dashboard flags loads whose pickup is close or past where the driver hasn\'t started, and loads that still have no driver, so you call before the customer calls you.</p>'],
      ['A record that settles disputes', '<p>Every load keeps a timeline (created, prepared, assigned, signed, emailed) with the signing location on a map. When a customer questions a delivery, the answer takes seconds.</p>'],
    ],
  },
  {
    path: '/for-shippers', short: 'Shippers',
    title: 'Proof of Delivery for Shippers: Signed BOL in Your Inbox on Delivery | HaulProof ePOD',
    description: 'Shippers get the signed bill of lading and proof of delivery by email the moment the receiver signs, with the time and location of the signature. No login needed.',
    eyebrow: 'Proof of delivery for shippers and manufacturers',
    h1: 'Know it\'s delivered the moment it\'s signed',
    lead: 'With HaulProof ePOD, the signed BOL for your shipment arrives in your inbox the moment the receiver signs on the driver\'s phone, not days later after a scan. You don\'t need to log in or install anything.',
    sections: [
      ['Set up ePOD for your own freight', '<p>Shippers and manufacturers can run HaulProof on their own loads. You choose which steps drivers must complete: "On my way," check-in and check-out times, pickup and delivery photos, and your own steps like a seal #, trailer temperature or straps checked. Make each one required, optional or off, for all your loads or for one customer.</p>'],
      ['Every carrier follows exactly what you need', '<p>Whichever carrier hauls the load, their driver gets your steps on their phone and can\'t complete a stop until the required ones are done. There\'s nothing for them to install, and carriers hauling your loads use HaulProof free.</p>'],
      ['See progress as it happens', '<p>Watch each load move from on the way to checked in to signed. Every step is time-stamped on the load\'s timeline, so you know where things stand without a phone call.</p>'],
      ['The signed POD comes to you', '<p>Your carrier or broker sets who at your company gets signed documents. When each stop is signed, the completed BOL is emailed to those people automatically, together with the time it was signed.</p>'],
      ['A heads-up at pickup', '<p>Contacts who ask for it can also get an email when the load is picked up, once per load.</p>'],
      ['Proof that holds up', '<p>Each signature is time-stamped and the driver\'s location is read at check-in and signing. Every load keeps a timeline of what happened and when, so questions about a delivery get a quick, clear answer.</p>'],
      ['Multi-stop shipments, kept together', '<p>One PO with several drops stays one load. Each stop has its own document and receiver signature, so you can see exactly which stops are complete.</p>'],
    ],
  },
  {
    path: '/for-3pls', short: '3PLs & receivers',
    title: 'ePOD for 3PLs and Receivers: Delivery Locations, BOL Contacts, Signed PODs | HaulProof ePOD',
    description: 'Electronic proof of delivery for 3PLs, warehouses and receivers: a shared receiver directory, BOL contacts for each delivery location, and signed PODs emailed as soon as each stop is complete.',
    eyebrow: 'Electronic proof of delivery for 3PLs & receivers',
    h1: 'ePOD for 3PLs and receivers: every delivery location, every signed BOL',
    lead: 'When you manage many delivery locations, the hard part is getting the right signed paperwork to the right people. HaulProof ePOD keeps your receivers in one directory and sends the signed BOL to each location\'s contacts as soon as the stop is signed.',
    sections: [
      ['A receiver directory you can share', '<p>Keep your delivery locations in one place, import them in bulk, and share a global list that every customer can pull from, so addresses and contacts are entered once.</p>'],
      ['BOL contacts for each location', '<p>Each receiver can have its own BOL contacts, who get the signed document for deliveries to that location, alongside the customer\'s own recipients.</p>'],
      ['Multi-stop loads without the mess', '<p>One PO, many stops, each with its own document, receiver and signature, grouped under a single load so nothing gets lost.</p>'],
      ['Sign on the driver\'s phone', '<p>Your receiving staff sign right on the driver\'s phone. There\'s nothing to install and no account to create, and the signed copy is on its way by email before the truck pulls out.</p>'],
    ],
  },
];

// ---------- the Paper BOL option (for customers not ready for ePOD) ----------
const PAPER = {
  path: '/paper-bol', short: 'Paper BOL, same day',
  title: 'Signed Paper BOL Photo App: Get PODs the Same Day | HaulProof ePOD',
  description: 'Not ready for electronic proof of delivery? The receiver signs the paper BOL as usual, the driver photographs it in HaulProof, and the signed POD is emailed the moment the stop is done, so you bill and get paid sooner.',
  eyebrow: 'Paper BOL is included on every HaulProof plan',
  h1: 'Get the signed paper BOL back the same day, without switching to ePOD',
  lead: 'Some shippers and receivers still want their paper bill of lading signed by hand. That\'s fine. With HaulProof\'s Paper BOL option, the receiver signs the paper like always, the driver takes a photo of it before leaving the dock, and the signed POD is in your inbox right away, not at the end of the week.',
  sections: [
    ['Nothing changes at the dock', '<p>The receiver signs the same paper BOL they always have. There\'s no new process for them and nothing to approve. The only difference is what happens next.</p>'],
    ['The driver sends a photo before pulling out', '<p>At each delivery stop, the driver takes a photo of the signed BOL in HaulProof. AI finds the page in the photo, crops and straightens it, and cleans it up so it reads like a scan. That becomes the signed POD for the stop. On a multi-stop load, every stop gets its own photo, and the load stays on the driver\'s list until each one is in.</p>'],
    ['The POD is emailed right away', '<p>As soon as the photo is in, it\'s emailed to the same people as an ePOD: the customer\'s document recipients, the sales rep for that stop and anyone subscribed to the load. Billing has the POD the day the freight is delivered.</p>'],
    ['Send it to as many people as you want', '<p>Add as many email addresses as you need: your billing team, the customer, the broker, your factoring company. Set them for every load, for one customer, or for a single load. There\'s no charge per recipient.</p>'],
    ['Never lose a signed paper BOL again', '<p>The signed BOL is photographed at the dock and saved with its load before the truck pulls out. If the paper copy gets lost, torn or left in the truck, you still have it.</p>'],
    ['Every BOL in one place', '<p>If your paperwork is scattered across trucks, inboxes and camera rolls, HaulProof keeps every signed BOL filed under its load, with its photos, check-in times and history. Find any one by load # or PO and download it whenever someone asks. We\'ll help you get set up.</p>'],
    ['The same tracking as ePOD', '<p>Paper BOL loads still have the driver tap "On my way" and check in at pickup and at each stop, so you know where every load stands. Every load keeps its timeline, and the Dashboard shows which stops are still waiting on a photo.</p>'],
    ['Pick the steps your drivers follow', '<p>Every step works on Paper BOL and ePOD. Make each one required, optional or off for your whole company, then change it for any customer:</p><ul class="checks"><li>Photo of the signed BOL at each stop (always on for Paper BOL)</li><li>"On my way" when leaving for the pickup</li><li>Check in / check out times at pickup and each stop</li><li>Pickup photos: the loaded freight or the pickup BOL</li><li>Delivery photos sent with the signed paperwork</li><li>Your own steps: seal #, trailer temperature, straps checked</li></ul><p>Required steps hold back Pickup complete or the stop until they\'re done.</p>'],
    ['Choose per customer, and switch any time', '<p>Set Paper BOL or ePOD for your whole company, then change it for any customer. When a customer is ready to sign on the phone, switch them to ePOD. Nothing else about their loads changes. If you want ePOD on every load, you can turn the Paper BOL option off.</p>'],
    ['Why it gets you paid sooner', '<p>Shippers and brokers usually want the signed POD before they pay, and factoring companies usually need it to fund an invoice. Every day a signed BOL sits in the truck is a day added to when you get paid. <a href="/guides/faster-pods-faster-payment">Read how faster PODs get invoices paid sooner</a>.</p>'],
  ],
};

// ---------- freight photos (pickup and delivery photos from the driver's phone) ----------
const PHOTOS = {
  path: '/freight-photos', short: 'Pickup & delivery photos',
  title: 'Freight Photos App: Pictures of the Load at Pickup and Delivery | HaulProof ePOD',
  description: 'Have drivers take pictures of the load at pickup and at each delivery from their phone. The photos are saved with the load and sent with the signed BOL, so you can show what the freight looked like.',
  eyebrow: 'Pickup and delivery photos on every HaulProof plan',
  h1: 'Get pictures of the load at pickup and delivery, from every driver',
  lead: 'When a customer says "must take pictures of the load," or asks for photos from several angles to show nothing was damaged, you shouldn\'t have to text the driver and wait. With HaulProof, the driver takes the photos in the same link they use for the load, and they\'re filed with the load and sent with the signed paperwork.',
  sections: [
    ['Photos at pickup', '<p>When the driver taps Pickup complete, they can add up to 6 photos of the loaded freight or the pickup BOL. The pickup time and the phone\'s location are recorded with it, so you know when and where the freight was loaded.</p>'],
    ['Photos at every delivery', '<p>At each delivery stop, the driver can add up to 6 photos of the delivered freight. On a multi-stop load, each stop keeps its own photos.</p>'],
    ['Sent with the signed BOL', '<p>The pickup photos and that stop\'s delivery photos are added as pages after the signed BOL, each one labeled. So when the signed POD is emailed to your customer, the broker or your billing team, the photos go with it. Nobody has to ask for them separately.</p>'],
    ['Required, optional or off', '<p>Make pickup photos and delivery photos required, optional or off for your whole company, then change it for any customer. When photos are required, the driver can\'t finish pickup or the stop until they\'re taken, so the customers who need pictures always get them.</p>'],
    ['Nothing for the driver to install', '<p>Drivers open their HaulProof link on any phone. There\'s no app to download and no login to remember, and it keeps working without signal and uploads when the phone reconnects.</p>'],
    ['Proof when there\'s a question', '<p>If a customer reports damage or a shortage, the photos are already filed with the load, next to the signed BOL, the check-in times and the load\'s timeline. Find any load by load # or PO and download what you need. <a href="/guides/clean-pod">What exceptions on a signed BOL mean</a>.</p>'],
    ['Works with Paper BOL and ePOD', '<p>Photos work the same whether the receiver signs on the driver\'s phone or signs paper that the driver photographs. <a href="/paper-bol">How the Paper BOL option works</a>.</p>'],
  ],
};

// ---------- no app for drivers (the driver link) ----------
const NOAPP = {
  path: '/no-app-for-drivers', short: 'No app for drivers',
  title: 'ePOD With No Driver App to Download: Drivers Sign BOLs From a Text Link | HaulProof ePOD',
  description: 'Drivers don\'t download an app or remember a password. They get a text with their HaulProof link, open it on any phone, and their loads are ready to check in, sign and photograph.',
  eyebrow: 'Nothing for drivers to install',
  h1: 'Proof of delivery with no app for drivers to download',
  lead: 'The hardest part of any driver app is getting drivers to install it, sign in and keep using it, especially owner-operators and your carriers\' drivers. With HaulProof, drivers get a text with a link. They tap it, and their loads are there.',
  sections: [
    ['A link by text, not an app store', '<p>When you add a driver, HaulProof texts them their own link. It opens in the phone\'s browser on iPhone or Android. There\'s no download, no account to create and no password to forget.</p>'],
    ['Their loads, ready to go', '<p>The link opens straight to the driver\'s loads, listed by PO #, with each stop ready. They tap "On my way," check in, get the BOL signed or photograph the signed paper, and they\'re done.</p>'],
    ['Works where the signal doesn\'t', '<p>Docks and rural receivers often have weak coverage. The driver can keep working without signal, and everything uploads when the phone reconnects.</p>'],
    ['On the home screen if they want it', '<p>After a day of use, drivers are offered a shortcut on their home screen so HaulProof opens like an app, without an app store.</p>'],
    ['Easy for your carriers\' drivers too', '<p>Brokers can put a carrier on a load and HaulProof asks the carrier for the driver\'s name and cell, then texts that driver the link. A driver who has never heard of HaulProof can sign their first BOL a few minutes later. <a href="/for-brokers">ePOD for freight brokers</a>.</p>'],
    ['Lost the link? Send it again', '<p>Dispatch can text a driver their link again at any time.</p>'],
  ],
};

// ---------- electronic BOL / e-signature on your own BOL ----------
const EBOL = {
  path: '/e-sign-bol', short: 'Electronic BOL (eBOL)',
  title: 'Electronic BOL App: E-Sign Your Own Bill of Lading on the Driver\'s Phone | HaulProof ePOD',
  description: 'Get your own BOL e-signed at pickup and delivery on the driver\'s phone. The receiver signs right where the signature boxes are, with the time and location recorded, and the signed eBOL is emailed right away.',
  eyebrow: 'Electronic bill of lading with e-signatures',
  h1: 'Electronic BOL: get your own bill of lading e-signed on the driver\'s phone',
  lead: 'An electronic BOL shouldn\'t mean switching to someone else\'s form. With HaulProof, the receiver e-signs your BOL, or your customer\'s, exactly where the signature boxes are, and the signed copy is emailed the moment the stop is done.',
  sections: [
    ['Works with your own BOL', '<p>Attach the BOL you already use: your form, your customer\'s form, a multi-page packet. HaulProof doesn\'t replace your paperwork with a generic template.</p>'],
    ['Signature boxes placed for you', '<p>AI finds where the signatures, dates and names belong on a new document. A saved layout then sets up every later load from the same customer instantly. You can remove pages nobody signs, like terms and mill certs, before it goes to the driver.</p>'],
    ['E-signed on the driver\'s phone', '<p>The receiver signs on the driver\'s phone at the dock. Each signature is time-stamped, and the phone\'s location is read at check-in and signing, so you can show when and where the BOL was signed.</p>'],
    ['Emailed the moment it\'s signed', '<p>The signed eBOL goes straight to the customer\'s document recipients, the sales rep on the stop and anyone subscribed to the load. If an email bounces, HaulProof retries it and flags it with a one-click Resend.</p>'],
    ['Multi-stop loads, one PO', '<p>Each stop keeps its own document and signature under one load, so you always know which drops are signed.</p>'],
    ['Are e-signatures on a BOL valid?', '<p>In the United States, the federal ESIGN Act and state UETA laws generally give electronic signatures the same legal effect as handwritten ones. Some shippers have their own document rules, so check theirs before you switch a lane. <a href="/guides/paper-bol-vs-electronic-bol">Paper BOL vs. electronic BOL</a>.</p>'],
    ['Customers not ready yet?', '<p>Run those customers on Paper BOL: the receiver signs paper and the driver photographs it. Switch them to eBOL whenever they\'re ready. <a href="/paper-bol">How the Paper BOL option works</a>.</p>'],
  ],
};

// ---------- guides ----------
const GUIDES = [
  {
    path: '/guides/stop-chasing-drivers-for-signed-bols', short: 'Stop chasing drivers for signed BOLs',
    title: 'How to Get Signed BOLs Back Faster and Stop Chasing Drivers for Paperwork | HaulProof ePOD',
    description: 'Why signed BOLs come back late, what it costs in billing and phone calls, and how to get the signed paperwork from drivers the same day the freight is delivered.',
    h1: 'How to get signed BOLs back faster, and stop chasing drivers for paperwork',
    lead: 'If your day includes texting drivers "did you get it signed?" and "can you send the BOL?", the problem usually isn\'t the driver. It\'s that the paperwork has no fast way back to the office.',
    body: `
<h2>Why signed BOLs come back late</h2>
<ul>
<li><b>The paper stays in the truck.</b> The receiver signs, the driver folds it up and drives to the next load. It comes back when the driver gets home, or turns in a stack at the end of the week.</li>
<li><b>Photos get sent to the wrong place.</b> A text to one dispatcher, an email to another, a picture still sitting in the driver's camera roll.</li>
<li><b>One stop goes missing.</b> On a multi-stop load, two pages come back and the third doesn't, and nobody notices until billing does.</li>
<li><b>The copy can't be read.</b> A dark, crooked photo means asking the driver to go find the paper again.</li>
</ul>
<h2>What it costs you</h2>
<p>Most customers and factoring companies want the signed POD before they pay, so every day the BOL sits in the truck adds a day to when you get paid. On top of that are the phone calls and texts to drivers, and the time spent matching loose photos to loads. <a href="/guides/faster-pods-faster-payment">How faster PODs get invoices paid sooner</a>.</p>
<h2>How to get the signed BOL the same day</h2>
<ol>
<li><b>Get it before the truck leaves the dock.</b> Either the receiver signs on the driver's phone, or the driver photographs the signed paper BOL before pulling out.</li>
<li><b>Send it automatically.</b> The signed copy should go to the customer, the broker and your billing team without anyone forwarding it.</li>
<li><b>Keep it with its load.</b> Each signed page filed under its load and stop, so you never match photos by hand.</li>
<li><b>See what's still missing.</b> A list of stops still waiting on paperwork, so you call one driver about one stop instead of checking every load.</li>
</ol>
<h2>How HaulProof does it</h2>
<p>Drivers open a link on their phone; there's no app to install. With ePOD, the receiver signs the BOL right on the driver's phone. With Paper BOL, the receiver signs paper as usual and the driver takes a photo of it, which AI crops, straightens and cleans up so it reads like a scan. Either way, the signed BOL is emailed to the customer's recipients, the sales rep on the stop and anyone subscribed to the load as soon as the stop is done, and the Dashboard shows which stops are still waiting. If an email bounces, HaulProof retries it and flags it for a one-click resend.</p>
<p>Want pictures of the freight too? Drivers can add pickup and delivery photos, and they're sent with the signed BOL. <a href="/freight-photos">How pickup and delivery photos work</a>.</p>
<p><a href="/paper-bol">See how the Paper BOL option works</a>, or <a href="/request">request a demo</a> to see it on your own loads.</p>`,
  },
  {
    path: '/guides/paper-bol-vs-electronic-bol', short: 'Paper BOL vs. electronic BOL',
    title: 'Paper BOL vs. Electronic BOL (eBOL): What Changes for Carriers and Brokers | HaulProof ePOD',
    description: 'How an electronic bill of lading differs from a paper BOL, what stays the same, and what changes for drivers, dispatch, brokers and billing when signatures move to the phone.',
    h1: 'Paper BOL vs. electronic BOL: what actually changes',
    lead: 'Moving from a paper bill of lading to an electronic one doesn\'t change what the BOL is. It changes how fast the signed copy gets back to the people who need it, and how much can go wrong on the way.',
    body: `
<h2>What stays the same</h2>
<p>A bill of lading still lists the shipper, the consignee, what was shipped and how much. The driver still signs at pickup, and the receiver still signs at delivery. If the shipper or receiver needs a particular form, it's still their form: an electronic BOL is the same document, signed on a screen instead of on paper.</p>
<h2>What changes</h2>
<h3>The signed copy travels instantly</h3>
<p>With paper, the receiver's signature lives on a sheet in the cab until the driver scans it, faxes it or drops it at the office. With an electronic BOL, the signed document can be emailed to the customer, the broker and your billing team the moment the stop is complete.</p>
<h3>Nothing to lose or misread</h3>
<p>Paper BOLs get folded, rained on, left in the truck and photographed at an angle. An electronic BOL keeps a clean copy of the original document with the signature placed where it belongs.</p>
<h3>Proof of when and where</h3>
<p>A paper signature tells you who signed. An electronic signature can also carry the time it was signed and the location of the phone, which is exactly what you need when someone questions a delivery.</p>
<h3>Multi-stop loads stay organized</h3>
<p>On paper, a load with three drops means three sheets to keep track of. Electronically, each stop keeps its own document and signature under one load.</p>
<h2>Is an electronic BOL signature valid?</h2>
<p>In the United States, the federal ESIGN Act and state UETA laws generally give electronic signatures the same legal effect as handwritten ones. Some shippers and customers have their own document rules, so it's worth checking their requirements before you switch a lane.</p>
<h2>What to look for in an electronic BOL tool</h2>
<ul>
<li><b>Nothing for drivers to install.</b> A link that opens on any phone gets used. An app that needs an account and a password often doesn't.</li>
<li><b>It works without signal.</b> Docks and rural receivers often have poor coverage, so signatures should save on the phone and upload later.</li>
<li><b>Signatures on your real document.</b> The customer's own BOL, signed where the boxes are, not a generic form.</li>
<li><b>Automatic delivery of the signed copy</b> to everyone who needs it, with a warning when an email doesn't go through.</li>
</ul>
<h2>You don't have to switch everyone at once</h2>
<p>Customers can move to an electronic BOL one at a time. Until they do, the receiver signs paper as usual and the driver sends a photo of the signed BOL from the dock, so you still get it the same day. AI crops, straightens and cleans up the photo so it reads like a scan. <a href="/paper-bol">How the Paper BOL option works</a>.</p>
<p>HaulProof ePOD is built around exactly these points. <a href="/electronic-proof-of-delivery">See how electronic proof of delivery works in HaulProof</a>.</p>`,
  },
  {
    path: '/guides/clean-pod', short: 'What makes a clean POD',
    title: 'What Is a Clean POD? Proof of Delivery Exceptions Explained | HaulProof ePOD',
    description: 'What a clean proof of delivery is, what exceptions like shortages and damage mean on a signed BOL, and how to make sure your PODs are complete, legible and on time.',
    h1: 'What makes a clean POD, and why exceptions matter',
    lead: 'A proof of delivery is only useful if it\'s complete, readable and in the right hands. Here\'s what a "clean" POD means, what exceptions are, and how to keep your PODs from holding up billing.',
    body: `
<h2>What is a clean POD?</h2>
<p>A clean POD is a signed delivery receipt, usually the bill of lading, where the receiver accepted the freight without noting any problems. It says the right freight arrived, in the right quantity and in good condition.</p>
<h2>What are exceptions?</h2>
<p>When something is wrong at delivery, the receiver notes it on the BOL before signing. These notes are called exceptions, and they're often grouped as OS&amp;D (overage, shortage and damage):</p>
<ul>
<li><b>Shortage:</b> fewer pieces or pallets than the BOL lists.</li>
<li><b>Overage:</b> more than the BOL lists.</li>
<li><b>Damage:</b> freight that arrived damaged, such as crushed cartons or a broken pallet.</li>
</ul>
<p>An exception isn't a failure of the POD. It's the record that protects everyone if a claim follows, which is why it has to be written on the signed document itself, at delivery.</p>
<h2>What makes a POD hold up billing</h2>
<ul>
<li><b>It's missing.</b> The signed copy is still in the truck, or was never sent.</li>
<li><b>It can't be read.</b> A blurry photo or a crooked fax copy.</li>
<li><b>It's incomplete.</b> No receiver signature, no date, or one stop of a multi-stop load missing.</li>
<li><b>It went to the wrong person.</b> The customer's billing team never saw it.</li>
</ul>
<h2>How to get clean, complete PODs every time</h2>
<ol>
<li><b>Have the receiver sign on the real document</b>, right where the signature, date and time belong, so nothing is left blank.</li>
<li><b>Capture the time and place automatically</b> instead of relying on handwriting.</li>
<li><b>Keep each stop separate</b> on multi-stop loads, so one missing signature is obvious.</li>
<li><b>Send the signed copy immediately</b> to the customer, the broker and billing, and get warned when an email bounces.</li>
</ol>
<p>HaulProof ePOD does all four: the receiver signs on the driver's phone, every stop is time-stamped and location-checked, and the signed BOL is emailed the moment each stop is complete. <a href="/electronic-proof-of-delivery">Learn how HaulProof captures a signed POD</a>.</p>`,
  },
  {
    path: '/guides/faster-pods-faster-payment', short: 'Faster PODs, faster payment',
    title: 'Get Paid Faster in Trucking: How Faster PODs Get Freight Invoices Paid Sooner | HaulProof ePOD',
    description: 'Why the signed proof of delivery controls when carriers and brokers get paid, where days get lost between delivery and invoice, and how electronic POD closes the gap.',
    h1: 'How faster PODs get freight invoices paid sooner',
    lead: 'For most loads, the invoice can\'t go out, or won\'t get paid, until the signed proof of delivery is attached. Every day the POD sits in a truck is a day added to when you get paid.',
    body: `
<h2>Why the POD controls the payment clock</h2>
<p>Shippers and brokers commonly ask for the signed POD before they pay a freight bill, and factoring companies usually need it before they fund an invoice. The signed BOL is the evidence that the work was done, so billing can't really start until it arrives.</p>
<h2>Where the days go</h2>
<ul>
<li><b>Waiting on the driver</b> to scan or turn in paperwork at the end of a trip or week.</li>
<li><b>Chasing missing stops</b> on multi-stop loads where one signed page never made it back.</li>
<li><b>Re-requesting unreadable copies</b> when a photo is too blurry to accept.</li>
<li><b>Lost handoffs</b> when the signed copy went to the wrong inbox or an email bounced without anyone noticing.</li>
</ul>
<h2>What changes with electronic proof of delivery</h2>
<p>With an electronic POD, the receiver signs on the driver's phone and the signed document is emailed as soon as the stop is complete. Billing can have the POD the same day the freight is delivered, instead of whenever the paperwork makes it back.</p>
<h2>Not ready for electronic signatures? A photo works too</h2>
<p>If a customer still wants the paper BOL signed by hand, the driver can photograph the signed paper before leaving the dock and send it straight away. You keep the paper process and still get the POD the same day. <a href="/paper-bol">See how the Paper BOL option works</a>.</p>
<h2>A simple checklist for faster billing</h2>
<ol>
<li>Get the receiver's signature on the actual BOL at delivery, not on a separate form.</li>
<li>Send the signed copy to billing, the customer and the broker automatically.</li>
<li>Track which stops are still unsigned, so nothing waits on a missing page.</li>
<li>Watch for bounced emails and resend right away.</li>
</ol>
<p>HaulProof ePOD is built to take the wait out of every step on that list. <a href="/request">Request a demo</a> to see it on your own loads.</p>`,
  },
];

// ---------- Help topics as their own pages (content comes from help.html, so it never drifts) ----------
const HELP_TOPICS = [
  { id: 'setup', path: '/help/getting-started', short: 'New-company setup',
    title: 'Getting Started with HaulProof ePOD: Team, Drivers and Customers | Help',
    description: 'Set up HaulProof ePOD for a new carrier or company: sign in, add your team, drivers and customers, import from a spreadsheet, and choose your settings.',
    h1: 'Getting started: set up your company in HaulProof ePOD' },
  { id: 'dispatch', path: '/help/dispatchers', short: 'Dispatchers & admins',
    title: 'Dispatcher Guide: Create Loads, Prepare BOLs and Place Signatures | HaulProof ePOD Help',
    description: 'How dispatchers use HaulProof ePOD: the Dashboard, creating a load, removing pages and splitting a BOL into stops, placing signature boxes, and resending signed copies.',
    h1: 'Dispatcher guide: loads, BOLs and signatures' },
  { id: 'drivers', path: '/help/drivers-sign-bol-on-phone', short: 'Drivers: sign BOLs on your phone',
    title: 'Driver Guide: How to Sign a BOL and POD on Your Phone | HaulProof ePOD Help',
    description: 'How drivers use HaulProof ePOD: open your link with no app to install, check in at pickup and each stop, have the receiver sign the BOL on your phone, and upload paperwork.',
    h1: 'Driver guide: sign BOLs and PODs on your phone' },
  { id: 'customers', path: '/help/customers-signed-pod', short: 'Customers: how signed PODs reach you',
    title: 'How Customers and Receivers Get Signed BOLs and PODs | HaulProof ePOD Help',
    description: 'How signed BOLs and proof of delivery documents reach customers and receivers by email in HaulProof ePOD, who receives them, and what to do if one doesn\'t arrive.',
    h1: 'How customers and receivers get signed BOLs and PODs' },
  { id: 'ai', path: '/help/ai-assistant', short: 'AI assistant',
    title: 'Use Your AI Assistant With HaulProof ePOD (Claude, ChatGPT, MCP) | Help',
    description: 'Connect Claude, ChatGPT or another AI app that supports MCP connectors to HaulProof ePOD to create loads from BOLs, trim pages, place signatures and send loads to drivers.',
    h1: 'Use your AI assistant with HaulProof ePOD' },
  { id: 'trouble', path: '/help/troubleshooting', short: 'Troubleshooting',
    title: 'Troubleshooting HaulProof ePOD: Sign-in, Blurry Scans, Failed Emails | Help',
    description: 'Quick fixes for common HaulProof ePOD issues: signing in, driver links, blurry document photos, missing signature boxes and signed copies that failed to email.',
    h1: 'Troubleshooting HaulProof ePOD' },
];

// ---------- pricing ----------
// Keep in step with billing.js (DEFAULTS: $19.99 per 5 drivers who ran the company's own loads, 30-day trial,
// sponsored carrier loads free) and aiplace.js (AI included on paid plans under a fair-use cap).
const PRICING = {
  path: '/pricing', short: 'Pricing',
  title: 'HaulProof ePOD Pricing: $19.99/month per 5 Drivers, Unlimited AI | HaulProof ePOD',
  description: 'Simple ePOD pricing: $19.99 a month for up to 5 drivers, $39.99 for 10, $59.99 for 15. Unlimited loads, AI, dispatchers and admins. 30 days free. Loads from your broker or shipper are always free.',
  tiers: [[5, 19.99], [10, 39.99], [15, 59.99]],
};

const PATHS = [...AUDIENCES, PAPER, PHOTOS, NOAPP, EBOL, PRICING, ...GUIDES, ...HELP_TOPICS].map(p => p.path).concat('/guides');

// ---------- shared template ----------
const CSS = `:root{color-scheme:dark;--bg:#172b58;--surface:#213662;--ink:#e8effc;--muted:#b4c4de;--line:#3b5487;--primary:#4d8dff;--primary-ink:#04112e;--ok:#4cc282}
*{box-sizing:border-box}
body{margin:0;background:radial-gradient(1200px 600px at 75% -10%,#26498f 0,transparent 60%),var(--bg);background-attachment:fixed;color:var(--ink);font:17px/1.65 "Public Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
a{color:#8fb6ff}
h1,h2,h3{font-family:"Overpass","Public Sans",sans-serif;letter-spacing:-.015em;line-height:1.2}
.wrap{max-width:860px;margin:0 auto;padding:0 22px}
header{display:flex;justify-content:space-between;align-items:center;max-width:1100px;margin:0 auto;padding:18px 22px}
header .brand{font-family:"Overpass",sans-serif;font-weight:800;font-size:20px;color:var(--ink);text-decoration:none}
header nav a{margin-left:18px;color:var(--muted);text-decoration:none;font-weight:600;font-size:15px}
header .brand,header nav a{white-space:nowrap}
@media(max-width:560px){header nav a{margin-left:12px;font-size:14px}header nav .wide{display:none}}
.btn{display:inline-block;background:var(--primary);color:var(--primary-ink)!important;font-weight:700;text-decoration:none;padding:12px 20px;border-radius:10px}
.crumbs{font-size:14px;color:var(--muted);margin-top:18px}.crumbs a{color:var(--muted)}
.eyebrow{font-family:"Overpass",sans-serif;font-weight:700;font-size:13px;letter-spacing:.09em;text-transform:uppercase;color:var(--primary)}
.hero{padding:22px 0 14px}.hero h1{font-size:clamp(28px,4.6vw,42px);margin:8px 0 14px}
.lead{font-size:19px;color:var(--muted)}
section{padding:14px 0}h2{font-size:26px;margin:22px 0 10px}h3{font-size:19px;margin:18px 0 6px}
.grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));margin:10px 0}
.card{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:18px 20px}
.card h2{font-size:20px;margin:0 0 6px}.card p{margin:0;color:var(--muted)}
a.card{text-decoration:none;color:var(--ink);display:block}a.card:hover{border-color:var(--primary)}
.cta{text-align:center;margin:26px 0;padding:26px 22px}.cta p{margin:10px 0}
.tiers{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));margin:18px 0}
.tier{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:20px;text-align:center}
.tier.pop{border-color:var(--primary);box-shadow:0 0 0 1px var(--primary)}
.tier .n{font-family:"Overpass",sans-serif;font-weight:800;font-size:15px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}
.tier .p{font-family:"Overpass",sans-serif;font-weight:800;font-size:40px;margin:6px 0 0}.tier .p small{font-size:16px;color:var(--muted);font-weight:700}
.tier p{color:var(--muted);margin:6px 0 14px;font-size:15px}
ul.checks{list-style:none;padding:0;margin:8px 0;columns:2 260px}ul.checks li{padding:4px 0 4px 26px;position:relative;break-inside:avoid}
ul.checks li:before{content:"\\2713";position:absolute;left:0;color:var(--ok);font-weight:800}
.faq h3{margin-top:20px}.faq p{margin:4px 0;color:var(--muted)}
footer{color:var(--muted);font-size:14px;padding:30px 0 40px;border-top:1px solid var(--line);margin-top:30px}
footer .cols{display:grid;gap:18px;grid-template-columns:repeat(auto-fit,minmax(170px,1fr))}footer b{color:var(--ink)}footer a{display:block;color:var(--muted);text-decoration:none;margin:4px 0}`;

const FONTS = '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>'
  + '<link href="https://fonts.googleapis.com/css2?family=Overpass:wght@700;800&family=Public+Sans:wght@400;600;700&display=swap" rel="stylesheet">';

function head({ title, description, path: p, type, ld }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${SITE}${p}">
<link rel="icon" href="/icons/icon-192.png"><meta name="theme-color" content="#1a2f60">
<meta property="og:type" content="${type || 'website'}"><meta property="og:site_name" content="HaulProof ePOD">
<meta property="og:url" content="${SITE}${p}"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${SITE}/icons/marketing-card.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="HaulProof ePOD: signed BOLs and PODs the day of delivery"><meta name="twitter:card" content="summary_large_image">
${FONTS}
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`;
}

function crumbsLd(items) {
  return { '@type': 'BreadcrumbList', itemListElement: items.map(([name, p], i) => ({ '@type': 'ListItem', position: i + 1, name, item: SITE + p })) };
}

const HEADER = `<header><a class="brand" href="/">HaulProof ePOD</a><nav><a class="wide" href="/electronic-proof-of-delivery">What is ePOD?</a><a href="/pricing">Pricing</a><a class="wide" href="/guides">Guides</a><a href="/help">Help</a><a href="/app">Sign in</a></nav></header>`;

function footer() {
  const col = (t, list) => `<div><b>${t}</b>${list.map(x => `<a href="${x.path}">${esc(x.short)}</a>`).join('')}</div>`;
  return `<footer class="wrap"><div class="cols">
${col('HaulProof ePOD for', AUDIENCES)}
${col('Guides', GUIDES)}
<div><b>HaulProof ePOD</b><a href="/">Home</a><a href="/pricing">Pricing</a><a href="/electronic-proof-of-delivery">Electronic proof of delivery</a><a href="/paper-bol">Paper BOL, same day</a><a href="/freight-photos">Pickup &amp; delivery photos</a><a href="/e-sign-bol">Electronic BOL (eBOL)</a><a href="/no-app-for-drivers">No app for drivers</a><a href="/help">Help</a><a href="/request">Request a demo</a><a href="/privacy">Privacy</a><a href="https://www.linkedin.com/company/haulproof-epod" rel="noopener">LinkedIn</a></div>
</div><p style="margin-top:22px">© 2026 HaulProof ePOD · Electronic proof of delivery for trucking: signed BOLs &amp; PODs on any phone.</p><p style="font-size:13px">HaulProof ePOD is an independent product. It isn&rsquo;t affiliated with HaulProof AI or any other product named HaulProof.</p></footer>`;
}

const CTA = `<section class="card cta"><h2>See HaulProof ePOD on your own loads</h2><p class="lead">We'll walk you through the driver flow, multi-stop signatures and automatic POD emails.</p><p><a class="btn" href="/request">Request a demo</a></p></section>`;

function audiencePage(a) {
  const ld = { '@context': 'https://schema.org', '@graph': [
    { '@type': 'WebPage', '@id': SITE + a.path, url: SITE + a.path, name: a.title, description: a.description, isPartOf: { '@id': SITE + '/#site' },
      about: { '@type': 'SoftwareApplication', name: 'HaulProof ePOD', applicationCategory: 'BusinessApplication', url: SITE + '/' } },
    crumbsLd([['HaulProof ePOD', '/'], [a.short, a.path]]) ] };
  const others = AUDIENCES.filter(x => x !== a);
  const twoWays = a === PAPER ? '' : `<section class="card" style="margin:18px 0"><h2>Not ready for ePOD? Paper BOL is included</h2><p>Every HaulProof plan includes the Paper BOL option: the receiver signs the paper BOL as usual, the driver photographs it in HaulProof before leaving, AI crops, straightens and cleans up the photo, and the signed POD is emailed right away and filed with its load. You still get it in real time, and your paperwork stays organized in one place. You choose which steps drivers follow, for Paper BOL and ePOD alike. <a href="/paper-bol">How the Paper BOL option works</a>.</p></section>`;
  return head({ title: a.title, description: a.description, path: a.path, ld }) + `<style>${CSS}</style></head><body>${HEADER}<main class="wrap">
<div class="crumbs"><a href="/">HaulProof ePOD</a> › ${esc(a.short)}</div>
<div class="hero"><div class="eyebrow">${esc(a.eyebrow)}</div><h1>${esc(a.h1)}</h1><p class="lead">${esc(a.lead)}</p><p><a class="btn" href="/request">Request a demo</a></p></div>
<section class="grid">${a.sections.map(([h, body]) => `<div class="card"><h2>${esc(h)}</h2>${body}</div>`).join('')}</section>
${twoWays}
<section><h2>How electronic proof of delivery works</h2><p>Upload the BOL, assign the load to a driver, and the receiver signs on the driver's phone. The signed POD emails itself to everyone who needs it. <a href="/electronic-proof-of-delivery">Read how HaulProof captures a signed BOL and POD</a>.</p></section>
<section><h2>${a === PAPER ? 'Built for' : 'Also built for'}</h2><div class="grid">${others.map(o => `<a class="card" href="${o.path}"><h2>${esc(o.short)}</h2><p>${esc(o.eyebrow)}</p></a>`).join('')}</div></section>
${CTA}</main>${footer()}</body></html>`;
}

function pricingPage() {
  const P = PRICING, $ = v => '$' + v.toFixed(2);
  const ld = { '@context': 'https://schema.org', '@graph': [
    { '@type': 'WebPage', '@id': SITE + P.path, url: SITE + P.path, name: P.title, description: P.description, isPartOf: { '@id': SITE + '/#site' } },
    { '@type': 'SoftwareApplication', name: 'HaulProof ePOD', applicationCategory: 'BusinessApplication', operatingSystem: 'Web, iOS, Android', url: SITE + '/',
      offers: P.tiers.map(([d, usd]) => ({ '@type': 'Offer', name: 'Up to ' + d + ' drivers', price: usd.toFixed(2), priceCurrency: 'USD',
        priceSpecification: { '@type': 'UnitPriceSpecification', price: usd.toFixed(2), priceCurrency: 'USD', unitText: 'MONTH' } })) },
    crumbsLd([['HaulProof ePOD', '/'], [P.short, P.path]]) ] };
  const tier = ([d, usd], i) => `<div class="tier${i === 1 ? ' pop' : ''}"><div class="n">Up to ${d} drivers</div><div class="p">${$(usd)}<small>/month</small></div><p>${i === 0 ? 'Small fleets and owner-operators' : i === 1 ? 'Growing fleets' : 'Mid-size fleets'}</p><a class="btn" href="/request">Start 30 days free</a></div>`;
  return head({ title: P.title, description: P.description, path: P.path, ld }) + `<style>${CSS}</style></head><body>${HEADER}<main class="wrap">
<div class="crumbs"><a href="/">HaulProof ePOD</a> › Pricing</div>
<div class="hero"><div class="eyebrow">Pricing</div><h1>Simple pricing: pay for drivers, not for seats</h1><p class="lead">One price for every 5 drivers. Your dispatchers, admins and AI are included, and every plan starts with 30 days free.</p></div>
<section class="tiers">${P.tiers.map(tier).join('')}<div class="tier"><div class="n">More drivers</div><div class="p">+$20<small>/month</small></div><p>for every 5 more drivers: 20 drivers is $79.99, 25 is $99.99, and so on</p><a class="btn" href="/request">Talk to us</a></div></section>
<section class="card"><h2>Every plan includes</h2><ul class="checks">
<li>Unlimited loads and documents</li><li>Unlimited AI: signature boxes placed for you, rate cons read</li><li>Unlimited dispatcher and admin logins</li>
<li>Paper BOL photos on every plan, and ePOD when your customers are ready</li><li>AI crops, straightens and cleans up BOL photos so they read like scans</li><li>Signed BOLs sent to as many email addresses as you want</li><li>Every BOL and POD filed under its load, in one place</li><li>Signed PODs emailed the moment a stop is done</li><li>Driver links by text: no app to download</li>
<li>Pickup and delivery photos, check-ins and time stamps</li><li>Dashboard alerts for late pickups and loads with no driver</li></ul></section>
<section class="card" style="margin-top:18px"><h2>Hauling for a broker or shipper on HaulProof? Their loads are free.</h2>
<p>When a broker or shipper puts you on a load in HaulProof, you and your drivers use it free on their loads. No sign-up fee, no trial clock.</p>
<p>Want it for your own customers too? Run your own loads free for 30 days. After that, the plan above covers only the drivers who ran your own loads that month.</p></section>
<section class="card" style="margin-top:18px"><h2>Brokers and shippers: cover your carriers</h2>
<p>Give every carrier you use HaulProof at no cost to them, so you get signed PODs from every load. We price it on how many drivers or documents you run each month.</p>
<p style="margin-top:12px"><a class="btn" href="/request">Get a sponsor quote</a></p></section>
<section class="faq"><h2>Questions</h2>
<h3>Who counts as a driver?</h3><p>A driver who ran at least one of your own loads that month. Drivers who sit on your list without a load don't count, and loads a broker or shipper gives you never count.</p>
<h3>Do dispatchers, admins or customers cost extra?</h3><p>No. Add as many office logins as you need. Receivers and customers who get signed PODs never need an account.</p>
<h3>Is AI really unlimited?</h3><p>Yes, for normal use. AI places signature boxes and reads documents for you. A saved layout sets up repeat loads from the same customer for free, so most fleets never come close to a limit.</p>
<h3>What happens after the 30-day trial?</h3><p>We'll reach out before it ends. You only pay once you decide to keep using HaulProof for your own loads.</p>
<h3>Can I cancel?</h3><p>Yes, any time. There's no contract.</p></section>
${CTA}</main>${footer()}</body></html>`;
}

function guidePage(g) {
  const ld = { '@context': 'https://schema.org', '@graph': [
    { '@type': 'Article', '@id': SITE + g.path, headline: g.h1, description: g.description, url: SITE + g.path, mainEntityOfPage: SITE + g.path,
      author: { '@type': 'Organization', name: 'HaulProof ePOD', url: SITE + '/' }, publisher: { '@id': SITE + '/#org' }, datePublished: '2026-12-15', dateModified: '2026-12-15' },
    crumbsLd([['HaulProof ePOD', '/'], ['Guides', '/guides'], [g.short, g.path]]) ] };
  const others = GUIDES.filter(x => x !== g);
  return head({ title: g.title, description: g.description, path: g.path, type: 'article', ld }) + `<style>${CSS}</style></head><body>${HEADER}<main class="wrap">
<div class="crumbs"><a href="/">HaulProof ePOD</a> › <a href="/guides">Guides</a> › ${esc(g.short)}</div>
<article><div class="hero"><div class="eyebrow">Guide</div><h1>${esc(g.h1)}</h1><p class="lead">${esc(g.lead)}</p></div>${g.body}</article>
<section><h2>More guides</h2><div class="grid">${others.map(o => `<a class="card" href="${o.path}"><h2>${esc(o.short)}</h2><p>${esc(o.description)}</p></a>`).join('')}</div></section>
${CTA}</main>${footer()}</body></html>`;
}

function guidesIndex() {
  const p = '/guides', title = 'Proof of Delivery & BOL Guides for Trucking | HaulProof ePOD';
  const description = 'Short, practical guides on electronic proof of delivery, signed bills of lading, clean PODs and getting freight invoices paid faster.';
  const ld = { '@context': 'https://schema.org', '@graph': [
    { '@type': 'CollectionPage', '@id': SITE + p, url: SITE + p, name: title, description, isPartOf: { '@id': SITE + '/#site' } },
    crumbsLd([['HaulProof ePOD', '/'], ['Guides', p]]) ] };
  return head({ title, description, path: p, ld }) + `<style>${CSS}</style></head><body>${HEADER}<main class="wrap">
<div class="crumbs"><a href="/">HaulProof ePOD</a> › Guides</div>
<div class="hero"><div class="eyebrow">Guides</div><h1>Proof of delivery and BOL guides for trucking</h1><p class="lead">${esc(description)}</p></div>
<div class="grid"><a class="card" href="/electronic-proof-of-delivery"><h2>What is electronic proof of delivery (ePOD)?</h2><p>ePOD explained, BOL vs. POD, and how a signed BOL is captured on a phone.</p></a>
${GUIDES.map(g => `<a class="card" href="${g.path}"><h2>${esc(g.short)}</h2><p>${esc(g.description)}</p></a>`).join('')}</div>
${CTA}</main>${footer()}</body></html>`;
}

// Help topic page: help.html's own <head> styles and icons, with just that topic's section and the support box.
let helpCache = { mtime: 0, html: '' };
function helpSource() {
  const f = path.join(__dirname, 'help.html');
  const m = fs.statSync(f).mtimeMs;
  if (m !== helpCache.mtime) helpCache = { mtime: m, html: fs.readFileSync(f, 'utf8') };
  return helpCache.html;
}
function sectionById(html, id) {
  const start = html.indexOf(`<section class="card" id="${id}"`);
  if (start < 0) return '';
  const end = html.indexOf('</section>', start);
  return html.slice(start, end + '</section>'.length);
}
function helpTopicPage(t) {
  const src = helpSource();
  const section = sectionById(src, t.id);
  const support = (src.match(/<section class="card support" id="support">[\s\S]*?<\/section>/) || [''])[0];
  const headEnd = src.indexOf('</head>');
  let headHtml = src.slice(0, headEnd)
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${esc(t.title)}</title>`)
    .replace(/<meta name="description"[^>]*>/, `<meta name="description" content="${esc(t.description)}">`)
    .replace(/<link rel="canonical"[^>]*>/, `<link rel="canonical" href="${SITE}${t.path}">`);
  const ld = { '@context': 'https://schema.org', '@graph': [
    { '@type': 'WebPage', '@id': SITE + t.path, url: SITE + t.path, name: t.title, description: t.description, isPartOf: { '@id': SITE + '/#site' } },
    crumbsLd([['HaulProof ePOD', '/'], ['Help', '/help'], [t.short, t.path]]) ] };
  headHtml += `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`;
  const bodyStart = src.indexOf('<body');
  const icons = (src.slice(bodyStart).match(/<svg[^>]*style="display:none"[\s\S]*?<\/svg>|<svg[^>]*width="0"[\s\S]*?<\/svg>/) || [''])[0];
  const topBar = (src.match(/<div class="top">[\s\S]*?<\/div><\/div>/) || [''])[0];
  const toc = (src.match(/<nav class="toc">[\s\S]*?<\/nav>/) || [''])[0]
    .replace(/href="#(\w+)"/g, (m, id) => { const o = HELP_TOPICS.find(x => x.id === id); return `href="${o ? o.path : '/help#' + id}"`; });
  return `${headHtml}</head><body>${icons}${topBar}<div class="wrap">
<div class="hero"><p style="margin:0 0 6px"><a href="/help">← All help topics</a></p><h1>${esc(t.h1)}</h1></div>
${section}
<h2 style="margin-top:30px">More help topics</h2>${toc}
${support}
<footer>HaulProof ePOD · Electronic proof of delivery for trucking · <a href="/">Home</a> · <a href="/electronic-proof-of-delivery">What is ePOD?</a> · <a href="/guides">Guides</a><br><span style="font-size:13px">HaulProof ePOD is an independent product. It isn&rsquo;t affiliated with HaulProof AI or any other product named HaulProof.</span></footer>
</div></body></html>`;
}

const router = express.Router();
const send = (render) => (_req, res) => { res.set('Cache-Control', 'no-cache'); res.type('html').send(render()); };
for (const a of AUDIENCES) router.get(a.path, send(() => audiencePage(a)));
router.get(PAPER.path, send(() => audiencePage(PAPER)));
router.get(PHOTOS.path, send(() => audiencePage(PHOTOS)));
router.get(NOAPP.path, send(() => audiencePage(NOAPP)));
router.get(EBOL.path, send(() => audiencePage(EBOL)));
router.get(PRICING.path, send(pricingPage));
for (const g of GUIDES) router.get(g.path, send(() => guidePage(g)));
for (const t of HELP_TOPICS) router.get(t.path, send(() => helpTopicPage(t)));
router.get('/guides', send(guidesIndex));

module.exports = { router, PATHS, AUDIENCES, PAPER, PHOTOS, NOAPP, EBOL, PRICING, GUIDES, HELP_TOPICS };
