// Run: node --test web/
// What a tap shows (taps.js): the rules without a page. The page itself: e2e/taps.e2e.mjs.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('./taps.js');

const defer = () => { const d = {}; d.p = new Promise((ok, no) => { d.ok = ok; d.no = no; }); return d; };
const tick = () => new Promise((r) => setImmediate(r));

test('a fold is there at once, two side by side, and a refused one is put back with the reason', async () => {
  const calls = [], seen = [], waits = [];
  const f = T.createFolds({ now: () => 100, changed: (key, redraw) => seen.push([key, redraw]), send: (key, folded) => { calls.push([key, folded]); const d = defer(); waits.push(d); return d.p; } });
  f.set('ask:a', false);
  assert.equal(f.folded('ask:a', true), false, 'before any answer');
  assert.deepEqual(seen, [['ask:a', true]]);
  f.set('ask:b', false);
  assert.deepEqual(calls, [['ask:a', false], ['ask:b', false]], 'the second does not wait for the first');
  waits[1].no(new Error('not foldable'));
  await tick();
  assert.equal(f.folded('ask:b', true), true, 'put back');
  assert.equal(f.note('ask:b'), 'Not opened: not foldable');
  assert.equal(f.folded('ask:a', true), false);
  waits[0].ok(); await tick();
  assert.equal(f.running(), false);
  f.retry('ask:b');
  assert.deepEqual([f.note('ask:b'), f.folded('ask:b', true), calls.length], ['', false, 3], 'one way to try again, and the old reason goes');
  waits[2].no(new Error('still not')); await tick();
  f.read(200, () => true);
  assert.equal(f.note('ask:b'), 'Not opened: still not');
  f.read(300, () => false);
  assert.equal(f.note('ask:b'), '', 'opened elsewhere meanwhile: no longer news');
});

test('a list asked for before the server had the fold does not undo it; a later one is the truth', async () => {
  let now = 100;
  const d = defer(), f = T.createFolds({ now: () => now, send: () => d.p });
  f.set('ask:a', false);
  f.read(150);
  assert.equal(f.folded('ask:a', true), false, 'still being sent');
  now = 200; d.ok(); await tick();
  f.read(150);
  assert.equal(f.folded('ask:a', true), false, 'the older list');
  f.read(200);
  assert.equal(f.folded('ask:a', true), true, 'folded again elsewhere since');
});

test('tapped again while the first is under way: the last tap counts, and both reach the server in order', async () => {
  const calls = [], waits = [];
  const f = T.createFolds({ send: (key, folded) => { calls.push(folded); const d = defer(); waits.push(d); return d.p; } });
  f.set('k', false); f.set('k', true);
  assert.equal(f.folded('k', true), true);
  assert.deepEqual(calls, [false]);
  waits[0].ok(); await tick();
  assert.deepEqual(calls, [false, true]);
  waits[1].ok(); await tick();
  assert.equal(f.running(), false);
});

test('actions: the second is kept in line and says so, the same one twice is one, nothing is "done" early', async () => {
  const a = defer(), b = defer(), started = [];
  const w = T.createWork({ now: () => 5 });
  w.run('a', () => { started.push('a'); return a.p; });
  w.run('b', () => { started.push('b'); return b.p; });
  assert.equal(await w.run('a', () => assert.fail('sent twice')), false);
  await tick();
  assert.deepEqual([w.get('a').state, w.get('b').state, started], ['send', 'line', ['a']]);
  a.ok('Closed'); await tick(); await tick();
  assert.deepEqual([w.get('a').state, w.get('b').state, started], ['done', 'send', ['a', 'b']]);
  assert.equal(w.busy('a'), true, 'until the list shows it, a second tap does nothing');
  b.no(new Error('refused')); await tick(); await tick();
  assert.deepEqual([w.get('b').state, w.get('b').text, w.busy('b'), w.running()], ['failed', 'refused', false, false]);
  w.clear();
  assert.deepEqual([w.get('a'), w.get('b').state], [null, 'failed'], 'a failure stays to be read');
});

test('what a slow request waits for is said in words', () => {
  assert.equal(T.word('send', false, 'griffin'), 'sending to griffin');
  assert.equal(T.word('line', false, 'griffin'), 'waits for the one before it');
  assert.equal(T.word('send', true, 'griffin', true), 'no connection, trying again');
  assert.equal(T.word('send', true, 'griffin'), 'no connection', 'nobody sends that one again');
});

test('keepPlace: what stood in sight stays there, also when the first of it is gone', () => {
  const sc = { hidden: false, scrollTop: 500, getBoundingClientRect: () => ({ top: 100 }) };
  let at = { a: [-300, 50], b: [90, 300], c: [300, 400] };
  const els = () => Object.entries(at).map(([key, [top, bottom]]) => ({ dataset: { key }, getBoundingClientRect: () => ({ top, bottom }) }));
  T.keepPlace(sc, els, () => { at = { a: [-300, 150], b: [190, 400], c: [400, 500] }; }); // a grew by 100
  assert.equal(sc.scrollTop, 600);
  T.keepPlace(sc, els, () => { at = { c: [150, 250] }; }); // a and b were answered
  assert.equal(sc.scrollTop, 350);
});

test('the page has the module, and no motion or sound comes with it', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  assert.match(read('index.html'), /<script src="\/taps\.js\?v=\d+"><\/script>[\s\S]*<script src="\/app\.js/);
  assert.match(read('sw.js'), /'\/taps\.js\?v=\d+'/);
  assert.doesNotMatch(read('taps.js'), /innerHTML|\.vibrate\(|new Audio/);
});
