// Clean up phone photos of paperwork that come in WITHOUT the driver app's scanner: a PDF the office, a carrier or the
// FMS files whose page is just a photo (a BOL held up in the cab, the dashboard and a hand around it). Each such page
// gets what the driver app does on the phone: find the paper's four corners, square it up (crop, or flatten an angled
// shot), then brighten and sharpen it. Pages with text (a real scan or a typed PDF) and photos where the paper's edges
// can't be found with confidence are left exactly as they came. The caller keeps the original file.
//
// The detector and the clean-up below are the driver app's classical scanner (haulproof_driver.html, "Scan editor"),
// ported as-is to plain arrays. Keep the two in step when one changes.
const jpeg = require('jpeg-js');   // encoding only; decoding uses pdf.js (see decodeSmall)
const { PDFDocument, PDFName, PDFRawStream, PDFDict, PDFArray, PDFNumber } = require('pdf-lib');

// Memory guard rails. The server has 512 MB in all, and about 350 MB of that is in use before any photo is touched.
// 12/7: out-of-memory restarts while photos were cleaned. jpeg-js needed ~24 bytes a pixel just to decode (an 8 MP photo
// took ~200 MB), so photos are now decoded with pdf.js's JPEG decoder straight to the working size (WORK_PX on the long
// side): ~3 bytes a source pixel plus the working copies. On top of that, enoughMemory() skips a photo whenever its
// estimated cost would take the process past MEMORY_MB minus a safety margin, so a big photo is filed as it came instead
// of knocking the server over. One clean-up runs at a time (see cleanPdfInWorker); PDFs over MAX_PDF_BYTES are skipped.
const MAX_PIXELS = 40e6, WORK_PX = Number(process.env.HP_CLEAN_WORK_PX) || 2000, MAX_PDF_BYTES = 25 * 1024 * 1024;
const MEMORY_MB = Number(process.env.HP_MEMORY_MB) || 512, MARGIN_MB = 64;
// Estimated peak bytes to clean one photo: the decoder's coefficients (2 bytes a sample: 3 bytes a pixel for a usual
// 4:2:0 phone photo, 6 for 4:4:4; `planes` = samples per pixel, from the frame header) plus the working copies at the
// working size (RGB + RGBA + crop/flatten + enhance + encode, plus the worker itself; counted as 24 bytes a working pixel, 28 since 12/15 when flattenLight added a copy).
// Measured 12/8 on a worker: a 12 MP 4:2:0 phone photo cleaned at 2000 px peaked ~101 MB over the starting memory
// (this estimate: ~103 MB); jpeg-js used ~300 MB for the same photo.
function photoCost(w, h, planes = 3) {
  const s = Math.min(1, WORK_PX / Math.max(w, h));
  return Math.round(w * h * planes * 2) + Math.round(w * s) * Math.round(h * s) * 28;   // +4: flattenLight's copy
}
function enoughMemory(bytes) {
  return process.memoryUsage().rss + bytes < (MEMORY_MB - MARGIN_MB) * 1024 * 1024;
}
let JpegImage = null;
function decoder() {
  if (!JpegImage) JpegImage = require('pdfjs-dist/legacy/image_decoders/pdf.image_decoders.js').JpegImage;
  return JpegImage;
}
// JPEG bytes -> RGBA at most WORK_PX on the long side, or null. pdf.js samples straight to the smaller size, so the
// full-size picture is never held in memory.
function decodeSmall(jpg) {
  const J = decoder(), ji = new J();
  ji.parse(new Uint8Array(jpg.buffer, jpg.byteOffset, jpg.length));
  const W = ji.width, H = ji.height, s = Math.min(1, WORK_PX / Math.max(W, H));
  const w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
  const rgb = ji.getData({ width: w, height: h, forceRGB: true, isSourcePDF: false });
  if (!rgb || rgb.length < w * h * 3) return null;
  const n = w * h, data = new Uint8ClampedArray(n * 4);
  for (let i = 0, j = 0, o = 0; i < n; i++, j += 3, o += 4) { data[o] = rgb[j]; data[o + 1] = rgb[j + 1]; data[o + 2] = rgb[j + 2]; data[o + 3] = 255; }
  return { data, W: w, H: h };
}

// Width and height from a JPEG's frame header, without decoding it; null when it can't be read
function jpegSize(b, withPlanes) {
  if (!b || b.length < 4 || b[0] !== 0xFF || b[1] !== 0xD8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xFF) { i++; continue; }
    const m = b[i + 1];
    if (m === 0xFF) { i++; continue; }
    if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
      const r = { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
      if (withPlanes) {   // samples a pixel: each component's sampling factors over the largest (4:2:0 -> 1.5)
        const n = b[i + 9] || 0, f = [];
        for (let k = 0; k < n && i + 11 + 3 * k < b.length; k++) { const hv = b[i + 11 + 3 * k]; f.push([hv >> 4, hv & 15]); }
        const mh = Math.max(1, ...f.map(x => x[0])), mv = Math.max(1, ...f.map(x => x[1]));
        r.planes = f.length ? f.reduce((a, [h, v]) => a + (h * v) / (mh * mv), 0) : 4;
      }
      return r;
    }
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}

