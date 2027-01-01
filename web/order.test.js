// The order of a thread, each time against the order of the transcript: a message sent at 9:19 once stood
// below a reply of 9:54. Everything here is made up.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./thread.js');

const at = (hms) => { const [h, m, s] = hms.split(':').map(Number); return 1767571200 + h * 3600 + m * 60 + (s || 0); };
// a transcript row as the server serves it, mapped by app.js historyToTurn
const row = (hms, role, content, more) => ({ role, content, ts: at(hms), id: role + hms, kind: '', hist: true, images: 0, ...more });
const me = (hms, content, more) => row(hms, 'me', content, more);
const reply = (hms, content, more) => row(hms, 'reply', content, more);
// his own copy, as doSend makes it, with what the server said about it since
const sent = (hms, content, n, more) => ({ role: 'me', content, ts: at(hms), queued: true, status: 'sent', requestId: 'req-' + n, sendId: 'S' + n, ...more });
const landed = (e, hms, landedRowId) => { T.applyAskState([e], { state: 'delivered', requestId: e.requestId, sendId: e.sendId, statusTs: at(hms), landedRowId }); return e; };
const texts = (conv) => conv.map((e) => e.content);
const page = (conv, rows, how, hasMore = true) => T.weave(conv, rows, how, hasMore);

// a whole transcript; the message of 9:19 was picked up while the agent worked, so its row has the time
// on the absorbed line (11.1) while the receipt has the time of the queue (11.3)
const Q = 'queue:2026-01-05T09:19:11.100Z:aaaaaaaaaaaa', QR = 'queue:2026-01-05T09:19:11.300Z:aaaaaaaaaaaa';
const EVENING = [
  me('09:16:32', 'first'), reply('09:17:23', 'r1'),
  me('09:19:11', 'while busy', { id: Q }), reply('09:20:44', 'r2'),
  ...Array.from({ length: 30 }, (_, i) => reply('09:' + (21 + i) + ':10', 'later ' + i)),
  reply('09:54:12', 'the last one'),
];

test('back after a while: a landed message from just before the page is not put under the newest reply', () => {
  const mine = landed(sent('09:19:09', 'while busy', 1), '09:19:14', QR);
  const newest = EVENING.slice(-31); // starts at 09:20:44, 95 seconds after he sent it
  const conv = page([mine], newest, 'all');
  assert.deepEqual(texts(conv), texts(newest));
  // scrolling back brings it from the transcript, once, in its place
  assert.deepEqual(texts(page(conv, EVENING.slice(0, 5), 'older', false)), texts(EVENING));
});

test('sent while busy: below what stood there, above every later reply, on every poll', () => {
  let conv = page([], EVENING.slice(0, 2), 'all', false);
  const mine = sent('09:19:09', 'while busy', 1);
  conv.push(mine);
  conv = page(conv, EVENING.slice(0, 2).concat(reply('09:19:10', 'said meanwhile')), 'tail', false);
  assert.deepEqual(texts(conv), ['first', 'r1', 'while busy', 'said meanwhile'], 'not landed: where he sent it');
  landed(mine, '09:19:14', QR);
  T.settle(conv);
  assert.deepEqual(texts(conv), ['first', 'r1', 'said meanwhile', 'while busy'], 'landed: where it landed');
  const all = [...EVENING.slice(0, 2), reply('09:19:10', 'said meanwhile'), EVENING[2], EVENING[3]];
  for (let i = 0; i < 3; i++) conv = page(conv, all.slice(-12), 'tail', false);
  assert.deepEqual(texts(conv), texts(all));
  assert.equal(conv[3].sendId, 'S1');
  assert.equal(conv[3].status, 'delivered');
});

