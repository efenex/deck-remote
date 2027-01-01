'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('./askshare.js');

// just enough of a document for box()
class Node {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attrs = {}; this.on = {}; this.own = ''; this.disabled = false; }
  append(...n) { this.children.push(...n); }
  replaceWith(n) { this.became = n; }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(k, f) { this.on[k] = f; }
  set textContent(t) { this.own = String(t); this.children = []; }
  get textContent() { return this.own + this.children.map((c) => c.textContent).join(''); }
  all(cls) { return (this.className || '').split(' ').includes(cls) ? [this] : this.children.flatMap((c) => c.all(cls)); }
  async tap() { if (!this.disabled) this.on.click({ stopPropagation() {} }); for (let i = 0; i < 20; i++) await null; }
}
const doc = { createElement: (t) => new Node(t) };
const refuse = (name) => Object.assign(new Error('no'), { name });
const FILE = { name: 'a.pdf', path: '/h/a.pdf', kind: 'pdf', size: 3, sha256: 'x' };
function rig(list, more) {
  const log = [];
  const o = Object.assign({ can: { share: () => true, words: true, home: true }, size: (n) => n + ' B', host: 'box', now: () => rig.t,
    get: async (...a) => { log.push(['get', ...a]); return { name: 'a.pdf', type: 'application/pdf', blob: { text: async () => 'inside' } }; },
    open: (...a) => log.push(['open', ...a.slice(0, 2)]), write: async (t) => { log.push(['write', t]); }, share: async (d) => { log.push(['share', d.text || d.file.name]); }, save: (b, n) => log.push(['save', n]) }, more);
  rig.t = 1000;
  return { log, box: S.box(doc, 'ask1', list, o), o };
}

test('which buttons an entry has', () => {
  const can = { share: () => true, words: true, home: true };
  assert.deepEqual(S.which({ kind: 'words', text: 'x' }, can), ['copy', 'share']);
  assert.deepEqual(S.which({ kind: 'pdf', name: 'a.pdf' }, can), ['open', 'share']);
  assert.deepEqual(S.which({ kind: 'text', name: 'a.sh' }, can), ['open', 'copy', 'share']);
  assert.deepEqual(S.which({ kind: 'download', name: 'a.deb' }, can), ['share']);
  assert.deepEqual(S.which({ kind: 'pdf', name: 'a.pdf', why: 'gone' }, can), []);
  const none = { share: () => false, words: false, home: true };
  assert.deepEqual(S.which({ kind: 'download', name: 'a.deb' }, none), []);
  assert.deepEqual(S.which({ kind: 'download', name: 'a.deb' }, { ...none, home: false }), ['save']);
  assert.deepEqual(S.which({ kind: 'words' }, none), ['copy']);
});

test('nothing to pass on: no box', () => {
  assert.equal(S.box(doc, 'a', undefined, {}), null);
  assert.equal(S.box(doc, 'a', [], {}), null);
  assert.equal(S.lazy(doc, 'a', null, {}, new Map()), null);
});

test('a text goes as it is, on the tap itself', async () => {
  const { box, log } = rig([{ kind: 'words', text: 'Hello,\nyou', label: 'For her' }]);
  box.all('pass-copy')[0].on.click({ stopPropagation() {} });
  assert.deepEqual(log, [['write', 'Hello,\nyou']]); // before anything was waited for
  for (let i = 0; i < 20; i++) await null;
  assert.equal(box.all('pass-copy')[0].textContent, 'Copied');
  await box.all('pass-share')[0].tap();
  assert.deepEqual(log[1], ['share', 'Hello,\nyou']);
});

test('a file: fetched at the tap with the checksum of the card, then shared', async () => {
  const { box, log } = rig([{ kind: 'words', text: 't' }, FILE]);
  assert.deepEqual(log, []);
  await box.all('pass-share')[1].tap();
  assert.deepEqual(log, [['get', 'ask1', 1, 'x'], ['share', 'a.pdf']]);
});

