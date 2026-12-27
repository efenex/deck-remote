// Run: node --test web/runnerview.test.js
// The runner view itself (runner.js mount): poll, output stream and ending together, on a small stand-in for the DOM.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const M = require('./runner.js');
const R = require('./runbang.js');

class Node {
  constructor(tag, text) { this.tag = tag; this.text = text; this.kids = []; this.up = null; this.attrs = {}; this.on = {}; this.hidden = false; this.className = ''; this.classList = { toggle() {}, remove() {} }; this.style = { setProperty() {} }; }
  get textContent() { return this.tag === '#text' ? this.text : this.kids.map((k) => k.textContent).join(''); }
  set textContent(v) { this.replaceChildren(...(v === '' ? [] : [String(v)])); }
  append(...list) { for (const x of list) { const n = typeof x === 'string' ? new Node('#text', x) : x; n.remove(); n.up = this; this.kids.push(n); } }
  insertBefore(n, ref) { n.remove(); n.up = this; this.kids.splice(this.kids.indexOf(ref), 0, n); }
  replaceChildren(...list) { this.kids.forEach((k) => { k.up = null; }); this.kids = []; this.append(...list); }
  remove() { if (this.up) { this.up.kids = this.up.kids.filter((k) => k !== this); this.up = null; } }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(e, f) { this.on[e] = f; }
  click() { return this.on.click({ target: this }); }
  get isConnected() { let n = this; while (n.up) n = n.up; return n === document.body; }
  find(ok) { return this.kids.flatMap((k) => (ok(k) ? [k] : []).concat(k.find(ok))); }
  querySelector(s) { return this.find((n) => n.className.split(' ').includes(s.slice(1)))[0] || null; }
  querySelectorAll(s) { return this.find((n) => n.tag === s); }
}
const el = (tag, cls, text) => { const n = new Node(tag); n.className = cls || ''; if (text != null) n.textContent = text; return n; };
const rm = (k) => document.body.find((n) => n.attrs['data-rm'] === k)[0];
const err = (status, refused) => Object.assign(new Error('x'), { status, data: { refused } });
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

const RUN = (step, state = 'done', o = {}) => Object.assign({ id: 'ask1:' + step + ':bbbbbbbb:r1', state, rc: state === 'done' ? 0 : null }, o);
// top: verify's answer for an older runner with these runs, under the approval e1 of this phone
const top = (runs, elevation = {}) => ({
  ask: 'ask1', status: 'open', arm_device: 'dev1', items: runs.map((run, index) => ({ index, class: 'ro', run })),
  seq: { title: 'Deploy', rev: '50b7656d9999e475', sig: 'ok', pointer: 0, state: 'ready', steps: runs.map((_, index) => ({ index, title: 's' + index })) },
  runner: { source: { path: '/r', sha256: 'e'.repeat(64) }, file: 'ok', needs_arm: false, elevation: Object.assign({ state: 'elevated', id: 'e1', device: 'dev1', exp: 4102444800 }, elevation) },
});
const GATE = { pending: true, step: 0, attempt: 1, kind: 'run', nonce: '1'.repeat(32), title: 's0', body: 'x' };
const over = (runs) => top(runs, { state: 'ended', reason: 'complete' });

// view(t, {gate, verify}): the view of a resumed approval; tick(ms) moves the clock.
async function view(t, w) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const streams = [];
  global.document = { body: new Node('body'), createElement: (x) => new Node(x), createTextNode: (x) => new Node('#text', x), visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  const asked = [];
  global.confirm = (q) => { asked.push(q); return true; };
  global.fetch = async (url, o) => {
    let c;
    const body = new ReadableStream({ start(x) { c = x; } });
    const s = { url, aborted: false, ev: (e, d) => c.enqueue(new TextEncoder().encode('event: ' + e + '\ndata: ' + JSON.stringify(d) + '\n\n')), fail: () => c.error(new Error('Load failed')) };
    o.signal.addEventListener('abort', () => { s.aborted = true; c.error(Object.assign(new Error('a'), { name: 'AbortError' })); });
    streams.push(s);
    return { ok: true, body };
  };
  const ui = M.mount({ R, el, toast() {}, authHeaders: () => ({}), api: async (m, u) => (u.includes('verify') ? w.verify() : m === 'GET' ? w.gate() : { ok: true }) });
  await ui.open('ask1');
  await settle();
  return { ui, streams, asked, tick: async (ms) => { t.mock.timers.tick(ms); await settle(); }, status: () => document.body.querySelector('.rbstatus').textContent };
}