test('a late landing: the transcript says where, not the time he sent it', () => {
  const mine = sent('09:19:09', 'while busy', 1);
  let conv = page([], [me('09:16:32', 'first')], 'all', false);
  conv.push(mine);
  const all = [me('09:16:32', 'first'), reply('09:20:00', 'a'), reply('09:25:00', 'b'), me('09:19:11', 'while busy', { id: Q, sendId: 'S1' }), reply('09:26:00', 'answer')];
  conv = page(conv, all, 'tail', false);
  assert.deepEqual(texts(conv), ['first', 'a', 'b', 'while busy', 'answer']);
  assert.equal(T.settle(conv).length, 5);
  assert.deepEqual(texts(conv), ['first', 'a', 'b', 'while busy', 'answer'], 'drawing again moves nothing');
});

test('two in a row while busy, with the same text: each takes its own row by its send, not by its text', () => {
  const a = sent('09:19:09', 'go on', 1), b = sent('09:19:20', 'go on', 2);
  let conv = [me('09:16:32', 'first'), a, b];
  const all = [me('09:16:32', 'first'), me('09:19:20', 'go on', { id: 'u2', sendId: 'S2' }), reply('09:20:00', 'r')];
  conv = page(conv, all, 'tail', false);
  assert.deepEqual(conv.map((e) => e.sendId || e.content), ['first', 'S1', 'S2', 'r'], 'the first one still waits');
  assert.deepEqual(conv.filter((e) => e.status === 'delivered').map((e) => e.sendId), ['S2']);
  conv = page(conv, all.concat(me('09:21:00', 'go on', { id: 'u1', sendId: 'S1' }), reply('09:22:00', 'r2')), 'tail', false);
  assert.deepEqual(conv.map((e) => e.sendId || e.content), ['first', 'S2', 'r', 'S1', 'r2']);
});

test('with a photo: the row in the transcript has another text and still is his', () => {
  const mine = landed(sent('09:19:09', 'look at this', 1, { images: 1 }), '09:19:14', 'u9');
  const all = [me('09:16:32', 'first'), me('09:19:13', 'quite another text', { id: 'u9', images: 1 }), reply('09:20:00', 'r')];
  for (const how of ['all', 'tail']) {
    const conv = page([mine], all, how, false);
    assert.deepEqual(texts(conv), ['first', 'quite another text', 'r'], how);
    assert.equal(conv[1].images, 1);
  }
});

test('never landed: it stays where he sent it, with its way to try again, also when newer replies come', () => {
  for (const status of ['failed', 'unconfirmed', 'lost', 'queued']) {
    const mine = sent('09:19:09', 'while busy', 1, { status });
    let conv = [me('09:16:32', 'first'), mine];
    const all = EVENING.filter((e) => e.content !== 'while busy');
    conv = page(conv, all.slice(0, 8), 'tail', false);
    assert.deepEqual(texts(conv).slice(0, 4), ['first', 'r1', 'while busy', 'r2'], status);
    conv = page(conv, all.slice(0, 8), 'all', false);
    assert.equal(conv[2], mine);
    assert.equal(T.canRetry(mine), true);
  }
});

test('never landed, and older than what is loaded: still there, and in its place when the older page comes', () => {
  const mine = sent('09:19:09', 'while busy', 1, { status: 'failed' });
  const all = EVENING.filter((e) => e.content !== 'while busy');
  let conv = page([mine], all.slice(-10), 'all');
  assert.equal(conv[0], mine);
  conv = page(conv, all.slice(0, -10), 'older', false);
  assert.deepEqual(texts(conv), texts(EVENING));
});

test('sent again: one send, one bubble, where it landed in the end', () => {
  const mine = sent('09:19:09', 'while busy', 1, { status: 'failed', queued: false });
  const conv = [me('09:16:32', 'first'), mine, reply('09:20:00', 'r')];
  landed(mine, '09:30:00', 'u1');
  T.settle(conv);
  assert.deepEqual(texts(conv), ['first', 'r', 'while busy']);
  const all = [me('09:16:32', 'first'), reply('09:20:00', 'r'), me('09:30:00', 'while busy', { id: 'u1' }), reply('09:31:00', 'r3')];
  assert.deepEqual(texts(page(conv, all, 'tail', false)), texts(all));
});

