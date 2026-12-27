// Run: node --test web/
// Notification settings are the server's: shown, and changed one switch at a time.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, sleep } = require('./apprig.testlib.js');

const SERVER = { approve: true, finished: true, stall: false, files: false, quietOn: true, quietStart: 1380, quietEnd: 390 };
async function start(post, reads = Infinity) {
  const posts = [], on = {}, toggles = {};
  const env = await boot((u, o) => {
    if (!u.startsWith('/api/rc/push/prefs')) return undefined;
    if (o.method !== 'POST') { if (reads-- <= 0) throw new Error('network gone'); return Object.assign({}, SERVER); }
    posts.push(JSON.parse(o.body));
    return post(posts[posts.length - 1]);
  }, (e) => {
    for (const k of ['approve', 'finished', 'stall', 'files', 'quietOn']) {
      toggles[k] = Object.assign(e.mkEl(k), { dataset: { pref: k }, classList: { toggle(c, v) { on[k] = v; } } });
    }
    e.ctx.document.querySelectorAll = (sel) => (sel === '.toggle[data-pref]' ? Object.values(toggles) : []);
  });
  await sleep(30);
  return { env, posts, on, tap: async (k) => { toggles[k]._ls.click(); await sleep(20); } };
}

test('opening the app writes nothing and shows what is in force', async () => {
  const r = await start(() => ({}));
  assert.deepEqual(r.posts, []);
  assert.deepEqual(r.on, { approve: true, finished: true, stall: false, files: false, quietOn: true });
  assert.equal(r.env.els.get('#quietStart').value, '23:00');
  assert.equal(r.env.els.get('#quietEnd').value, '06:30');
});

test('a tapped switch sends that switch only; a refusal puts it back and says so', async () => {
  const r = await start((b) => Object.assign({}, SERVER, b));
  await r.tap('stall');
  assert.deepEqual(r.posts, [{ stall: true }]);
  assert.equal(r.on.stall, true);
  await r.tap('quietOn');
  assert.deepEqual(r.posts[1], { quietOn: false, quietStart: 1380, quietEnd: 390 });
  const no = await start(() => ({ $status: 403, error: 'needs act' }));
  await no.tap('approve');
  assert.equal(no.on.approve, true);
  assert.ok(no.env.toasts().some((t) => /not changed.*needs act/.test(t)), no.env.toasts().join('|'));
});

test('tapped while the one before is under way: one request at a time, and the last tap decides, whatever fails', async () => {
  const run = async (answers, taps) => {
    const waits = [];
    const r = await start((b) => new Promise((ok) => waits.push(() => ok(answers.length ? answers.shift()(b) : Object.assign({}, SERVER, b)))));
    for (const k of taps) await r.tap(k);
    assert.equal(waits.length, 1, 'side by side the first one could have the last word');
    for (let i = 0; i < waits.length; i++) { waits[i](); await sleep(30); }
    return r;
  };
  const ok = (b) => Object.assign({}, SERVER, b), no = () => ({ $status: 403, error: 'needs act' });
  let r = await run([ok, ok], ['approve', 'approve']);
  assert.deepEqual([r.posts, r.on.approve], [[{ approve: false }, { approve: true }], true]);
  // the first is refused, the newer one is not: no word about the first, it does not count any more
  r = await run([no, ok], ['stall', 'stall']);
  assert.deepEqual([r.posts, r.on.stall, r.env.toasts().filter((t) => /not changed/.test(t)).length], [[{ stall: true }, { stall: false }], false, 0]);
  // both refused: back to what the server has, not to what was on the screen in between
  r = await run([no, no], ['stall', 'stall', 'stall']);
  assert.deepEqual([r.posts, r.on.stall], [[{ stall: true }, { stall: true }], false]);
  assert.ok(r.env.toasts().some((t) => /not changed.*needs act/.test(t)));
  // the same, and nobody can be asked what is in force: still what the server had
  for (const taps of [['stall'], ['stall', 'stall']]) {
    const refused = await start(no, 1);
    for (const k of taps) refused.tap(k);
    await sleep(80);
    assert.deepEqual([refused.posts.length, refused.on.stall], [taps.length, false], taps.join());
  }
  // another switch meanwhile: each keeps its own outcome
  r = await run([no, ok], ['approve', 'files']);
  assert.deepEqual([r.posts, r.on.approve], [[{ approve: false }, { files: true }], true]);
});
