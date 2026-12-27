// Run: node --test web/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const C = require('./choices.js');

const ASK = { id: 'sync', choices_rev: 'r1', choices: [
  { reply: 'git sync two', label: 'Two folders', advice: true, heavy: false },
  { reply: 'delete the old one', confirm: true, heavy: false },
] };
const [TWO, DEL] = C.read(ASK).choices;

test('no field, or anything off, means no buttons', () => {
  assert.strictEqual(C.read({ text: 'Reply yes or no' }), null);
  assert.strictEqual(C.read({ choices: ASK.choices }), null, 'no revision: an old feed');
  const bad = (choices) => assert.strictEqual(C.read({ choices_rev: 'r', choices }), null, JSON.stringify(choices));
  bad([]);
  bad('yes');
  bad(Array.from({ length: 7 }, (_, i) => ({ reply: 'r' + i })));
  bad([{ reply: 'a' }, { reply: 'a' }]);
  bad([{ reply: 'a\nb' }]);
  bad([{ reply: 'a\u2028b' }]);
  bad([{ reply: 'a', label: 5 }]);
  bad([{ reply: 'a', advice: true }, { reply: 'b', advice: true }]);
  assert.strictEqual(C.read(ASK).choices[1].label, 'delete the old one', 'without a label the reply itself');
});

test('one send: a second tap while the first is under way, or after it, does nothing', () => {
  const s = C.createStore();
  assert.strictEqual(s.tap('sync', 'r1', TWO, 0), 'send');
  assert.strictEqual(s.tap('sync', 'r1', TWO, 5), 'ignore');
  assert.strictEqual(s.tap('sync', 'r1', DEL, 2000), 'ignore');
  assert.strictEqual(s.tap('sync', 'r2', TWO, 3000), 'ignore', 'in flight: not even on a newer revision');
  assert.deepStrictEqual(s.view('sync', 'r1'), { locked: true, kind: 'warn', text: 'sending: git sync two' });
  s.accepted('sync', 'r1', 'git sync two');
  assert.strictEqual(s.tap('sync', 'r1', TWO, 60000), 'ignore');
  assert.strictEqual(s.view('sync', 'r2').locked, false);
  assert.match(s.view('sync', 'r2').text, /waiting for tower: git sync two\. The ask has changed/);
});

test('confirm needs a second tap, and a double tap is not one', () => {
  const s = C.createStore();
  assert.strictEqual(s.tap('sync', 'r1', DEL, 1000), 'arm');
  assert.strictEqual(s.tap('sync', 'r1', DEL, 1000 + C.ARM_MIN_MS - 1), 'ignore');
  const late = 1000 + C.ARM_MIN_MS + C.ARM_MAX_MS;
  assert.strictEqual(s.tap('sync', 'r1', DEL, late), 'arm', 'too late: arm again');
  assert.strictEqual(s.tap('sync', 'r1', DEL, late + C.ARM_MIN_MS), 'send');
  const triple = C.createStore();
  assert.deepStrictEqual([0, 400, 650].map((t) => triple.tap('sync', 'r1', DEL, t)), ['arm', 'ignore', 'ignore']);
  const other = C.createStore();
  other.tap('sync', 'r1', DEL, 1000);
  assert.strictEqual(other.tap('sync', 'r2', DEL, 2000), 'arm', 'a changed ask does not inherit the first tap');
});

test('the confirm step shows the exact reply when the label says something else', () => {
  const store = C.createStore(), sent = [];
  const ask = { choices_rev: 'r1', choices: [{ reply: 'yes, delete all', label: 'No, keep it', confirm: true, heavy: false },
    { reply: 'drop it', confirm: true, heavy: false }, { reply: 'b', heavy: false }] };
  const box = C.box(stubDoc(), 'sync', ask, store, (id, rev, c) => sent.push(c.reply), () => box.paint());
  const [a, plain, b] = box.children;
  assert.strictEqual(a.textContent, 'No, keep it', 'nothing extra before the first tap');
  click(a);
  assert.strictEqual(a.textContent, 'Tap again to confirm: No, keep itsends: yes, delete all');
  click(b);
  assert.deepStrictEqual(sent, [], 'a tap right after arming is a slip, whatever it lands on');
  click(plain);
  assert.strictEqual(plain.textContent, 'drop it', 'still within the slip window');
});

