// Run: node --test web/runnerinput.test.js
// The input row and stop of a script file (runner.js askView, and the view on a small stand-in for the DOM). The value is made up.
'use strict';
process.env.TZ = 'Asia/Kolkata'; // not UTC, and half an hour off: a time in UTC cannot pass for a local one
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
  replaceWith(n) { const up = this.up; n.remove(); n.up = up; up.kids[up.kids.indexOf(this)] = n; this.up = null; }
  focus() { document.activeElement = this; }
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
  scrollIntoView() {}
  constructor(tag, text) { if (tag === 'textarea') Object.defineProperty(this, 'type', { get: () => 'textarea' }); this.tag = tag; this.text = text; this.kids = []; this.up = null; this.attrs = {}; this.on = {}; this.hidden = false; this.disabled = false; this.value = ''; this.className = ''; this.classList = { toggle() {}, remove() {}, add() {} }; this.style = { setProperty() {} }; }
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
  global.document = { body: new Node('body'), createElement: (x) => new Node(x), createTextNode: (x) => new Node('#text', x), visibilityState: 'visible', on: {}, addEventListener(k, f) { this.on[k] = f; }, removeEventListener() {} };
  global.confirm = (q) => { asked.push(q); return true; };
  global.fetch = async () => ({ ok: true, body: new ReadableStream({ start(c) { if (w.stream) w.stream(c); } }) });
  const stored = [];
  global.localStorage = { getItem: () => null, setItem: (k, v) => stored.push(v) };
  const ui = M.mount({ R, el, toast() {}, authHeaders: () => ({}), api: async (m, u, body) => {
    if (u.includes('verify')) return w.verify ? w.verify() : fileTop(RUNNING);
    if (m === 'GET') return w.gate();
    calls.push([u.split('/').pop(), JSON.parse(JSON.stringify(body))]);
    return w.post ? w.post(u, body, calls.length) : { ok: true };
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

const VOID = ['input', { elevation: 'e1', run: RUN, ticket: T1, void: true }];
const UNSURE = "I don't know whether it was sent. Looking…";

test('a Send without an answer: not known until tower itself says so, and never sent again', async (t) => {
  for (const [res, words] of [[{ used: true }, "Sent to the script's terminal."], [{ used: false }, 'It was not sent. Type it again.'], [{ used: true, part: true }, /did not take all of it/]]) {
    let q = Q();
    let reach = false;
    const v = await view(t, { gate: () => running(q), post: (u, body) => { if (!body.void || !reach) throw err(0, '', { unsure: true }); q = Q({ ticket: T2 }); return Object.assign({ ok: true }, res); } });
    rm('ask-input').value = VALUE;
    await rm('ask-send').click();
    await settle();
    // the gate can be read again and still shows the old ticket: that proves nothing, the Send may be on its way
    for (let i = 0; i < 1; i++) {
      assert.strictEqual(rm('ask-msg').textContent, UNSURE);
      assert.strictEqual(rm('ask-input').value, '');
      assert.deepStrictEqual([rm('ask-send').disabled, rm('ask-empty').disabled], [true, true]);
      await v.tick();
    }
    reach = true;
    await v.tick();
    await v.tick(0); // the look after tower's word
    if (words instanceof RegExp) assert.match(rm('ask-msg').textContent, words); else assert.strictEqual(rm('ask-msg').textContent, words);
    assert.strictEqual(rm('ask-send').disabled, false);
    assert.deepStrictEqual(v.calls.filter((c) => !c[1].void), [['input', { elevation: 'e1', run: RUN, ticket: T1, text: VALUE }]]);
    assert.deepStrictEqual(v.calls.at(-1), VOID);
    assert.ok(!JSON.stringify(v.calls.slice(1)).includes(VALUE.slice(0, 8)));
    const n = v.calls.length;
    await v.tick();
    assert.strictEqual(v.calls.length, n); // settled once
    t.mock.timers.reset();
  }
});

test('a look that began before tower took the ticket back does not open the row', async (t) => {
  let look = null; // resolves the look that is on its way
  let back = null; // resolves tower's word about the ticket
  let hold = false;
  let q = Q();
  const v = await view(t, { gate: () => (hold ? new Promise((r) => { look = r; }) : running(q)), post: (u, body) => { if (!body.void) throw err(0, '', { unsure: true }); return new Promise((r) => { back = r; }); } });
  rm('ask-input').value = VALUE;
  await rm('ask-send').click();
  await settle();
  hold = true;
  await v.tick(); // this look starts now, before tower's word
  back({ ok: true, used: false });
  await settle();
  hold = false;
  q = Q({ ticket: T2 });
  look(running(Q())); // and brings the old ticket after it
  await settle();
  assert.deepStrictEqual([rm('ask-msg').textContent, rm('ask-send').disabled], [UNSURE, true]);
  await v.tick(0);
  assert.deepStrictEqual([rm('ask-msg').textContent, rm('ask-send').disabled], ['It was not sent. Type it again.', false]);
  assert.strictEqual(v.calls.length, 2);
});

test('tower keeps silent about a Send: the row stays shut and he reads what he can do', async (t) => {
  const v = await view(t, { gate: () => running(Q()), post: () => { throw err(502, '', { unsure: true }); } });
  await rm('ask-empty').click();
  await settle();
  for (let i = 0; i < 4; i++) await v.tick();
  assert.match(rm('ask-msg').textContent, /^I don't know whether it was sent, and tower gives no answer\. .*Stop/);
  assert.deepStrictEqual([rm('ask-send').disabled, rm('stop').shown], [true, true]);
});

test('the ticket of the Send is the last one that was used: it arrived, whatever else is unknown', async (t) => {
  let q = Q();
  const v = await view(t, { gate: () => running(q), post: () => { q = Q({ ticket: T2, last: T1.slice(0, 8), text: 'Two:' }); throw err(0, '', { unsure: true }); } });
  await rm('ask-empty').click();
  await settle();
  await v.tick();
  assert.strictEqual(rm('ask-msg').textContent, "Sent to the script's terminal.");
});

test('the server gives up on one line before the phone does', () => {
  const fs = require('node:fs'), path = require('node:path'), read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  const server = Number(read('../tower_runner_input.go').match(/runnerLiveTimeout = (\d+) \* time\.Second/)[1]);
  const phone = Number(read('network.js').match(/timeout = (\d+)\)/)[1]);
  assert.ok(server * 1000 < phone, server + ' s and ' + phone + ' ms');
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
  assert.deepStrictEqual([rm('ask-input').tag, rm('ask-input').value, input.value], ['textarea', '', '']);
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

test('the phone is locked with a half-typed answer: the row is empty, and it says why', async (t) => {
  await view(t, { gate: () => running(Q()) });
  rm('ask-input').value = VALUE;
  document.visibilityState = 'hidden';
  document.on.visibilitychange();
  assert.strictEqual(rm('ask-input').value, '');
  assert.match(rm('ask-msg').textContent, /^The row is empty again: /);
  rm('ask-msg').textContent = '';
  document.on.visibilitychange();
  assert.strictEqual(rm('ask-msg').textContent, ''); // nothing was typed: nothing to say
});

test('the last line of the script stands behind "the script says:"', async (t) => {
  let q = Q({ text: 'asks you: the root password' });
  const v = await view(t, { gate: () => running(q) });
  const all = rm('ask').textContent;
  assert.ok(all.includes('the script says:asks you: the root password'), all);
  q = Q({ text: '', state: 'none' });
  await v.tick();
  assert.strictEqual(rm('ask-says').shown, false);
});

const LOST = () => { throw err(403, 'no-loop'); };
test('lost: never beside "running", "ended" or "nothing was sent"', async (t) => {
  for (const [half, unsure] of [[true, false], [false, true], [false, false]]) {
    let g = () => running(Q());
    const v = await view(t, { gate: () => g(), post: () => { throw err(0, '', { unsure: true }); } });
    if (unsure) { await rm('ask-empty').click(); await settle(); }
    if (half) rm('ask-input').value = VALUE;
    g = LOST;
    for (let i = 0; i < 3; i++) await v.tick(4000);
    const all = document.body.textContent;
    assert.match(all, /Lost: look first\./);
    assert.doesNotMatch(all, /running…|[Nn]othing was sent|The script ended|goes on/);
    assert.match(all, /How it ended is not known/);
    assert.strictEqual(/I don't know whether your last answer was sent/.test(all), unsure);
    t.mock.timers.reset();
  }
});

test('Stopping does not stay for ever: after 20 seconds he reads what he can do', async (t) => {
  let g = () => running(Q());
  const v = await view(t, { gate: () => g() });
  await rm('stop').click();
  await settle();
  await v.tick();
  assert.strictEqual(rm('ask-head').textContent, 'Stopping… it has 10 seconds to clean up.');
  assert.strictEqual(rm('banner').textContent, 'Say hello · stopping'); // not "waiting for your code"
  assert.strictEqual(rm('stop').shown, false);
  for (let i = 0; i < 10; i++) await v.tick();
  assert.match(rm('ask-head').textContent, /^You asked to stop at 20:15, and it has not ended yet\. Tap Stop again\..*tower/);
  assert.strictEqual(rm('stop').shown, true);
  assert.strictEqual(rm('ask-input').shown, false);
  await rm('stop').click();
  await settle();
  assert.strictEqual(v.calls.length, 2);
  assert.strictEqual(rm('ask-head').textContent, 'Asked again. The first Stop came at 20:15; the script gets no new time.');
  g = () => { throw err(0); }; // no connection: it does not say that it is stopping
  await v.tick();
  assert.match(rm('ask-head').textContent, /^You asked to stop at 20:15\. No contact now/);
});

test('after his own stop it does not say that the last attempt failed', async (t) => {
  let g = running(Q()), top = fileTop(RUNNING);
  const v = await view(t, { gate: () => g, verify: () => top });
  g = { pending: true, step: 0, attempt: 2, kind: 'failed', decisions: ['retry', 'quit'], nonce: '1'.repeat(32), body: 'x' };
  top = fileTop({ id: RUN, state: 'done', rc: 143, killed: 'stopped', finished: new Date(at(20, 16) * 1000).toISOString() });
  await v.tick();
  assert.match(rm('gate').textContent, /Stopped by you at 20:16/);
  assert.doesNotMatch(rm('gate').textContent, /failed/);
  g = Object.assign({}, g, { nonce: '2'.repeat(32) });
  top = fileTop({ id: RUN, state: 'done', rc: 3 });
  await v.tick();
  assert.match(rm('gate').textContent, /The last attempt failed\.[^]*Ended with an error \(3\)/);
});

test('the bar shows his own time', () => {
  const m = M.sheetModel(fileTop(null, { exp: at(22, 5), idle_exp: at(20, 30) }), 'ask1');
  assert.strictEqual(M.banner(m, { pending: true, step: 0 }, {}), 'Say hello · ends 22:05 (idle 20:30) · waiting for you');
});

test('Stop is red: its own rule stands behind the one of every button in that row, and is as strong', () => {
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, 'index.html'), 'utf8');
  assert.ok(css.indexOf('.rbbtns .rmstop{border-color:var(--red);color:var(--red)}') > css.indexOf('.rbbtns .tbtn{') && css.includes('.rbbtns .tbtn{'));
});

// --- no answer is no sure no (Run, Stop, an approval that ended elsewhere) ---
const NONCE = '1'.repeat(32);
const gateOf = (o) => Object.assign({ pending: true, input_route: true, step: 0, attempt: 1, kind: 'run', decisions: ['run', 'quit'], nonce: NONCE, body: '/usr/bin/bash /h/a.sh', title: 's', class: 'mut' }, o);
const listTop = (run) => ({ ask: 'ask1', status: 'open', arm_device: 'dev1', items: [{ index: 0, class: 'ro', run }],
  seq: { title: 'steps', rev: '50b7656d9999e475', sig: 'ok', pointer: 0, state: 'ready', steps: [{ index: 0, title: 's' }] },
  runner: { source: { path: '/h/r.sh', sha256: 'e'.repeat(64) }, prelude_lines: 0, needs_arm: false, file: 'ok', phone_steps: [0], laptop_steps: [], elevation: { state: 'elevated', id: 'e1', device: 'dev1', exp: 4102444800 } } });
const off = (k) => rm('decide-' + k).disabled;
const NOT_STARTED = /did not start|not started|Nothing runs|othing started|no longer running|Refused|was not/;

test('a Run without a clear answer: not known, shut, and never "it did not start"', async (t) => {
  for (const top of [fileTop, listTop]) {
    for (const e of [err(0, '', { unsure: true }), err(502, '', { unsure: true }), err(429, '')]) {
      let g = () => gateOf(), top1 = top(null), free = null;
      const v = await view(t, { gate: () => g(), verify: () => top1, post: () => { throw e; } });
      g = () => new Promise((r) => { free = r; });
      v.tick(); // this look is on its way when he taps
      await settle();
      await rm('decide-run').click();
      await settle();
      const said = () => rm('gate').textContent;
      assert.match(said(), /I don't know whether it started\. Looking…/);
      assert.doesNotMatch(said(), NOT_STARTED);
      assert.match(rm('banner').textContent, / · looking…$/); // the bar does not say that tower waits for him
      assert.strictEqual(rm('pill').textContent, '▶ ' + rm('banner').textContent);
      assert.deepStrictEqual([off('run'), off('quit')], [true, true]);
      g = () => { throw err(502, '', { unsure: true }); };
      free(gateOf()); // the older look brings the same question: that proves nothing
      await settle();
      assert.deepStrictEqual([off('run'), off('quit')], [true, true]);
      for (let i = 0; i < 6; i++) await v.tick(30000);
      assert.match(said(), /I don't know whether it started, and tower gives no answer\. The buttons stay shut until it does\./);
      assert.doesNotMatch(said(), NOT_STARTED);
      assert.strictEqual(off('run'), true);
      g = () => gateOf();
      await v.tick(30000);
      assert.match(rm('banner').textContent, / · waiting for you$/);
      assert.match(said(), /Tower still waits for your tap here\. You can tap again: it cannot start twice\./);
      assert.doesNotMatch(said(), NOT_STARTED);
      assert.deepStrictEqual([off('run'), off('quit'), v.calls.length], [false, false, 1]); // and nothing was sent again by itself
      g = () => new Promise(() => {}); // no look comes back
      await rm('decide-run').click();
      await settle();
      assert.strictEqual(off('run'), true);
      assert.match(said(), /I don't know whether it started\. Looking…/);
      t.mock.timers.reset();
    }
  }
});

test('a Run without a clear answer that did start: the next look shows it', async (t) => {
  for (const top of [fileTop, listTop]) {
    let g = () => gateOf(), top1 = top(null);
    const v = await view(t, { gate: () => g(), verify: () => top1, post: () => { top1 = top(RUNNING); g = () => running(top === fileTop ? Q() : null); throw err(502, '', { unsure: true }); } });
    await rm('decide-run').click();
    await settle();
    assert.strictEqual(rm('decide-run'), undefined);
    assert.match(document.body.textContent, /output · ask1:0/);
    assert.strictEqual(v.calls.length, 1);
    t.mock.timers.reset();
  }
});

test('a Run without a clear answer that ran and ended between two looks: the next step waits for him', async (t) => {
  let g = () => gateOf();
  await view(t, { gate: () => g(), verify: () => listTop(null), post: () => { g = () => gateOf({ step: 0, attempt: 2, kind: 'failed', decisions: ['retry', 'quit'], nonce: '2'.repeat(32) }); throw err(502, '', { unsure: true }); } });
  await rm('decide-run').click();
  await settle();
  assert.deepStrictEqual([rm('decide-run'), off('retry')], [undefined, false]);
  assert.match(rm('banner').textContent, / · waiting for you$/);
  assert.doesNotMatch(rm('gate').textContent, /I don't know/);
});

test('a Run whose answer gets lost after the next question was drawn: the bar goes on waiting for him', async (t) => {
  let g = () => gateOf(), fail = null;
  const v = await view(t, { gate: () => g(), verify: () => listTop(null), post: () => new Promise((_, no) => { fail = no; }) });
  rm('decide-run').click();
  await settle();
  g = () => gateOf({ attempt: 2, kind: 'failed', decisions: ['retry', 'quit'], nonce: '2'.repeat(32) });
  await v.tick(); // the next question stands there, and only now the first tap fails
  assert.strictEqual(off('retry'), false);
  g = () => new Promise(() => {}); // and no look comes back after it
  fail(err(0, '', { unsure: true }));
  await settle();
  assert.match(rm('banner').textContent, / · waiting for you$/);
  assert.match(rm('pill').textContent, / · waiting for you$/);
  assert.doesNotMatch(rm('gate').textContent, /I don't know/);
  assert.strictEqual(off('retry'), false);
});

test('a Run whose answer gets lost after the next question was drawn: also when looks go on after it', async (t) => {
  let g = () => gateOf(), fail = null;
  const v = await view(t, { gate: () => g(), verify: () => listTop(null), post: () => new Promise((_, no) => { fail = no; }) });
  rm('decide-run').click();
  await settle();
  g = () => gateOf({ attempt: 2, kind: 'failed', decisions: ['retry', 'quit'], nonce: '2'.repeat(32) });
  await v.tick();
  fail(err(0, '', { unsure: true }));
  await settle();
  for (let i = 0; i < 3; i++) await v.tick();
  assert.match(rm('banner').textContent, / · waiting for you$/);
  assert.match(rm('pill').textContent, / · waiting for you$/);
  assert.strictEqual(off('retry'), false);
});

test('"Not now" after a Run without a clear answer does not promise that the file does not start', async (t) => {
  let e = err(502, '', { unsure: true });
  const v = await view(t, { gate: () => gateOf(), verify: () => fileTop(null), post: () => { if (e) throw e; return { ok: true }; } });
  global.confirm = (q) => { v.asked.push(q); return false; };
  await rm('decide-quit').click();
  assert.deepStrictEqual(v.asked, ['Quit? The file does not start; a later start needs Face ID again.']); // the ordinary one
  await rm('decide-run').click();
  await settle();
  assert.strictEqual(off('quit'), false); // tower still waits for him
  await rm('decide-quit').click();
  assert.strictEqual(v.asked[1], 'Quit? The Run you tapped before may still arrive, and then the file starts. If not, a later start needs Face ID again.');
  t.mock.timers.reset();
  // a sure refusal: that Run is over, so the ordinary words
  e = err(403, 'stale-nonce');
  const w = await view(t, { gate: () => gateOf(), verify: () => fileTop(null), post: () => { throw e; } });
  global.confirm = (q) => { w.asked.push(q); return false; };
  await rm('decide-run').click();
  await settle();
  await rm('decide-quit').click();
  assert.match(w.asked[0], /^Quit\? The file does not start;/);
});

test('Quit without a clear answer: not known either', async (t) => {
  let g = () => gateOf();
  await view(t, { gate: () => g(), verify: () => fileTop(null), post: () => { throw err(502, '', { unsure: true }); } });
  g = () => new Promise(() => {});
  await rm('decide-quit').click();
  await settle();
  assert.match(rm('gate').textContent, /I don't know whether that arrived\. Looking…/);
});

test('a sure refusal of a Run stays a refusal, and the buttons open at once', async (t) => {
  for (const [top, words] of [[fileTop, /already answered or replaced/], [listTop, /^.*Refused: x/]]) {
    const v = await view(t, { gate: () => gateOf(), verify: () => top(null), post: () => { throw err(403, 'stale-nonce'); } });
    await rm('decide-run').click();
    await settle();
    assert.match(rm('gate').textContent, words);
    assert.doesNotMatch(rm('gate').textContent, /I don't know/);
    assert.deepStrictEqual([off('run'), v.calls.length], [false, 1]);
    t.mock.timers.reset();
  }
});

const ENDED = { state: 'ended', reason: 'operator' };
const over = (q) => { const g = running(q); g.running.approval = 'ended'; return g; };
test('the approval is ended elsewhere while the script runs: it goes on, with Stop, and it did not end', async (t) => {
  for (const how of ['half', 'unsure', 'none']) {
    let g = () => running(Q()), top = fileTop(RUNNING), used = null;
    const v = await view(t, { gate: () => g(), verify: () => top, post: (u, b) => { if (u.endsWith('stop')) return { ok: true }; if (b.void && used) return used; throw err(0, '', { unsure: true }); } });
    if (how === 'half') rm('ask-input').value = VALUE;
    if (how === 'unsure') { rm('ask-input').value = VALUE; await rm('ask-send').click(); await settle(); }
    g = () => over(Q());
    top = fileTop(RUNNING, ENDED);
    for (let i = 0; i < 3; i++) await v.tick();
    const all = document.body.textContent;
    assert.doesNotMatch(all, /The script ended|waiting for your code|Waiting for your code|Runner mode is over/);
    assert.match(rm('ask').textContent, /The approval was ended\. The script goes on\./);
    assert.match(rm('ask').textContent, /You cannot answer it any more\. Stop still works\./);
    assert.deepStrictEqual([rm('stop').shown, rm('ask-input').shown, rm('ask-input').value], [true, false, '']);
    if (how === 'half') assert.match(rm('ask-msg').textContent, /What you typed was not sent\./);
    if (how === 'unsure') {
      assert.match(rm('ask-msg').textContent, /I don't know whether it was sent/);
      used = { ok: true, used: false };
      await v.tick();
      await v.tick(0);
      assert.strictEqual(rm('ask-msg').textContent, 'It was not sent.');
    }
    await rm('stop').click();
    await settle();
    assert.deepStrictEqual(v.calls.at(-1), ['stop', { elevation: 'e1', run: RUN }]);
    // then the script ends: now it may say so, and nothing "goes on"
    g = () => { throw err(403, 'ended'); };
    top = fileTop({ id: RUN, state: 'done', rc: 143, killed: 'stopped', finished: new Date(at(20, 16) * 1000).toISOString() }, ENDED);
    await v.tick();
    assert.doesNotMatch(document.body.textContent, /goes on/);
    assert.match(rm('gate').textContent, /ended \(operator\)/);
    t.mock.timers.reset();
  }
});

test('a tower that shows nothing after the end of an approval: no word that the script ended', async (t) => {
  for (const [half, unsure] of [[true, false], [false, true]]) {
    let g = () => running(Q()), top = fileTop(RUNNING);
    const v = await view(t, { gate: () => g(), verify: () => top, post: () => { throw err(0, '', { unsure: true }); } });
    if (unsure) { await rm('ask-empty').click(); await settle(); }
    if (half) rm('ask-input').value = VALUE;
    g = () => { throw err(403, 'ended'); };
    top = fileTop(RUNNING, ENDED);
    for (let i = 0; i < 2; i++) await v.tick(4000);
    assert.match(document.body.textContent, /A script that has started goes on to its end/);
    assert.doesNotMatch(document.body.textContent, /The script ended/);
    assert.match(rm('ask').textContent, half ? /^What you typed was not sent\.$/ : /^I don't know whether your last answer was sent\.$/);
    t.mock.timers.reset();
  }
});

test('the ask is closed elsewhere while the script runs: the row and Stop stay', async (t) => {
  let g = () => running(Q()), verify = () => fileTop(RUNNING);
  const v = await view(t, { gate: () => g(), verify: () => verify() });
  rm('ask-input').value = VALUE;
  verify = () => { throw err(404); };
  await v.tick();
  assert.deepStrictEqual([rm('stop').shown, rm('ask-input').value], [true, VALUE]);
  assert.match(rm('ask').textContent, /This ask was closed\. The script goes on\./);
  assert.doesNotMatch(document.body.textContent, /The script ended|Runner mode is over/);
  g = () => { throw err(403, 'ended'); };
  await v.tick();
  assert.match(rm('gate').textContent, /the ask is closed/);
  assert.doesNotMatch(rm('ask').textContent, /The script ended/); // nobody told this phone
  assert.strictEqual(rm('stop').shown, false);
});

test('tower\'s loop is gone after the approval was ended: lost, it does not go on', async (t) => {
  for (const after of [() => fileTop(RUNNING, ENDED), () => { throw err(404); }]) {
    let g = () => running(Q()), verify = () => fileTop(RUNNING);
    const v = await view(t, { gate: () => g(), verify: () => verify() });
    g = () => over(Q());
    verify = () => fileTop(RUNNING, ENDED);
    await v.tick();
    g = LOST;
    verify = after;
    await v.tick();
    assert.match(document.body.textContent, /Lost: look first\./);
    assert.doesNotMatch(document.body.textContent, /goes on/);
    t.mock.timers.reset();
  }
});

test('opened again after the approval ended elsewhere: straight to the script that runs, with Stop', async (t) => {
  for (const gate of [{ running: { step: 0, id: RUN } }, { pending: false, loop: 'silent' }]) {
    const top = fileTop(RUNNING, ENDED);
    top.runner.gate = gate;
    await view(t, { gate: () => over(Q()), verify: () => top });
    assert.strictEqual(rm('stop').shown, true);
    t.mock.timers.reset();
  }
  assert.strictEqual(M.sheetModel(fileTop({ id: RUN, state: 'done', rc: 0 }, ENDED), 'ask1').resume, false);
});

test('a second Stop promises no new time: it says when the first one came', async (t) => {
  let res = { ok: true }, fail = false;
  const v = await view(t, { gate: () => running(Q()), post: () => { if (fail) throw err(502, '', { unsure: true }); return res; } });
  await rm('stop').click();
  await settle();
  await v.tick();
  assert.strictEqual(rm('ask-head').textContent, 'Stopping… it has 10 seconds to clean up.');
  for (let i = 0; i < 40; i++) await v.tick();
  res = { ok: true, first: at(20, 14) };
  await rm('stop').click();
  await settle();
  assert.doesNotMatch(v.asked[1], /10 seconds/);
  assert.match(rm('ask-head').textContent, /^Asked again\. The first Stop came at 20:14; the script gets no new time\.$/);
  for (let i = 0; i < 11; i++) await v.tick();
  assert.match(rm('ask-head').textContent, /^You asked to stop at 20:14, and it has not ended yet\. Ask tower to look on \w+\.$/);
  assert.strictEqual(rm('stop').shown, true);
  t.mock.timers.reset();
  // an older tower says nothing about the first: this phone knows it itself
  res = { ok: true };
  const w = await view(t, { gate: () => running(Q()), post: () => res });
  await rm('stop').click();
  await settle();
  for (let i = 0; i < 11; i++) await w.tick();
  await rm('stop').click();
  await settle();
  assert.match(rm('ask-head').textContent, /^Asked again\. The first Stop came at 20:15; the script gets no new time\.$/);
  t.mock.timers.reset();
  // another tab stopped it, or the sheet was opened again, or the answer got lost: a look says it
  let q = Q();
  const x = await view(t, { gate: () => running(q), post: () => { throw err(502, '', { unsure: true }); } });
  await rm('stop').click();
  await settle();
  assert.match(rm('ask-msg').textContent, /^Not confirmed/);
  q = Q({ stop: at(20, 15) });
  await x.tick();
  assert.strictEqual(rm('ask-head').textContent, 'Stopping. The Stop came at 20:15; the script has 10 seconds from then.');
  assert.deepStrictEqual([rm('stop').shown, rm('ask-input').shown, rm('ask-msg').textContent], [false, false, '']);
});

test('a line for a script that is stopping, or whose approval ended: refused, and not with "it ended"', async (t) => {
  for (const [code, words] of [['input-stopping', 'The script was asked to stop, so it takes no answer any more. Nothing was sent.'], ['ended', 'The approval was ended. Nothing was sent.']]) {
    await view(t, { gate: () => running(Q()), post: () => { throw err(409, code); } });
    rm('ask-input').value = VALUE;
    await rm('ask-send').click();
    await settle();
    assert.strictEqual(rm('ask-msg').textContent, words);
    t.mock.timers.reset();
  }
});

// --- the field: a box for an answer that shows, one line and an eye for a hidden one ---
const OPEN = (o) => Q(Object.assign({ secret: false, text: 'Name:' }, o));
const type = (text) => { const i = rm('ask-input'); i.value = text; if (i.on.input) i.on.input({ target: i }); return i; };
const press = (k, ev) => { let stopped = false; rm('ask-input').on[k](Object.assign({ preventDefault() { stopped = true; } }, ev)); return stopped; };
const seen = () => { const e = rm('ask-eye'); return [rm('ask-input').type, e.attrs['aria-pressed'], e.attrs['aria-label']]; };
const SHUT = ['password', 'false', 'Show what I typed'];
const SEEN = ['text', 'true', 'Hide what I typed'];

test('a question that shows: a box of two lines, no eye, and what stands in it is sent exactly', async (t) => {
  const v = await view(t, { gate: () => running(OPEN()) });
  const box = rm('ask-input');
  assert.deepStrictEqual([box.tag, box.rows, box.autocomplete, box.attrs.autocorrect, box.attrs.autocapitalize, box.spellcheck, box.attrs['aria-label']], ['textarea', 2, 'off', 'off', 'off', false, 'Answer to the script']);
  assert.strictEqual(rm('ask-eye').shown, false);
  const long = '  a long answer '.repeat(12);
  type(long);
  assert.strictEqual(rm('ask-lines').shown, false);
  await rm('ask-send').click();
  await settle();
  assert.deepStrictEqual(v.calls, [['input', { elevation: 'e1', run: RUN, ticket: T1, text: long }]]);
});

test('Enter puts no line break in the box, and sends nothing', async (t) => {
  const v = await view(t, { gate: () => running(OPEN()) });
  type('one');
  assert.strictEqual(press('keydown', { key: 'Enter' }), true);
  assert.strictEqual(press('keydown', { key: 'Enter', shiftKey: true }), true);
  assert.strictEqual(press('keydown', { key: 'Enter', isComposing: true }), false); // it ends a word being composed
  assert.strictEqual(press('keydown', { key: 'a' }), false);
  assert.strictEqual(press('beforeinput', { inputType: 'insertLineBreak' }), true);
  assert.strictEqual(press('beforeinput', { inputType: 'insertParagraph' }), true);
  assert.strictEqual(press('beforeinput', { inputType: 'insertFromPaste' }), false);
  await settle();
  assert.deepStrictEqual(v.calls, []);
});

test('pasted lines are not sent silently: said under the field, and he decides', async (t) => {
  for (const [pasted, joined, n] of [['one\ntwo', 'one two', 2], ['one\r\n\r\ntwo\n', 'one two', 4], ['one\n', 'one', 2], ['one\u2028two', 'one two', 2]]) {
    const v = await view(t, { gate: () => running(OPEN()) });
    type(pasted);
    assert.strictEqual(rm('ask-lines').shown, true);
    assert.match(rm('ask-lines').textContent, new RegExp('This has ' + n + ' lines\\. The script reads one line'));
    await rm('ask-send').click();
    await settle();
    assert.deepStrictEqual([v.calls, rm('ask-input').value], [[], pasted], 'nothing sent, and nothing lost');
    assert.match(rm('ask-msg').textContent, /^Not sent: /);
    rm('ask-join').click();
    assert.deepStrictEqual([rm('ask-input').value, rm('ask-lines').shown, rm('ask-msg').textContent], [joined, false, '']);
    await rm('ask-send').click();
    await settle();
    assert.deepStrictEqual(v.calls.map((c) => c[1].text), [joined]);
    t.mock.timers.reset();
  }
});

test('the eye: shows and hides, by name, and leaves the cursor and the keyboard', async (t) => {
  const v = await view(t, { gate: () => running(Q()) });
  assert.strictEqual(rm('ask-eye').shown, true);
  assert.deepStrictEqual(seen(), SHUT);
  const input = type(VALUE);
  input.focus();
  input.setSelectionRange(3, 5);
  let kept = false;
  rm('ask-eye').on.mousedown({ preventDefault() { kept = true; } });
  assert.strictEqual(kept, true, 'the press does not take the focus from the field');
  rm('ask-eye').click();
  assert.deepStrictEqual(seen(), SEEN);
  assert.deepStrictEqual([input.value, input.selectionStart, input.selectionEnd, document.activeElement === input], [VALUE, 3, 5, true]);
  assert.deepStrictEqual([input.autocomplete, input.attrs.autocorrect, input.attrs.autocapitalize, input.spellcheck, input.attrs.writingsuggestions], ['off', 'off', 'off', false, 'false']);
  rm('ask-eye').click();
  assert.deepStrictEqual(seen(), SHUT);
  assert.deepStrictEqual(v.calls, []);
});

test('the eye stays open while the same question stands, and is shut at the next one', async (t) => {
  let q = Q();
  const v = await view(t, { gate: () => running(q) });
  type(VALUE);
  rm('ask-eye').click();
  await v.tick();
  assert.deepStrictEqual(seen(), SEEN);
  q = Q({ ticket: T2, text: 'Other code:' });
  await v.tick();
  assert.deepStrictEqual(seen(), SHUT);
  assert.strictEqual(rm('ask-input').value, VALUE);
});

test('the eye is open and the question turns to one that shows: nothing of it is left', async (t) => {
  let q = Q();
  const v = await view(t, { gate: () => running(q) });
  const hidden = type(VALUE);
  rm('ask-eye').click();
  q = OPEN({ ticket: T2, state: 'maybe' });
  await v.tick();
  assert.deepStrictEqual([rm('ask-input').tag, rm('ask-input').value, hidden.value, hidden.type, rm('ask-eye').shown], ['textarea', '', '', 'password', false]);
  assert.match(rm('ask-msg').textContent, /what you type would show/);
});

test('an answer that shows turns hidden: the text goes along, and several lines are not joined silently', async (t) => {
  for (const [typed, note] of [['half an answer', false], ['two\nlines', true]]) {
    let q = OPEN();
    const v = await view(t, { gate: () => running(q) });
    const box = type(typed);
    q = Q({ ticket: T2 });
    await v.tick();
    assert.deepStrictEqual([rm('ask-input').type, rm('ask-input').value, box.value, rm('ask-eye').shown], ['password', typed.replace('\n', ' '), '', true]);
    assert.match(rm('ask-msg').textContent, /question changed/i);
    assert.strictEqual(rm('ask-lines').shown, note);
    if (note) assert.match(rm('ask-lines').textContent, /one line/);
    t.mock.timers.reset();
  }
});

test('a paste of several lines into the hidden row is said, without its words', async (t) => {
  await view(t, { gate: () => running(Q()) });
  const paste = (text) => rm('ask-input').on.paste({ clipboardData: { getData: () => text } });
  paste(VALUE + '\n'); // the row drops a break at the end: what is sent is what he meant
  assert.strictEqual(rm('ask-lines').shown, false);
  paste(VALUE + '\nmore\n');
  assert.strictEqual(rm('ask-lines').shown, true);
  assert.match(rm('ask-lines').textContent, /more than one line/);
  assert.ok(!rm('ask-lines').textContent.includes(VALUE.slice(0, 8)));
});

test('the eye is shut and the row empty after Send, Stop, the end, the background and the sheet', async (t) => {
  const ways = {
    send: async () => { await rm('ask-send').click(); },
    stop: async () => { await rm('stop').click(); },
    background: () => { document.visibilityState = 'hidden'; document.on.visibilitychange(); },
    hide: () => { document.body.querySelectorAll('button').find((b) => b.textContent === 'Hide').click(); },
    end: async (v, over) => { over(); await v.tick(); },
  };
  for (const [name, go] of Object.entries(ways)) {
    for (const typed of name === 'send' ? [VALUE] : [VALUE, '']) {
      let g = running(Q());
      let top = fileTop(RUNNING);
      const v = await view(t, { gate: () => g, verify: () => top });
      const input = type(typed);
      rm('ask-eye').click();
      await go(v, () => { g = { pending: true, step: 0, attempt: 2, kind: 'look-first', decisions: ['quit'], nonce: '1'.repeat(32), body: 'x' }; top = fileTop({ id: RUN, state: 'done', rc: 3 }); });
      await settle();
      assert.deepStrictEqual([input.type, input.value], ['password', ''], name + ' ' + JSON.stringify(typed));
      t.mock.timers.reset();
    }
  }
});

test('a Stop from another tab hides the row: the eye is shut with it', async (t) => {
  let g = running(Q());
  const v = await view(t, { gate: () => g });
  const input = type(VALUE);
  rm('ask-eye').click();
  g = running(Q({ stop: at(20, 15) }));
  await v.tick();
  assert.deepStrictEqual([input.shown, input.type], [false, 'password']);
});

test('the question changes its kind while he types: the new field takes the keyboard before the old one goes', async (t) => {
  let q = OPEN();
  const v = await view(t, { gate: () => running(q) });
  const box = type('half');
  box.focus();
  let stood = null; // was the old field still on the page when the new one took the focus
  const focus = Node.prototype.focus;
  Node.prototype.focus = function () { stood = box.isConnected; focus.call(this); };
  t.after(() => { Node.prototype.focus = focus; });
  q = Q({ ticket: T2 });
  await v.tick();
  assert.deepStrictEqual([stood, box.isConnected, document.activeElement === rm('ask-input'), rm('ask-input').tag], [true, false, true, 'input']);
});

test('a box that grew is two lines again at the next question that shows', async (t) => {
  let q = OPEN();
  const v = await view(t, { gate: () => running(q) });
  const box = type('long');
  box.style.height = '148px';
  q = Q({ ticket: T2 });
  await v.tick();
  assert.strictEqual(box.style.height, '');
});

test('keyboard up in the home-screen app: the sheet leaves room for the clock, as the session sheet does', () => {
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, 'index.html'), 'utf8');
  assert.ok(css.includes('@media (display-mode:standalone){.rbback.rmkb{padding-top:max(env(safe-area-inset-top),54px)}.rbback.rmkb.rmlow{padding-top:max(env(safe-area-inset-top),20px)}}'));
});