// ---------- geometry ----------
function distPt(a, b) { const dx = a.x - b.x, dy = a.y - b.y; return Math.sqrt(dx * dx + dy * dy); }
function quadArea(c) { let a = 0; for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; a += c[i].x * c[j].y - c[j].x * c[i].y; } return Math.abs(a / 2); }

// ---------- page-edge detection (driver app: _hpDetect and friends) ----------
function otsu(gray) {
  const hist = new Uint32Array(256), n = gray.length;
  for (let i = 0; i < n; i++) hist[gray[i] | 0]++;
  let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0, wB = 0, mx = 0, thr = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue; const wF = n - wB; if (!wF) break;
    sumB += t * hist[t]; const mB = sumB / wB, mF = (sum - sumB) / wF, bt = wB * wF * (mB - mF) * (mB - mF);
    if (bt > mx) { mx = bt; thr = t; }
  }
  return thr;
}
function dil(m, gw, gh) { const e = new Uint8Array(gw * gh);
  for (let y = 1; y < gh - 1; y++) for (let x = 1; x < gw - 1; x++) { const i = y * gw + x; e[i] = (m[i] || m[i - 1] || m[i + 1] || m[i - gw] || m[i + gw]) ? 1 : 0; } return e; }
function ero(m, gw, gh) { const e = new Uint8Array(gw * gh);
  for (let y = 1; y < gh - 1; y++) for (let x = 1; x < gw - 1; x++) { const i = y * gw + x; e[i] = (m[i] && m[i - 1] && m[i + 1] && m[i - gw] && m[i + gw]) ? 1 : 0; } return e; }
function open(m, gw, gh, n) { for (let k = 0; k < n; k++) m = ero(m, gw, gh); for (let k = 0; k < n; k++) m = dil(m, gw, gh); return m; }
function close(m, gw, gh, n) { for (let k = 0; k < n; k++) m = dil(m, gw, gh); for (let k = 0; k < n; k++) m = ero(m, gw, gh); return m; }
function blob(mask, gw, gh) {
  const labels = new Uint8Array(gw * gh), stack = new Int32Array(gw * gh); let best = null;
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start]) continue;
    let sp = 0; stack[sp++] = start; labels[start] = 1; const xs = [], ys = [];
    while (sp > 0) {
      const idx = stack[--sp], x = idx % gw, y = (idx - x) / gw; xs.push(x); ys.push(y);
      if (x > 0) { const n = idx - 1; if (mask[n] && !labels[n]) { labels[n] = 1; stack[sp++] = n; } }
      if (x < gw - 1) { const n = idx + 1; if (mask[n] && !labels[n]) { labels[n] = 1; stack[sp++] = n; } }
      if (y > 0) { const n = idx - gw; if (mask[n] && !labels[n]) { labels[n] = 1; stack[sp++] = n; } }
      if (y < gh - 1) { const n = idx + gw; if (mask[n] && !labels[n]) { labels[n] = 1; stack[sp++] = n; } }
    }
    if (!best || xs.length > best.xs.length) best = { xs, ys };
  }
  return best;
}
function extremeCorners(xs, ys) {
  let sMin = 1e9, sMax = -1e9, dMin = 1e9, dMax = -1e9, pTL = null, pBR = null, pTR = null, pBL = null;
  for (let k = 0; k < xs.length; k++) {
    const px = xs[k], py = ys[k], s = px + py, df = px - py;
    if (s < sMin) { sMin = s; pTL = [px, py]; } if (s > sMax) { sMax = s; pBR = [px, py]; }
    if (df > dMax) { dMax = df; pTR = [px, py]; } if (df < dMin) { dMin = df; pBL = [px, py]; }
  }
  if (!pTL || !pTR || !pBR || !pBL) return null;
  return [{ x: pTL[0], y: pTL[1] }, { x: pTR[0], y: pTR[1] }, { x: pBR[0], y: pBR[1] }, { x: pBL[0], y: pBL[1] }];
}
function sobel(gray, gw, gh) { const mag = new Float32Array(gw * gh);
  for (let y = 1; y < gh - 1; y++) for (let x = 1; x < gw - 1; x++) { const i = y * gw + x;
    const gx = (gray[i - gw + 1] + 2 * gray[i + 1] + gray[i + gw + 1]) - (gray[i - gw - 1] + 2 * gray[i - 1] + gray[i + gw - 1]);
    const gy = (gray[i + gw - 1] + 2 * gray[i + gw] + gray[i + gw + 1]) - (gray[i - gw - 1] + 2 * gray[i - gw] + gray[i - gw + 1]);
    mag[i] = Math.sqrt(gx * gx + gy * gy); } return mag; }
