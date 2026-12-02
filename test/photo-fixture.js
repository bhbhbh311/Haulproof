// A made-up phone photo of a BOL for the cleanup tests (scanclean.test.js, haulproof.test.js)
const jpeg = require('jpeg-js');
const { PDFDocument } = require('pdf-lib');
// A made-up phone photo: a dark cab, a page held at an angle (corners below) with lines of "text", a bright dash
// screen poking out behind its top edge and a thumb over its left side
const PAGE = [{ x: 170, y: 330 }, { x: 905, y: 352 }, { x: 940, y: 1365 }, { x: 160, y: 1306 }];
function inQuad(q, x, y) {
  let inside = false;
  for (let i = 0, j = 3; i < 4; j = i++) { const a = q[i], b = q[j];
    if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) inside = !inside; }
  return inside;
}
function photo(W = 1080, H = 1440, quad = PAGE, { screen = true, thumb = true } = {}) {
  const d = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4; let v = 25 + ((x * 7 + y * 3) % 11);   // dark, a little texture
    if (screen && x > 700 && x < 900 && y > 180 && y < 335) v = 200;     // dash screen behind the top edge
    if (inQuad(quad, x, y)) { v = 205 + ((x + y) % 7); if (y % 60 < 4 && x % 300 > 40) v = 40; }   // paper with ruled / text lines
    if (thumb && (x - 120) ** 2 / 80 ** 2 + (y - 800) ** 2 / 50 ** 2 < 1) v = 150;   // thumb
    d[o] = v; d[o + 1] = v; d[o + 2] = v; d[o + 3] = 255;
  }
  return jpeg.encode({ data: d, width: W, height: H }, 90).data;
}
async function photoPdf(jpg, { margin = 36 } = {}) {
  const doc = await PDFDocument.create(), img = await doc.embedJpg(jpg);
  const page = doc.addPage([612, 792]), sc = Math.min((612 - 2 * margin) / img.width, (792 - 2 * margin) / img.height);
  page.drawImage(img, { x: margin, y: margin, width: img.width * sc, height: img.height * sc });
  return Buffer.from(await doc.save());
}
module.exports = { photo, photoPdf, PAGE };
