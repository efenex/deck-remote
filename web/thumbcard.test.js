'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const T = require('./thumbcard.js');
const C = require('./choices.js');

const DETAIL = `**Now: choose one of three, 2 minutes.** A copy is made.

Two folders disappear from the list. No loss is proven.
1. \`sync two\` (advice): only two folders. The rest later.
2. \`sync all\`: all of them.
**Never press "Revert" there: it deletes everything.**
**Later, tower puts it here:** step 2.
On blackbird:

    git -C ~/x push origin y
    bash /Users/me/run.sh
    cd /home/me && make
    ssh -t griffin less /home/me/page.md
Checked: a.md, not read by you`;

test('inline: bold and code, and an odd ** stays as it is', () => {
  assert.deepEqual(T.inline('a **b `c`** `**d**`'), [{ k: 'text', t: 'a ' }, { k: 'bold', t: 'b ' }, { k: 'boldcode', t: 'c' }, { k: 'text', t: ' ' }, { k: 'code', t: '**d**' }]);
  assert.deepEqual(T.inline('2 ** 3'), [{ k: 'text', t: '2 ** 3' }]);
  assert.deepEqual(T.inline(null), []);
});

test('lines say where they belong; a page to read is no line to run', () => {
  const b = T.body(DETAIL, ['! kubectl get x', 'words'], 'griffin');
  assert.deepEqual(b.filter((x) => x.k === 'line').map((x) => [x.t, x.where, x.signed]), [
    ['git -C ~/x push origin y', 'laptop', false], ['bash /Users/me/run.sh', 'laptop', false], ['cd /home/me && make', 'here', false], ['kubectl get x', 'here', true]]);
  assert.deepEqual(b.filter((x) => x.k === 'pages').map((x) => x.t), ['/home/me/page.md']);
  assert.equal(T.where('ssh griffin true', 'griffin'), 'laptop');
  assert.equal(T.where("scp 'griffin:/home/a/*' .", 'griffin'), 'laptop');
  assert.equal(T.where('ssh other true', 'griffin'), 'terminal');
  assert.equal(T.where('pbpaste | diff - x', 'griffin'), 'laptop');
  assert.deepEqual(T.body('```\nls\n```\n! pwd', [], '').map((x) => x.t), ['ls', 'pwd']);
});

test('read: question, first line, advice with its answer, and the warnings a fold would hide', () => {
  const r = T.read({ ask: 'x', title: 'Stop copying?', text: '[choice] Reply', detail: DETAIL, choices: [], host: 'griffin' });
  assert.equal(r.question, 'Stop copying?');
  assert.equal(r.now, '**Now: choose one of three, 2 minutes.** A copy is made.');
  assert.match(r.advice, /^`sync two` \(advice\): only two folders\.$/);
  assert.deepEqual(r.careful, ['**Never press "Revert" there: it deletes everything.**']);
  assert.equal(r.lines, 3);
  assert.equal(T.read({ title: 'T', detail: 'a\n- `off`: stops it. My advice when alone.' }).advice, '`off` … My advice when alone.');
  assert.equal(T.read({ title: 'T', detail: DETAIL, choices: [{ reply: 'sync two', label: 'Two', advice: true }] }).advice, 'Two');
});

test('read: advice that stands elsewhere is never called missing; long first lines say that they go on', () => {
  const behind = T.read({ title: 'T', detail: '**Now: read 13 choices.** Advice is behind each.\n1. This? Yes.' });
  assert.deepEqual([behind.advice, behind.silent], ['', false]);
  assert.equal(T.read({ title: 'T', detail: 'Do it.' }).silent, true);
  const long = T.read({ title: 'T', detail: 'First sentence here. ' + 'word '.repeat(80) + '. **Never do this again, it deletes.**' });
  assert.equal(long.now, 'First sentence here. …');
  assert.equal(long.careful.length, 1); // it was cut off above, so it is shown here
  assert.equal(T.read({ text: '[tag] The question?' }).question, 'The question?');
  assert.equal(T.read({ ask: 'only-an-id' }).question, 'only-an-id');
});

test('answers: only an explicit heavy: false goes without Face ID', () => {
  const card = (heavy) => ({ choices_rev: 'r', choices: [Object.assign({ reply: 'a' }, heavy === undefined ? {} : { heavy })] });
  assert.deepEqual([false, true, undefined, 0, null, 'false'].map((h) => { const x = T.answers(card(h), C.read).list[0]; return [x.heavy, x.marked]; }), [[false, true], [true, true], [true, false], [true, false], [true, false], [true, false]]);
  assert.equal(T.answers(Object.assign(card(false), { hold: 'wait' }), C.read).state, 'hold');
  assert.equal(T.answers({ choices: [] }, C.read).state, 'none');
  assert.equal(T.answers({ choices_rev: 'r', choices: [{ reply: 'a\nb', heavy: false }] }, C.read).state, 'bad');
});