test('a failed send gives the buttons back; an unconfirmed delivery does not', () => {
  const s = C.createStore();
  s.tap('sync', 'r1', TWO, 0);
  s.refused('sync', 'r1', TWO.reply, Object.assign(new Error('Host did not respond within 12 s'), { unsure: true }));
  assert.strictEqual(s.view('sync', 'r1').locked, false);
  assert.match(s.view('sync', 'r1').text, /^Not confirmed/);
  s.tap('sync', 'r1', TWO, 1000);
  s.refused('sync', 'r1', TWO.reply, Object.assign(new Error('read-only token'), { status: 403 }));
  assert.strictEqual(s.view('sync', 'r1').text, 'Not sent: read-only token');
  s.tap('sync', 'r1', TWO, 2000);
  s.verdict('sync', { rev: 'r1', reply: TWO.reply, state: 'failed', error: 'pane gone' });
  s.accepted('sync', 'r1', TWO.reply); // the response arrives after the verdict
  assert.deepStrictEqual(s.view('sync', 'r1'), { locked: false, kind: 'err', text: 'Not sent: pane gone' });
  s.sync({ sync: { rev: 'r1', reply: TWO.reply, state: 'sending' } }); // an older overview read
  assert.strictEqual(s.view('sync', 'r1').locked, false);
  s.verdict('sync', { rev: 'r1', reply: TWO.reply, state: 'unknown', error: 'typed, not submitted' });
  assert.strictEqual(s.view('sync', 'r1').locked, true);
});

test('closed, changed and already answered asks are said so', () => {
  const refuse = (code, extra) => {
    const s = C.createStore();
    s.tap('sync', 'r1', TWO, 0);
    s.refused('sync', 'r1', TWO.reply, Object.assign(new Error('nothing was sent'), { status: 409, data: Object.assign({ code }, extra) }));
    return s;
  };
  for (const code of ['ask_closed', 'ask_changed']) {
    const s = refuse(code);
    assert.deepStrictEqual(s.view('sync', 'r1'), { locked: true, kind: 'err', text: 'nothing was sent' });
    assert.strictEqual(s.view('sync', 'r2').locked, false, 'the redrawn ask can be answered');
  }
  const s = refuse('already_sent', { choice: { rev: 'r1', reply: 'delete the old one', state: 'sent' } });
  assert.deepStrictEqual(s.view('sync', 'r1'), { locked: true, kind: 'sent', text: 'sent: delete the old one' });
});

test("the server's records survive a reload and never undo a POST in flight", () => {
  const s = C.createStore();
  s.sync({ sync: { rev: 'r1', reply: TWO.reply, state: 'sending' } });
  assert.strictEqual(s.tap('sync', 'r1', TWO, 0), 'ignore');
  s.tap('other', 'r1', TWO, 0);
  s.sync({ other: { rev: 'r1', reply: TWO.reply, state: 'failed', error: 'an older try' } });
  assert.strictEqual(s.view('other', 'r1').locked, true);
});

// What the server knows is what the phone says: "sent" only once tower has it.
test('waiting, delivered, failed and unknown read differently', () => {
  const s = C.createStore();
  const at = (state, error) => { s.sync({ sync: { rev: 'r1', reply: 'go left', state, error } }); return s.view('sync', 'r1'); };
  assert.deepStrictEqual(at('sending'), { locked: true, kind: 'warn', text: 'waiting for tower: go left' });
  assert.deepStrictEqual(at('sent'), { locked: true, kind: 'sent', text: 'sent: go left' });
  assert.match(at('unknown').text, /^not confirmed: go left/);
  assert.strictEqual(at('failed', 'target busy').text, 'Not sent: target busy');
  s.tap('sync', 'r1', TWO, 0);
  s.accepted('sync', 'r1', TWO.reply);
  assert.strictEqual(s.view('sync', 'r1').text, 'waiting for tower: ' + TWO.reply);
  s.verdict('sync', { rev: 'r1', reply: TWO.reply, state: 'sent' });
  at('sent');
  assert.strictEqual(s.view('sync', 'r1').text, 'sent: go left');
});