test('after /clear the new conversation stands alone; what did not land comes along', () => {
  const old = landed(sent('09:19:09', 'landed before', 1), '09:19:14', 'u1'), open = sent('09:30:00', 'not landed', 2, { status: 'failed' });
  const before = [me('09:16:32', 'first'), old, reply('09:20:00', 'r'), open];
  const fresh = [me('09:40:00', 'a new start'), reply('09:41:00', 'yes')];
  for (const how of ['tail', 'all']) assert.deepEqual(texts(page(before.slice(), fresh, how, false)), ['not landed', 'a new start', 'yes'], how);
});

test('a reply that says the same as an old one is not taken for it', () => {
  const all = [reply('09:01:00', 'Done.'), ...Array.from({ length: 11 }, (_, i) => reply('09:0' + (2 + Math.floor(i / 2)) + ':' + (10 + i), 'x' + i)), reply('09:30:00', 'Done.')];
  const conv = page(page([], all.slice(0, 12), 'all', false), all.slice(-12), 'tail');
  assert.deepEqual(texts(conv), texts(all));
});

test('a reply that came live gives way to its row, and a live one that is ahead of the transcript stays last', () => {
  const live = { role: 'reply', content: 'r2', ts: at('09:20:50') }, ahead = { role: 'reply', content: 'r3', ts: at('09:21:30') };
  const conv = page([...EVENING.slice(0, 3), live, ahead], EVENING.slice(0, 4), 'tail', false);
  assert.deepEqual(texts(conv), ['first', 'r1', 'while busy', 'r2', 'r3']);
  assert.equal(conv[3].hist, true);
});

test('more new rows than one poll brings: no silent gap, the caller is told to load the page', () => {
  const conv = page([], EVENING.slice(0, 4), 'all', false);
  assert.equal(page(conv, EVENING.slice(-12), 'tail', true), null);
  assert.deepEqual(texts(conv), texts(EVENING.slice(0, 4)), 'and nothing was changed');
});

test('rows without an id (another harness) are told apart by their time', () => {
  const bare = EVENING.slice(0, 20).map(({ id, ...e }) => e);
  let conv = page([], bare.slice(0, 15), 'all', false);
  for (let i = 0; i < 2; i++) conv = page(conv, bare.slice(-12), 'tail');
  assert.deepEqual(texts(conv), texts(bare));
});

test('his clock runs behind: what he sends stands under what he was reading', () => {
  const conv = EVENING.slice(0, 4);
  const mine = sent('09:18:00', 'next', 3, { sendId: undefined });
  conv.push(mine);
  assert.equal(texts(T.settle(conv)).pop(), 'next');
  conv.push(reply('09:22:00', 'and on'));
  assert.deepEqual(texts(T.settle(conv)).slice(-2), ['next', 'and on']);
});

test('since he last looked: the first new row of the agent, and nothing for his own', () => {
  const mark = { id: 'reply09:20:44', ts: at('09:20:44') };
  assert.deepEqual(T.sinceLook(EVENING, mark), { index: 4, before: false });
  assert.deepEqual(T.sinceLook(EVENING.slice(10), mark), { index: 0, before: true }, 'the mark is on an older page');
  assert.equal(T.sinceLook(EVENING, T.lookMark(EVENING)), null);
  assert.equal(T.sinceLook(EVENING, null), null, 'never looked: nothing to compare with');
  const own = EVENING.concat(me('09:55:00', 'mine'), sent('09:56:00', 'waits', 4));
  assert.equal(T.sinceLook(own, T.lookMark(EVENING)), null);
  assert.deepEqual(T.lookMark(own), T.lookMark(EVENING), 'his own message is no reply that he saw');
});