test('deck: the ask in front stays until the operator moves', () => {
  const d = T.createDeck();
  assert.equal(d.sync(['a', 'b', 'c']), 'a');
  assert.equal(d.sync(['c', 'b', 'a']), 'a'); // tower sorted again
  assert.equal(d.sync(['c', 'b']), 'a');      // closed elsewhere: still in front, and known to be gone
  assert.equal(d.open(), false);
  assert.equal(d.skip(), 'c');
  assert.equal(d.later(), 'b');
  assert.equal(d.left(), 1);
  assert.equal(d.back(), 'c');
  assert.equal(d.later(), 'b');
  assert.equal(d.sent(), null);               // only the later one is left: ask before starting over
  assert.equal(d.sync(['c', 'b']), null);     // an answer on its way does not come back by itself
  assert.equal(d.laterCount(), 1);
  assert.equal(d.again(), 'c');
  assert.equal(d.show('b'), 'b');             // it did not arrive
  assert.equal(d.sync(['c', 'b', 'new']), 'b');
});

// --- the card on a small stand-in for the page, with the real store of choices.js ---------------
function page() {
  const mk = (tag) => {
    const n = { tag, className: '', children: [], dataset: {}, on: {}, hidden: false, disabled: false, scrollTop: 0, clientHeight: 0, offsetTop: 0, offsetHeight: 0, _text: '',
      classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {},
      append(...c) { n.children.push(...c); }, replaceChildren(...c) { n.children = c; },
      addEventListener(ev, fn) { n.on[ev] = fn; },
      set textContent(v) { n._text = String(v); n.children = []; }, get textContent() { return n._text + n.children.map((c) => c.textContent).join(' '); },
      all(f) { return n.children.flatMap((c) => (c.all ? (f(c) ? [c] : []).concat(c.all(f)) : [])); },
      querySelectorAll: (sel) => n.all((c) => c.className.split(' ').includes(sel.slice(1))), querySelector: (sel) => n.querySelectorAll(sel)[0] || null };
    return n;
  };
  return { createElement: mk, createTextNode: (t) => ({ textContent: String(t) }), addEventListener() {} };
}
const tick = () => new Promise((r) => setImmediate(r));
const ask = (id, rev = 'r1', heavy = false) => ({ id, choices_rev: rev, choices: ['yes', 'no'].map((reply) => (heavy === 'none' ? { reply } : { reply, heavy })) });
const refusal = (code) => Object.assign(new Error('nothing was sent'), { status: 409, data: { code } });
// server.cards: id -> what GET card adds to the ask; server.reply: what POST reply does
function rig(asks) {
  const doc = page(), host = doc.createElement('div'), store = C.createStore();
  const r = { doc, store, asks, titles: {}, posts: [], faceID: [], reply: async () => ({}), clock: 1e6, repaints: 0 };
  r.thumb = T.mount({ doc, host, store, choices: C, openPage() {}, copy() {}, toList() {}, now: () => r.clock, typed: (id) => (r.typed || {})[id] || '', changed: () => { r.repaints++; },
    answer: async (body, a) => { r.posts.push(body); r.faceID.push(a.heavy); return r.reply(body); },
    api: async (method, url) => {
      const id = decodeURIComponent(url.split('ask=')[1]), a = r.asks.find((x) => x.id === id);
      if (!a) throw refusal('ask_closed');
      return { ask: id, title: r.titles[id] || 'Q ' + id, text: '', detail: 'd', items: [], pages: [], choices: a.choices, choices_rev: a.choices_rev, card_rev: 'c-' + (r.titles[id] || '') + a.choices_rev, generated_at: new Date(1e6).toISOString() };
    } });
  r.see = async (list) => { if (list) r.asks = list; r.thumb.update(r.asks); await tick(); };
  r.verdict = async (id, state, rev = 'r1') => { store.verdict(id, { rev, reply: 'yes', state, error: state === 'sent' ? '' : 'pane gone' }); r.thumb.refresh(); await tick(); };
  r.text = () => host.textContent;
  r.button = (label) => host.all((n) => n.tag === 'button' && n.textContent.startsWith(label))[0];
  r.tap = async (label) => { r.clock += 1000; const b = r.button(label); assert.ok(b && !b.disabled, `no live button "${label}" on: ${r.text()}`); b.on.click({ stopPropagation() {} }); await tick(); };
  // the same ask in the list or the Inbox: the box of choices.js on the same store
  r.list = (id) => { const sent = []; const box = C.box(doc, id, r.asks.find((a) => a.id === id), store, (i, rev, c) => sent.push([i, rev, c.reply]), () => box.paint()); return { sent, tap: () => { const b = box.children[0]; assert.equal(b.disabled, false, 'dead button in the list'); b.on.click({ stopPropagation() {} }); } }; };
  return r;
}