// An answer that waits says from when and what for; while nothing of it was typed another one may take its place.
test('a waiting answer says why, and another button takes its place', () => {
  const s = C.createStore(), at = new Date(2026, 11, 27, 7, 57).getTime(), real = Date.now;
  Date.now = () => at + 300000;
  try {
    const rec = (more) => Object.assign({ rev: 'r1', reply: TWO.reply, state: 'sending', at, why: 'tower is busy' }, more);
    const other = Object.assign({}, TWO, { reply: 'another', confirm: false, heavy: false });
    s.sync({ sync: rec() });
    assert.deepStrictEqual(s.view('sync', 'r1'), { locked: true, kind: 'warn', text: 'waiting for tower: ' + TWO.reply + ' (since 07:57, tower is busy)' });
    assert.strictEqual(s.tap('sync', 'r1', other, 0), 'ignore', 'typed already');
    s.sync({ sync: rec({ swap: true }) });
    assert.match(s.view('sync', 'r1').text, /tower is busy\)\. Another button takes its place\.$/);
    assert.strictEqual(s.tap('sync', 'r1', Object.assign({}, TWO, { confirm: false }), 0), 'ignore', 'the same answer waits already');
    assert.strictEqual(s.tap('sync', 'r1', other, 0), 'send');
    assert.deepStrictEqual(s.extra('sync'), { after: 0 });
    // no Face ID: the first one still goes, and the page says both
    s.refused('sync', 'r1', 'another', Object.assign(new Error('Face ID was cancelled'), { unsure: false }));
    assert.match(s.view('sync', 'r1').text, /^Not replaced: Face ID was cancelled\. Still waiting for tower: .*since 07:57/);
    s.sync({ sync: rec({ swap: true }) });
    assert.match(s.view('sync', 'r1').text, /^Not replaced/, 'a refresh does not take the reason away');
    // it does take its place; its own word came before the response
    assert.strictEqual(s.tap('sync', 'r1', other, 0), 'send');
    s.sync({ sync: rec({ reply: 'another', n: 1, why: 'tower is not running' }) });
    assert.match(s.view('sync', 'r1').text, /^sending/);
    s.accepted('sync', 'r1', 'another');
    assert.strictEqual(s.view('sync', 'r1').text, 'waiting for tower: another (since 07:57, tower is not running)');
    assert.strictEqual(s.outcome('sync', 'r1'), 'answered');
  } finally { Date.now = real; }
});

test('word of an answer to an older revision does not hide the present one', () => {
  const s = C.createStore(), A = { rev: 'r1', reply: 'old', state: 'sending', t: 5, why: 'tower is busy' };
  s.sync({ sync: A });
  assert.strictEqual(s.tap('sync', 'r2', Object.assign({}, TWO, { confirm: false }), 0), 'send');
  s.verdict('sync', Object.assign({}, A, { state: 'sent' }));
  assert.match(s.view('sync', 'r2').text, /^sending/);
  s.accepted('sync', 'r2', TWO.reply, { t: 9 });
  s.sync({ sync: A });
  s.verdict('sync', Object.assign({}, A, { state: 'sent' }));
  assert.deepStrictEqual(s.view('sync', 'r2'), { locked: true, kind: 'warn', text: 'waiting for tower: ' + TWO.reply });
  s.verdict('sync', { rev: 'r2', reply: TWO.reply, state: 'sent', t: 9 });
  assert.strictEqual(s.view('sync', 'r2').kind, 'sent');
});

// --- the DOM box, on a minimal element stub ---------------------------------
function stubDoc() {
  const mk = (tag) => {
    const n = { tag, children: [], dataset: {}, listeners: {}, className: '', hidden: false, disabled: false, _text: '',
      append(...c) { n.children.push(...c); }, setAttribute() {},
      addEventListener(ev, fn) { n.listeners[ev] = fn; },
      set textContent(v) { n._text = String(v); n.children = []; }, get textContent() { return n._text + n.children.map((c) => c.textContent).join(''); },
      set innerHTML(_) { throw new Error('labels are data: textContent only'); },
    };
    return n;
  };
  return { createElement: mk };
}
const click = (b) => { if (!b.disabled) b.listeners.click({ stopPropagation() {} }); };

