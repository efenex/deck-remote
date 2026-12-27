// Run: node --test web/runnerinput.test.js
// The input row and stop of a script file (runner.js askView, and the view on a small stand-in for the DOM). The value is made up.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const M = require('./runner.js');
const R = require('./runbang.js');

const VALUE = 'Zq7-Made.Up_0123456789ab';
const T1 = 'a1'.repeat(16);
const T2 = 'b2'.repeat(16);
const RUN = 'ask1:0:bbbbbbbb:r1';
const at = (h, m) => new Date(2026, 11, 27, h, m).getTime() / 1000;

class Node {
  constructor(tag, text) { this.tag = tag; this.text = text; this.kids = []; this.up = null; this.attrs = {}; this.on = {}; this.hidden = false; this.disabled = false; this.value = ''; this.className = ''; this.classList = { toggle() {}, remove() {}, add() {} }; this.style = { setProperty() {} }; }
  get textContent() { return this.tag === '#text' ? this.text : this.kids.map((k) => k.textContent).join(''); }
  set textContent(v) { this.replaceChildren(...(v === '' ? [] : [String(v)])); }
  append(...list) { for (const x of list) { const n = typeof x === 'string' ? new Node('#text', x) : x; n.remove(); n.up = this; this.kids.push(n); } }
  insertBefore(n, ref) { n.remove(); n.up = this; this.kids.splice(this.kids.indexOf(ref), 0, n); }
  replaceChildren(...list) { this.kids.forEach((k) => { k.up = null; }); this.kids = []; this.append(...list); }
  remove() { if (this.up) { this.up.kids = this.up.kids.filter((k) => k !== this); this.up = null; } }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k]; }
  addEventListener(e, f) { this.on[e] = f; }
  click() { return this.disabled ? undefined : this.on.click({ target: this, preventDefault() {} }); }
  get isConnected() { let n = this; while (n.up) n = n.up; return n === document.body; }
  get shown() { for (let n = this; n; n = n.up) if (n.hidden) return false; return this.isConnected; }
  find(ok) { return this.kids.flatMap((k) => (ok(k) ? [k] : []).concat(k.find(ok))); }
  querySelector(s) { return this.find((n) => n.className.split(' ').includes(s.slice(1)))[0] || null; }
  querySelectorAll(s) { return this.find((n) => n.tag === s); }
}
const el = (tag, cls, text) => { const n = new Node(tag); n.className = cls || ''; if (text != null) n.textContent = text; return n; };
const rm = (k) => document.body.find((n) => n.attrs['data-rm'] === k)[0];
const err = (status, refused, more) => Object.assign(new Error('x'), { status, data: refused ? { refused } : null }, more);
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
const Q = (o) => Object.assign({ ticket: T1, state: 'waits', secret: true, text: 'Code:', open: true }, o);
const running = (q, more) => Object.assign({ pending: false, input_route: true, running: Object.assign({ step: 0, id: RUN, since: at(20, 14), until: at(20, 44) }, q ? { input: q } : {}) }, more);
const fileTop = (run, elevation, src) => ({
  ask: 'ask1', status: 'open', arm_device: 'dev1', runner_device: 'iPad', items: [{ index: 0, class: 'mut', run }],
  seq: { title: 'Say hello', rev: '50b7656d9999e475', sig: 'ok', pointer: 0, state: run && run.state === 'running' ? 'running' : 'ready', steps: [{ index: 0, title: 's' }] },
  runner: { kind: 'file', line: '/usr/bin/bash /h/a.sh', here: 'griffin', mode: 'faceid', policy: { ok: true }, file: 'ok', needs_arm: false, look_first: false, phone_steps: [0], laptop_steps: [],
    elevation: Object.assign({ state: 'elevated', id: 'e1', device: 'dev1', exp: 4102444800 }, elevation),
    source: Object.assign({ kind: 'file', v: 2, copy: 'locked', host: 'griffin', path: '/h/a.sh', sha256: 'e'.repeat(64), interpreter: 'bash', args: [], files: [{ name: 'a.sh', sha256: 'a'.repeat(64), size: 4 }], rerun: 'no',
      about: { goal: 'g', eta: '5 s', asks: 'the code of the test bank', reader: 'b', report: { path: '/r', sha256: 'd'.repeat(64) }, undo: 'nothing' } }, src) },
});
const RUNNING = { id: RUN, state: 'running', rc: null };

