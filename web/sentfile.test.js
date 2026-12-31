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

test('partial delivery has one status label and still counts as a failure', () => {
  for (const reason of ['partly delivered', 'partly delivered: viewer offline']) {
    const file = { delivered: false, partial: true, reason };
    const card = { files: [file] };
    assert.deepEqual(S.fileStatus(card, file), { ok: false, text: reason });
    assert.equal(S.summary(card), 'Sent a file · not delivered');
  }
});

test('ordinary failures keep their label and display reason text literally', () => {
  for (const reason of ['partly delivered', 'partly delivered: <b>offline</b>']) {
    const file = { delivered: false, reason };
    const card = { files: [file] };
    const [status] = find(S.cardEl(fakeDoc(), card), 'sf-status');
    assert.equal(status.textContent, 'not delivered: ' + reason);
    assert.equal(status.className, 'sf-status bad');
  }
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
  assert.equal(S.applyStore({}, 'k', 'v'.repeat(S.FILE_MAX)), null);
  const ls = new Map();
  const fake = { getItem: (k) => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, v) };
  S.saveStore(fake, '/r/sheet.html', { k: 'v' });
  assert.deepEqual(S.loadStore(fake, '/r/sheet.html'), { k: 'v' });
  assert.deepEqual(S.loadStore(fake, '/other'), {});
  assert.ok([...ls.keys()].every((k) => k.startsWith('dr.sentfile.')));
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

// ---- review round 2 ----

function memLS(quotaChars) {
  const m = new Map();
  const used = () => [...m].reduce((n, [k, v]) => n + k.length + v.length, 0);
  return {
    m,
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem(k, v) {
      v = String(v);
      const prev = m.has(k) ? k.length + m.get(k).length : 0;
      if (quotaChars && used() - prev + k.length + v.length > quotaChars) { const e = new Error('QuotaExceededError'); e.name = 'QuotaExceededError'; throw e; }
      m.set(k, v);
    },
    removeItem: (k) => m.delete(k),
  };
}

test('sent-file stores share one total budget and evict the least recently used file', () => {
  const ls = memLS(0);
  const big = 'x'.repeat(200 * 1024);
  let now = 1000;
  for (let i = 0; i < 8; i++) {
    assert.ok(S.saveStore(ls, '/r/f' + i + '.html', { k: big }, now++), 'save ' + i);
  }
  const total = [...ls.m].filter(([k]) => k.startsWith('dr.sentfile.store:')).reduce((n, [, v]) => n + v.length, 0);
  assert.ok(total <= S.TOTAL_MAX, 'total ' + total + ' within ' + S.TOTAL_MAX);
  assert.equal(ls.getItem(S.storeKey('/r/f0.html')), null, 'oldest evicted');
  assert.notEqual(ls.getItem(S.storeKey('/r/f7.html')), null, 'newest kept');
  // Using a file refreshes it: f3 survives the next save, f4 goes.
  const survivors = [...ls.m.keys()].filter((k) => k.startsWith('dr.sentfile.store:')).map((k) => k.slice(18)).sort();
  const oldest = survivors[0];
  S.loadStore(ls, oldest, now++);
  S.saveStore(ls, '/r/new.html', { k: big }, now++);
  assert.notEqual(ls.getItem(S.storeKey(oldest)), null, 'recently loaded kept');
});

test('a per-file cap, and an empty path is refused', () => {
  assert.ok(S.FILE_MAX <= 256 * 1024);
  assert.equal(S.applyStore({}, 'k', 'v'.repeat(S.FILE_MAX)), null);
  assert.equal(S.saveStore(memLS(0), '', { k: 'v' }), false);
});

test('the app token write survives a full quota by dropping sent-file stores first', () => {
  const ls = memLS(4000);
  ls.setItem('dr.sentfile.store:/r/a.html', 'y'.repeat(3000));
  ls.setItem('dr.sentfile.index', '{"/r/a.html":1}');
  assert.throws(() => ls.setItem('deck_remote_token', 't'.repeat(2000)));
  assert.equal(S.safeSet(ls, 'deck_remote_token', 't'.repeat(2000)), true);
  assert.equal(ls.getItem('deck_remote_token').length, 2000);
  assert.equal(ls.getItem('dr.sentfile.store:/r/a.html'), null);
  // Nothing left to drop: reports failure instead of throwing.
  assert.equal(S.safeSet(memLS(10), 'deck_remote_token', 'z'.repeat(50)), false);
});

test('a downloaded blob is re-typed as application/octet-stream', () => {
  const frame = {};
  const blob = new Blob(['<script>x</script>'], { type: 'text/html' });
  const m = S.checkMessage({ source: frame, data: { drSentfile: 'download', name: 'a.html', blob } }, frame);
  assert.equal(m.blob.type, 'application/octet-stream');
  assert.equal(m.blob.size, blob.size);
});

test('a file the server will not open loses its button and says why; a phone without the right keeps it', () => {
  const card = { ...JSON.parse(JSON.stringify(multi)), host: 'box' };
  const err = (status, message) => Object.assign(new Error(message), { status });
  for (const e of [err(403, 'device may not read documents'), err(401, 'Unauthorized'), new Error('offline'), err(502, 'proxy')]) assert.equal(S.refused(card, 0, e), false);
  assert.equal(S.refused(card, 7, err(404, 'x')), false);
  assert.equal(S.refused(null, 0, err(404, 'x')), false);
  assert.equal(find(S.cardEl(fakeDoc(), card, 'sess-1', null), 'sf-open').length, 1);
  assert.equal(S.refused(card, 0, err(404, 'the file is no longer there')), true);
  const c = S.cardEl(fakeDoc(), card, 'sess-1', null);
  assert.equal(find(c, 'sf-open').length, 0);
  assert.ok(texts(c).includes('on box: /r/a.png — the file is no longer there'));
});

test('what a file opens as: no link and no tab in the home-screen app, no share button without a share sheet', () => {
  const row = (kind, home, share) => { const p = S.plan(kind, home, share); return ['link', 'tab', 'get', 'save', 'share'].filter((k) => p[k]).join(' '); };
  // the home-screen app: nothing may leave the window
  for (const kind of ['download', 'video', 'audio', 'image', 'pdf', 'text']) assert.equal(row(kind, true, true), 'get share', kind);
  assert.equal(row('download', true, false), 'get'); // no way to pass it on: the bar says so
  // a browser without a share sheet: a download as it was, a film with Save beside it
  assert.equal(row('download', false, false), 'link save');
  assert.equal(row('video', false, false), 'get save');
  assert.equal(row('pdf', false, false), 'tab save');
  // a browser with one
  assert.equal(row('download', false, true), 'get save share');
  assert.equal(row('image', false, true), 'tab save share');
  // a page is fetched for nothing: what the server sends has our shim in it
  assert.equal(S.plan('html', true, true).get, false);
  assert.equal(S.plan('html', false, true).tab, false);
});

test('canShare asks the browser about this very file', () => {
  const asked = [];
  const nav = { share() {}, canShare: (d) => { asked.push(d.files[0].name + ' ' + d.files[0].type); return !/zip/.test(d.files[0].name); } };
  assert.equal(S.canShare(nav, 'film.mp4', 'video/mp4'), true);
  assert.equal(S.canShare(nav, 'all.zip', 'application/octet-stream'), false);
  assert.deepEqual(asked, ['film.mp4 video/mp4', 'all.zip application/octet-stream']);
  assert.equal(S.canShare({}, 'film.mp4', 'video/mp4'), false);
  assert.equal(S.canShare({ share() {}, canShare() { throw new Error('no'); } }, 'film.mp4', 'video/mp4'), false);
});

test('a film and a sound are played, an archive is downloaded', () => {
  const label = (kind) => find(S.cardEl(fakeDoc(), { id: 'c', files: [{ name: 'x', openable: true, delivered: true, kind }] }, 's', null), 'sf-open')[0].textContent;
  assert.deepEqual(['video', 'audio', 'download', 'image'].map(label), ['Play', 'Play', 'Download', 'Open']);
});