test('box: labels as text, one send, buttons off and "sending: <reply>" at once', () => {
  const store = C.createStore(), sent = [];
  const ask = { choices_rev: 'r1', choices: [{ reply: 'a', label: '<img src=x>', heavy: false }, { reply: 'b', advice: true, heavy: false }] };
  const box = C.box(stubDoc(), 'sync', ask, store, (id, rev, c) => sent.push([id, rev, c.reply]), () => box.paint());
  const [a, b, status] = box.children;
  assert.strictEqual(a.textContent, '<img src=x>');
  assert.match(b.textContent, /^btower\u2019s advice$/);
  assert.strictEqual(status.hidden, true);
  click(a);
  a.listeners.click({ stopPropagation() {} }); // a click already queued when the button went off
  click(b);
  assert.deepStrictEqual(sent, [['sync', 'r1', 'a']]);
  assert.strictEqual(a.disabled, true);
  assert.strictEqual(b.disabled, true);
  assert.strictEqual(status.textContent, 'sending: a');
  assert.strictEqual(C.box(stubDoc(), 'sync', { text: 'no choices' }, store, () => {}, () => {}), null);
});

// --- heavy answers ------------------------------------------------------------
const HEAVY = { choices_rev: 'r1', choices: [{ reply: 'keep', heavy: false }, { reply: 'drop it', label: 'Drop it', heavy: true }, { reply: 'bare' }] };
// a box on a store with a clock: tap by label start, what is on it now
function boxOf(store, sent, ask = HEAVY) {
  const box = C.box(stubDoc(), 'a', ask, store, (id, rev, c) => sent.push([c.reply, c.heavy, store.extra('a')]), () => box.paint());
  const find = (label) => box.children.find((n) => n.tag === 'button' && !n.hidden && n.textContent.startsWith(label));
  return { box, find, tap: (label) => { const b = find(label); assert.ok(b && !b.disabled, 'no live button ' + label); click(b); }, text: () => box.children.filter((n) => !n.hidden).map((n) => n.textContent + (n.disabled ? ' (off)' : '')).join(' | ') };
}

test('only an explicit heavy: false is light; anything else takes a second tap and says Face ID', (t) => {
  const marks = [false, true, undefined, 0, null, 'false'];
  assert.deepStrictEqual(marks.map((heavy) => { const c = C.read({ choices_rev: 'r', choices: [{ reply: 'a', heavy }] }).choices[0]; return [c.heavy, c.confirm]; }),
    [[false, false], ...Array(5).fill([true, true])]);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const sent = [], b = boxOf(C.createStore(), sent);
  assert.strictEqual(b.find('keep').textContent, 'keep');
  assert.match(b.find('bare').textContent, /Face ID$/);
  b.tap('Drop it');
  assert.deepStrictEqual(sent, []);
  assert.match(b.find('Tap again').textContent, /Drop it.*then Face ID$/);
  t.mock.timers.tick(700);
  b.tap('Tap again');
  assert.deepStrictEqual(sent, [['drop it', true, {}]]);
});

test('Answer again: after an answer the heavy buttons come back, bound to the send that was seen; a failure keeps that', (t) => {
  for (const state of ['sent', 'unknown']) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const store = C.createStore(), sent = [], b = boxOf(store, sent);
    store.sync({ a: { rev: 'r1', reply: 'keep', state, n: 2 } });
    b.box.paint();
    assert.strictEqual(b.find('Drop it').disabled, true);
    b.tap('Answer again');
    assert.deepStrictEqual([b.find('keep').disabled, b.find('Drop it').disabled, b.find('Answer again')], [true, false, undefined]);
    b.tap('Drop it'); t.mock.timers.tick(700); b.tap('Tap again');
    assert.deepStrictEqual(sent.pop(), ['drop it', true, { after: 2 }]);
    store.sync({ a: { rev: 'r1', reply: 'keep', state, n: 2 } }); // a read from before
    assert.strictEqual(store.view('a', 'r1').text, 'sending: drop it');
    store.refused('a', 'r1', 'drop it', Object.assign(new Error('Load failed'), { unsure: true }));
    b.box.paint();
    b.tap('Send again: Drop it');
    assert.deepStrictEqual(sent.pop(), ['drop it', true, { after: 2 }], 'the repeat follows the same send');
    store.verdict('a', { rev: 'r1', reply: 'drop it', state: 'sent', n: 3 });
    store.sync({ a: { rev: 'r1', reply: 'keep', state, n: 2 } });
    assert.strictEqual(store.view('a', 'r1').text, 'sent: drop it');
    b.box.paint();
    assert.strictEqual(b.find('Drop it').disabled, true, 'one more answer needs one more "Answer again"');
    t.mock.timers.reset();
  }
  const store = C.createStore(), only = { choices_rev: 'r1', choices: [{ reply: 'keep', heavy: false }] };
  store.sync({ a: { rev: 'r1', reply: 'keep', state: 'sent' } });
  assert.strictEqual(boxOf(store, [], only).find('Answer again'), undefined, 'a light answer can be typed');
});

