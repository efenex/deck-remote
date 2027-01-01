// Run: node --test web/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { weave, missing, trimOverlap, applyAskState, sendStatusLabel, canRetry, promoteDelivered, foldSummary, firstLine } = require('./thread.js');
const mergeFreshHistory = (fresh, conv) => weave(conv, fresh, 'all', true); // opening a thread

const h = (role, content, ts) => ({ role, content, ts, hist: true });
const live = (role, content, ts) => ({ role, content, ts });

test('reopening a thread does not duplicate history', () => {
  let conv = [];
  const page = [h('me', 'a'), h('reply', 'b'), h('me', 'c')];
  for (let i = 0; i < 3; i++) conv = mergeFreshHistory(page.map((t) => ({ ...t })), conv);
  assert.deepStrictEqual(conv.map((t) => t.content), ['a', 'b', 'c']);
});

test('live rows survive a reload; ones now in the transcript are not doubled', () => {
  const conv = [h('me', 'a'), live('me', 'sent'), live('reply', 'answer'), live('me', 'pending')];
  const fresh = [h('me', 'a'), h('me', 'sent'), h('reply', 'answer')];
  assert.deepStrictEqual(mergeFreshHistory(fresh, conv).map((t) => t.content), ['a', 'sent', 'answer', 'pending']);
});

test('notes and errors are kept', () => {
  const conv = [live('note', 'x'), live('error', 'boom')];
  assert.strictEqual(mergeFreshHistory([h('me', 'a')], conv).length, 3);
});

test('a genuine repeat is kept', () => {
  const conv = [h('me', 'yes', 1000), live('me', 'yes', 5000.5)];
  const fresh = [h('me', 'yes', 1000)];
  assert.deepStrictEqual(mergeFreshHistory(fresh, conv).map((t) => t.content), ['yes', 'yes']);
});

test('older page overlapping the head is trimmed at the boundary only', () => {
  const head = [h('me', 'c'), h('reply', 'd'), h('me', 'e')];
  const older = [h('me', 'ok'), h('reply', 'b'), h('me', 'c'), h('reply', 'd')];
  assert.deepStrictEqual(trimOverlap(older, head).map((t) => t.content), ['ok', 'b']);
  const repeat = [h('me', 'c'), h('reply', 'x')];
  assert.strictEqual(trimOverlap(repeat, head).length, 2);
});

test('a live row is matched to its transcript copy by time', () => {
  const conv = [h('me', 'yes', 1000), live('me', 'yes', 5000.5)];
  const fresh = [h('me', 'yes', 1000), h('reply', 'ok', 4990), h('me', 'yes', 5001)];
  assert.deepStrictEqual(mergeFreshHistory(fresh, conv).map((t) => t.ts), [1000, 4990, 5001]);
});

test('delivered phone echo ages out with history instead of resurfacing after the latest reply', () => {
  const sent = Date.parse('2026-10-30T18:02:00Z') / 1000;
  const echo = me('disk cleanup commands from the phone', { ts: sent });
  const landed = h('me', echo.content, sent + 1);
  const conv = [echo];
  promoteDelivered(conv, [landed]);
  assert.equal(echo.hist, true, 'transcript-confirmed echo must become history');
  assert.equal(echo.ts, landed.ts, 'use the transcript timestamp');
  const recent = [h('reply', '01:04 reply', sent + 7 * 3600)];
  assert.deepEqual(mergeFreshHistory(recent, conv), recent);
  // Scrolling back restores the canonical 18:02 row in its original place.
  assert.deepEqual(trimOverlap([landed], recent).concat(recent).map(e => e.content), [echo.content, '01:04 reply']);
});

test('an SSE-delivered echo is reconciled too; a pre-fix stale echo outside the page is retired', () => {
  const echo = me('old phone send', { ts: 1000, status: 'delivered', queued: false });
  assert.equal(promoteDelivered([echo], [h('me', echo.content, 1001)]), 1);
  assert.equal(echo.hist, true);
  const recent = [h('reply', 'latest', 30000)];
  const stale = me('old phone send', { ts: 1000, status: 'delivered', queued: false });
  assert.deepEqual(mergeFreshHistory(recent, [stale]), recent);
  for (const status of ['queued', 'unconfirmed', 'failed']) {
    const outstanding = me('still unresolved', { ts: 1000, status });
    assert.ok(mergeFreshHistory(recent, [outstanding]).includes(outstanding), status + ' must survive');
  }
});

