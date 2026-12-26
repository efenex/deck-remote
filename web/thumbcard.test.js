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

test('answers: only an explicit heavy: false may be sent', () => {
  const card = (heavy) => ({ choices_rev: 'r', choices: [Object.assign({ reply: 'a' }, heavy === undefined ? {} : { heavy })] });
  assert.deepEqual([false, true, undefined, 0, null, 'false'].map((h) => T.answers(card(h), C.read).list[0].sends), [true, false, false, false, false, false]);
  assert.deepEqual([true, undefined].map((h) => T.answers(card(h), C.read).list[0].why), ['heavy', 'not marked']);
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

test('the shell serves the file, and nothing on the card is HTML from data', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  assert.match(read('index.html'), /<script src="\/thumbcard\.js\?v=\d+"><\/script>[\s\S]*<script src="\/app\.js/);
  assert.match(read('sw.js'), /'\/thumbcard\.js\?v=\d+'/);
  assert.doesNotMatch(read('thumbcard.js'), /innerHTML|insertAdjacentHTML|outerHTML/);
});
