// A signed copy whose photo is stored huge (a lossless phone scan) is re-saved as a smaller JPEG so it fits as an
// email attachment. Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { PDFDocument, PDFName, PDFRawStream } = require('pdf-lib');
const { shrinkPdf, MAX_SIDE } = require('../pdfshrink');

// A PDF holding one W x H image as raw Flate pixels (what a lossless scan looks like inside), with noise so it's big.
async function pdfWithImage(w, h, comps, predictor) {
  const doc = await PDFDocument.create(); doc.addPage([612, 792]);
  const row = w * comps, px = Buffer.alloc((predictor ? row + 1 : row) * h);
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 255;
  for (let y = 0; y < h; y++) { const o = y * (predictor ? row + 1 : row); if (predictor) px[o] = 0; for (let x = 0; x < row; x++) px[o + (predictor ? 1 : 0) + x] = (x + y + (rnd() & 31)) & 255; }
  const dict = { Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: comps === 1 ? 'DeviceGray' : 'DeviceRGB', BitsPerComponent: 8, Filter: 'FlateDecode' };
  if (predictor) dict.DecodeParms = { Predictor: 15, Colors: comps, Columns: w, BitsPerComponent: 8 };
  const bytes = zlib.deflateSync(px);
  const ref = doc.context.register(PDFRawStream.of(doc.context.obj({ ...dict, Length: bytes.length }), bytes));
  return { bytes: Buffer.from(await doc.save()), ref };
}
async function imagesIn(buf) {
  const doc = await PDFDocument.load(buf), out = [];
  for (const [, o] of doc.context.enumerateIndirectObjects())
    if (o instanceof PDFRawStream && String(o.dict.get(PDFName.of('Subtype'))) === '/Image')
      out.push({ filter: String(o.dict.get(PDFName.of('Filter'))), w: o.dict.get(PDFName.of('Width')).asNumber(), h: o.dict.get(PDFName.of('Height')).asNumber() });
  return out;
}

test('a huge lossless photo is re-saved as a JPEG no bigger than 2200 px, and the PDF gets much smaller', async () => {
  const { bytes } = await pdfWithImage(2720, 3454, 3, false);
  const r = await shrinkPdf(bytes);
  assert.equal(r.changed, 1);
  assert.ok(r.bytes.length < bytes.length / 3, `${bytes.length} -> ${r.bytes.length}`);
  const [img] = await imagesIn(r.bytes);
  assert.equal(img.filter, '/DCTDecode');
  assert.equal(Math.max(img.w, img.h), MAX_SIDE);
  assert.equal(img.w, Math.round(2720 * MAX_SIDE / 3454));
});

test('PNG-predicted grayscale scans shrink too', async () => {
  const { bytes } = await pdfWithImage(2600, 3300, 1, true);
  const r = await shrinkPdf(bytes);
  assert.equal(r.changed, 1);
  assert.equal((await imagesIn(r.bytes))[0].filter, '/DCTDecode');
});

test('a PDF with nothing to shrink comes back unchanged', async () => {
  const doc = await PDFDocument.create(); doc.addPage();
  const bytes = Buffer.from(await doc.save());
  const r = await shrinkPdf(bytes);
  assert.equal(r.changed, 0); assert.equal(r.bytes, bytes);
});