async function view(t, w) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: at(20, 15) * 1000 });
  const calls = [];
  const asked = [];
  global.document = { body: new Node('body'), createElement: (x) => new Node(x), createTextNode: (x) => new Node('#text', x), visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  global.confirm = (q) => { asked.push(q); return true; };
  global.fetch = async () => ({ ok: true, body: new ReadableStream({ start() {} }) });
  const stored = [];
  global.localStorage = { getItem: () => null, setItem: (k, v) => stored.push(v) };
  const ui = M.mount({ R, el, toast() {}, authHeaders: () => ({}), api: async (m, u, body) => {
    if (u.includes('verify')) return w.verify ? w.verify() : fileTop(RUNNING);
    if (m === 'GET') return w.gate();
    calls.push([u.split('/').pop(), JSON.parse(JSON.stringify(body))]);
    return w.post ? w.post(u, body) : { ok: true };
  } });
  await ui.open('ask1');
  await settle();
  return { ui, calls, asked, stored, tick: async (ms = 2000) => { t.mock.timers.tick(ms); await settle(); } };
}

test('what the sheet says in each state', () => {
  const words = (q) => { const a = M.askView(running(q).running, 'griffin'); return [a.head, a.type, a.fold]; };
  assert.deepStrictEqual(words(Q()), ['Waiting for your code.', 'password', false]);
  assert.deepStrictEqual(words(Q({ state: 'maybe', secret: false, text: 'Name:' })), ['Running. It may be asking something.', 'text', false]);
  assert.deepStrictEqual(words(Q({ state: 'maybe', text: '' })), ['Running. It may be asking something.', 'password', false]); // sudo in front
  assert.deepStrictEqual(words(Q({ state: 'none', text: '' })), ['Running since 20:14. Stops by itself at 20:44.', 'password', true]);
  assert.deepStrictEqual(words(Q({ state: 'none', secret: false, text: '' })), ['Running since 20:14. Stops by itself at 20:44.', 'text', true]);
  // answered, and nothing new since: it waits no longer for him, also when the script left its question standing there
  assert.deepStrictEqual(words(Q({ open: false })), ['Running since 20:14. Stops by itself at 20:44.', 'password', false]);
  assert.strictEqual(M.askView(running(Q({ open: false })).running).waits, false);
  assert.strictEqual(M.askView(running(null).running), null);
  assert.strictEqual(M.askView(null), null);
  assert.strictEqual(M.askView(running(Q({ ticket: 'x' })).running), null); // no ticket, no row
  assert.strictEqual(M.askView(running(Q({ state: 'new' })).running).head, 'Running. It may be asking something.');
  assert.strictEqual(M.askView(running(Q({ secret: undefined })).running).type, 'password'); // not said: hidden
});

test('the row: the question, what the ask signed, the promise, and one Send', async (t) => {
  let q = Q();
  const v = await view(t, { gate: () => running(q) });
  assert.strictEqual(rm('ask-head').textContent, 'Waiting for your code.');
  assert.strictEqual(rm('ask-text').textContent, 'Code:');
  assert.strictEqual(rm('ask-signed').textContent, 'asks you: the code of the test bank');
  assert.strictEqual(rm('ask-under').textContent, 'We hide it in our log. The script can keep it, and a session on griffin that cheats can read it.');
  const input = rm('ask-input');
  assert.deepStrictEqual([input.type, input.autocomplete, input.attrs.autocorrect, input.attrs.autocapitalize, input.spellcheck], ['password', 'off', 'off', 'off', false]);
  input.value = VALUE;
  q = Q({ ticket: T2, open: false, state: 'none', text: '', last: T1.slice(0, 8) });
  await rm('ask-send').click();
  await settle();
  assert.deepStrictEqual(v.calls, [['input', { elevation: 'e1', run: RUN, ticket: T1, text: VALUE }]]);
  assert.strictEqual(rm('ask-input').value, '');
  assert.strictEqual(rm('ask-msg').textContent, "Sent to the script's terminal.");
  assert.strictEqual(rm('ask-send').disabled, true); // shut until the script says something new
  assert.strictEqual(rm('ask-empty').disabled, true);
  q = Q({ ticket: T2, last: T1.slice(0, 8), text: 'Again:' });
  await v.tick();
  assert.strictEqual(rm('ask-send').disabled, false);
  assert.ok(!document.body.textContent.includes(VALUE.slice(0, 8)));
  assert.deepStrictEqual(v.stored.filter((x) => x.includes(VALUE.slice(0, 8))), []);
});