test('a no to HOLD on "Answer again" gives back what was there', () => {
  const s = C.createStore(), c = { reply: 'drop it', heavy: true, confirm: false };
  s.sync({ a: { rev: 'r1', reply: 'keep', state: 'sent' } });
  assert.strictEqual(s.tap('a', 'r1', c, 0), 'ignore');
  s.reopen('a');
  assert.strictEqual(s.tap('a', 'r1', Object.assign({}, c, { heavy: false }), 0), 'ignore', 'light stays locked');
  assert.strictEqual(s.tap('a', 'r1', c, 0), 'send');
  s.cancel('a', 'r1', 'drop it');
  assert.strictEqual(s.view('a', 'r1').text, 'sent: keep');
});

// --- no connection --------------------------------------------------------------
const LOST = () => Object.assign(new Error('Load failed'), { unsure: true });

test('Send again: one tap, only for an answer that no server refused', () => {
  const at = (err) => { const store = C.createStore(), sent = [], b = boxOf(store, sent, ASK); store.tap('a', 'r1', Object.assign({}, DEL, { confirm: false }), 0); store.refused('a', 'r1', DEL.reply, err); b.box.paint(); return { b, sent }; };
  const lost = at(LOST());
  assert.match(lost.b.text(), /Not confirmed: Load failed\. It is never sent twice\. \| Send again: delete the old one/);
  assert.doesNotMatch(lost.b.text(), /refused/i);
  lost.b.tap('Send again');
  assert.strictEqual(lost.sent.length, 1, 'no second confirmation');
  assert.match(at(new Error('Load failed')).b.text(), /Not sent: Load failed \| Send again/, 'the Face ID request got lost: nothing was sent');
  assert.strictEqual(at(Object.assign(new Error('read-only token'), { status: 403, unsure: false })).b.find('Send again'), undefined);
});

test('Send again is for the phone that confirmed it: not after a reload, not on another phone', () => {
  const failed = { rev: 'r1', reply: DEL.reply, state: 'failed', error: 'target busy' };
  const other = C.createStore();
  other.sync({ a: failed });
  assert.strictEqual(other.resend('a', 'r1'), '');
  other.verdict('a', failed);
  assert.strictEqual(boxOf(other, [], ASK).find('Send again'), undefined);
  assert.strictEqual(other.view('a', 'r1').locked, false, 'the ordinary buttons are there, with their second tap');
  const mine = C.createStore();
  mine.tap('a', 'r1', Object.assign({}, DEL, { confirm: false }), 0);
  mine.accepted('a', 'r1', DEL.reply);
  mine.sync({ a: { ...failed, state: 'sending' } });
  mine.verdict('a', failed);
  assert.strictEqual(mine.resend('a', 'r1'), DEL.reply);
});

test('a repeat that finds its own answer is no refusal; another answer, or an earlier send, is', () => {
  const at = (choice, after) => { const s = C.createStore(); if (after !== undefined) { s.sync({ a: { rev: 'r1', reply: 'x', state: 'sent', n: after } }); s.reopen('a'); } s.tap('a', 'r1', { reply: 'x', heavy: true }, 0); return s.isMine('a', 'r1', 'x', { data: { code: 'already_sent', choice } }); };
  assert.strictEqual(at({ rev: 'r1', reply: 'x', state: 'sent' }), true);
  assert.strictEqual(at({ rev: 'r1', reply: 'y', state: 'sent' }), false);
  assert.strictEqual(at({ rev: 'r1', reply: 'x', state: 'sent', n: 1 }, 1), false, 'the answer before this one');
  assert.strictEqual(at({ rev: 'r1', reply: 'x', state: 'sending', n: 2 }, 1), true);
});