// A corner dragged off the page by a hand, arm or table edge: snap it to where the other three say it should be
function fixCorners(corners, W, H) {
  corners = corners.map(c => ({ x: c.x, y: c.y }));
  const predOf = i => { const pv = corners[(i + 3) % 4], nx = corners[(i + 1) % 4], op = corners[(i + 2) % 4]; return { x: pv.x + nx.x - op.x, y: pv.y + nx.y - op.y }; };
  const clampPt = p => ({ x: Math.max(0, Math.min(W, p.x)), y: Math.max(0, Math.min(H, p.y)) });
  const origA = quadArea(corners); let bi = -1, bA = 1e18, bP = null;
  for (let i = 0; i < 4; i++) { const p = predOf(i), test = corners.slice(); test[i] = p; const A = quadArea(test); if (A > 0 && A < bA) { bA = A; bi = i; bP = p; } }
  if (bi >= 0 && bA > 0 && origA > bA * 1.18) { corners[bi] = clampPt(bP); return corners; }
  const mE = Math.max(2, Math.min(W, H) * 0.015), mI = Math.min(W, H) * 0.03;
  const edgeDist = c => Math.min(c.x, c.y, W - c.x, H - c.y);
  const onEdge = []; for (let k = 0; k < 4; k++) if (edgeDist(corners[k]) <= mE) onEdge.push(k);
  if (onEdge.length === 1) {
    const e = onEdge[0]; let othersInside = true;
    for (let m = 0; m < 4; m++) if (m !== e && edgeDist(corners[m]) < mI) othersInside = false;
    const pe = predOf(e);
    if (othersInside && pe.x >= 0 && pe.y >= 0 && pe.x <= W && pe.y <= H) corners[e] = pe;
  }
  return corners;
}
function maskCorners(src, gw, gh, pred) {
  let mask = new Uint8Array(gw * gh); for (let i = 0; i < src.length; i++) mask[i] = pred(src[i]) ? 1 : 0;
  mask = open(mask, gw, gh, 2); mask = close(mask, gw, gh, 2);
  const b = blob(mask, gw, gh); if (!b || b.xs.length < gw * gh * 0.10) return null;
  const c = extremeCorners(b.xs, b.ys); if (!c) return null;
  return fixCorners(c, gw, gh);
}
function samp(g, gw, gh, x, y) { let xi = x | 0, yi = y | 0; if (xi < 0) xi = 0; if (yi < 0) yi = 0; if (xi > gw - 1) xi = gw - 1; if (yi > gh - 1) yi = gh - 1; return g[yi * gw + xi]; }
// How sharply each side of the outline separates paper from background (median brightness step across it)
function contrast(corners, gray, gw, gh) {
  let cx = 0, cy = 0; for (let i = 0; i < 4; i++) { cx += corners[i].x; cy += corners[i].y; } cx /= 4; cy /= 4;
  const band = Math.max(4, gw * 0.03), sides = [];
  for (let s = 0; s < 4; s++) {
    const a = corners[s], b = corners[(s + 1) % 4];
    const dx = b.x - a.x, dy = b.y - a.y, L = Math.sqrt(dx * dx + dy * dy) || 1, mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    let nx = -dy / L, ny = dx / L;
    if ((mx + nx - cx) * (mx + nx - cx) + (my + ny - cy) * (my + ny - cy) < (mx - cx) * (mx - cx) + (my - cy) * (my - cy)) { nx = -nx; ny = -ny; }
    const diffs = [];
    for (let t = 0.1; t <= 0.9; t += 0.04) { const x = a.x + dx * t, y = a.y + dy * t;
      diffs.push(Math.abs(samp(gray, gw, gh, x - nx * band, y - ny * band) - samp(gray, gw, gh, x + nx * band, y + ny * band))); }
    diffs.sort((p, q) => p - q); sides.push(diffs[diffs.length >> 1]);
  }
  return { min: Math.min(...sides), mean: (sides[0] + sides[1] + sides[2] + sides[3]) / 4 };
}
function detect(gray, gw, gh) {
  const cands = [], thr = otsu(gray), tb = Math.max(thr, 120);
  const cB = maskCorners(gray, gw, gh, v => v >= tb); if (cB) cands.push(cB);
  const cD = maskCorners(gray, gw, gh, v => v < thr); if (cD) cands.push(cD);
  const mag = sobel(gray, gw, gh), n = mag.length; let mm = 0, ss = 0;
  for (let i = 0; i < n; i++) mm += mag[i]; mm /= n;
  for (let j = 0; j < n; j++) { const dd = mag[j] - mm; ss += dd * dd; } ss = Math.sqrt(ss / n);
  const gthr = mm + 0.8 * ss;
  const cG = maskCorners(mag, gw, gh, v => v >= gthr); if (cG) cands.push(cG);
  if (!cands.length) return null;
  let best = null, bestScore = -1, bestC = null; const A = gw * gh, ic = [[0, 0], [gw, 0], [gw, gh], [0, gh]];
  for (const c of cands) {
    const a = quadArea(c) / A; if (a < 0.14 || a > 0.99) continue;
    const sc = contrast(c, gray, gw, gh); let pen = (a > 0.82 && sc.min < 16) ? 0.5 : 1.0, jam = 0;
    for (let k = 0; k < 4; k++) if (Math.abs(c[k].x - ic[k][0]) < gw * 0.03 && Math.abs(c[k].y - ic[k][1]) < gh * 0.03) jam++;
    if (jam >= 1) pen *= Math.pow(0.55, jam);
    const score = (0.4 * sc.mean + 0.6 * sc.min) * (0.7 + 0.3 * Math.min(a / 0.5, 1.3)) * pen;
    if (score > bestScore) { bestScore = score; best = c; bestC = sc; }
  }
  if (!best) return null;
  const fa = quadArea(best) / A; let fjam = 0;
  for (let k = 0; k < 4; k++) if (Math.abs(best[k].x - ic[k][0]) < gw * 0.03 && Math.abs(best[k].y - ic[k][1]) < gh * 0.03) fjam++;
  if (fjam >= 2 || fa > 0.93) return null;   // the page already fills the photo: nothing to crop
  return { corners: best, contrast: bestC, area: fa };
}
function grayGrid(data, W, H) {
  const gw = Math.min(420, W), scl = gw / W, gh = Math.max(1, Math.round(H * scl)), gray = new Float32Array(gw * gh);
  for (let y = 0; y < gh; y++) { const sy = Math.min(H - 1, Math.floor(y / scl));
    for (let x = 0; x < gw; x++) { const sx = Math.min(W - 1, Math.floor(x / scl)), o = (sy * W + sx) * 4;
      gray[y * gw + x] = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2]; } }
  return { gray, gw, gh, scl };
}
// Tighten an outline onto the paper's real edges (server only — the app has its AI and the driver's fingers for this).
// For each side, look across it for the strongest bright-paper-to-dark-background step, fit a straight line through
// those points (dropping the worst third — a hand or a thumb over the edge), and take the corners where the four
// lines meet. A corner the blob got wrong (a hand joined the paper) comes out where the page's two sides really meet.
function refine(corners, gray, gw, gh) {
  let cx = 0, cy = 0; for (const c of corners) { cx += c.x; cy += c.y; } cx /= 4; cy /= 4;
  const R = Math.max(8, Math.round(Math.min(gw, gh) * 0.2)), lines = [];
  const mean = (x, y, nx, ny, from, to) => { let s = 0, n = 0; for (let j = from; j <= to; j++) { s += samp(gray, gw, gh, x + nx * j, y + ny * j); n++; } return s / n; };
  for (let s = 0; s < 4; s++) {
    const a = corners[s], b = corners[(s + 1) % 4], dx = b.x - a.x, dy = b.y - a.y, L = Math.sqrt(dx * dx + dy * dy) || 1;
    let nx = -dy / L, ny = dx / L; const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    if ((mx + nx - cx) ** 2 + (my + ny - cy) ** 2 < (mx - cx) ** 2 + (my - cy) ** 2) { nx = -nx; ny = -ny; }   // outward
    const pts = [];
    for (let t = 0.06; t <= 0.94; t += 0.02) {
      // The paper's edge is the OUTERMOST place where bright paper (inside) meets something darker (outside): lines
      // printed on the form give the same kind of step, but they're all further in.
      const px = a.x + dx * t, py = a.y + dy * t; let bs = null;
      for (let k = R; k >= -R; k--) {
        const x = px + nx * k, y = py + ny * k;
        const inside = mean(x, y, nx, ny, -6, -2), outside = mean(x, y, nx, ny, 2, 6);
        if (inside - outside >= 40 && inside >= 90) {
          // the first hit is just outside the edge: settle on the sharpest step over the next few pixels in
          let best = -1;
          for (let j = k; j >= k - 6 && j >= -R; j--) {
            const xj = px + nx * j, yj = py + ny * j, st = samp(gray, gw, gh, xj - nx, yj - ny) - samp(gray, gw, gh, xj + nx, yj + ny);
            if (st > best) { best = st; bs = { x: xj, y: yj }; }
          }
          break;
        }
      }
      if (bs) pts.push(bs);
    }
    if (pts.length < 8) return null;
    // The line most of the points agree on (something bright behind the paper — a dash screen, a hand — only pulls
    // a few of them off), then a least-squares fit through just those
    const tol = Math.max(1.5, Math.min(gw, gh) * 0.006);
    let bestIn = null;
    for (let i = 0; i < pts.length; i++) for (let j = i + 2; j < pts.length; j++) {
      const l = { px: pts[i].x, py: pts[i].y, dx: pts[j].x - pts[i].x, dy: pts[j].y - pts[i].y }, n = Math.hypot(l.dx, l.dy) || 1; l.dx /= n; l.dy /= n;
      const inl = pts.filter(p => Math.abs((p.x - l.px) * -l.dy + (p.y - l.py) * l.dx) <= tol);
      if (!bestIn || inl.length > bestIn.length) bestIn = inl;
    }
    if (!bestIn || bestIn.length < Math.max(6, pts.length * 0.35)) return null;
    lines.push(fitLine(bestIn));
  }
  const out = [];
  for (let i = 0; i < 4; i++) { const p = meet(lines[(i + 3) % 4], lines[i]); if (!p) return null; out.push(p); }
  const pad = Math.min(gw, gh) * 0.02;
  if (out.some(p => p.x < -pad || p.y < -pad || p.x > gw + pad || p.y > gh + pad)) return null;
  const r = quadArea(out) / Math.max(1, quadArea(corners));
  if (r < 0.7 || r > 1.45) return null;
  return out.map(p => ({ x: Math.max(0, Math.min(gw, p.x)), y: Math.max(0, Math.min(gh, p.y)) }));
}
function fitLine(pts) {   // total least squares
  const n = pts.length; let ax = 0, ay = 0; for (const p of pts) { ax += p.x; ay += p.y; } ax /= n; ay /= n;
  let sxx = 0, syy = 0, sxy = 0; for (const p of pts) { const X = p.x - ax, Y = p.y - ay; sxx += X * X; syy += Y * Y; sxy += X * Y; }
  const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { px: ax, py: ay, dx: Math.cos(ang), dy: Math.sin(ang) };
}
function meet(a, b) {
  const den = a.dx * b.dy - a.dy * b.dx; if (Math.abs(den) < 1e-6) return null;
  const t = ((b.px - a.px) * b.dy - (b.py - a.py) * b.dx) / den;
  return { x: a.px + a.dx * t, y: a.py + a.dy * t };
}
// The page's corners in the photo, or null when they can't be found with confidence (then the photo is left alone)
function findPage(data, W, H) {
  const g = grayGrid(data, W, H), q = detect(g.gray, g.gw, g.gh);
  if (!q) return null;
  let c = q.corners, sc = q.contrast;
  for (let i = 0; i < 2; i++) { const r = refine(c, g.gray, g.gw, g.gh); if (!r) break; c = r; }
  sc = contrast(c, g.gray, g.gw, g.gh);
  if (sc.min < 18) return null;   // a side that barely shows: likely not the paper's edge
  // pull each corner 1% toward the middle so a curled edge doesn't leave a dark sliver of background around the page
  let mx = 0, my = 0; for (const p of c) { mx += p.x; my += p.y; } mx /= 4; my /= 4;
  c = c.map(p => ({ x: p.x + (mx - p.x) * 0.012, y: p.y + (my - p.y) * 0.012 }));
  return c.map(p => ({ x: Math.max(0, Math.min(W, p.x / g.scl)), y: Math.max(0, Math.min(H, p.y / g.scl)) }));
}

