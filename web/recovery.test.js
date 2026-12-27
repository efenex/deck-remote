const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { listFeedback, listResponse, hostState, seekState, updateWorker } = require('./recovery.js');

test('list age and failure are independent of healthy generic contact', () => {
  const now = Date.now();
  const state = { at: now - 7 * 86400000, cached: true, error: 'HTTP 503' };
  assert.match(listFeedback(state, now), /List from 7 d ago · cached · refresh failed: HTTP 503/);
  assert.match(listFeedback({ at: 0, loading: true }), /age unknown.*refreshing/);
  assert.match(listFeedback({ at: now - 120000 }, now), /2 min ago/);
});

test('server-cache age survives HTTP 200, including a failed expired-cache rebuild', () => {
  const now = 1000000;
  for (const kind of ['stale', 'miss']) {
    const value = listResponse(new Headers({ 'X-Sessions-Cache': kind, 'X-Sessions-Age-Ms': '600000' }), now);
    assert.equal(value.at, 400000);
    assert.equal(value.serverStale, true);
    assert.match(listFeedback(value, now), /10 min ago.*server refresh pending or failed/);
  }
  assert.equal(listResponse(new Headers({ 'X-Sessions-Cache': 'stale' }), now).at, 0);
  // Healthy stale-while-revalidate (slow build) answers with the previous poll's rebuild.
  const swr = listResponse(new Headers({ 'X-Sessions-Cache': 'stale', 'X-Sessions-Age-Ms': '20000' }), now);
  assert.equal(swr.cached, false); assert.equal(swr.serverStale, false); assert.equal(swr.at, now - 20000);
  assert.equal(listResponse(new Headers({ 'X-Sessions-Cache': 'stale', 'X-Sessions-Age-Ms': '60000' }), now).serverStale, true);
  const fresh = listResponse(new Headers({ 'X-Sessions-Cache': 'hit', 'X-Sessions-Age-Ms': '2000' }), now);
  assert.equal(fresh.at, now - 2000);
  assert.equal(fresh.cached, false);
  assert.equal(listResponse(undefined, now).at, now, 'older servers without cache headers still work');
});

function registration() {
  const worker = new EventTarget();
  worker.state = 'installing';
  const reg = { active: {}, installing: worker, update: async () => {} };
  return { reg, worker, activate() {
    reg.active = worker; reg.installing = null; worker.state = 'activated';
    worker.dispatchEvent(new Event('statechange'));
  } };
}

test('update waits for activation, not just update() completion', async () => {
  const fixture = registration();
  let done = false;
  const updating = updateWorker(fixture.reg).then(value => { done = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  fixture.activate();
  assert.equal(await updating, true);
  assert.equal(await updateWorker(fixture.reg), false);
  assert.equal(await updateWorker(null), false);
});

test('redundant or stalled worker reports failure rather than hanging Resync', async () => {
  const { reg, worker } = registration();
  const updating = updateWorker(reg);
  await new Promise(resolve => setImmediate(resolve));
  worker.state = 'redundant'; worker.dispatchEvent(new Event('statechange'));
  await assert.rejects(updating, /installation failed/);
  await assert.rejects(updateWorker({ update: () => new Promise(() => {}) }, 10), /timed out/);
  await assert.rejects(updateWorker(registration().reg, 10), /timed out/);
});

test('service worker never intercepts session-list API and caches the matching shell', () => {
  const handlers = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('./sw.js'), 'utf8'), {
    self: { location: { origin: 'https://fixture.invalid' }, addEventListener: (name, fn) => { handlers[name] = fn; } }, URL,
  });
  for (const path of ['/api/rc/sessions', '/api/rc/sessions?all=1&profile=default', '/api/rc/events', '/ws/session/a']) {
    handlers.fetch({ request: { method: 'GET', url: 'https://fixture.invalid' + path }, respondWith: () => assert.fail('API intercepted') });
  }
  const html = fs.readFileSync(require.resolve('./index.html'), 'utf8');
  const sw = fs.readFileSync(require.resolve('./sw.js'), 'utf8');
  for (const [, script] of html.matchAll(/<script src="([^"]+)"/g)) assert.ok(sw.includes("'" + script + "'"), script + ' precached');
});