test('Send empty sends an empty line, also at a hidden question; Send without text sends nothing', async (t) => {
  const v = await view(t, { gate: () => running(Q()) });
  await rm('ask-send').click();
  assert.deepStrictEqual(v.calls, []);
  await rm('ask-empty').click();
  await settle();
  assert.deepStrictEqual(v.calls, [['input', { elevation: 'e1', run: RUN, ticket: T1, text: '' }]]);
});

test('Send empty leaves what stands in the row where it is: nothing sent', async (t) => {
  const v = await view(t, { gate: () => running(Q()) });
  rm('ask-input').value = 'half a co';
  await rm('ask-empty').click();
  await settle();
  assert.deepStrictEqual(v.calls, []);
  assert.match(rm('ask-msg').textContent, /row is not empty/);
});

test('a Send without an answer: not known, never sent again, and the next look says which', async (t) => {
  for (const [last, words] of [[T1.slice(0, 8), "Sent to the script's terminal."], [undefined, 'It was not sent. Type it again.']]) {
    let q = Q();
    let dead = false;
    const v = await view(t, { gate: () => { if (dead) throw err(0); return running(q); }, post: () => { dead = true; throw err(0, '', { unsure: true }); } });
    rm('ask-input').value = VALUE;
    await rm('ask-send').click();
    await settle();
    assert.strictEqual(rm('ask-msg').textContent, "I don't know whether it was sent. Looking…");
    assert.strictEqual(rm('ask-input').value, '');
    assert.strictEqual(rm('ask-send').disabled, true);
    dead = false;
    q = last ? Q({ ticket: T2, last, text: 'Two:' }) : Q();
    await v.tick(4000);
    assert.strictEqual(rm('ask-msg').textContent, words);
    assert.strictEqual(v.calls.length, 1);
    t.mock.timers.reset();
  }
});

test('refused: said in plain words, nothing kept', async (t) => {
  for (const [code, words] of [['input-moved', /question changed/i], ['input-wait', /anything new/], ['input-ended', /ended\. Nothing was sent/], ['input-bad', /one line/], ['wrong-device', /another device/]]) {
    const v = await view(t, { gate: () => running(Q()), post: () => { throw err(409, code); } });
    rm('ask-input').value = VALUE;
    await rm('ask-send').click();
    await settle();
    assert.match(rm('ask-msg').textContent, words, code);
    assert.strictEqual(rm('ask-input').value, '');
    assert.strictEqual(v.calls.length, 1);
    t.mock.timers.reset();
  }
});

test('the question goes from hidden to visible while he types: the row is wiped, it would show', async (t) => {
  let q = Q();
  const v = await view(t, { gate: () => running(q) });
  const input = rm('ask-input');
  input.value = VALUE;
  await v.tick();
  assert.strictEqual(rm('ask-input'), input); // the same row across looks
  assert.strictEqual(input.value, VALUE);
  q = Q({ ticket: T2, secret: false, text: 'Name:', state: 'maybe' });
  await v.tick();
  assert.deepStrictEqual([rm('ask-input').type, rm('ask-input').value], ['text', '']);
  assert.match(rm('ask-msg').textContent, /question changed/i);
});

test('another hidden question while he types: the text stays, he is told to look', async (t) => {
  let q = Q();
  const v = await view(t, { gate: () => running(q) });
  rm('ask-input').value = VALUE;
  q = Q({ ticket: T2, text: 'Other code:' });
  await v.tick();
  assert.strictEqual(rm('ask-input').value, VALUE);
  assert.match(rm('ask-msg').textContent, /question changed/i);
});

test('the script ends while he types, and closing the sheet: wiped', async (t) => {
  let g = running(Q());
  let top = fileTop(RUNNING);
  const v = await view(t, { gate: () => g, verify: () => top });
  const input = rm('ask-input');
  input.value = VALUE;
  document.body.querySelectorAll('button').find((b) => b.textContent === 'Hide').click();
  assert.strictEqual(input.value, '');
  rm('pill').click();
  input.value = VALUE;
  g = { pending: true, step: 0, attempt: 2, kind: 'look-first', decisions: ['quit'], nonce: '1'.repeat(32), body: 'x' };
  top = fileTop({ id: RUN, state: 'done', rc: 3 });
  await v.tick();
  assert.strictEqual(input.value, '');
  assert.strictEqual(rm('ask-input') && rm('ask-input').shown, undefined);
  assert.match(rm('ask').textContent, /The script ended\. Nothing was sent\./);
});