test('only Open asks for the HTML viewer, Share uses the download with its original name and type', async () => {
  const { boot } = require('./apprig.testlib.js');
  const entry = { ...FILE, name: 'list.html', path: '/list.html', kind: 'html' };
  const link = { ...entry, url: '/file', type: 'text/html; charset=utf-8' };
  const { app, ctx, els } = await boot((url) => {
    if (url === '/api/rc/tower/share/open') return link;
  }, null, ['shareBox']);
  ctx.DeckSentFile = require('./sentfile.js');
  ctx.File = File;
  const fetch = ctx.fetch, source = '<html>original</html>\r\n';
  const blob = new Blob([source], { type: 'application/octet-stream' });
  let shared;
  ctx.fetch = (url, opts) => url === link.url ? { ok: true, blob: async () => blob } : fetch(url, opts);
  ctx.navigator.share = async ({ files }) => { shared = files[0]; };
  const o = app.shareBox();
  const file = await o.get('ask1', 0, entry.sha256);
  assert.equal(file.blob, blob);
  await o.share({ file });
  assert.equal(shared.name, entry.name);
  assert.equal(shared.type, 'text/html');
  assert.equal(await shared.text(), source);
  els.set('#sfBody .sf-media', null);
  await o.open('ask1', 0, entry);
  assert.equal(els.get('#sfBody').children[0].src, link.url + '?view=1');
});

test('the phone wants a fresh tap: the second one has the file at hand', async () => {
  let no = true;
  const { box, log } = rig([FILE], { share: async (d) => { if (no) { no = false; throw refuse('NotAllowedError'); } log.push(['share', d.file.name]); } });
  const b = box.all('pass-share')[0];
  await b.tap();
  assert.equal(b.textContent, 'Share now');
  await b.tap();
  assert.deepEqual(log, [['get', 'ask1', 0, 'x'], ['share', 'a.pdf']]);
  rig.t += S.KEEP_MS; // later it is read again
  await b.tap();
  assert.equal(log.filter((x) => x[0] === 'get').length, 2);
});

test('refused twice, changed, or closed: it says so and keeps nothing', async () => {
  const a = rig([FILE], { share: async () => { throw refuse('NotAllowedError'); } });
  await a.box.all('pass-share')[0].tap(); await a.box.all('pass-share')[0].tap();
  assert.match(a.box.all('pass-say')[0].textContent, /Share did not work: no/);
  assert.equal(a.box.all('pass-share')[0].textContent, 'Share');
  const b = rig([FILE], { get: async () => { throw new Error('the file changed since tower listed it'); } });
  await b.box.all('pass-share')[0].tap();
  assert.equal(b.box.all('pass-say')[0].textContent, 'Nothing was passed on: the file changed since tower listed it');
  assert.equal(b.box.all('pass-share')[0].disabled, false);
  const c = rig([FILE], { share: async () => { throw refuse('AbortError'); } });
  await c.box.all('pass-share')[0].tap();
  assert.equal(c.box.all('pass-say')[0].textContent, '');
});

test('two quick taps are one; a dead card takes none', async () => {
  const { box, log } = rig([FILE]);
  const b = box.all('pass-share')[0], tap = () => b.on.click({ stopPropagation() {} });
  tap(); tap();
  for (let i = 0; i < 30; i++) await null;
  assert.equal(log.filter((x) => x[0] === 'share').length, 1);
  const dead = rig([FILE], { live: () => false });
  await dead.box.all('pass-share')[0].tap();
  assert.deepEqual(dead.log, []);
});

test('why it cannot, and where it lies', () => {
  const { box } = rig([{ ...FILE, why: 'a link stands on the way to the file' }]);
  assert.equal(box.all('tbtn').length, 0);
  assert.equal(box.all('pass-say')[0].textContent, 'Cannot be passed on: a link stands on the way to the file. On box: /h/a.pdf');
});

test('the list asks for the card once, and stays open over a redraw', async () => {
  const kept = new Map(), raw = [{ file: '/h/a.pdf' }];
  let asked = 0;
  const o = rig([FILE]).o;
  o.list = async () => { asked++; return [FILE]; };
  const first = S.lazy(doc, 'ask1', raw, o, kept);
  assert.equal(first.textContent, '1 thing to pass on');
  await first.children[0].tap();
  assert.equal(first.became.all('pass-share').length, 1);
  assert.equal(S.lazy(doc, 'ask1', raw, o, kept).all('pass-share').length, 1);
  assert.equal(asked, 1);
  assert.equal(S.lazy(doc, 'ask1', [{ file: '/h/b.pdf' }], o, kept).all('pass-share').length, 0); // another list: asked again
});