test('an answer that is not confirmed, or failed, is not answered: shown, not skipped, never "That was all"', async () => {
  for (const state of ['unknown', 'failed']) {
    const r = rig([ask('a'), ask('b')]);
    r.store.sync({ a: { rev: 'r1', reply: 'yes', state, error: 'pane gone' } }); // tapped in the list; the server restarted
    await r.see();
    assert.equal(r.thumb.current(), 'a', state + ': skipped');
    assert.match(r.text(), /not confirmed/i);
    await r.tap(state === 'unknown' ? 'Next' : 'later');
    assert.equal(r.thumb.current(), 'b');
    await r.tap('yes'); await r.tap('Send');
    assert.match(r.text(), /Nothing more to answer 1 not confirmed · 1 answered, waiting for tower/);
    assert.doesNotMatch(r.text(), /That was all|2 answered/);
    await r.tap('Go through the later ones');
    assert.equal(r.thumb.current(), 'a');
  }
});

test('sending, waiting for tower and sent are answered', async () => {
  for (const state of ['sending', 'sent']) {
    const r = rig([ask('a'), ask('b')]);
    r.store.sync({ a: { rev: 'r1', reply: 'yes', state } });
    await r.see();
    assert.equal(r.thumb.current(), 'b');
  }
  const r = rig([ask('a'), ask('b')]);
  r.store.tap('a', 'r1', { reply: 'yes' }, 0); // the POST of a tap in the list is under way
  await r.see();
  assert.equal(r.thumb.current(), 'b');
});

test('an answered ask comes back when tower changes or reopens it, or when its send fails; else it does not', async () => {
  const over = async (heavy) => { // answered in the list, then "Next" on the card
    const r = rig([ask('a', 'r1', heavy)]);
    await r.see();
    r.store.sync({ a: { rev: 'r1', reply: 'yes', state: 'sending' } });
    r.thumb.refresh();
    await r.tap('Next');
    assert.match(r.text(), /1 answered, waiting for tower/);
    await r.see();
    assert.equal(r.thumb.current(), null, 'an answer on its way stays away');
    return r;
  };
  let r = await over('none');
  await r.see([ask('a', 'r2')]); // tower edits it; a reopened ask has another revision too (ask_choices.py)
  assert.equal(r.thumb.current(), 'a', 'a changed ask is skipped');
  assert.equal(r.button('yes').disabled, false);

  r = await over(false);
  await r.see([]);               // closed, and later open again
  assert.match(r.text(), /That was all/);
  await r.see([ask('a', 'r3')]);
  assert.equal(r.thumb.current(), 'a', 'a reopened ask is skipped');

  for (const state of ['failed', 'unknown']) {
    r = await over(false);
    await r.verdict('a', state); // the verdict alone, no new overview
    assert.equal(r.thumb.current(), 'a', state + ': skipped');
    assert.match(r.text(), /not confirmed/i);
  }
});

test('an older overview after the answer does not bring the ask back', async () => {
  const r = rig([ask('a', 'r1'), ask('b')]);
  const old = r.asks;
  r.asks = [ask('a', 'r2'), ask('b')]; // the card is newer than the overview
  r.thumb.update(old); await tick();
  await r.tap('yes'); await r.tap('Send');
  assert.equal(r.thumb.current(), 'b');
  r.thumb.update(old); await tick();
  assert.match(r.text(), /the last one/);
  await r.see([ask('a', 'r3'), ask('b')]);
  assert.match(r.text(), /2 to go/);
});

test('tower edits the ask while Send is on its way: the changed question is not taken as answered', async () => {
  const r = rig([ask('a', 'r1'), ask('b')]);
  await r.see();
  await r.tap('yes');
  r.reply = async () => { r.asks = [ask('a', 'r2'), ask('b')]; r.thumb.update(r.asks); return {}; }; // the overview is faster than the response
  await r.tap('Send');
  assert.equal(r.thumb.current(), 'b');
  await r.see();
  assert.match(r.text(), /2 to go/, 'the changed question is skipped');
  await r.tap('later');
  assert.equal(r.thumb.current(), 'a');
});