test('a loop that is still starting: the view asks again, with this approval', async (t) => {
  let there = false;
  const v = await view(t, { gate: () => { if (!there) throw err(403, 'no-loop'); return GATE; }, verify: () => top([null]) });
  assert.match(rm('gate').textContent, /getting ready/);
  there = true;
  await v.tick(2000);
  assert.ok(rm('decide-run'));
});

test('an answer that comes after "End" does not bring the gate back', async (t) => {
  let late = null;
  let hold = false;
  const w = { gate: () => GATE, verify: () => (hold ? new Promise((r) => { late = r; }) : top([null])) };
  const v = await view(t, w);
  hold = true;
  await v.tick(2000);
  await rm('end').click();
  late(top([null]));
  await settle();
  assert.strictEqual(rm('banner').textContent, 'Runner Deploy · over');
  assert.strictEqual(rm('decide-run'), undefined);
  assert.strictEqual(v.ui.active(), null);
});

test('the output goes on to its end after the ending, also when a step was skipped', async (t) => {
  let end = false;
  const v = await view(t, { gate: () => { if (end) throw err(403, 'ended'); return { pending: false, running: { step: 1, id: RUN(1).id } }; },
    verify: () => (end ? over([RUN(0, 'skipped'), RUN(1)]) : top([RUN(0, 'skipped'), RUN(1, 'running')])) });
  v.streams[0].ev('line', 'first');
  end = true;
  await v.tick(2000);
  assert.match(rm('banner').textContent, / · over$/);
  v.streams[0].ev('line', 'last');
  v.streams[0].ev('done', RUN(1));
  await settle();
  assert.deepStrictEqual([rm('out').textContent, v.status(), v.streams.length, v.streams[0].aborted], ['first\nlast\n', '✓ ran, rc=0', 1, false]);
});

test('a run that came and went between two polls still shows its own output, not that of an earlier approval', async (t) => {
  let end = false;
  const v = await view(t, { gate: () => { if (end) throw err(403, 'ended'); return GATE; }, verify: () => (end ? over([RUN(0), RUN(1)]) : top([RUN(0), null])) });
  end = true;
  await v.tick(2000);
  assert.deepStrictEqual(v.streams.map((s) => decodeURIComponent(s.url).split('id=')[1]), [RUN(1).id]);
  assert.match(rm('banner').textContent, / · done$/);
});

test('nothing ran under this approval: no output of an earlier one is opened', async (t) => {
  let end = false;
  const v = await view(t, { gate: () => { if (end) throw err(403, 'ended'); return GATE; }, verify: () => top([RUN(0), null], end ? { state: 'ended', reason: 'quit' } : {}) });
  end = true;
  await v.tick(2000);
  assert.deepStrictEqual([v.streams.length, rm('gate').textContent], [0, 'Runner mode is over: ended (quit).']);
});

test('the ask was closed meanwhile: said, and the output still comes', async (t) => {
  let end = false;
  const v = await view(t, { gate: () => { if (end) throw err(403, 'ended'); return { pending: false, running: { step: 0, id: RUN(0).id } }; },
    verify: () => { if (end) throw err(404); return top([RUN(0, 'running')]); } });
  end = true;
  await v.tick(2000);
  assert.strictEqual(rm('gate').textContent, 'Runner mode is over: the ask is closed. A step that has started goes on to its end.');
  v.streams[0].ev('done', RUN(0));
  await settle();
  assert.strictEqual(v.status(), '✓ ran, rc=0');
});

