// Run: node --test web/
// A request that got no clear answer may have worked: only then the page says "not confirmed".
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, sleep, find } = require('./apprig.testlib.js');
const { createHash } = require('node:crypto');
const Net = require('./network.js');

test('only what is really unknown is called unknown', () => {
  const u = (status, data, method = 'POST', path = '/api/rc/tower/run') => Net.unsure(method, path, status, data);
  assert.equal(u(undefined, undefined), true, 'no answer at all');
  assert.equal(u(502, { raw: '<html>Bad gateway</html>' }), true, 'a proxy answered, not the server');
  assert.equal(u(504, null), true);
  assert.equal(u(502, { error: 'run_bang.py run rc=-1', unknown: true }), true);
  assert.equal(u(409, { error: 'x', unknown: true }), true);
  assert.equal(u(503, { error: 'tower reply queue is full' }), false, 'the server says nothing started');
  assert.equal(u(502, { error: 'verify failed' }), false);
  assert.equal(u(403, { error: 'no' }), false);
  assert.equal(u(undefined, undefined, 'GET'), false);
  assert.equal(u(undefined, undefined, 'POST', '/api/rc/tower/run/challenge'), false, 'nothing ran yet');
});

const LINE = '! ls /tmp', SHA = createHash('sha256').update(LINE.slice(2)).digest('hex');
// The Run sheet; answers.run is the POST, answers.runs the run each verify lists.
async function runSheet(post, runs) {
  const seen = { posts: 0, verifies: 0 };
  const env = await boot((u) => {
    if (u.startsWith('/api/rc/tower/run/verify')) {
      const run = runs[Math.min(seen.verifies++, runs.length - 1)];
      if (run === 'down') throw new Error('network gone');
      return { items: [{ index: 0, sha256: SHA, class: 'ro', sig: 'ok', runnable: true, run, cwd: '/', timeout: 60 }] };
    }
    if (u.startsWith('/api/rc/tower/run/')) return {};
    if (u.startsWith('/api/rc/tower/run')) { seen.posts++; return post(); }
  }, null, ['openRunSheet', 'tower', 'towerAct']);
  env.app.tower.runRo = true;
  await env.app.openRunSheet('ask1', LINE, { index: 0, sha256: SHA });
  const by = (sel) => find(env.ctx.document.body, (n) => n.textContent && sel.test(n.textContent));
  const run = by(/^Run$/)[0];
  const note = () => by(/confirmed|Refused|did start|started/).map((n) => n.textContent).join('|');
  return { env, seen, run, note, tap: async () => { await run._ls.click(); await sleep(20); } };
}
const gone = () => { throw new Error('Host did not respond within 12 s'); };

test('Run without an answer: the new run is found and shown, not offered again', async () => {
  const r = await runSheet(gone, [null, { id: 'ask1:0:aaaaaaaa', state: 'running' }]);
  await r.tap();
  assert.match(r.note(), /did start: ask1:0:aaaaaaaa/);
  assert.doesNotMatch(r.note(), /Refused/);
  assert.equal(r.run.hidden, true);
  assert.equal(r.seen.posts, 1);
});

test('Run without an answer, and the check fails too: a tap checks again, it does not start', async () => {
  const r = await runSheet(gone, [null, 'down', null]);
  await r.tap();
  assert.equal(r.run.textContent, 'Check again');
  assert.match(r.note(), /Not confirmed.*\n?.*may have started/);
  await r.tap();
  assert.equal(r.seen.posts, 1);
  assert.equal(r.run.textContent, 'Run');
  assert.match(r.note(), /No new run/);
});

test('Run refused with a 5xx of the server itself stays a refusal', async () => {
  const r = await runSheet(() => ({ $status: 503, error: 'hold state unreadable' }), [null]);
  await r.tap();
  assert.match(r.note(), /Refused: hold state unreadable/);
  assert.equal(r.seen.verifies, 1);
});

test('a tower action without an answer is not called refused', async () => {
  const env = await boot((u) => { if (u.startsWith('/api/rc/tower/act')) return gone(); }, null, ['towerAct']);
  await env.app.towerAct({ op: 'pick', id: 'x' }, { dataset: { work: 'pick:x' } }, 'Done');
  assert.ok(env.toasts().some((t) => /Not confirmed/.test(t)), env.toasts().join('|'));
  assert.ok(!env.toasts().some((t) => /Refused/.test(t)));
});