test('the verdict is here before the repeat finds the answer: still no refusal, and it stays "sent"', () => {
  const s = C.createStore(), err = { data: { code: 'already_sent', choice: { rev: 'r1', reply: TWO.reply, state: 'sending' } } };
  s.tap('a', 'r1', TWO, 0);
  s.verdict('a', { rev: 'r1', reply: TWO.reply, state: 'sent' });
  assert.strictEqual(s.isMine('a', 'r1', TWO.reply, err), true);
  s.refused('a', 'r1', TWO.reply, err);
  assert.strictEqual(s.view('a', 'r1').text, 'sent: ' + TWO.reply);
});

test('persist: the same request again by itself, at once when the connection is back, and then no more', async () => {
  const run = async (outcomes, more) => {
    const log = [], back = new Set();
    let now = 0;
    const o = { back, waits: [1, 1, 1, 1, 1], onLost: () => log.push('lost'), onAgain: () => { now += 4000; log.push('again'); }, now: () => now, ...more };
    const p = C.persist(async () => { const x = outcomes.length > 1 ? outcomes.shift() : outcomes[0]; log.push('post'); if (x instanceof Error) throw x; return x; }, o);
    return { log, back, end: await p.catch((e) => e) };
  };
  let r = await run([LOST(), LOST(), 'ok']);
  assert.deepStrictEqual([r.end, r.log, r.back.size], ['ok', ['post', 'lost', 'again', 'post', 'again', 'post'], 0]);
  r = await run([LOST()]);
  assert.strictEqual(r.end.message, 'Load failed');
  assert.strictEqual(r.log.filter((x) => x === 'post').length, 6, 'about 20 seconds: ' + r.log);
  for (const no of [Object.assign(new Error('no'), { status: 403 }), Object.assign(new Error('Face ID cancelled'), { local: true })]) {
    r = await run([no, 'ok']);
    assert.deepStrictEqual([r.end, r.log], [no, ['post']], 'a real no is not repeated');
  }
  r = await run([LOST(), 'ok'], { onAgain: () => { throw Object.assign(new Error('the ask changed'), { local: true, unsure: true }); } });
  assert.deepStrictEqual([r.end.message, r.log], ['the ask changed', ['post', 'lost']]);
  const back = new Set(), t0 = Date.now();
  setTimeout(() => [...back].forEach((go) => go()), 20);
  let n = 0;
  await C.persist(async () => { if (!n++) throw LOST(); }, { back, onAgain() {} });
  assert.ok(Date.now() - t0 < 800, 'it waited for its timer');
});

test('persist: a look that fails says nothing about the answer: not confirmed, and only a no to the answer is a no', async () => {
  const GET = (more) => Object.assign(new Error('look failed'), { unsure: false }, more); // what api('GET') throws
  const run = async (look, more) => {
    let now = 0, posts = 0, looks = 0;
    const end = await C.persist(async () => { posts++; throw LOST(); }, { waits: [1, 1, 1, 1, 1], now: () => (now += 1000), onAgain: async () => { looks++; throw look; }, ...more }).catch((e) => e);
    return { end, posts, looks };
  };
  let r = await run(GET());
  assert.strictEqual(r.end.unsure, true, 'no connection');
  assert.ok(r.posts === 1 && r.looks > 2, 'it looks again: ' + r.looks);
  r = await run(GET({ status: 502, data: { raw: 'Bad gateway' } }));
  assert.ok(r.end.unsure === true && r.looks > 2, 'a proxy or a server in trouble');
  r = await run(GET({ status: 401 }));
  assert.deepStrictEqual([r.end.unsure, r.posts, r.looks], [true, 1, 1], 'the server refused the look, not the answer');
  r = await run(GET(), { look: true });
  assert.deepStrictEqual([r.end.unsure, r.posts], [true, 0], 'Send again looks before it sends');
  const no = Object.assign(new Error('no'), { status: 403, unsure: false });
  const end = await C.persist(async () => { throw no; }, { onAgain() {} }).catch((e) => e);
  assert.deepStrictEqual([end, end.unsure], [no, false]);
});

