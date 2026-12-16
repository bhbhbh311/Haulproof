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
  // just a header saying 8000 x 6000 (48 MP): never decoded
  const sof = Buffer.from([0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08, 6000 >> 8, 6000 & 255, 8000 >> 8, 8000 & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  assert.deepEqual(S._t.jpegSize(sof), { w: 8000, h: 6000 });
  assert.ok(8000 * 6000 > S._t.MAX_PIXELS);
  assert.equal(S.cleanPhoto(sof), null);
  assert.equal(S._t.jpegSize(Buffer.from('not a jpeg')), null);
  // the header above is 4:2:0 (1.5 samples a pixel); a 12 MP 4:2:0 phone photo measured ~101 MB to clean: the estimate covers it
  assert.equal(S._t.jpegSize(sof, true).planes, 1.5);
  const est = S._t.photoCost(3024, 4032, 1.5) / 1048576;
  assert.ok(est > 101 && est < 130, `12 MP estimate ${est} MB`);
});

test('memory guard: when the server is short of memory the photo is filed as it came', async () => {
  const pdf = await photoPdf(photo());
  const { spawnSync } = require('node:child_process');
  const code = `require(${JSON.stringify(require.resolve('../scanclean'))}).cleanPdf(require('fs').readFileSync(0)).then(r => console.log(r.cleaned))`;
  const run = mb => spawnSync(process.execPath, ['-e', code], { input: pdf, env: { ...process.env, HP_MEMORY_MB: String(mb) }, encoding: 'utf8' }).stdout.trim();
  assert.equal(run(64), '0', 'not enough room: left alone');
  assert.equal(run(4096), '1', 'plenty of room: cleaned');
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

test('clean-up evens out a shadow and a color tint: the paper comes out white on both sides, the text stays black', () => {
  // a 600 x 800 page: paper bright and neutral on the left, shaded purple-gray on the right (TEST-121526, 12/15), text rows across
  const w = 600, h = 800, src = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4, k = x / w, text = (y % 40 < 6) && x > 60 && x < 540 && (x % 9 < 6);
    const paper = [235 - 95 * k, 232 - 105 * k, 235 - 80 * k];   // the shadow is darker and bluer-purple to the right
    for (let ch = 0; ch < 3; ch++) src[o + ch] = text ? paper[ch] * 0.2 : paper[ch];
    src[o + 3] = 255;
  }
  const d = S._t.enhance(src, w, h), px = (x, y) => { const o = (y * w + x) * 4; return [d[o], d[o + 1], d[o + 2]]; };
  for (const [x, y] of [[30, 20], [570, 20], [570, 780], [300, 420]]) {
    const [r, g, b] = px(x, y);
    assert.ok(Math.min(r, g, b) >= 245, `paper at ${x},${y} is white: ${[r, g, b]}`);
    assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 6, `paper at ${x},${y} has no tint: ${[r, g, b]}`);
  }
  for (const [x, y] of [[100, 42], [500, 42]]) { const [r, g, b] = px(x, y); assert.ok(Math.max(r, g, b) < 90, `text at ${x},${y} stays dark: ${[r, g, b]}`); }
});