// ---------- squaring up + clean-up (driver app: buildFlat, flattenQuad, autoEnhance) ----------
function quadIsStraight(c) {
  const xs = c.map(p => p.x), ys = c.map(p => p.y);
  const bbox = Math.max(1, (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys)));
  return quadArea(c) / bbox >= 0.985;
}
function cropAxisAligned(src, W, H, c) {
  const xs = c.map(p => p.x), ys = c.map(p => p.y);
  const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(W, Math.ceil(Math.max(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(H, Math.ceil(Math.max(...ys)));
  const cw = Math.max(1, x1 - x0), ch = Math.max(1, y1 - y0), out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) out.set(src.subarray(((y + y0) * W + x0) * 4, ((y + y0) * W + x0 + cw) * 4), y * cw * 4);
  return { data: out, w: cw, h: ch };
}
function solve8(M, v) {
  const n = 8, A = M.map((r, i) => r.concat([v[i]]));
  for (let col = 0; col < n; col++) {
    let piv = col, mx = Math.abs(A[col][col]);
    for (let r = col + 1; r < n; r++) if (Math.abs(A[r][col]) > mx) { mx = Math.abs(A[r][col]); piv = r; }
    if (mx < 1e-12) continue;
    [A[col], A[piv]] = [A[piv], A[col]]; const pv = A[col][col];
    for (let r = 0; r < n; r++) { if (r === col) continue; const f = A[r][col] / pv; if (!f) continue; for (let c = col; c <= n; c++) A[r][c] -= f * A[col][c]; }
  }
  return A.map((r, i) => Math.abs(r[i]) < 1e-12 ? 0 : r[n] / r[i]);
}
function computeH(A, B) {
  const M = [], v = [];
  for (let i = 0; i < 4; i++) { const { x: Ax, y: Ay } = A[i], { x: Bx, y: By } = B[i];
    M.push([Ax, Ay, 1, 0, 0, 0, -Ax * Bx, -Ay * Bx]); v.push(Bx);
    M.push([0, 0, 0, Ax, Ay, 1, -Ax * By, -Ay * By]); v.push(By); }
  const h = solve8(M, v); return [...h, 1];
}
function flatten(src, W, H, c) {
  const [TL, TR, BR, BL] = c;
  let outW = Math.max(1, Math.round(Math.max(distPt(TL, TR), distPt(BL, BR))));
  let outH = Math.max(1, Math.round(Math.max(distPt(TL, BL), distPt(TR, BR))));
  const sc = Math.min(1, 3100 / Math.max(outW, outH)); outW = Math.max(1, Math.round(outW * sc)); outH = Math.max(1, Math.round(outH * sc));
  const Hm = computeH([{ x: 0, y: 0 }, { x: outW, y: 0 }, { x: outW, y: outH }, { x: 0, y: outH }], [TL, TR, BR, BL]);
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) for (let x = 0; x < outW; x++) {
    const d = Hm[6] * x + Hm[7] * y + Hm[8], sx = (Hm[0] * x + Hm[1] * y + Hm[2]) / d, sy = (Hm[3] * x + Hm[4] * y + Hm[5]) / d, o = (y * outW + x) * 4;
    if (sx >= 0 && sx < W - 1 && sy >= 0 && sy < H - 1) {
      const x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0, i00 = (y0 * W + x0) * 4, i10 = i00 + 4, i01 = i00 + W * 4, i11 = i01 + 4;
      for (let ch = 0; ch < 3; ch++) { const aa = src[i00 + ch] * (1 - fx) + src[i10 + ch] * fx, bb = src[i01 + ch] * (1 - fx) + src[i11 + ch] * fx; out[o + ch] = aa * (1 - fy) + bb * fy; }
      out[o + 3] = 255;
    } else { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 255; }
  }
  return { data: out, w: outW, h: outH };
}
function unsharp(d, w, h, amount) {
  if (w < 3 || h < 3) return;
  const src = new Uint8ClampedArray(d), kw = w * 4;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const o = (y * w + x) * 4;
    for (let ch = 0; ch < 3; ch++) { const c = o + ch;
      const blur = (src[c - 4] + src[c + 4] + src[c - kw] + src[c + kw] + src[c - kw - 4] + src[c - kw + 4] + src[c + kw - 4] + src[c + kw + 4] + src[c]) / 9;
      const val = src[c] + amount * (src[c] - blur); d[c] = val < 0 ? 0 : (val > 255 ? 255 : val); } }
}
function pct(hist, n, p) { const t = n * p; let acc = 0; for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= t) return i; } return 255; }
// Even out the light: a phone photo of paper is darker where the hand/phone shades it and tinted by the room light
// (12/15: TEST-121526 came out with a purple-gray shadow down one side). Estimate the paper's own color in blocks
// (the 90th-percentile brightness of each channel: the paper, not the text), widen it over dense text, smooth it, and
// divide it out, so the paper becomes even white in every corner and the shadow and tint go. Same as the driver app.
function flattenLight(src, w, h) {
  const B = Math.max(16, Math.round(Math.max(w, h) / 48)), gw = Math.ceil(w / B), gh = Math.ceil(h / B);
  let bg = new Float32Array(gw * gh * 3); const hist = new Uint32Array(256);
  for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) for (let ch = 0; ch < 3; ch++) {
    hist.fill(0); let n = 0;
    for (let y = by * B; y < Math.min(h, by * B + B); y += 2) for (let x = bx * B; x < Math.min(w, bx * B + B); x += 2) { hist[src[(y * w + x) * 4 + ch]]++; n++; }
    bg[(by * gw + bx) * 3 + ch] = pct(hist, n, 0.9);
  }
  const pass = (useMax) => { const o = new Float32Array(bg.length);
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) for (let ch = 0; ch < 3; ch++) { let m = 0, s = 0, c = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xx = x + dx; if (yy < 0 || xx < 0 || yy >= gh || xx >= gw) continue;
        const v = bg[(yy * gw + xx) * 3 + ch]; if (v > m) m = v; s += v; c++; }
      o[(y * gw + x) * 3 + ch] = useMax ? m : s / c; }
    bg = o; };
  pass(true); pass(false); pass(false);
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) { const gy = Math.min(gh - 1, Math.max(0, (y + 0.5) / B - 0.5)), y0 = Math.floor(gy), y1 = Math.min(gh - 1, y0 + 1), fy = gy - y0;
    for (let x = 0; x < w; x++) { const gx = Math.min(gw - 1, Math.max(0, (x + 0.5) / B - 0.5)), x0 = Math.floor(gx), x1 = Math.min(gw - 1, x0 + 1), fx = gx - x0, o = (y * w + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const b = (bg[(y0 * gw + x0) * 3 + ch] * (1 - fx) + bg[(y0 * gw + x1) * 3 + ch] * fx) * (1 - fy) + (bg[(y1 * gw + x0) * 3 + ch] * (1 - fx) + bg[(y1 * gw + x1) * 3 + ch] * fx) * fy;
        d[o + ch] = src[o + ch] * 255 / Math.max(b, 48); }
      d[o + 3] = 255; } }
  return d;
}
// Even out the light, then stretch the darkest 2% to black and near-white paper to white (with its leftover tint
// taken out, so the page reads like a scan), and sharpen, like the app's "Auto". Ink colors (blue signatures, red
// stamps) are darker than the paper and keep their color.
function enhance(src0, w, h) {
  const src = flattenLight(src0, w, h);
  const n = w * h, hist = new Uint32Array(256), d = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) { const o = i * 4; hist[(0.299 * src[o] + 0.587 * src[o + 1] + 0.114 * src[o + 2]) | 0]++; }
  let lo = pct(hist, n, 0.02); const hi = 232; if (lo >= hi - 40) lo = 0; const range = hi - lo;
  for (let i = 0; i < n; i++) { const o = i * 4, L = 0.299 * src[o] + 0.587 * src[o + 1] + 0.114 * src[o + 2], gray = L > 170 ? Math.min(1, (L - 170) / 50) : 0;
    for (let ch = 0; ch < 3; ch++) { const v = Math.min(1, Math.max(0, (src[o + ch] * (1 - gray) + L * gray - lo) / range)); d[o + ch] = 255 * Math.pow(v, 0.85); }
    d[o + 3] = 255; }
  unsharp(d, w, h, 0.9);
  return d;
}

