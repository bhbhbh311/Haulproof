// Turns a HEIC photo into a JPEG on the driver's phone. Chrome and Samsung Internet on Android can't open HEIC, which
// some phones save by default (James Warren, PO 125983, 12/23/26: 11 tries, none opened). Runs as a worker so the
// screen doesn't freeze, and is only downloaded when a phone hands over a HEIC it can't open.
/* global libheif, importScripts, OffscreenCanvas */
importScripts('/vendor/libheif-1.23.7.js');
var MAX = 3000;   // longest side kept: the same size the scan editor works at
self.onmessage = async function (e) {
  try {
    var lib = libheif(), images = new lib.HeifDecoder().decode(new Uint8Array(e.data));
    if (!images || !images.length) throw new Error('no picture in the file');
    var im = images.filter(function (i) { return i.is_primary(); })[0] || images[0], w = im.get_width(), h = im.get_height();
    var full = new OffscreenCanvas(w, h), g = full.getContext('2d'), px = g.createImageData(w, h);
    await new Promise(function (ok, no) { im.display(px, function (d) { d ? ok() : no(new Error('could not be decoded')); }); });
    g.putImageData(px, 0, 0); px = null;
    var s = Math.min(1, MAX / Math.max(w, h)), out = full;
    if (s < 1) {
      out = new OffscreenCanvas(Math.round(w * s), Math.round(h * s));
      var o = out.getContext('2d'); o.imageSmoothingQuality = 'high'; o.drawImage(full, 0, 0, out.width, out.height);
    }
    self.postMessage({ jpeg: await out.convertToBlob({ type: 'image/jpeg', quality: 0.92 }) });
  } catch (err) { self.postMessage({ error: String((err && err.message) || err) }); }
};
