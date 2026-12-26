// Run: node --test web/
// Notification settings are the server's: shown, and changed one switch at a time.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, sleep } = require('./apprig.testlib.js');

const SERVER = { approve: true, finished: true, stall: false, files: false, quietOn: true, quietStart: 1380, quietEnd: 390 };
async function start(post) {
  const posts = [], on = {}, toggles = {};
  const env = await boot((u, o) => {
    if (!u.startsWith('/api/rc/push/prefs')) return undefined;
    if (o.method !== 'POST') return Object.assign({}, SERVER);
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