test('nothing looks like a question: the row is folded behind a button', async (t) => {
  await view(t, { gate: () => running(Q({ state: 'none', text: '' })) });
  assert.strictEqual(rm('ask-input').shown, false);
  await rm('ask-open').click();
  assert.strictEqual(rm('ask-input').shown, true);
});

test('a server without the route: no row and no stop, and it says why', async (t) => {
  const v = await view(t, { gate: () => running(Q(), { input_route: undefined }) });
  assert.strictEqual(rm('ask-input'), undefined);
  assert.ok(!rm('stop') || !rm('stop').shown);
  assert.match(rm('ask').textContent, /server is older than the app/);
  assert.deepStrictEqual(v.calls, []);
});

test('Stop asks once, says that it takes a while, and stays for a script whose approval ran out', async (t) => {
  let el1 = {};
  const v = await view(t, { gate: () => running(Q()), verify: () => fileTop(RUNNING, el1) });
  el1 = { state: 'expired' };
  await v.tick();
  assert.strictEqual(rm('stop').shown, true);
  assert.strictEqual(rm('end').shown, false);
  await rm('stop').click();
  await settle();
  assert.match(v.asked[0], /may be half done/);
  assert.deepStrictEqual(v.calls, [['stop', { elevation: 'e1', run: RUN }]]);
  await v.tick();
  assert.strictEqual(rm('ask-head').textContent, 'Stopping… it has 10 seconds to clean up.');
  assert.strictEqual(rm('ask-input').shown, false);
});

test('how it ended', () => {
  const fin = (o) => M.fileEnd(Object.assign({ state: 'done', rc: 143, finished: new Date(2026, 11, 27, 20, 16).toISOString() }, o), 'griffin', at(20, 20) * 1000);
  assert.strictEqual(fin({ killed: 'stopped' }), 'Stopped by you at 20:16. It may be half done.');
  assert.strictEqual(fin({ killed: 'stopped', left: 2, cut: true }), 'Asked to stop at 20:16, but 2 programs may still run. It may be half done. What ran under sudo was cut off without cleaning up.');
  assert.strictEqual(fin({ killed: 'timeout', rc: 124 }), 'Stopped: over its time limit. It may be half done.');
  assert.strictEqual(fin({ killed: 'output-cap', rc: 125 }), 'Stopped: it printed too much. It may be half done.');
  assert.strictEqual(fin({ rc: 3 }), 'Ended with an error (3).');
  assert.strictEqual(fin({ rc: 0 }), '✓ Ran on griffin at 20:16. Tower has not closed this ask yet. Nothing left to run.');
  assert.strictEqual(fin({ rc: 0, stale: true }), 'Lost: look first. Nobody knows how it ended.');
  assert.match(R.runState({ state: 'done', rc: 143, killed: 'stopped' }).text, /^Stopped by you/); // and on the ask itself
});

test('the copy: named in full, and an unknown one blocks', () => {
  const m = (src) => M.sheetModel(fileTop(null, { state: 'none' }, src), 'ask1');
  assert.match(m({}).file.copy, /^Locked copy: nobody can change it while it runs\. sudo does not work in it\./);
  assert.match(m({ copy: 'private' }).file.copy, /^Private copy: sudo works\. A session on griffin that cheats could change it during the run\./);
  assert.strictEqual(m({ copy: 'private' }).startable, true);
  for (const bad of ['open', undefined, 7]) assert.deepStrictEqual([m({ copy: bad }).startable, m({ copy: bad }).file.missing], [false, ['which copy']]);
  assert.strictEqual(m({ v: 1 }).ok, false);
});

test('his other phone sees that it runs and where it was started: no row, no stop', async (t) => {
  await view(t, { gate: () => { throw new Error('not asked'); }, verify: () => fileTop(RUNNING, { device: 'dev2' }) });
  assert.match(rm('note').textContent, /Running, started from iPad\./);
  assert.deepStrictEqual([rm('ask-input'), rm('stop'), rm('start')], [undefined, undefined, undefined]);
});
