// Every signed POD email tells the people who receive it (shippers, brokers, receivers) where the signed copy came from,
// with a link to haulproofepod.com. Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const { footerText, footerHtml } = require('../mailer');

test('signed POD email footer names HaulProof ePOD and links haulproofepod.com', () => {
  const t = footerText('receiver@example.com'), h = footerHtml('receiver@example.com');
  assert.match(t, /Signed with HaulProof ePOD\. Get signed BOLs and PODs like this on your own loads: https:\/\/haulproofepod\.com/);
  assert.match(h, /Signed with <a href="https:\/\/haulproofepod\.com"[^>]*>HaulProof ePOD<\/a>/);
  assert.match(t, /Unsubscribe/); assert.match(h, /Unsubscribe/);   // the unsubscribe link is still there
});