test('Send again whose Face ID request gets lost: the answer before it may still have arrived', () => {
  const s = C.createStore(), c = Object.assign({}, DEL, { confirm: false });
  s.tap('a', 'r1', c, 0); s.refused('a', 'r1', DEL.reply, LOST());
  for (const e of [new Error('Load failed'), Object.assign(new Error('Face ID was cancelled'), { local: true })]) {
    assert.strictEqual(s.tap('a', 'r1', c, 0), 'send');
    s.refused('a', 'r1', DEL.reply, Object.assign(e, { unsure: false }));
    assert.match(s.view('a', 'r1').text, /^Not confirmed: /);
    assert.strictEqual(s.resend('a', 'r1'), DEL.reply);
  }
  // the server looks for the earlier one first: its own no means that there is none
  s.tap('a', 'r1', c, 0);
  s.refused('a', 'r1', DEL.reply, Object.assign(new Error('too many'), { status: 429, unsure: false, data: { code: 'too_many', error: 'too many' } }));
  assert.match(s.view('a', 'r1').text, /^Not sent: too many/);
});

test('a slow send gets a word, but not while Face ID is open', () => {
  const s = C.createStore();
  s.tap('a', 'r1', Object.assign({}, DEL, { confirm: false }), 0);
  s.face('a', true, 0);
  assert.strictEqual(s.slow('a', 5000), false);
  s.face('a', false, 5000);
  assert.deepStrictEqual([s.slow('a', 6000), s.slow('a', 7000)], [false, true]);
});

test('choices.js is loaded before app.js and cached by the service worker', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
  assert.match(html, /<script src="\/choices\.js\?v=\d+"><\/script>[\s\S]*<script src="\/app\.js/);
  assert.match(sw, /'\/choices\.js\?v=\d+'/);
});

// A held ask (tower_hold.go): the server refuses once; only a yes repeats it with the hold's text.
const HELD = () => Object.assign(new Error('on HOLD'), { status: 409, data: { code: 'ask_held', hold: 'key not back', hold_label: 'until 13:25' } });
const holdServer = (calls) => async (method, path, body) => {
  calls.push(body);
  if (body.hold_ok !== 'key not back') throw HELD();
  return { ok: true };
};

test('held: a yes repeats the request with the hold it showed', async () => {
  const calls = [], asked = [];
  await require('./choices.js').held(holdServer(calls), (q) => { asked.push(q); return true; }, '/x', { ask: 'a' }, 'Go anyway?');
  assert.deepStrictEqual(calls, [{ ask: 'a' }, { ask: 'a', hold_ok: 'key not back' }]);
  assert.deepStrictEqual(asked, ['HOLD (until 13:25): key not back\n\nGo anyway?']);
});

test('held: a no sends nothing more', async () => {
  const calls = [];
  await assert.rejects(require('./choices.js').held(holdServer(calls), () => false, '/x', { ask: 'a' }, 'Go?'), (e) => e.cancelled === true);
  assert.strictEqual(calls.length, 1);
});

test('held: an ordinary request goes once and asks nothing', async () => {
  let calls = 0;
  await require('./choices.js').held(async () => { calls++; return {}; }, () => assert.fail('asked'), '/x', {}, 'Go?');
  assert.strictEqual(calls, 1);
});

test('held: a cancelled tap leaves the button free', () => {
  const store = require('./choices.js').createStore();
  const choice = { reply: 'yes', confirm: false };
  assert.strictEqual(store.tap('a', 'r1', choice, 1000), 'send');
  store.cancel('a', 'r1', 'yes');
  assert.strictEqual(store.view('a', 'r1').locked, false);
  assert.strictEqual(store.tap('a', 'r1', choice, 9000), 'send');
});

test('heldApi: runner start and gate ask on HOLD, every other call goes through as it is', async () => {
  const calls = [], asked = [];
  const api = require('./choices.js').heldApi(async (...a) => {
    calls.push(a);
    if (a[1].includes('/runner/') && a[2] && !a[2].hold_ok) throw HELD();
    return {};
  }, (q) => { asked.push(q); return true; });
  for (const p of ['start', 'gate']) await api('POST', '/api/rc/tower/runner/' + p, { ask: 'a' });
  assert.strictEqual(asked.length, 2);
  assert.deepStrictEqual(calls.map((c) => c[2].hold_ok), [undefined, 'key not back', undefined, 'key not back']);
  calls.length = 0;
  await api('GET', '/api/rc/tower/runner/gate?elevation=e', undefined, true);
  assert.deepStrictEqual(calls, [['GET', '/api/rc/tower/runner/gate?elevation=e', undefined, true]]);
});
