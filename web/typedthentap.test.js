// Run: node --test web/
// He typed an answer to an ask and then taps another one: both would go out. The button asks once more.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('./choices.js');
const D = require('./towerdraft.js');

const ASK = { choices_rev: 'r1', choices: [
  { reply: 'yes', label: 'Yes, do it', heavy: false }, { reply: 'no', heavy: false }, { reply: 'delete', confirm: true, heavy: false },
  { reply: 'pay', heavy: true },
] };
function stubDoc() {
  const mk = () => {
    const n = { children: [], dataset: {}, listeners: {}, className: '', hidden: false, disabled: false, _text: '',
      append(...c) { n.children.push(...c); }, setAttribute() {}, addEventListener(ev, fn) { n.listeners[ev] = fn; },
      set textContent(v) { n._text = String(v); n.children = []; }, get textContent() { return n._text + n.children.map((c) => c.textContent).join(''); },
      set innerHTML(_) { throw new Error('what he typed is data: textContent only'); },
    };
    return n;
  };
  return { createElement: mk };
}
const click = (b) => b.listeners.click({ stopPropagation() {} });
function open(t, typed, ask = ASK) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 });
  const store = C.createStore(), sent = [], now = { typed };
  const box = C.box(stubDoc(), 'q', ask, store, (id, rev, c) => sent.push([id, rev, c]), () => box.paint(), undefined, () => now.typed);
  return { store, sent, now, box, buttons: box.children.slice(0, ask.choices.length), tick: (ms) => t.mock.timers.tick(ms) };
}

test('another answer than the one he typed: the first tap says so and sends nothing, the second sends', (t) => {
  const v = open(t, 'no <b>thanks</b>'), [yes] = v.buttons;
  assert.equal(yes.textContent, 'Yes, do it', 'nothing extra before a tap');
  click(yes);
  assert.deepEqual(v.sent, []);
  assert.equal(yes.textContent, 'Tap again to confirm: Yes, do it' + 'sends: yes' + 'you already typed: no <b>thanks</b>');
  v.tick(C.ARM_MIN_MS);
  click(yes);
  assert.equal(v.sent.length, 1);
  assert.deepEqual(v.sent[0].slice(0, 2), ['q', 'r1']);
  assert.equal(v.sent[0][2].reply, 'yes');
  assert.equal(v.sent[0][2].confirm, false, 'the choice itself is handed on as tower gave it');
});

test('nothing typed, or an older page without that word: one tap sends, as before', (t) => {
  const v = open(t, '');
  click(v.buttons[0]);
  assert.equal(v.sent.length, 1);
  const sent = [], store = C.createStore();
  const box = C.box(stubDoc(), 'q', ASK, store, (id, rev, c) => sent.push(c.reply), () => box.paint());
  click(box.children[0]);
  assert.deepEqual(sent, ['yes']);
});

test('the very answer that he typed needs no second tap; spaces and capitals do not make it another one', (t) => {
  const v = open(t, ' No ');
  click(v.buttons[1]);
  assert.equal(v.sent.length, 1);
});

test('an answer that asks twice anyway still takes two taps, not three, and says what was typed', (t) => {
  const v = open(t, 'wait'), del = v.buttons[2], pay = v.buttons[3];
  click(del);
  assert.match(del.textContent, /^Tap again to confirm: deleteyou already typed: wait$/);
  v.tick(C.ARM_MIN_MS);
  click(pay);
  assert.match(pay.textContent, /^Tap again to confirm: payyou already typed: waitthen Face ID$/);
  v.tick(C.ARM_MIN_MS);
  click(pay);
  assert.deepEqual(v.sent.map((x) => x[2].reply), ['pay']);
});

test('a button that was confirmed over the typed answer: another one in its place does not ask again', (t) => {
  const v = open(t, 'wait'), [yes, no] = v.buttons;
  click(yes);
  v.tick(C.ARM_MIN_MS);
  click(yes);
  v.store.accepted('q', 'r1', 'yes', { t: 1 });
  v.store.sync({ q: { rev: 'r1', reply: 'yes', state: 'sending', t: 1, swap: true } });
  v.box.paint();
  click(no);
  assert.deepEqual(v.sent.map((x) => x[2].reply), ['yes', 'no']);
});

test('a long text is cut, and a double tap is no confirmation', (t) => {
  const v = open(t, 'word '.repeat(60)), [yes] = v.buttons;
  click(yes);
  v.tick(100);
  click(yes);
  assert.deepEqual(v.sent, []);
  const said = yes.textContent.split('you already typed: ')[1];
  assert.ok(said.length <= 61 && said.endsWith('…'), said);
});

test('typed(): the last answer that may have reached tower, from this phone or another; not one that failed', () => {
  const s = D.createSends(null, { now: () => 5000, newId: () => 'c1' });
  assert.equal(s.typed('q'), '');
  s.begin('q', 'no');
  assert.equal(s.typed('q'), 'no', 'on its way');
  s.accepted('q', 'c1', { requestId: 'r1' });
  assert.equal(s.typed('q'), 'no', 'waiting for tower');
  s.verdict('q', 'r1', 'failed', 'gone');
  assert.equal(s.typed('q'), '', 'it did not arrive');
  s.verdict('q', 'r1', 'unknown', '');
  assert.equal(s.typed('q'), 'no', 'nobody knows');
  s.verdict('q', 'r1', 'sent', '');
  assert.equal(s.typed('q'), 'no');
  s.sync([{ ask: 'other', id: 'x', text: 'later', state: 'sent', at: 4000 }]);
  assert.equal(s.typed('other'), 'later');
  s.begin('q', 'maybe');
  s.refused('q', 'c1', false, 'timeout');
  assert.equal(s.typed('q'), 'maybe', 'no answer from the server: it may be there');
});