test('the receipt comes after the row was drawn: still one', () => {
  const mine = sent('09:19:09', 'look at this', 1, { images: 1 });
  const all = [me('09:16:32', 'first'), me('09:19:13', 'quite another text', { id: 'u9', images: 0 }), reply('09:20:00', 'r')];
  const conv = page([mine], all, 'all', false);
  assert.equal(conv.length, 4, 'nothing says yet that it is the same');
  landed(mine, '09:19:14', 'u9');
  const copy = conv.slice();
  assert.deepEqual(texts(T.settle(conv)), ['first', 'quite another text', 'r']);
  assert.equal(conv[1].status, 'delivered');
  assert.deepEqual(texts(page(copy, all, 'tail', false)), ['first', 'quite another text', 'r']);
});

test('the transcript is ahead of the receipt: the send id on the row is enough', () => {
  const mine = sent('09:19:09', 'while busy', 1);
  const conv = page([mine], [me('09:16:32', 'first'), me('09:19:11', 'other words', { id: Q, sendId: 'S1' }), reply('09:20:00', 'r')], 'tail', false);
  assert.deepEqual([conv.length, conv[1], conv[1].status, conv[1].queued], [3, mine, 'delivered', false]);
  T.applyAskState(conv, { state: 'queued', requestId: 'req-1', sendId: 'S1', statusTs: at('09:19:10') }); // a late, older event
  assert.equal(conv[1].status, 'delivered');
});

test('a note without a time stays under what stood there, not under what comes later', () => {
  const note = { role: 'note', content: 'Transcript unavailable' }, conv = EVENING.slice(0, 4).concat(note);
  T.settle(conv);
  assert.deepEqual(texts(page(conv, EVENING.slice(0, 8), 'tail', false)), [...texts(EVENING.slice(0, 4)), note.content, ...texts(EVENING.slice(4, 8))]);
});

test('the same text twice within seconds, from an older server without send ids on its rows: each its own row', () => {
  const q = (s) => 'queue:2026-01-05T09:19:' + s + 'Z:aaaaaaaaaaaa';
  const a = landed(sent('09:19:09', 'go on', 1), '09:19:12', q('11.300')), b = landed(sent('09:19:12', 'go on', 2), '09:19:15', q('14.300'));
  const all = [me('09:16:32', 'first'), me('09:19:11', 'go on', { id: q('11.100') }), me('09:19:14', 'go on', { id: q('14.100') }), reply('09:20:00', 'r')];
  for (const how of ['all', 'tail']) assert.deepEqual(page([{ ...a }, { ...b }], all, how, false).map((e) => e.sendId || e.content), ['first', 'S1', 'S2', 'r'], how);
});

// doSend as it stands in app.js, with a server that does not answer the first time
function sender(conv) {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, 'app.js'), 'utf8'), ids = [];
  let n = 0;
  const ctx = { state: { pending: new Map() }, CURRENT_PROFILE: 'default', ensureConvo: () => conv, renderConvo: () => T.settle(conv), renderDeck() {}, toast() {}, DeckThread: T, DeckDrafts: { randomId: () => String(++n) },
    api: async (m, p, body) => { ids.push(body.requestId); throw Object.assign(new Error('no answer'), { unsure: true }); } };
  require('node:vm').runInNewContext(src.slice(src.indexOf('  async function doSend('), src.indexOf('  // The first news of a send')) + '\nthis.send = doSend;', ctx);
  return { ids, send: (text) => ctx.send('s1', text, false) };
}
const into = (conv, rows) => { conv.length = 0; rows.forEach((e) => conv.push(e)); };

