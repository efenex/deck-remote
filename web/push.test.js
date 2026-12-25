'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, sleep, strip } = require('./apprig.testlib.js');

// A device with a browser subscription, and a server that takes it or does not.
async function start(subscribe) {
  const posts = [], presence = [];
  const env = await boot((u, o) => {
    if (u.startsWith('/api/rc/push/config')) return { enabled: true, vapidPublicKey: 'k' };
    if (u.startsWith('/api/rc/push/presence')) presence.push(JSON.parse(o.body));
    if (u.startsWith('/api/rc/push/subscribe')) { posts.push(JSON.parse(o.body)); return subscribe(); }
  }, (e) => {
    const reg = { pushManager: { getSubscription: async () => ({ toJSON: () => ({ endpoint: 'https://push.example/me' }) }) } };
    Object.assign(e.ctx.navigator, { userAgent: 'test' });
    e.ctx.navigator.serviceWorker.getRegistration = async () => reg;
    e.ctx.window.PushManager = function () {};
    e.ctx.window.Notification = { permission: 'granted' };
  });
  await sleep(50);
  return { env, posts, presence, state: strip(env.els.get('#subStateText').innerHTML), button: env.els.get('#btnEnablePush').textContent };
}

test('the app gives the server its subscription again at start', async () => {
  const r = await start(() => ({ ok: true }));
  assert.deepEqual(r.posts, [{ endpoint: 'https://push.example/me' }]);
  assert.match(r.button, /enabled ✓/);
});

test('no "enabled" when the server does not have the subscription', async () => {
  const r = await start(() => { throw new Error('refused'); });
  assert.equal(r.posts.length, 1);
  assert.doesNotMatch(r.button, /✓/);
  assert.match(r.state, /not confirm/);
});

test('presence names this device, so that only its own notices are held back', async () => {
  const r = await start(() => ({ ok: true }));
  assert.deepEqual(r.presence.pop(), { focused: true, endpoint: 'https://push.example/me' });
});