test('output that breaks off after the ending is opened again, five times at most; Close stops it', async (t) => {
  let end = false;
  const v = await view(t, { gate: () => { if (end) throw err(403, 'ended'); return { pending: false, running: { step: 0, id: RUN(0).id } }; }, verify: () => (end ? over([RUN(0)]) : top([RUN(0, 'running')])) });
  end = true;
  await v.tick(2000);
  for (let i = 0; i < 6; i++) { v.streams.at(-1).fail(); await settle(); await v.tick(10000); }
  assert.deepStrictEqual([v.streams.length, v.status()], [6, 'the output did not arrive completely']);
});

test('Close ends the output and leaves nothing on the page', async (t) => {
  let end = false;
  const v = await view(t, { gate: () => { if (end) throw err(403, 'ended'); return { pending: false, running: { step: 0, id: RUN(0).id } }; }, verify: () => (end ? over([RUN(0)]) : top([RUN(0, 'running')])) });
  end = true;
  await v.tick(2000);
  await document.body.querySelectorAll('button').find((b) => b.textContent === 'Close').click();
  assert.deepStrictEqual([document.body.kids.length, v.streams[0].aborted], [0, true]);
});

test('a time limit is said at the gate that follows it', async (t) => {
  await view(t, { gate: () => Object.assign({}, GATE, { kind: 'failed', attempt: 2 }), verify: () => top([RUN(0, 'done', { rc: 124, killed: 'timeout' })]) });
  assert.match(rm('gate').textContent, /The time limit stopped this\. It may be half done\./);
});

test('a screen lock granted after the end is given back', async (t) => {
  let give;
  let back = 0;
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { wakeLock: { request: () => new Promise((r) => { give = r; }) } } });
  t.after(() => Object.defineProperty(globalThis, 'navigator', nav));
  await view(t, { gate: () => GATE, verify: () => top([null], { reason: '' }) });
  await rm('end').click();
  give({ release() { back++; } });
  await settle();
  assert.strictEqual(back, 1);
});

// fileTop: verify's answer for a runner file
const fileTop = (elevation) => {
  const file = top([null], elevation);
  Object.assign(file.runner, { kind: 'file', line: '/usr/bin/bash /h/a.sh', here: 'box', mode: 'faceid', policy: { ok: true }, look_first: false, phone_steps: [0], laptop_steps: [],
    source: { kind: 'file', v: 2, copy: 'locked', host: 'box', path: '/h/a.sh', sha256: 'e'.repeat(64), interpreter: 'bash', args: [], files: [{ name: 'a.sh', sha256: 'a'.repeat(64), size: 4 }], rerun: 'no',
      about: { goal: 'g', eta: '5 s', asks: 'nothing', reader: 'b', report: { path: '/r', sha256: 'd'.repeat(64) }, undo: 'nothing' } } });
  return file;
};

test('a runner file: before Face ID the sheet says what the script can reach, right above the list of files', async (t) => {
  const file = fileTop({ state: 'none' });
  await view(t, { gate: () => GATE, verify: () => file });
  assert.ok(rm('start'), 'Face ID was not asked for yet');
  assert.strictEqual(rm('reach').textContent, 'The script can also read and change other files of this account; only the listed files are fixed.');
  const list = rm('reach').up.kids;
  assert.strictEqual(list[list.indexOf(rm('reach')) + 1], rm('file-0'));
});