test('no answer, then the row is found: the same text again goes out under the same request id', async () => {
  const now = Math.floor(Date.now() / 1000), old = Array.from({ length: 4 }, (_, i) => ({ ...reply('09:00:00', 'r' + i), id: 'o' + i, ts: now - 900 + i }));
  const mine = { ...me('09:00:00', 'go on', { id: 'u1' }), ts: now + 1 }, later = (n) => Array.from({ length: n }, (_, i) => ({ ...reply('09:00:00', 'n' + i), id: 'n' + i, ts: now + 5 + i }));
  for (const [what, rows, how, more] of [
    ['a short thread', [...old, mine], 'tail', false],
    ['a longer one', [...old, mine], 'tail', true],
    ['loaded anew after more than 12 rows', [...old, mine, ...later(14)], 'all', true],
    ['loaded anew, its row is on an older page', later(30), 'all', true],
    ['another message, typed in the terminal, stands after it', [...old, mine, { ...mine, id: 'u2', content: 'typed there', ts: now + 9 }], 'tail', true],
  ]) {
    const conv = old.map((e) => ({ ...e })), s = sender(conv);
    await s.send('go on');
    if (what.includes('older page')) into(conv, page(conv, [...old, mine], 'tail', true)); // a poll had found it
    into(conv, page(conv, rows.map((e) => ({ ...e })), how, more));
    await s.send('go on');
    assert.deepEqual(s.ids, ['req-1', 'req-1'], what);
    await s.send('something else'); await s.send('go on');
    assert.equal(new Set(s.ids).size, 3, 'after another message it is a new one');
  }
});

test('a row that gets another id while the thread is open stands there once', () => {
  const q = me('09:30:00', 'typed there', { id: 'queue:2026-01-05T09:30:00.100Z:bbbbbbbbbbbb' }), taken = me('09:31:00', 'typed there', { id: 'u7' });
  const before = Array.from({ length: 20 }, (_, i) => reply('09:' + (10 + i) + ':00', 'b' + i));
  const conv = page([], [...before, q], 'all');
  const all = [...before, reply('09:30:30', 'end of the turn'), taken, reply('09:32:00', 'answer')];
  assert.deepEqual(texts(page(conv.slice(), all.slice(-12), 'tail')), texts(all), 'also what is older than the page stays');
  // it waited through a long turn: its old place is before the page, so the page cannot tell. Ask for more.
  const long = [...before, ...Array.from({ length: 15 }, (_, i) => reply('09:30:' + (10 + i), 'step ' + i)), taken];
  const open = [...before, q, ...long.slice(20, 35)];
  assert.equal(page(open.slice(), long.slice(-12), 'tail'), null);
  assert.deepEqual(texts(page(open.slice(), long.slice(-30), 'tail')), texts(long));
});

test('the same words again are another message: the one that was picked up in a turn stays', () => {
  const q = me('09:30:00', 'go on', { id: 'queue:2026-01-05T09:30:00.100Z:bbbbbbbbbbbb' });
  const all = [reply('09:29:00', 'a'), q, ...Array.from({ length: 14 }, (_, i) => reply('09:31:' + (10 + i), 'x' + i)), me('09:40:00', 'go on', { id: 'u8' })];
  const conv = page([], all.slice(0, -1), 'all', false);
  assert.equal(page(conv.slice(), all.slice(-12), 'tail'), null, 'asks for more');
  assert.deepEqual(texts(page(conv, all, 'tail', false)), texts(all));
});

test('a live reply that comes after its row is not shown beside it', () => {
  const rows = EVENING.slice(0, 4).map(({ id, ...e }) => e), live = { role: 'reply', content: 'r2', ts: at('09:20:50') };
  const conv = rows.concat(live);
  assert.deepEqual(texts(T.settle(conv)), texts(rows));
  for (const how of ['tail', 'all']) assert.deepEqual(texts(page(rows.concat({ ...live }), rows.map((e) => ({ ...e })), how, false)), texts(rows), how);
  const other = { role: 'reply', content: 'r2', ts: at('09:40:00') };
  assert.equal(texts(T.settle(rows.concat(other))).pop(), 'r2', 'the same words much later are another reply');
});

test('since he last looked: his own message waited at the end, a reply above it is new', () => {
  const q = me('09:30:00', 'mine', { id: 'queue:2026-01-05T09:30:00.100Z:bbbbbbbbbbbb' }), had = [reply('09:20:00', 'a'), q];
  const mark = T.lookMark(had);
  assert.deepEqual(T.sinceLook([had[0], reply('09:30:30', 'new'), q, reply('09:31:00', 'answer')], mark), { index: 1, before: false });
  const only = T.lookMark([q]);
  assert.equal(T.sinceLook([reply('09:30:30', 'new'), q], only).index, 0);
});
