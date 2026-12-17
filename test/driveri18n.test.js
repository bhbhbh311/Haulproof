// Driver app languages: the phrase list in haulproof_driver.html (<script id="hp-i18n">) and the translator that
// swaps on-screen English for Spanish or Russian. Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'haulproof_driver.html'), 'utf8');
const src = (/<script id="hp-i18n">([\s\S]*?)<\/script>/.exec(html) || [])[1];

// Run the translator with just enough of a browser around it (no page: only the word lookups are tested here).
function load(lang) {
  const store = { hp_lang: lang };
  const el = () => ({ setAttribute() {}, getAttribute() { return null; }, hasAttribute() { return false }, addEventListener() {}, set value(v) {}, set textContent(v) {} });
  const win = { navigator: { language: 'en-US' }, localStorage: { getItem: k => store[k] || null, setItem: (k, v) => { store[k] = v; } },
    alert() {}, confirm() { return true; }, prompt() {} };
  win.window = win;
  win.document = { readyState: 'complete', documentElement: el(), body: null, getElementById: () => null, addEventListener() {} };
  vm.createContext(win); vm.runInContext(src, win);
  return win;
}

test('every phrase has a Spanish and a Russian version, and keeps its leading emoji', () => {
  assert.ok(src, 'the driver app has its language script');
  const w = load('en'), D = w.HP_I18N, keys = Object.keys(D);
  assert.ok(keys.length > 500, 'the screens are covered (' + keys.length + ' phrases)');
  for (const k of keys) {
    const v = D[k];
    assert.ok(Array.isArray(v) && v.length === 2 && v[0] && v[1], 'two translations: ' + k);
    const emo = /^[\p{Extended_Pictographic}\uFE0F\u200D＋●○✓✕✎]+/u.exec(k);
    if (emo) for (const t of v) assert.ok(t.startsWith(emo[0]), 'keeps the emoji: ' + k + ' → ' + t);
  }
  assert.ok(/<select id="langSel"/.test(html) && /value="es">Español/.test(html) && /value="ru">Русский/.test(html), 'the 🌐 picker is in the top bar');
});

test('the translator: whole phrases, built-up lines, and load data left alone', () => {
  const es = load('es'), ru = load('ru'), en = load('en');
  assert.equal(es.hpT('Pickup complete'), 'Recogida completa');
  assert.equal(ru.hpT('Pickup complete'), 'Погрузка завершена');
  assert.equal(es.hpT('  Your loads \n'), '  Sus cargas \n', 'spacing around the words is kept');
  assert.equal(es.hpT('Stop 2 of 3'), 'Parada 2 de 3');
  assert.equal(ru.hpT('Stop 2 of 3'), 'Остановка 2 из 3');
  assert.equal(es.hpT('✓ Picked up 10:32 AM'), '✓ Recogido 10:32 AM');
  assert.equal(es.hpT('Pickup recorded · 10:32 AM'), 'Recogida registrada · 10:32 AM');
  assert.equal(es.hpT('Good morning, Mark'), 'Buenos días, Mark');
  // names, places and numbers dispatch typed never change, even with an English word inside
  assert.equal(es.hpT('TRUCK STOP INC'), 'TRUCK STOP INC');
  assert.equal(es.hpT('Stop & Shop Distribution'), 'Stop & Shop Distribution');
  assert.equal(es.hpT('St Joseph, MO'), 'St Joseph, MO');
  assert.equal(es.hpT('BATCH#20053-1'), 'BATCH#20053-1');
  assert.equal(en.hpT('Pickup complete'), 'Pickup complete', 'English stays English');
});