test('heavy, and not marked: the card says so and sends with Face ID; light does not', async () => {
  const r = rig([ask('a', 'r1', true), ask('b', 'r1', 'none'), ask('c')]);
  await r.see();
  assert.match(r.button('yes').textContent, /Face ID/);
  assert.doesNotMatch(r.text(), /did not mark/);
  await r.tap('yes'); await r.tap('Send with Face ID');
  assert.match(r.text(), /did not mark these answers/);
  await r.tap('no'); await r.tap('Send with Face ID');
  assert.doesNotMatch(r.text(), /Face ID/);
  await r.tap('yes'); await r.tap('Send');
  assert.deepEqual(r.faceID, [true, true, false]);
});

test('he typed another answer before: the card says so above Send, and not when it is the same one', async () => {
  const r = rig([ask('a'), ask('b')]);
  await r.see();
  r.typed = { a: ' No ' };
  await r.tap('yes');
  assert.match(r.text(), /you already typed: No/);
  await r.tap('No'); // the way back
  await r.tap('no');
  assert.doesNotMatch(r.text(), /already typed/);
  await r.tap('Send');
  await r.tap('yes');
  assert.doesNotMatch(r.text(), /already typed/, 'another ask');
});

test('no connection: the card says that it sends again, and then one tap is enough', async () => {
  const r = rig([ask('a'), ask('b')]);
  await r.see();
  let end;
  r.reply = () => new Promise((_, no) => { end = no; });
  await r.tap('yes'); await r.tap('Send');
  r.store.again('a', 'r1', 'yes'); r.thumb.refresh();
  assert.match(r.text(), /No connection, sending again/);
  end(Object.assign(new Error('Load failed'), { unsure: true })); await tick();
  assert.match(r.text(), /Not confirmed: Load failed/);
  r.reply = async () => ({});
  await r.tap('Send again: yes');
  assert.equal(r.thumb.current(), 'b');
  assert.equal(r.posts.length, 2);
  assert.deepEqual(r.posts[0], r.posts[1], 'the same request');
});

test('a failure that comes before the response keeps the ask in front', async () => {
  const r = rig([ask('a'), ask('b')]);
  r.reply = async () => { r.store.verdict('a', { rev: 'r1', reply: 'yes', state: 'failed', error: 'pane gone' }); return {}; };
  await r.see();
  await r.tap('yes'); await r.tap('Send');
  assert.equal(r.thumb.current(), 'a');
  assert.match(r.text(), /Not confirmed\. Not sent: pane gone/);
});

test('a refusal of the card alone leaves the revision open: on the new card, in the list and in the Inbox', async () => {
  const r = rig([ask('a')]);
  await r.see();
  r.titles.a = 'Another question'; // tower's revision stands still
  r.reply = async () => { throw refusal('ask_changed'); };
  await r.tap('yes'); await r.tap('Send');
  assert.match(r.text(), /changed while it was in front of you\. Nothing was sent/);
  assert.equal(r.button('yes'), undefined, 'the old card sends nothing more');
  await r.tap('Show the new card');
  assert.match(r.text(), /Another question/);
  for (const label of ['yes', 'no']) assert.equal((r.button(label) || {}).disabled, false, 'the answers are not back: ' + r.text());
  r.reply = async () => ({});
  await r.tap('yes'); await r.tap('Send');
  assert.deepEqual(r.posts.map((p) => [p.text, p.choice_rev, p.card_rev]), [['yes', 'r1', 'c-r1'], ['yes', 'r1', 'c-Another questionr1']]);
  assert.match(r.text(), /1 answered, waiting for tower/);

  const s = rig([ask('a')]); // the same refusal, then the button in the list
  await s.see();
  s.reply = async () => { throw refusal('ask_changed'); };
  await s.tap('yes'); await s.tap('Send');
  const box = s.list('a');
  box.tap();
  assert.deepEqual(box.sent, [['a', 'r1', 'yes']]);
  assert.equal(s.repaints, 1, 'the list is told to draw its buttons again');
});