async function chat(answers) {
  const posts = [];
  const env = await boot((u, o) => {
    if (u.startsWith('/api/rc/ask') && o.method === 'POST') { posts.push(JSON.parse(o.body)); return answers.shift()(posts); }
  }, null, ['doSend', 'state', 'ensureConvo']);
  env.app.state.openSheetId = 's1';
  return { env, posts, send: (t) => env.app.doSend('s1', t, false, 'auto'), mine: () => env.app.ensureConvo('s1').filter((e) => e.role === 'me') };
}

test('chat without an answer: unconfirmed, and the same text asks again under the same id', async () => {
  const c = await chat([gone, (p) => ({ repeat: true, requestId: p[0].requestId, state: 'delivered', status: 'delivered' }), () => ({ requestId: 'x' })]);
  assert.equal(await c.send('ship it'), false, 'the text stays in the box');
  assert.equal(c.mine()[0].status, 'unconfirmed');
  assert.equal(await c.send('ship it'), true);
  assert.equal(c.mine().length, 1, 'one message, one bubble');
  assert.equal(c.mine()[0].status, 'delivered');
  assert.match(c.posts[0].requestId, /^req-[a-z0-9]{24}$/);
  assert.equal(c.posts[0].requestId, c.posts[1].requestId);
  await c.send('ship it');
  assert.notEqual(c.posts[2].requestId, c.posts[0].requestId, 'said again on purpose: a new message');
});

test('chat: an event that comes after the lost answer settles the bubble and empties the box', async () => {
  const c = await chat([gone]);
  const ta = c.env.els.get('#composerInput') || c.env.ctx.document.querySelector('#composerInput');
  ta.value = 'ship it';
  await c.send('ship it');
  c.env.emit({ type: 'ask-state', state: 'delivered', requestId: c.posts[0].requestId, sessionId: 's1' });
  assert.equal(c.mine()[0].status, 'delivered');
  assert.equal(ta.value, '');
});

test('chat: a certain refusal is failed; one the server is unsure of is not, and is a new message next time', async () => {
  const c = await chat([() => ({ $status: 429, error: 'queue full' }), () => ({ $status: 409, error: 'send-keys timed out', unknown: true }), () => ({ requestId: 'x' })]);
  await c.send('one');
  assert.equal(c.mine()[0].status, 'failed');
  await c.send('two');
  assert.equal(c.mine()[1].status, 'unconfirmed');
  await c.send('two');
  assert.notEqual(c.posts[2].requestId, c.posts[1].requestId);
});

// The live event was missed (phone asleep): on return the page asks by request id.
async function missed(status) {
  const asked = [];
  const env = await boot((u, o) => {
    if (u.startsWith('/api/rc/ask/status')) { asked.push(u); return status(u); }
    if (u.startsWith('/api/rc/ask') && o.method === 'POST') return { requestId: JSON.parse(o.body).requestId, status: 'sent' };
  }, null, ['doSend', 'state', 'ensureConvo', 'resyncAll']);
  await env.app.doSend('s1', 'ship it', false, 'auto');
  const bubble = env.app.ensureConvo('s1')[0];
  const before = require('./thread.js').sendStatusLabel(bubble);
  const spinner = env.app.state.pending.has('s1');
  env.app.resyncAll();
  await sleep(30);
  return { env, bubble, before, spinner, asked };
}

test('a failure the phone slept through shows on return, and "is working…" goes; so does a message the server never got', async () => {
  const r = await missed((u) => ({ type: 'ask-state', state: 'failed', requestId: new URL(u, 'http://x').searchParams.get('requestId'), sessionId: 's1', error: 'Not sent: session not running' }));
  assert.equal(r.before, 'handing over…');
  assert.equal(r.spinner, true);
  assert.equal(r.bubble.status, 'failed');
  assert.match(r.bubble.error, /session not running/);
  assert.equal(r.env.app.state.pending.has('s1'), false);
  const f = await missed(() => ({ $status: 404, error: 'no such request for this session' }));
  assert.equal(f.bubble.status, 'failed');
  assert.equal(f.env.app.state.pending.has('s1'), false);
  assert.match(f.asked[0], /requestId=req-/);
  assert.doesNotMatch(f.asked[0], /sendId/);
});