// 27 December 2026: two red bars while the host was only slow.
test('slow is a grey line, red is for a host that says nothing or a list that stays old', () => {
  const now = new Date(2026, 11, 27, 8, 2).getTime(), ago = (s) => now - s * 1000;
  const at = (heard, list, from, more, c) => hostState(Object.assign({ lastContact: heard && ago(heard), watchFrom: ago(from) }, c), Object.assign({ at: list && ago(list) }, more), 'griffin', now);
  // the two photos: one answer missed after 12 s, and a list of 54 s old
  assert.equal(at(14, 20, 600).kind, 'live');
  assert.deepEqual(at(2, 54, 600, { cached: true, serverStale: true }), { kind: 'slow', text: 'griffin is slow, list 54 s old' });
  assert.equal(at(59, 70, 600).kind, 'slow');
  assert.deepEqual(at(61, 75, 600), { kind: 'bad', away: true, text: 'No connection to griffin. Is Tailscale on? If it is, griffin does not answer. Last contact: 08:00' });
  // it answers, but the list fails: grey for a while
  assert.deepEqual(at(2, 200, 600, { error: 'HTTP 502' }), { kind: 'slow', text: 'griffin is slow, list 3 min old' });
  assert.deepEqual(at(2, 301, 600, { error: 'HTTP 502' }), { kind: 'bad', text: 'griffin answers, but its list does not get newer · list 5 min old · HTTP 502' });
  assert.equal(at(2, 3600, 200).kind, 'slow', 'opened three minutes ago with an old list: the first new one can take a while');
  assert.equal(at(2, 0, 200).kind, 'slow');
  // out of the pocket after an hour, and a first start: nobody has been waiting yet
  assert.equal(at(3600, 3600, 1).kind, 'live');
  assert.deepEqual(at(3600, 3600, 10), { kind: 'slow', text: 'Connecting to griffin · list 1 h old' });
  assert.deepEqual(at(0, 0, 10), { kind: 'slow', text: 'Connecting to griffin · no list yet' });
  // nothing at all in 15 s, also not the small answers: there is no connection
  assert.deepEqual(at(0, 0, 16), { kind: 'bad', away: true, text: 'No connection to griffin. Is Tailscale on? If it is, griffin does not answer.' });
  assert.deepEqual(at(0, 3600, 16, {}, { proxyAt: ago(3) }), { kind: 'bad', text: 'griffin can be reached, but deck-remote does not run on it. Last contact: 07:02' });
  assert.deepEqual(at(0, 3600, 16), { kind: 'bad', away: true, text: 'No connection to griffin. Is Tailscale on? If it is, griffin does not answer. Last contact: 07:02' }, 'a new start knows the time from its saved list');
  // while he looks: one request that could not be made is not it, three are
  assert.equal(at(21, 21, 600, {}, { offline: true }).kind, 'live');
  assert.equal(at(31, 31, 600, {}, { offline: true }).away, true);
  assert.equal(at(31, 31, 600).kind, 'live');
  // this the phone knows by itself
  assert.deepEqual(at(6, 6, 600, {}, { noNetwork: true }), { kind: 'bad', away: true, text: 'This phone has no network. Last contact: 08:01' });
  // that is for him to repair, at once
  assert.deepEqual(at(1, 10, 2, { denied: true, error: 'Unauthorized' }), { kind: 'bad', text: 'Unauthorized' });
  assert.equal(hostState({ lastContact: now, watchFrom: ago(9) }, { at: ago(50) }, '', now).text, 'the server is slow, list 50 s old');
});

test('a tapped session: "gone" only when the host said so', () => {
  const now = new Date(2026, 11, 27, 15, 16).getTime(), err = (status, data) => Object.assign(new Error('x'), { status, data });
  const say = (e, c) => seekState(e, Object.assign({ lastContact: 0 }, c), { at: now - 5 * 3600000 }, 'griffin', now);
  assert.equal(say(err(404, { gone: true })).title, 'This session is gone');
  // no answer, an error of a proxy, a list that failed, the 404 of an older server
  for (const e of [err(), err(502), err(502, { error: 'session list: deadline' }), err(404, { error: 'x' })]) {
    for (const heard of [0, now - 1000]) {
      const s = say(e, { lastContact: heard });
      assert.ok(!s.gone && !/gone|not found/i.test(s.title + s.text), JSON.stringify(s)); assert.equal(s.again, true);
    }
  }
  assert.equal(say(err()).title, 'No connection to griffin. Is Tailscale on? Last contact: 10:16');
  assert.equal(say(err()).away, true);
  assert.equal(say(err(), { lastContact: now - 5000 }).title, 'griffin does not answer yet', 'something else was answered just now: there is a connection');
  assert.equal(say(err(), { noNetwork: true }).title, 'This phone has no network. Last contact: 10:16');
  assert.equal(say(err(401)).again, undefined);
});
