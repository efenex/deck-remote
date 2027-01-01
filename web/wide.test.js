// The layout for a tablet: what a key does, and that the rules for it cannot reach a phone.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, f));
const W = (() => { try { return require('./wide.js'); } catch (_) { return {}; } })();

const press = (key, o = {}, c = {}) => W.action(Object.assign({ key }, o), c);

test('a key moves, opens, closes or goes to the field', () => {
  assert.deepEqual(['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape', 'r', 'x', ' '].map((k) => press(k)),
    ['down', 'up', 'left', 'right', 'open', 'close', 'write', '', '']);
});

test('in a field a key is a letter; only Escape leaves it', () => {
  for (const k of ['ArrowDown', 'Enter', 'r']) assert.equal(press(k, {}, { typing: true }), '');
  assert.equal(press('Escape', {}, { typing: true }), 'blur');
});

test('a button that has the focus keeps its Enter, and a key held down opens nothing', () => {
  assert.equal(press('Enter', {}, { onControl: true }), '');
  assert.equal(press('Enter', { repeat: true }), '');
  assert.equal(press('r', { repeat: true }), '');
  assert.equal(press('ArrowDown', { repeat: true }), 'down');
});

test('no key works behind a question, a run or an open page, nor with Ctrl, Alt, Shift or the other one', () => {
  for (const k of ['ArrowDown', 'Enter', 'Escape', 'r']) {
    assert.equal(press(k, {}, { busy: true }), '');
    for (const m of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey', 'isComposing', 'defaultPrevented']) assert.equal(press(k, { [m]: true }), '', k + ' ' + m);
  }
});

test('step: the first one when none is marked, and it stops at both ends', () => {
  const ids = ['a', 'b', 'c'];
  assert.deepEqual([W.step(ids, '', 1), W.step(ids, '', -1), W.step(ids, 'a', 1), W.step(ids, 'a', -1), W.step(ids, 'c', 1), W.step(ids, 'gone', 1), W.step([], 'a', 1)], ['a', 'a', 'b', 'a', 'c', 'a', '']);
});

test('every rule for a tablet stands in a block that no phone reaches, at the end of the style sheet', () => {
  const css = String(read('index.html')), at = css.indexOf('/* ===== tablet');
  assert.ok(at > 0, 'no tablet rules');
  const rest = css.slice(at, css.indexOf('</style>')).replace(/\/\*[\s\S]*?\*\//g, '');
  const heads = []; let depth = 0, from = 0;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '{' && depth++ === 0) heads.push(rest.slice(from, i).trim());
    if (rest[i] === '}' && --depth === 0) from = i + 1;
  }
  assert.deepEqual(heads, ['@media ' + W.TABLET, '@media ' + W.MEDIA]);
  assert.equal(rest.slice(from).trim(), '');
  // the widest phone on its side is 956x440, the largest upright 440x956
  const fits = (q, w, h) => q.split(',').some((p) => [...p.matchAll(/min-(width|height):(\d+)px/g)].every((m) => (m[1] === 'width' ? w : h) >= Number(m[2])));
  for (const [w, h] of [[375, 812], [430, 932], [440, 956], [932, 430], [956, 440]]) assert.deepEqual([fits(W.TABLET, w, h), fits(W.MEDIA, w, h)], [false, false], w + 'x' + h);
  assert.deepEqual([[1280, 800], [800, 1280]].map(([w, h]) => [fits(W.TABLET, w, h), fits(W.MEDIA, w, h)]), [[true, true], [true, false]]);
});

test('wide.js is loaded before app.js and kept for a start without a connection', () => {
  assert.match(String(read('index.html')), /<script src="\/wide\.js\?v=\d+"><\/script>[\s\S]*<script src="\/app\.js/);
  assert.match(String(read('sw.js')), /'\/wide\.js\?v=\d+'/);
});

test('manifest: both directions, real PNG icons, and shortcuts to pages that exist', () => {
  const m = JSON.parse(read('manifest.webmanifest'));
  assert.equal(m.orientation, 'any');
  const png = (src) => { const b = read('.' + src); assert.equal(b.toString('latin1', 1, 4), 'PNG'); return { size: b.readUInt32BE(16) + 'x' + b.readUInt32BE(20), alpha: [4, 6].includes(b[25]) }; };
  const pngs = m.icons.filter((i) => i.type === 'image/png');
  pngs.concat(m.shortcuts.flatMap((s) => s.icons)).forEach((i) => assert.equal(png(i.src).size, i.sizes, i.src));
  assert.deepEqual(pngs.map((i) => i.sizes + ' ' + i.purpose), ['192x192 any', '512x512 any', '512x512 maskable']);
  assert.equal(png(pngs[2].src).alpha, false, 'a maskable icon is filled to its edge');
  assert.ok(m.icons.every((i) => !/ /.test(i.purpose)));
  assert.deepEqual(m.shortcuts.map((s) => s.url), ['/?tab=tower', '/?tab=inbox']);
});
