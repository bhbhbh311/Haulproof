// Shrink the photos inside a PDF so a signed copy fits as an email attachment (HaulProof's mailbox can attach about
// 2.8 MB). Some drivers send a PDF their phone made, with the photo stored lossless (a 6 MB page); this re-saves each
// big photo as a JPEG at most MAX_SIDE px on its long side. Text, vectors and signatures are untouched; images with
// transparency, masks or unusual colour formats are left as they are. Returns the original bytes if nothing shrank.
const zlib = require('zlib');
const jpeg = require('jpeg-js');
const { PDFDocument, PDFName, PDFRawStream, PDFArray, PDFNumber } = require('pdf-lib');

const MAX_SIDE = 2200, QUALITY = 75;

const nameOf = v => (v ? v.toString() : '');
// PNG row filters (FlateDecode with /Predictor 10-15): undo them to get raw pixel bytes.
function unPredict(buf, w, h, comps) {
  const row = w * comps, out = Buffer.alloc(row * h);
  if (buf.length < (row + 1) * h) return null;
  for (let y = 0; y < h; y++) {
    const f = buf[y * (row + 1)], src = y * (row + 1) + 1, dst = y * row;
    for (let x = 0; x < row; x++) {
      const a = x >= comps ? out[dst + x - comps] : 0, b = y ? out[dst - row + x] : 0, c = (x >= comps && y) ? out[dst - row + x - comps] : 0;
      let p = buf[src + x];
      if (f === 1) p += a; else if (f === 2) p += b; else if (f === 3) p += (a + b) >> 1;
      else if (f === 4) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); p += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); }
      out[dst + x] = p & 255;
    }
  }
  return out;
}
// Area-average downscale of RGBA pixels.
function downscale(rgba, w, h, nw, nh) {
  if (nw === w && nh === h) return rgba;
  const out = Buffer.alloc(nw * nh * 4), sx = w / nw, sy = h / nh;
  for (let y = 0; y < nh; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < nw; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1 && yy < h; yy++) for (let xx = x0; xx < x1 && xx < w; xx++) { const i = (yy * w + xx) * 4; r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2]; n++; }
      const o = (y * nw + x) * 4; out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
    }
  }
  return out;
}
function toRgba(px, w, h, comps) {
  if (comps === 4) return px;   // already RGBA from jpeg-js
  const out = Buffer.alloc(w * h * 4);
  for (let i = 0, j = 0; i < w * h; i++, j += comps) {
    const o = i * 4;
    if (comps === 1) { out[o] = out[o + 1] = out[o + 2] = px[j]; } else { out[o] = px[j]; out[o + 1] = px[j + 1]; out[o + 2] = px[j + 2]; }
    out[o + 3] = 255;
  }
  return out;
}

// One image stream → { rgba, w, h } or null when it isn't one we can safely re-save.
function decodeImage(stream, w, h) {
  const d = stream.dict, filt = nameOf(d.get(PDFName.of('Filter'))).replace(/[[\]\s]/g, '');
  if (d.get(PDFName.of('SMask')) || d.get(PDFName.of('Mask')) || d.get(PDFName.of('Decode')) || nameOf(d.get(PDFName.of('ImageMask'))) === 'true') return null;
  const bpc = d.get(PDFName.of('BitsPerComponent'));
  if (filt === '/DCTDecode') {
    const img = jpeg.decode(Buffer.from(stream.contents), { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 });
    return { rgba: Buffer.from(img.data), w: img.width, h: img.height };
  }
  if (filt !== '/FlateDecode' || !bpc || bpc.asNumber() !== 8) return null;
  let raw = zlib.inflateSync(Buffer.from(stream.contents));
  const parms = d.get(PDFName.of('DecodeParms'));
  const pred = parms && parms.get ? parms.get(PDFName.of('Predictor')) : null;
  let comps;
  if (pred && pred.asNumber() >= 10) { comps = Math.round((raw.length / h - 1) / w); raw = unPredict(raw, w, h, comps); if (!raw) return null; }
  else if (pred && pred.asNumber() > 1) return null;
  else comps = raw.length / (w * h);
  if (comps !== 1 && comps !== 3) return null;
  return { rgba: toRgba(raw, w, h, comps), w, h };
}

async function shrinkPdf(buf, { maxSide = MAX_SIDE, quality = QUALITY } = {}) {
  const doc = await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false });
  let changed = 0;
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream) || nameOf(obj.dict.get(PDFName.of('Subtype'))) !== '/Image') continue;
    const W = obj.dict.get(PDFName.of('Width')), H = obj.dict.get(PDFName.of('Height'));
    if (!(W instanceof PDFNumber) || !(H instanceof PDFNumber)) continue;
    const w = W.asNumber(), h = H.asNumber();
    const isJpeg = /DCTDecode/.test(nameOf(obj.dict.get(PDFName.of('Filter'))));
    if (Math.max(w, h) <= maxSide && (isJpeg || obj.contents.length < 300 * 1024)) continue;   // already small enough
    let img; try { img = decodeImage(obj, w, h); } catch (e) { img = null; }
    if (!img) continue;
    const s = Math.min(1, maxSide / Math.max(img.w, img.h)), nw = Math.max(1, Math.round(img.w * s)), nh = Math.max(1, Math.round(img.h * s));
    const out = jpeg.encode({ data: downscale(img.rgba, img.w, img.h, nw, nh), width: nw, height: nh }, quality).data;
    if (out.length >= obj.contents.length) continue;
    const dict = doc.context.obj({ Type: 'XObject', Subtype: 'Image', Width: nw, Height: nh, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode', Length: out.length });
    doc.context.assign(ref, PDFRawStream.of(dict, out));
    changed++;
  }
  if (!changed) return { bytes: buf, changed: 0 };
  const bytes = Buffer.from(await doc.save({ useObjectStreams: true }));
  return bytes.length < buf.length ? { bytes, changed } : { bytes: buf, changed: 0 };
}

module.exports = { shrinkPdf, MAX_SIDE };