// One photo (JPEG bytes) -> the cleaned-up page as JPEG bytes, or null to leave it as it is
function cleanPhoto(jpg) {
  const size = jpegSize(jpg, true);
  if (!size || size.w * size.h > MAX_PIXELS) return null;   // unreadable or too big to decode safely: leave it
  if (Math.max(size.w, size.h) < 500) return null;   // too small to be a phone photo of a page
  if (!enoughMemory(photoCost(size.w, size.h, size.planes))) return null;   // not enough room right now: leave it as it came
  // work at most WORK_PX on the long side, like the app
  let img;
  try { img = decodeSmall(jpg); } catch (e) { return null; }
  if (!img) return null;
  const { data, W, H } = img;
  const corners = findPage(data, W, H);
  if (!corners) return null;
  const flat = quadIsStraight(corners) ? cropAxisAligned(data, W, H, corners) : flatten(data, W, H, corners);
  if (flat.w < 200 || flat.h < 200) return null;
  const out = jpeg.encode({ data: Buffer.from(enhance(flat.data, flat.w, flat.h).buffer), width: flat.w, height: flat.h }, 88).data;
  return { jpg: out, w: flat.w, h: flat.h, corners };
}

// ---------- PDFs ----------
const nameOf = v => (v ? v.toString() : '');
// The one photo a page shows, when the page is nothing but a photo (no text, one JPEG image); else null
function photoOnPage(page) {
  const res = page.node.Resources && page.node.Resources();
  if (!res) return null;
  const fonts = res.lookup(PDFName.of('Font'));
  if (fonts instanceof PDFDict && fonts.keys().length) return null;   // has text: a real scan or a typed page
  const xo = res.lookup(PDFName.of('XObject'));
  if (!(xo instanceof PDFDict)) return null;
  const imgs = [];
  for (const k of xo.keys()) {
    const s = xo.lookup(k);
    if (!(s instanceof PDFRawStream)) return null;   // a form or anything else on the page: leave it
    if (nameOf(s.dict.get(PDFName.of('Subtype'))) !== '/Image') return null;
    imgs.push(s);
  }
  if (imgs.length !== 1) return null;
  const s = imgs[0], filt = nameOf(s.dict.get(PDFName.of('Filter'))).replace(/[[\]\s]/g, '');
  if (filt !== '/DCTDecode' || s.dict.get(PDFName.of('SMask')) || s.dict.get(PDFName.of('Mask'))) return null;
  return Buffer.from(s.contents);
}