test('a previously reconciled identical turn cannot deliver the next queued message on a later poll', () => {
  const conv = [me('yes', { ts: 1000 }), me('yes', { ts: 1001 })];
  const tail = [h('me', 'yes', 1002)];
  assert.equal(promoteDelivered(conv, tail), 1);
  assert.equal(promoteDelivered(conv, tail), 0);
  assert.equal(conv[1].status, 'sent');
});

const { bashBlockHTML, turnKey, imagesLabel } = require('./thread.js');

test('bashBlockHTML: command and stdout, escaped', () => {
  const html = bashBlockHTML({ role: 'bash', content: "echo '<b>'", stdout: '<script>alert(1)</script> & "x"', stderr: '' });
  assert.match(html, /<div class="bash-cmd">echo &#39;&lt;b&gt;&#39;<\/div>/);
  assert.match(html, /<pre class="bash-out">&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;x&quot;<\/pre>/);
  assert.ok(!html.includes('<script>') && !html.includes('<b>'));
  assert.ok(!html.includes('bash-err'));
});

test('bashBlockHTML: no `$` prompt of its own (the row gutter already shows one)', () => {
  const html = bashBlockHTML({ role: 'bash', content: 'ls -la', stdout: 'total 0', stderr: '' });
  assert.ok(!html.includes('bash-prompt'));
  assert.strictEqual(html.indexOf('$'), -1);
  assert.match(html, /<div class="bash-cmd">ls -la<\/div>/);
});

test('bashBlockHTML: empty stdout and stderr shows just the command', () => {
  const html = bashBlockHTML({ role: 'bash', content: 'true', stdout: '', stderr: '' });
  assert.match(html, /bash-cmd/);
  assert.ok(!html.includes('<pre'));
});

test('bashBlockHTML: stderr only renders in the error element', () => {
  const html = bashBlockHTML({ role: 'bash', content: 'ls /nope', stdout: '', stderr: 'ls: /nope: No such file' });
  assert.ok(!html.includes('bash-out'));
  assert.match(html, /<pre class="bash-err">ls: \/nope: No such file<\/pre>/);
});

test('bashBlockHTML: multi-line output keeps its lines', () => {
  const html = bashBlockHTML({ role: 'bash', content: 'x', stdout: 'l1\nl2\n\nl4', stderr: 'e1\ne2' });
  assert.ok(html.includes('l1\nl2\n\nl4'));
  assert.ok(html.includes('e1\ne2'));
});

test('bashBlockHTML: nothing at all renders nothing; output-only is kept', () => {
  assert.strictEqual(bashBlockHTML({ role: 'bash', content: '', stdout: '', stderr: ' \n' }), '');
  assert.match(bashBlockHTML({ role: 'bash', content: '', stdout: 'late', stderr: '' }), /bash-out/);
});

test('turnKey: bash rows with the same command but different output differ', () => {
  const a = { role: 'bash', content: 'date', stdout: '1' };
  const b = { role: 'bash', content: 'date', stdout: '2' };
  assert.notStrictEqual(turnKey(a), turnKey(b));
});

const newTailTurns = missing;

test('newTailTurns: a bash row in the tail is appended once, not on every poll', () => {
  const tail = [
    h('me', 'run it', 10),
    { role: 'bash', content: 'ls', stdout: 'a\nb', stderr: '', ts: 11, hist: true },
    h('reply', 'done', 12),
  ];
  const conv = [];
  const reconcile = () => newTailTurns(conv, tail).forEach((t) => conv.push(t));
  reconcile();
  reconcile();
  reconcile();
  assert.strictEqual(conv.filter((e) => e.role === 'bash').length, 1);
  assert.strictEqual(conv.length, 3);
});

test('newTailTurns: a genuine repeat bash row (same cmd and output) still counts', () => {
  const b = { role: 'bash', content: 'date', stdout: 'x', stderr: '', ts: 1, hist: true };
  const conv = [{ ...b }];
  assert.strictEqual(newTailTurns(conv, [b, { ...b }]).length, 1);
});

// ----- phone-message delivery status -----
const me = (content, extra) => ({ role: 'me', content, queued: true, status: 'sent', ...extra });

test('ask-state walks a bubble sent -> queued (n) -> delivering -> delivered', () => {
  const conv = [me('hi')];
  applyAskState(conv, { requestId: 'r1', state: 'sent' });
  assert.strictEqual(conv[0].requestId, 'r1'); // tagged even if it beat the POST response
  assert.strictEqual(sendStatusLabel(conv[0]), 'sent');
  applyAskState(conv, { requestId: 'r1', state: 'queued', position: 3 });
  assert.strictEqual(sendStatusLabel(conv[0]), 'queued (3)');
  applyAskState(conv, { requestId: 'r1', state: 'delivering' });
  assert.strictEqual(conv[0].queued, true);
  applyAskState(conv, { requestId: 'r1', state: 'delivered' });
  assert.strictEqual(sendStatusLabel(conv[0]), 'landed');
  assert.strictEqual(conv[0].queued, false);
});

test('events land on their own bubble, not a neighbour', () => {
  const conv = [me('one', { requestId: 'r1' }), me('two', { requestId: 'r2' })];
  applyAskState(conv, { requestId: 'r2', state: 'queued', position: 2 });
  assert.strictEqual(conv[0].status, 'sent');
  assert.strictEqual(conv[1].status, 'queued');
  assert.strictEqual(applyAskState(conv, { requestId: 'nope', state: 'delivered' }), null);
});

test('failed offers a same-ID check; no receipt means no blind resend', () => {
  const conv = [me('a', { requestId: 'r1' }), me('b', { requestId: 'r2' })];
  applyAskState(conv, { requestId: 'r1', sendId: 'send-1', state: 'failed', error: 'Not delivered: target not running', retryable: true });
  assert.strictEqual(sendStatusLabel(conv[0]), 'failed: Not delivered: target not running');
  assert.strictEqual(conv[0].queued, false);
  assert.ok(canRetry(conv[0]));
  applyAskState(conv, { requestId: 'r2', state: 'unconfirmed' });
  assert.ok(!canRetry(conv[1])); // may already be in the composer: no blind resend
  assert.match(sendStatusLabel(conv[1]), /unconfirmed/);
});

test('a reply clearing queued silences a stale in-flight label', () => {
  const e = me('x', { status: 'queued', position: 1 });
  e.queued = false;
  assert.strictEqual(sendStatusLabel(e), '');
});

test('content alone is seen (unverified), even after "unconfirmed"', () => {
  const conv = [me('ship it', { requestId: 'r1', status: 'unconfirmed', queued: false, ts: 1000 })];
  assert.strictEqual(promoteDelivered(conv, [h('me', 'ship it', 1010)]), 1);
  assert.strictEqual(sendStatusLabel(conv[0]), 'seen (unverified)');
  // Positive agent-deck proof upgrades content-only attribution.
  applyAskState(conv, { requestId: 'r1', state: 'delivered', landedRowId: 'proof' });
  assert.strictEqual(conv[0].status, 'delivered');
});

test('promotion is one-for-one and an older identical row proves nothing', () => {
  const conv = [me('yes', { ts: 1000 }), me('yes', { ts: 1001 })];
  assert.strictEqual(promoteDelivered(conv, [h('me', 'yes', 10)]), 0); // from long ago
  assert.strictEqual(promoteDelivered(conv, [h('me', 'yes', 1005)]), 1); // one row, one bubble
  assert.deepStrictEqual(conv.map((e) => e.status), ['seen', 'sent']);
  assert.strictEqual(promoteDelivered([me('a', { ts: 1 })], [h('reply', 'a', 5)]), 0); // only user rows count
});

test('peer rows collapse to sender + first line; slash rows to the command', () => {
  const names = { abc12345: 'tower' };
  const nameOf = (id) => names[id] || '';
  const peer = { role: 'peer', origin: 'peer:abc12345', content: '\n  [tower → dr] task x\nmore detail' };
  assert.strictEqual(foldSummary(peer, nameOf), 'tower \u00b7 [tower → dr] task x');
  // unknown session: a short id; an envelope-provided name wins
  assert.strictEqual(foldSummary({ role: 'peer', origin: 'peer:zzzzzzzz-1792', content: 'hi' }, nameOf), 'zzzzzzzz \u00b7 hi');
  assert.strictEqual(foldSummary({ role: 'peer', origin: 'peer:q', sender: 'ga-offload', content: 'eta' }, nameOf), 'ga-offload \u00b7 eta');
  assert.strictEqual(foldSummary({ role: 'slash', content: '/model opus\nignored' }, nameOf), '/model opus');
  assert.strictEqual(firstLine(null), '');
});

// Stale-state repro (2026-10-21): the server omits falsy live fields (omitempty),
// so a session that went working -> idle overnight arrives WITHOUT `working`.
// A plain Object.assign(prev, fresh) kept last night's "running" until restart.
const { mergeSessionRow } = require('./thread.js');
test('mergeSessionRow: a field the server dropped is cleared, not kept', () => {
  const prev = { id: 'a', title: 'A', working: true, stalled: true, activity: 'Channelling… (3m)', currentTool: 'Bash(x)', needsAttention: true, lastReply: 'old', lastActivity: 100, state: 'working' };
  const fresh = { id: 'a', title: 'A', status: 'waiting', state: 'idle', lastReply: 'new', lastActivity: 200 };
  const naive = Object.assign({}, prev, fresh);
  assert.strictEqual(naive.working, true, 'the old merge keeps the stale flag (the bug)');
  const m = mergeSessionRow(prev, fresh);
  assert.strictEqual(m.working, false);
  assert.strictEqual(m.stalled, false);
  assert.strictEqual(m.needsAttention, false);
  assert.strictEqual(m.activity, '');
  assert.strictEqual(m.currentTool, '');
  assert.strictEqual(m.state, 'idle');
  assert.strictEqual(m.lastReply, 'new');
  assert.strictEqual(m.lastActivity, 200);
  // a transient snapshot failure omits the preview/age: keep the previous ones
  const blip = mergeSessionRow(prev, { id: 'a', status: 'waiting' });
  assert.strictEqual(blip.lastReply, 'old');
  assert.strictEqual(blip.lastActivity, 100);
});

test('mergeSessionRow: fresh truthy fields win; unknown client fields survive; no prev', () => {
  const m = mergeSessionRow({ id: 'a', clientOnly: 7 }, { id: 'a', working: true, activity: 'x' });
  assert.strictEqual(m.working, true);
  assert.strictEqual(m.activity, 'x');
  assert.strictEqual(m.clientOnly, 7);
  assert.strictEqual(mergeSessionRow(undefined, { id: 'b' }).working, false);
});

test('turnKey: image-only prompts differ by image count, text prompts are unchanged', () => {
  const one = { role: 'me', content: '', images: 1 };
  const two = { role: 'me', content: '', images: 2 };
  assert.notStrictEqual(turnKey(one), turnKey(two));
  assert.notStrictEqual(turnKey(one), turnKey({ role: 'me', content: '' }));
  assert.strictEqual(turnKey({ role: 'me', content: 'hi', images: 0 }), turnKey({ role: 'me', content: 'hi' }));
});

test('photo echo reconciles on reopen instead of appearing after newer replies', () => {
  const caption = 'buttons went missing';
  const echo = me(caption, { images: 2, ts: 1000, status: 'delivered', queued: false });
  const photo = h('me', caption + ' @/project/.agentdeck-images/1000-0-photo-a.jpg @/project/.agentdeck-images/1000-1-photo-b.jpg', 1001);
  const fresh = [h('reply', 'earlier', 900), photo, h('reply', 'newer', 2400)];
  assert.deepEqual(mergeFreshHistory(fresh, [echo]), fresh);
});

test('photo echo adopts transcript identity and moves before newer replies on tail reconciliation', () => {
  const echo = me('look', { images: 2, ts: 1000, status: 'delivered', queued: false });
  const photo = h('me', 'look\n@/project/.agentdeck-images/1000-0-photo-a.jpg\n@/project/.agentdeck-images/1000-1-photo-b.jpg', 1001);
  const recent = h('reply', 'newer', 2400);
  const conv = [h('reply', 'earlier', 900), recent, echo];
  assert.equal(promoteDelivered(conv, [photo, recent]), 1);
  assert.equal(echo.hist, true);
  assert.equal(echo.ts, photo.ts);
  assert.deepEqual(weave(conv, [photo, recent], 'tail', true).map(e => e.ts), [900, 1001, 2400]);
  assert.deepEqual(newTailTurns(conv, [photo, recent]), []);
  assert.equal(promoteDelivered(conv, [photo, recent]), 0);
});

test('photo matching is count-checked, time-bounded, and restricted to user transport suffixes', () => {
  const content = 'look @/project/.agentdeck-images/1000-0-photo-a.jpg';
  for (const row of [
    h('me', 'look', 1001), // plain text must not claim a photo
    h('me', content + ' mentioned in prose', 1001),
    h('me', 'look @/project/1000-0-photo-a.jpg', 1001),
    h('me', content, 10), // old identical caption
    { ...h('me', content, 1001), images: 2 }, // contradictory native count
    h('reply', content, 1001),
    { ...h('peer', content, 1001), origin: 'peer:someone' },
    h('me', 'different @/project/.agentdeck-images/1000-0-photo-a.jpg', 1001),
  ]) {
    const echo = me('look', { images: 1, ts: 1000 });
    assert.equal(promoteDelivered([echo], [row]), 0, JSON.stringify(row));
    // Avoid the separate retirement rule for delivered echoes outside the page.
    assert.ok(mergeFreshHistory([row], [echo]).includes(echo));
  }
  const textOnly = me('look', { ts: 1000 });
  assert.equal(promoteDelivered([textOnly], [h('me', content, 1001)]), 0);
});

test('same-caption uploads retain distinct paths and each transcript row claims only one echo', () => {
  for (const images of [0, 2]) {
    const conv = [me('look', { images: 2, ts: 1000 }), me('look', { images: 2, ts: 1001 })];
    const first = { ...h('me', 'look @/p/.agentdeck-images/1000-0-a.jpg @/p/.agentdeck-images/1000-1-b.jpg', 1002), images };
    const second = { ...h('me', 'look @/p/.agentdeck-images/2000-0-c.jpg @/p/.agentdeck-images/2000-1-d.jpg', 1003), images };
    assert.equal(promoteDelivered(conv, [first]), 1);
    assert.equal(conv[0].images, 2, 'native image blocks and refs are not added together');
    assert.equal(promoteDelivered(conv, [first]), 0);
    assert.equal(conv[1].status, 'sent');
    assert.equal(promoteDelivered(conv, [first, second]), 1);
    assert.notEqual(turnKey(conv[0]), turnKey(conv[1]));
    assert.deepEqual(newTailTurns(conv, [first, second]), []);
    assert.deepEqual(trimOverlap([first, second], [second]), [first]);
  }
  const caption = 'Please look at the attached photos.';
  const echo = me(caption, { images: 1, ts: 1000 });
  assert.equal(promoteDelivered([echo], [h('me', caption + ' @/p/.agentdeck-images/1000-0-a.png', 1001)]), 1);
});

test('imagesLabel pluralises', () => {
  assert.match(imagesLabel(1), /1 image$/);
  assert.match(imagesLabel(3), /3 images$/);
});

test('a phone send attributed by content is one row, seen but unverified', () => {
  // tower 2026-10-21: the bubble went "unconfirmed" at 10:17:03 though the text
  // had landed at 10:15:01 as a peer message; the server now serves that row as
  // the operator's (origin "phone", mapped to a delivered 'me' row).
  const text = '[REDACTED]';
  const sent = 1792577696, landed = 1792577701;
  const conv = [me(text, { requestId: 'req-1', status: 'unconfirmed', queued: false, ts: sent })];
  const row = { ...h('me', text, landed), origin: 'phone', status: 'seen' };
  assert.strictEqual(promoteDelivered(conv, [row]), 1);
  assert.strictEqual(newTailTurns(conv, [row]).length, 0); // not appended a second time
  assert.strictEqual(sendStatusLabel(conv[0]), 'seen (unverified)');
  const merged = mergeFreshHistory([row], conv);
  assert.strictEqual(merged.length, 1);
  assert.strictEqual(sendStatusLabel(merged[0]), 'seen (unverified)');
});

const { attentionChipLabel, answerProgressLabel, answerFailureLabel } = require('./thread.js');

test('the Deck row badge says what is waiting', () => {
  assert.strictEqual(attentionChipLabel({ needsAttention: false, attentionKind: 'question' }), '');
  assert.strictEqual(attentionChipLabel({ needsAttention: true, attentionKind: 'question', attentionN: 1 }), 'question');
  assert.strictEqual(attentionChipLabel({ needsAttention: true, attentionKind: 'question', attentionN: 4 }), '4 questions');
  assert.strictEqual(attentionChipLabel({ needsAttention: true, attentionKind: 'approval' }), 'approval');
  assert.strictEqual(attentionChipLabel({ needsAttention: true }), 'needs you');
});

test('answer progress reads as steps', () => {
  assert.strictEqual(answerProgressLabel({ step: 'answering', n: 2, total: 4 }), 'Answering 2/4…');
  assert.strictEqual(answerProgressLabel({ step: 'answering', n: 1, total: 1 }), 'Answering…');
  assert.strictEqual(answerProgressLabel({ step: 'verifying', n: 4, total: 4 }), 'Verifying the answers…');
  assert.strictEqual(answerProgressLabel({ step: 'nope' }), '');
});

test('a failed photo bubble cannot retry as a text-only message', () => {
  const thread = require('./thread.js');
  assert.equal(thread.canRetry({ status: 'failed', retryable: true, images: 1 }), false);
});

test('answerFailureLabel says how far a multi-question submit got, never "Not sent" for a partial one', () => {
  const partial = answerFailureLabel({ status: 409, message: '3 of 4 answers are entered: x', data: { done: 3, total: 4 } });
  assert.strictEqual(partial, '3 of 4 answers entered. Check the current menu before continuing.');
  assert.match(answerFailureLabel({ status: 409, message: 'x', data: { done: 4, total: 4 } }), /All 4 answers are entered; submission is not confirmed/);
  const mismatch = answerFailureLabel({ status: 409, message: '4 of 4 answers are entered: review shows "Beta 1" for question 1, not the answer sent; not submitted', data: { done: 4, total: 4 } });
  assert.match(mismatch, /nothing was submitted/);
  assert.doesNotMatch(mismatch, /tap Submit answers to finish/);
  const timeout = answerFailureLabel(new Error('Host did not respond within 12 s'));
  assert.doesNotMatch(timeout, /^Not sent/);
  assert.match(timeout, /may still be going in/);
  assert.match(answerFailureLabel({ status: 409, message: 'an answer for this session is already being sent' }), /Still sending/);
  assert.strictEqual(answerFailureLabel({ status: 409, message: 'stale card', data: { error: 'stale card' } }), 'Not sent: stale card');
});

test('turnKey: SendUserFile cards are keyed by their call, not their (empty) content', () => {
  const a = { role: 'file', content: '', file: { id: 'toolu_A' } };
  const b = { role: 'file', content: '', file: { id: 'toolu_B' } };
  assert.notStrictEqual(turnKey(a), turnKey(b));
  assert.strictEqual(turnKey(a), turnKey({ role: 'file', content: 'x', file: { id: 'toolu_A' } }));
});

test('newTailTurns: a file card already in the thread is not appended again', () => {
  const card = (id) => ({ role: 'file', content: '📎 x', file: { id }, hist: true });
  const conv = [card('toolu_A'), card('toolu_B')];
  assert.deepStrictEqual(newTailTurns(conv, [card('toolu_A'), card('toolu_B')]), []);
  assert.strictEqual(newTailTurns(conv, [card('toolu_A'), card('toolu_B'), card('toolu_C')]).length, 1);
});
