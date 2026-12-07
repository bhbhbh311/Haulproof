const test = require('node:test');
const assert = require('node:assert');
const jpeg = require('jpeg-js');
const { PDFDocument, StandardFonts, PDFName, PDFRawStream } = require('pdf-lib');
const S = require('../scanclean');

const { photo, photoPdf, PAGE } = require('./photo-fixture');
function imagesIn(doc) {
  const out = [];
  for (const [, o] of doc.context.enumerateIndirectObjects())
    if (o instanceof PDFRawStream && String(o.dict.get(PDFName.of('Subtype'))) === '/Image') out.push(o);
  return out;
}

test('a phone photo of a page at an angle: the page is found despite the screen and thumb, squared up, and filed alone on the page', async () => {
  const jpg = photo();
  const img = jpeg.decode(jpg, { useTArray: true, formatAsRGBA: true });
  const c = S.findPage(img.data, img.width, img.height);
  assert.ok(c, 'page found');
  c.forEach((p, i) => assert.ok(Math.hypot(p.x - PAGE[i].x, p.y - PAGE[i].y) < 30, `corner ${i} at ${Math.round(p.x)},${Math.round(p.y)} (want ${PAGE[i].x},${PAGE[i].y})`));
  const r = await S.cleanPdf(await photoPdf(jpg));
  assert.equal(r.cleaned, 1);
  const doc = await PDFDocument.load(r.bytes), imgs = imagesIn(doc);
  assert.equal(doc.getPageCount(), 1); assert.equal(imgs.length, 1);
  const w = imgs[0].dict.get(PDFName.of('Width')).asNumber(), h = imgs[0].dict.get(PDFName.of('Height')).asNumber();
  assert.ok(Math.abs(w / h - 760 / 1000) < 0.06, `page shape ${w}x${h}`);
  // nothing dark left in the corners of the cleaned page: the cab and the thumb are gone
  const out = jpeg.decode(Buffer.from(imgs[0].contents), { useTArray: true, formatAsRGBA: true });
  for (const [x, y] of [[8, 8], [out.width - 8, 8], [out.width - 8, out.height - 8], [8, out.height - 8]])
    assert.ok(out.data[(y * out.width + x) * 4] > 150, `corner ${x},${y} is paper`);
});

test('left alone: a typed PDF, a scan that fills the page, a photo with no page in it, and anything unreadable', async () => {
  const typed = await PDFDocument.create(); const f = await typed.embedFont(StandardFonts.Helvetica);
  typed.addPage([612, 792]).drawText('BILL OF LADING', { x: 50, y: 700, font: f, size: 20 });
  const typedBytes = Buffer.from(await typed.save());
  assert.equal((await S.cleanPdf(typedBytes)).cleaned, 0);
  // a flatbed scan: the paper is the whole picture
  const scan = photo(1000, 1300, [{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 1300 }, { x: 0, y: 1300 }], { screen: false, thumb: false });
  const s = await S.cleanPdf(await photoPdf(scan));
  assert.equal(s.cleaned, 0);
  // just the dark cab
  const none = photo(1000, 1300, [{ x: -5, y: -5 }, { x: -4, y: -5 }, { x: -4, y: -4 }, { x: -5, y: -4 }], { screen: false, thumb: false });
  assert.equal((await S.cleanPdf(await photoPdf(none))).cleaned, 0);
  const junk = Buffer.from('%PDF-1.4\n% not really\n%%EOF');
  const j = await S.cleanPdf(junk);
  assert.deepEqual([j.cleaned, j.bytes], [0, junk]);
});

test('a photo page among typed pages: only the photo page changes, the order stays', async () => {
  const doc = await PDFDocument.create(), f = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([612, 792]).drawText('page one', { x: 50, y: 700, font: f, size: 12 });
  const img = await doc.embedJpg(photo()); doc.addPage([612, 792]).drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
  doc.addPage([612, 792]).drawText('page three', { x: 50, y: 700, font: f, size: 12 });
  const r = await S.cleanPdf(Buffer.from(await doc.save()));
  assert.equal(r.cleaned, 1);
  const out = await PDFDocument.load(r.bytes);
  assert.equal(out.getPageCount(), 3);
  const fonts = out.getPages().map(p => { const f = p.node.Resources().lookup(PDFName.of('Font')); return !!(f && f.keys().length); });
  assert.deepEqual(fonts, [true, false, true]);
});

test('runs on a worker thread and gives the file back as it came when it takes too long', async () => {
  const pdf = await photoPdf(photo());
  const r = await S.cleanPdfInWorker(pdf);
  assert.equal(r.cleaned, 1); assert.ok(Buffer.isBuffer(r.bytes));
  const slow = await S.cleanPdfInWorker(pdf, { timeoutMs: 1 });
  assert.deepEqual([slow.cleaned, slow.bytes], [0, pdf]);
});


test('memory guard: a photo too big to decode safely is left as it came, without decoding it', () => {
  const real = photo();
  const d = jpeg.decode(real, { useTArray: true });
  assert.deepEqual(S._t.jpegSize(real), { w: d.width, h: d.height });
  // just a header saying 5000 x 4000 (20 MP): never decoded
  const sof = Buffer.from([0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08, 4000 >> 8, 4000 & 255, 5000 >> 8, 5000 & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  assert.deepEqual(S._t.jpegSize(sof), { w: 5000, h: 4000 });
  assert.ok(5000 * 4000 > S._t.MAX_PIXELS);
  assert.equal(S.cleanPhoto(sof), null);
  assert.equal(S._t.jpegSize(Buffer.from('not a jpeg')), null);
});

test('memory guard: one clean-up at a time; when too many are waiting the rest are filed as they came', async () => {
  const pdf = await photoPdf(photo());
  const rs = await Promise.all(Array.from({ length: 6 }, () => S.cleanPdfInWorker(pdf)));
  const cleaned = rs.filter(r => r.cleaned === 1).length, busy = rs.filter(r => r.error === 'busy');
  assert.equal(cleaned, 4, 'the running one and the 3 waiting are cleaned');
  assert.equal(busy.length, 2);
  busy.forEach(r => assert.equal(r.bytes, pdf));
  assert.equal((await S.cleanPdfInWorker(pdf)).cleaned, 1, 'free again afterwards');
});