// A PDF as it came in -> { bytes, cleaned: number of pages cleaned } (bytes is the input when nothing changed)
async function cleanPdf(buf, opts) {
  try { return await cleanPdfInner(buf, opts); } catch (e) { return { bytes: buf, cleaned: 0 }; }   // anything odd: as it came
}
async function cleanPdfInner(buf, { maxPages = 10 } = {}) {
  if (!buf || buf.length > MAX_PDF_BYTES) return { bytes: buf, cleaned: 0 };
  const src = await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false });
  const pages = src.getPages();
  if (!pages.length || pages.length > maxPages) return { bytes: buf, cleaned: 0 };
  const fixed = pages.map(p => { const jpg = photoOnPage(p); return jpg ? cleanPhoto(jpg) : null; });
  const cleaned = fixed.filter(Boolean).length;
  if (!cleaned) return { bytes: buf, cleaned: 0 };
  const out = await PDFDocument.create();
  for (let i = 0; i < pages.length; i++) {
    const f = fixed[i];
    if (!f) { const [cp] = await out.copyPages(src, [i]); out.addPage(cp); continue; }
    // a letter page (landscape when the paper is wider than tall) with the cleaned page centered, 18 pt margin
    const land = f.w > f.h, PW = land ? 792 : 612, PH = land ? 612 : 792, M = 18;
    const img = await out.embedJpg(f.jpg), sc = Math.min((PW - 2 * M) / f.w, (PH - 2 * M) / f.h);
    const page = out.addPage([PW, PH]), w = f.w * sc, h = f.h * sc;
    page.drawImage(img, { x: (PW - w) / 2, y: (PH - h) / 2, width: w, height: h });
    const rot = pages[i].getRotation().angle; if (rot) page.setRotation(pages[i].getRotation());
  }
  return { bytes: Buffer.from(await out.save()), cleaned };
}

