// Run: node --test web/
// A tap within 0.6 s after a confirm answer was armed sends nothing. The card has to say so.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const C = require('./choices.js');

const ASK = { choices_rev: 'r1', choices: [
  { reply: 'two', heavy: false }, { reply: 'delete it', confirm: true, heavy: false }, { reply: 'drop it', confirm: true, heavy: false },
] };
const [TWO, DEL, DROP] = C.read(ASK).choices;
const SAID = 'Not sent, tap again.';

function stubDoc() {
  const mk = () => {
    const n = { children: [], dataset: {}, listeners: {}, className: '', hidden: false, disabled: false, _text: '',
      append(...c) { n.children.push(...c); }, setAttribute() {}, addEventListener(ev, fn) { n.listeners[ev] = fn; },
      set textContent(v) { n._text = String(v); n.children = []; }, get textContent() { return n._text + n.children.map((c) => c.textContent).join(''); },
    };
    return n;
  };
  return { createElement: mk };
}
const click = (b) => b.listeners.click({ stopPropagation() {} });

test('a swallowed tap is remembered for its own ask and revision, and sends nothing', () => {
  const s = C.createStore();
  assert.strictEqual(s.slipped('q', 'r1', 1000), false, 'no tap yet');
  assert.strictEqual(s.tap('q', 'r1', DEL, 1000), 'arm');
  assert.strictEqual(s.slipped('q', 'r1', 1000), false, 'arming is no slip');
  assert.strictEqual(s.tap('q', 'r1', TWO, 1300), 'ignore', 'another button');
  assert.strictEqual(s.slipped('q', 'r1', 1300), true);
  assert.strictEqual(s.slipped('other', 'r1', 1300), false);
  assert.strictEqual(s.slipped('q', 'r2', 1300), false);
  assert.strictEqual(s.slipped('q', 'r1', 1300 + C.ARM_MAX_MS + 1), false, 'it goes by itself');
  assert.deepStrictEqual(s.view('q', 'r1'), { locked: false, kind: '', text: '' }, 'no record of a send');
});

test('the same button twice in 0.6 s is a slip too; the next good tap ends it', () => {
  const s = C.createStore();
  s.tap('q', 'r1', DEL, 1000);
  assert.strictEqual(s.tap('q', 'r1', DEL, 1200), 'ignore');
  assert.strictEqual(s.slipped('q', 'r1', 1200), true);
  assert.strictEqual(s.tap('q', 'r1', DEL, 1200 + C.ARM_MIN_MS), 'send');
  assert.strictEqual(s.slipped('q', 'r1', 1200 + C.ARM_MIN_MS), false);
  const t = C.createStore();
  t.tap('q', 'r1', DEL, 1000);
  t.tap('q', 'r1', DROP, 1100);
  assert.strictEqual(t.tap('q', 'r1', DROP, 1000 + C.ARM_MIN_MS), 'arm');
  assert.strictEqual(t.slipped('q', 'r1', 1000 + C.ARM_MIN_MS), false);
});

test('a tap that is ignored because an answer is under way is no slip', () => {
  const s = C.createStore();
  s.tap('q', 'r1', TWO, 1000);
  assert.strictEqual(s.tap('q', 'r1', DEL, 1100), 'ignore');
  assert.strictEqual(s.slipped('q', 'r1', 1100), false);
});

test('the clock of the phone is set back just after arming: a tap is not swallowed for ever', () => {
  const s = C.createStore();
  s.tap('q', 'r1', DEL, 1000000);
  assert.strictEqual(s.tap('q', 'r1', TWO, 5000), 'send', 'another button works');
  const t = C.createStore();
  t.tap('q', 'r1', DEL, 1000000);
  assert.strictEqual(t.armed('q', 'r1', DEL.reply, 5000), false, 'a first tap from the future is none');
  assert.strictEqual(t.tap('q', 'r1', DEL, 5000), 'arm', 'and the same button starts again');
});

test('box: says "not sent, tap again" at once, keeps the armed button, and sends on the next tap', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 });
  const store = C.createStore(), sent = [];
  const box = C.box(stubDoc(), 'q', ASK, store, (id, rev, c) => sent.push(c.reply), () => box.paint());
  const [two, del, , status] = box.children;
  click(del);
  assert.strictEqual(status.hidden, true);
  t.mock.timers.tick(200);
  click(two);
  assert.deepStrictEqual(sent, []);
  assert.strictEqual(status.hidden, false, 'drawn at once');
  assert.strictEqual(status.textContent, SAID);
  assert.match(status.className, /\bwarn\b/);
  assert.match(del.textContent, /^Tap again to confirm/);
  t.mock.timers.tick(C.ARM_MAX_MS + 200);
  assert.strictEqual(status.hidden, true, 'the word goes by itself');
  click(del);
  t.mock.timers.tick(100);
  click(two);
  assert.strictEqual(status.textContent, SAID);
  t.mock.timers.tick(C.ARM_MIN_MS);
  click(two);
  assert.deepStrictEqual(sent, ['two']);
  assert.strictEqual(status.textContent, 'sending: two');
});

test('box: what was said already of an earlier answer stays, behind the word', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 });
  const store = C.createStore();
  store.sync({ q: { rev: 'r0', reply: 'old', state: 'sent' } });
  const box = C.box(stubDoc(), 'q', ASK, store, () => {}, () => box.paint());
  const [two, del, , status] = box.children;
  click(del);
  click(two);
  assert.strictEqual(status.textContent, SAID + ' sent earlier: old. The ask has changed since.');
});
