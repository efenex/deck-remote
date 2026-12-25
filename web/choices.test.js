// Run: node --test web/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const C = require('./choices.js');

const ASK = { id: 'sync', choices_rev: 'r1', choices: [
  { reply: 'git sync two', label: 'Two folders', advice: true },
  { reply: 'delete the old one', confirm: true },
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
  const ask = { choices_rev: 'r1', choices: [{ reply: 'yes, delete all', label: 'No, keep it', confirm: true },
    { reply: 'drop it', confirm: true }, { reply: 'b' }] };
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
  const ask = { choices_rev: 'r1', choices: [{ reply: 'a', label: '<img src=x>' }, { reply: 'b', advice: true }] };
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
