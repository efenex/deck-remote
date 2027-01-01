'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { mount } = require('./handin.js');

class El {
  constructor(tag) { this.tag = tag; this.kids = []; this.dataset = {}; this.textContent = ''; this.on = {}; }
  append(...k) { this.kids.push(...k); }
  replaceChildren(...k) { this.kids = k; this.drawn = (this.drawn || 0) + 1; }
  addEventListener(n, f) { this.on[n] = f; }
  all() { return [this, ...this.kids.flatMap((k) => k.all())]; }
  text() { return this.all().map((e) => e.textContent).join('\n'); }
  button(label) { return this.all().find((e) => e.tag === 'button' && e.textContent === label); }
}
const answer = { id: 'n1', kind: 'words', device: 'slate', text: 'Do it.\n<img src=x onerror=1>', at: 5, fp: 'f1', card: { title: 'Which one?' } };
const key = { id: 'key:slate', kind: 'key', device: 'slate', code: 'AAAA BBBB CCCC', fp: 'f2' };

function rig(items, more = {}) {
  const calls = [], toasts = [], host = new El('div');
  const deps = Object.assign({
    doc: { createElement: (t) => new El(t) }, host, items,
    api: async (method, p, body) => { calls.push([method, p.replace('/api/rc/tower/handin', ''), body]); return method === 'GET' ? { items: deps.items } : {}; },
    face: async (challenge) => { await challenge(); calls.push('face'); return 'signed'; },
    question: (c) => { const e = new El('div'); e.textContent = c.title; return e; }, when: () => 'then', toast: (a, b) => toasts.push(a + '|' + b),
  }, more);
  return { host, calls, toasts, deps, ui: mount(deps) };
}

test('it shows the whole answer as text, with its question, and the twelve signs of a key', async () => {
  const r = rig([answer, key]);
  await r.ui.refresh();
  assert.strictEqual(r.host.hidden, false);
  for (const w of ['Do it.\n<img src=x onerror=1>', 'Which one?', 'AAAA BBBB CCCC', 'slate']) assert.ok(r.host.text().includes(w), w);
  assert.ok(!fs.readFileSync(path.join(__dirname, 'handin.js'), 'utf8').includes('innerHTML'));
  await r.ui.refresh();
  assert.strictEqual(r.host.drawn, 1, 'drawn again under his finger');
});

test('Confirm asks his face for exactly this, and sends no words back', async () => {
  const r = rig([answer]);
  await r.ui.refresh();
  r.deps.items = [];
  await r.host.button('Confirm').on.click();
  assert.deepStrictEqual(r.calls.slice(1, 4), [['POST', '/challenge', { id: 'n1', fp: 'f1' }], 'face', ['POST', '/confirm', { assertion: 'signed', id: 'n1', fp: 'f1' }]]);
  assert.ok(!JSON.stringify(r.calls).includes('Do it'));
  assert.strictEqual(r.host.hidden, true);
});

test('Throw away asks no face', async () => {
  const r = rig([key]);
  await r.ui.refresh();
  await r.host.button('Throw away').on.click();
  assert.ok(!r.calls.includes('face'));
  assert.deepStrictEqual(r.calls[1], ['POST', '/confirm', { drop: true, id: 'key:slate', fp: 'f2' }]);
});

test('no face, or something changed: nothing is said to be sent, and what waits now is shown', async () => {
  const no = rig([answer], { face: async () => { throw new Error('Face ID was cancelled'); } });
  await no.ui.refresh();
  await no.host.button('Confirm').on.click();
  assert.ok(!no.calls.some((c) => c[1] === '/confirm'));
  assert.match(no.toasts[0], /^Nothing was sent\|Face ID was cancelled/);
  assert.ok(no.host.button('Confirm') && !no.host.button('Confirm').disabled);

  const moved = rig([answer]);
  await moved.ui.refresh();
  const api = moved.deps.api;
  moved.deps.api = async (m, p, b) => { if (m === 'POST') throw Object.assign(new Error('changed'), { status: 409 }); return api(m, p, b); };
  moved.deps.items = [Object.assign({}, answer, { text: 'Other.', fp: 'f9' })];
  await moved.host.button('Confirm').on.click();
  assert.ok(moved.host.text().includes('It changed') && moved.host.text().includes('Other.') && !moved.host.text().includes('Do it.'));
});

test('an older server, or a phone that may not answer: nothing is shown', async () => {
  const r = rig([], { api: async () => { throw Object.assign(new Error('unknown'), { status: 404 }); } });
  await r.ui.refresh();
  assert.ok(!r.host.kids.length);
});

test('the page loads it before app.js, keeps it offline, and its notice opens the Tower tab', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  assert.match(read('index.html'), /<script src="\/handin\.js\?v=\d+"><\/script>[\s\S]*<script src="\/app\.js/);
  assert.match(read('index.html'), /id="towerHandin"/);
  assert.match(read('sw.js'), /'\/handin\.js\?v=\d+'/);
  assert.match(read('app.js'), /if \(kind === 'handin'[\s\S]{0,200}showTab\('tower'\)/);
});