test('the list is the default until an open ask has a "heavy": false mark; the title bar decides for good', async () => {
  const { boot, sleep } = require('./apprig.testlib.js');
  const open = async (heavy, stored) => {
    const s = { model: [ask('a', 'r1', heavy)], updates: 0 };
    s.env = await boot(async (u) => {
      if (u.includes('/tower/whoami')) return { actions_enabled: true, act: true };
      if (u.includes('/tower/model')) return { model: { header: '', generated_at: new Date().toISOString(), sections: [{ id: 'waiting', title: 'W', count: 1, items: s.model.map((a) => ({ kind: 'ask', key: 'ask:' + a.id, status: 'waiting', summary: 's', blocks: [], ...a })) }] } };
      if (u.includes('/api/rc/tower')) return { enabled: true, choice_sends: {}, overview: { generated_at: new Date().toISOString(), counts: { waiting: 1 } } };
    }, (env) => {
      if (stored) env.store.set('dr-tower-view', stored);
      env.ctx.DeckThumb = env.ctx.window.DeckThumb = { ...T, mount: () => ({ update() { s.updates++; }, refresh() {}, reload() {}, current: () => null }) };
    });
    s.env.els.get('#screenTower').hidden = false; // the Tower tab is open
    await sleep(80);
    s.shows = () => (s.env.els.get('#towerThumb').hidden ? 'list' : 'one');
    s.refresh = async (items) => { s.model = items; s.env.emit({ type: 'tower-overview' }); await sleep(80); };
    s.choose = (v) => s.env.listeners.get('#towerView').click({ target: { closest: () => ({ dataset: { v } }) } });
    return s;
  };
  let s = await open('none');
  assert.equal(s.env.els.get('#towerView').hidden, false, 'the choice is in the title bar');
  assert.equal(s.shows(), 'list', 'no marks yet');
  await s.refresh([ask('a', 'r1', true)]);
  assert.equal(s.shows(), 'list', 'a heavy answer alone does not change the start');
  await s.refresh([ask('a', 'r1', true), ask('b', 'r1', false)]);
  assert.equal(s.shows(), 'one', 'marks exist');
  await s.refresh([ask('a', 'r1', true)]);
  assert.equal(s.shows(), 'one', 'answering the last marked ask does not swap the screen');

  s = await open('none');
  s.choose('one');
  assert.equal(s.shows(), 'one');
  assert.equal(s.env.store.get('dr-tower-view'), 'one');
  assert.equal((await open('none', 'one')).shows(), 'one');
  assert.equal((await open(false, 'list')).shows(), 'list', 'his own choice stands, marks or not');
  assert.equal((await open(false)).shows(), 'one');
});

test('the shell serves the file, and nothing on the card is HTML from data', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  assert.match(read('index.html'), /<script src="\/thumbcard\.js\?v=\d+"><\/script>[\s\S]*<script src="\/app\.js/);
  assert.match(read('sw.js'), /'\/thumbcard\.js\?v=\d+'/);
  assert.doesNotMatch(read('thumbcard.js'), /innerHTML|insertAdjacentHTML|outerHTML/);
});

test('the one-ask card keeps the word of a good run, whatever the state of the answer', () => {
  const src = fs.readFileSync(path.join(__dirname, 'thumbcard.js'), 'utf8'), app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.match(src, /'thumb-ran'/);
  assert.match(app, /ran: \(a\) => towerRan\(a\)/);
  assert.match(app, /const ran = towerRan\(it\)/);
  assert.match(app, /DeckRunBang\.askRan\(it, tower\.runLocal, tower\.host\)/); // the list and the card say the same words
});

test('show: the ask he points at comes in front and is only read; not while an answer goes out, and never an unknown one', async () => {
  const r = rig([ask('a'), ask('b'), Object.assign(ask('c'), { hold: 'wait' })]);
  await r.see();
  assert.equal(r.thumb.show('b'), true); await tick();
  assert.deepEqual([r.thumb.current(), /Q b/.test(r.text())], ['b', true]);
  assert.deepEqual([r.thumb.show('b'), r.thumb.show('gone')], [false, false]);
  r.thumb.show('c'); await tick();
  await r.see(); // a refresh leaves it there, also on hold
  assert.equal(r.thumb.current(), 'c');
  r.thumb.show('a'); await tick();
  await r.tap('yes');
  r.thumb.show('b'); await tick(); // an answer that was chosen, but not sent, is gone with the card
  assert.equal(r.button('Send'), undefined);
  r.thumb.show('a'); await tick();
  let done; r.reply = () => new Promise((ok) => { done = ok; });
  await r.tap('yes'); await r.tap('Send');
  assert.deepEqual([r.thumb.show('b'), r.thumb.current(), r.posts.length], [false, 'a', 1]);
  done({}); await tick();
});
