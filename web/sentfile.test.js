'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('./sentfile.js');

// Minimal DOM double: enough for cardEl.
function fakeDoc() {
  const mk = (tag) => ({
    tag, className: '', textContent: '', dataset: {}, children: [], type: '',
    appendChild(c) { this.children.push(c); return c; },
  });
  return { createElement: mk };
}
function texts(n, out = []) { if (n.textContent) out.push(n.textContent); n.children.forEach((c) => texts(c, out)); return out; }
function find(n, cls) { if ((n.className || '').split(' ').includes(cls)) return [n]; return n.children.flatMap((c) => find(c, cls)); }

const notDelivered = {
  id: 'toolu_A', host: 'blackbird', caption: 'blind sheet', ts: 1765440000,
  files: [{ name: 'sheet.html', path: '/tmp/s/sheet.html', size: 32467575, delivered: false, reason: '31.0 MiB exceeds the 30 MiB upload limit', openable: false, why: 'larger than the 30 MiB serve cap' }],
};
const multi = {
  id: 'toolu_B', host: 'blackbird',
  files: [
    { name: 'a.png', path: '/r/a.png', size: 2048, delivered: true, openable: true, kind: 'image' },
    { name: 'b.html', path: '/tmp/b.html', size: 10, delivered: true, openable: false, why: 'outside the allowed roots' },
  ],
};

test('a not-delivered card shows name, size, caption, reason and where the file lives', () => {
  const c = S.cardEl(fakeDoc(), notDelivered, 'sess-1', () => '08:52');
  const t = texts(c);
  assert.ok(t.includes('sheet.html'));
  assert.ok(t.includes('31 MiB'));
  assert.ok(t.includes('blind sheet'));
  assert.ok(t.includes('08:52'));
  assert.ok(t.includes('not delivered: 31.0 MiB exceeds the 30 MiB upload limit'));
  assert.ok(t.includes('on blackbird: /tmp/s/sheet.html — larger than the 30 MiB serve cap'));
  assert.equal(find(c, 'sf-open').length, 0);
  assert.equal(S.summary(notDelivered), 'Sent a file · not delivered');
});

test('a multi-file card offers Open only for openable files and carries ids, never a path', () => {
  const c = S.cardEl(fakeDoc(), multi, 'sess-1', null);
  const btns = find(c, 'sf-open');
  assert.equal(btns.length, 1);
  assert.deepEqual(btns[0].dataset, { sfSession: 'sess-1', sfCard: 'toolu_B', sfIndex: '0' });
  assert.ok(texts(c).includes('on blackbird: /tmp/b.html — outside the allowed roots'));
  assert.equal(S.summary(multi), 'Sent 2 files');
  // Caption-less: no caption row.
  assert.equal(find(c, 'sf-caption').length, 0);
});

test('a card without a session (inbox entry of an unlisted session) shows where, not Open', () => {
  const c = S.cardEl(fakeDoc(), multi, '', null);
  assert.equal(find(c, 'sf-open').length, 0);
});

test('humanSize', () => {
  assert.equal(S.humanSize(0), '');
  assert.equal(S.humanSize(512), '512 B');
  assert.equal(S.humanSize(1536), '1.5 KiB');
  assert.equal(S.humanSize(13945839), '13.3 MiB');
});

test('the storage bridge accepts bounded string writes only', () => {
  let st = S.applyStore({}, 'dp-qimg21', '{"a":1}');
  assert.deepEqual(st, { 'dp-qimg21': '{"a":1}' });
  st = S.applyStore(st, 'dp-qimg21', null);
  assert.deepEqual(st, {});
  assert.equal(S.applyStore({}, '', 'x'), null);
  assert.equal(S.applyStore({}, 'k', 5), null);
  assert.equal(S.applyStore({}, 'x'.repeat(300), 'v'), null);
  assert.equal(S.applyStore({}, 'k', 'v'.repeat(S.STORE_MAX)), null);
  const ls = new Map();
  const fake = { getItem: (k) => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, v) };
  S.saveStore(fake, '/r/sheet.html', { k: 'v' });
  assert.deepEqual(S.loadStore(fake, '/r/sheet.html'), { k: 'v' });
  assert.deepEqual(S.loadStore(fake, '/other'), {});
  assert.ok([...ls.keys()].every((k) => k.startsWith('dr.sentfile.store:')));
  assert.equal(S.seedName({ k: 'v' }), 'drs:{"k":"v"}');
});

test('only the viewer frame may message, and only the two shim shapes', () => {
  const frame = {};
  assert.equal(S.checkMessage({ source: {}, data: { drSentfile: 'store', key: 'k', value: 'v' } }, frame), null);
  assert.equal(S.checkMessage({ source: frame, data: { drSentfile: 'token' } }, frame), null);
  assert.equal(S.checkMessage({ source: frame, data: 'x' }, frame), null);
  assert.equal(S.checkMessage({ source: frame, data: { drSentfile: 'store' } }, null), null);
  assert.ok(S.checkMessage({ source: frame, data: { drSentfile: 'store', key: 'k', value: 'v' } }, frame));
  const blob = new Blob(['{}'], { type: 'application/json' });
  const m = S.checkMessage({ source: frame, data: { drSentfile: 'download', name: '../x/scores.json', blob } }, frame);
  assert.equal(m.name, '.._x_scores.json'.replace(/^\.+/, ''));
  assert.equal(S.checkMessage({ source: frame, data: { drSentfile: 'download', name: 'a', blob: 'nope' } }, frame), null);
});