const at = (step) => ({ pending: false, running: { step, id: RUN(step).id } });
for (const how of ['End is tapped', 'the approval expires']) {
  test('step 1 is done, step 2 runs and ' + how + ': the view stays on step 2', async (t) => {
    let n = 0;
    const v = await view(t, { gate: () => { if (n === 2) throw err(403, 'expired'); return at(n); },
      verify: () => (n ? top([RUN(0), RUN(1, 'running')], n === 2 ? { state: 'expired' } : {}) : top([RUN(0, 'running'), null])) });
    v.streams[0].ev('done', RUN(0));
    await settle();
    n = 1;
    await v.tick(2000);
    v.streams[1].ev('line', 'step two is working');
    await settle();
    if (how === 'End is tapped') { await rm('end').click(); assert.match(v.asked[0], /A step that has started goes on to its end\./); } else { n = 2; await v.tick(2000); }
    await settle();
    assert.deepStrictEqual([v.streams.length, rm('out').textContent, v.status()], [2, 'step two is working\n', '⏳ running…']);
    assert.match(rm('gate').textContent, /A step that has started goes on to its end\./);
  });
}

test('Cancel before the network answers: Face ID is not asked', async (t) => {
  let asked = 0;
  let give;
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { credentials: { get: async () => { asked++; return null; } } } });
  global.window = { PublicKeyCredential: 1 };
  t.after(() => { Object.defineProperty(globalThis, 'navigator', nav); delete global.window; });
  global.document = { body: new Node('body'), createElement: (x) => new Node(x), createTextNode: (x) => new Node('#text', x), addEventListener() {}, removeEventListener() {} };
  const ui = M.mount({ R: Object.assign({}, R, { requestOptions: (x) => x }), el, toast() {}, authHeaders: () => ({}),
    api: (m, u) => (u.includes('verify') ? Promise.resolve(top([null], { state: 'none' })) : new Promise((r) => { give = r; })) });
  for (const cancel of [true, false]) {
    await ui.open('ask1');
    rm('start').click();
    await settle();
    if (cancel) document.body.querySelectorAll('button').find((b) => b.textContent === 'Cancel').click();
    give({ options: {} });
    await settle();
    assert.strictEqual(asked, cancel ? 0 : 1);
  }
});

test('End and Quit say what becomes of a script that has started', async (t) => {
  const v = await view(t, { gate: () => Object.assign({}, GATE, { kind: 'failed', attempt: 2 }), verify: () => fileTop({}) });
  await rm('decide-quit').click();
  assert.strictEqual(v.asked[0], 'Quit? The file does not start again; a later start needs Face ID again.');
  await rm('end').click();
  assert.match(v.asked[1], /A script that has started goes on to its end\./);
  assert.match(rm('gate').textContent, /A script that has started goes on to its end\./);
});

test('at 64 kB the view says that it stops there, and names no button', async (t) => {
  const v = await view(t, { gate: () => at(0), verify: () => top([RUN(0, 'running')]) });
  v.streams[0].ev('capped', { bytes: 65536, note: 'live stream capped at 64 kB: unfold for the rest' });
  await settle();
  assert.strictEqual(rm('out').textContent, '[this view shows at most 64 kB of output]\n');
});

test('a runner file with a file that is not text has no Start', async (t) => {
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  t.after(() => Object.defineProperty(globalThis, 'navigator', nav));
  global.document = { body: new Node('body'), createElement: (x) => new Node(x), createTextNode: (x) => new Node('#text', x), addEventListener() {}, removeEventListener() {} };
  const two = () => { const v = fileTop({ state: 'none' }); v.runner.source.files.push({ name: 'blob.bin', sha256: 'b'.repeat(64), size: 4 }); return v; };
  for (const [refused, words] of [['runner-file-not-text', /^blob\.bin is not text/], ['runner-file-changed', /^Could not read blob\.bin/], [null, /Face ID opens this file/]]) {
    document.body.replaceChildren();
    const ui = M.mount({ R, el, toast() {}, authHeaders: () => ({}),
      api: async (m, u) => { if (u.includes('verify')) return two(); if (refused && u.includes('name=blob.bin')) throw err(415, refused); return {}; } });
    await ui.open('ask1');
    await settle();
    assert.match(rm('note').textContent, words);
    assert.strictEqual(!!rm('start'), !refused, String(refused));
  }
});