// Run it on a worker thread so a big photo doesn't hold up everyone else's requests. One worker at a time: the others
// wait their turn, and when MAX_WAITING are already waiting the document is filed as it came. Gives up after
// `timeoutMs` (also filed as it came).
const MAX_WAITING = 3;
let running = false;
const waiting = [];
function cleanPdfInWorker(buf, opts = {}) {
  return inTurn(() => runWorker({ buf }, opts), { bytes: buf, cleaned: 0, error: 'busy' });
}
// One photo (JPEG bytes) on the worker, in the same line as the PDFs: { jpg } when a page was found and cleaned, else {}
function cleanPhotoInWorker(jpg, opts = {}) {
  return inTurn(() => runWorker({ jpg }, opts), { error: 'busy' });
}
function inTurn(job, busy) {
  return new Promise(resolve => {
    if (running && waiting.length >= MAX_WAITING) return resolve(busy);
    const go = () => {
      running = true;
      job().then(r => {
        running = false;
        const next = waiting.shift();
        if (next) next();
        resolve(r);
      });
    };
    if (running) waiting.push(go); else go();
  });
}
function runWorker(data, { timeoutMs = 25000 } = {}) {
  const { Worker } = require('worker_threads');
  const buf = data.buf, photo = !!data.jpg;
  const none = error => (photo ? { error } : { bytes: buf, cleaned: 0, error });
  return new Promise(resolve => {
    let done = false, w;
    const finish = r => { if (done) return; done = true; clearTimeout(t); try { w && w.terminate(); } catch (e) {} resolve(r); };
    const t = setTimeout(() => finish(none('took too long')), timeoutMs);
    try {
      w = new Worker(__filename, { workerData: data, resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 } });
      w.on('message', m => finish(photo ? (m && m.jpg ? { jpg: Buffer.from(m.jpg) } : {})
        : (m && m.bytes ? { bytes: Buffer.from(m.bytes), cleaned: m.cleaned } : { bytes: buf, cleaned: 0 })));
      w.on('error', e => finish(none(e.message)));
      w.on('exit', () => finish(none()));
    } catch (e) { finish(none(e.message)); }
  });
}

const wt = require('worker_threads');
if (!wt.isMainThread && wt.workerData && wt.workerData.jpg) {
  let out = null; try { const r = cleanPhoto(Buffer.from(wt.workerData.jpg)); out = r ? r.jpg : null; } catch (e) {}
  wt.parentPort.postMessage({ jpg: out });
} else if (!wt.isMainThread && wt.workerData && wt.workerData.buf) {
  cleanPdf(Buffer.from(wt.workerData.buf)).then(r => wt.parentPort.postMessage({ bytes: r.cleaned ? r.bytes : null, cleaned: r.cleaned }))
    .catch(() => wt.parentPort.postMessage({ bytes: null, cleaned: 0 }));
}

module.exports = { cleanPdf, cleanPdfInWorker, cleanPhoto, cleanPhotoInWorker, findPage, _t: { grayGrid, detect, refine, contrast, photoOnPage, jpegSize, photoCost, MAX_PIXELS, enhance } };
