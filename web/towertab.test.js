'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, find, sleep } = require('./apprig.testlib.js');

const overview = { enabled: true, overview: { waiting: [{ id: 'q', text: 'Ready?' }] } };
const allowed = { actions_enabled: true, act: true, caps: ['run:ro', 'run:mut', 'run:prog', 'prof:power'] };
const down = () => { throw new Error('did not respond'); };
const { retryDelay } = require('./network.js');
const key = 'dr-tower-enabled';

function start(read, who = down, remembered = false) {
  return boot((url) => {
    if (url === '/api/rc/tower') return read();
    if (url === '/api/rc/tower/whoami') return who();
  }, env => {
    const { store, ctx } = env;
    if (remembered) store.set(key, '1');
    ctx.document.querySelector('#tabTower').hidden = true;
    const timers = new Map();
    ctx.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn; };
    ctx.clearTimeout = fn => timers.delete(fn);
    env.retry = async failures => {
      const pending = [...timers].filter(([, ms]) => ms === retryDelay(failures));
      assert.equal(pending.length, 1, 'one retry at the app delay');
      const [fn] = pending[0];
      timers.delete(fn);
      fn();
      await sleep(0);
    };
    env.noRetry = () => assert.ok(![...timers.values()].some(ms => [1, 2, 3].some(n => ms === retryDelay(n))));
  }, ['tower', 'showTab', 'loadTower', 'resyncAll']);
}

function readOnly(env) {
  for (const flag of ['act', 'runRo', 'runMut', 'runProg', 'profPower']) assert.equal(env.app.tower[flag], false, flag);
  assert.equal(find(env.els.get('#towerList'), n => /^(Run|Reply|Send|Send again)$/.test(n.textContent)).length, 0);
}

test('remember only a clear yes, forget it on a clear no', async () => {
  let answer = overview;
  const env = await start(() => answer, () => allowed);
  assert.equal(env.els.get('#tabTower').hidden, false);
  assert.equal(env.store.get(key), '1');
  answer = { enabled: false };
  await env.app.loadTower();
  assert.equal(env.els.get('#tabTower').hidden, true);
  assert.equal(env.store.has(key), false);
  const next = await start(() => answer, down, true);
  assert.equal(next.els.get('#tabTower').hidden, true);
  assert.equal(next.store.has(key), false);
});

test('remembered Tower survives an outage with a reason and Try again, without actions', async () => {
  let offline = true;
  const env = await start(() => offline ? down() : overview, down, true);
  assert.equal(env.els.get('#tabTower').hidden, false);
  readOnly(env);
  const notice = env.els.get('#towerNotice');
  assert.match(notice.textContent, /overview.*did not respond/i);
  offline = false;
  find(notice, n => n.textContent === 'Try again')[0]._ls.click({ stopPropagation() {} });
  await sleep(0);
  assert.equal(env.app.tower.loaded, true);
  assert.equal(notice.hidden, true);
  readOnly(env);
});

test('401 and ambiguous answers leave visibility and memory alone', async () => {
  for (const reply of [{ $status: 401 }, { enabled: 'false' }]) {
    for (const remembered of [false, true]) {
      const env = await start(() => reply, down, remembered);
      assert.equal(env.els.get('#tabTower').hidden, !remembered);
      assert.equal(env.store.has(key), remembered);
      readOnly(env);
    }
  }
});

test('first read fails, a timed retry shows Tower without changing the open tab', async () => {
  let reads = 0;
  const env = await start(() => ++reads === 1 ? down() : overview, () => allowed);
  assert.equal(env.els.get('#tabTower').hidden, true);
  await env.retry(1);
  assert.equal(reads, 2);
  assert.equal(env.els.get('#tabTower').hidden, false);
  assert.equal(env.els.get('#screenDeck').hidden, false);
  assert.equal(env.els.get('#screenTower').hidden, true);
  env.noRetry();
});

test('resync retries at once, joins a pending attempt and cancels its timer', async () => {
  let reads = 0, checks = 0, finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const env = await start(() => ++reads === 1 ? down() : pending, () => ++checks === 1 ? down() : allowed);
  env.app.resyncAll();
  env.app.resyncAll();
  await sleep(0);
  assert.equal(reads, 2);
  assert.equal(checks, 2);
  env.noRetry();
  finish(overview);
  await sleep(0);
  assert.equal(env.els.get('#tabTower').hidden, false);
  assert.equal(env.app.tower.runRo, true);
  env.noRetry();
});

test('a remembered tab can open during boot without a second attempt', async () => {
  let reads = 0, finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const env = await start(() => { reads++; return pending; }, () => allowed, true);
  assert.equal(env.els.get('#tabTower').hidden, false);
  env.app.showTab('tower');
  env.app.resyncAll();
  await sleep(0);
  finish(overview);
  await sleep(0);
  assert.equal(reads, 1);
  assert.equal(env.els.get('#screenTower').hidden, false);
  env.noRetry();
});

test('retry whoami alone with backoff, then keep the focused reply in place', async () => {
  let reads = 0, checks = 0;
  const env = await start(() => { reads++; return overview; }, () => ++checks < 3 ? down() : allowed, true);
  readOnly(env);
  await env.retry(1);
  readOnly(env);
  await env.retry(2);
  assert.equal(reads, 1);
  for (const flag of ['act', 'runRo', 'runMut', 'runProg', 'profPower']) assert.equal(env.app.tower[flag], true, flag);
  env.noRetry();
  env.app.showTab('tower');
  await sleep(0);
  const box = () => find(env.els.get('#towerList'), n => n.dataset?.ask === 'q')[0];
  const draft = box();
  draft.tagName = 'TEXTAREA';
  draft.value = 'in progress';
  draft._ls.input();
  env.ctx.document.activeElement = draft;
  env.app.resyncAll();
  await sleep(0);
  assert.equal(env.app.tower.renderPending, true);
  assert.equal(box(), draft);
  assert.equal(draft.value, 'in progress');
  assert.equal(env.els.get('#screenTower').hidden, false);
});

// Whoami fails once and then hangs in its own retry; the list has come.
async function duringWhoRetry() {
  let reads = 0, checks = 0, answer = overview, arrive;
  const env = await start(() => { reads++; return answer; }, () => ++checks === 1 ? down() : new Promise(resolve => { arrive = resolve; }), true);
  await env.retry(1);
  assert.deepEqual([reads, checks], [1, 2], 'whoami alone');
  return { ...env, reads: () => reads, checks: () => checks, answer: a => { answer = a; }, arrive: a => arrive(a) };
}

test('a hanging whoami retry holds up neither the tab, Refresh nor a resync, and is not asked twice', async () => {
  const env = await duringWhoRetry();
  env.app.showTab('tower');
  await sleep(0);
  assert.equal(env.reads(), 2, 'opening the tab reads the list');
  env.answer({ enabled: true, overview: { waiting: [{ id: 'n', text: 'New question' }] } });
  await env.els.get('#towerRefresh')._ls.click();
  assert.equal(env.reads(), 3, 'Refresh reads the list');
  assert.equal(find(env.els.get('#towerList'), n => n.dataset?.key === 'ask:n' || /New question/.test(n.textContent + n.innerHTML)).length > 0, true, 'the new list is drawn');
  assert.match(env.toasts().join('|'), /Tower refresh Updated/);
  env.app.resyncAll();
  await sleep(0);
  assert.equal(env.reads(), 4, 'a resync reads the list');
  readOnly(env);
  assert.equal(env.checks(), 2, 'one whoami at a time');
  env.noRetry();
  env.arrive(allowed);
  await sleep(0);
  assert.equal(env.app.tower.runRo, true);
  assert.equal(find(env.els.get('#towerList'), n => n.dataset?.ask === 'n').length, 1, 'the box to answer in is drawn');
  env.noRetry();
});

test('a failed Refresh says so while whoami is asked again', async () => {
  const env = await duringWhoRetry();
  env.answer({ $status: 502, error: 'no list' });
  await env.els.get('#towerRefresh')._ls.click();
  assert.match(env.toasts().join('|'), /Tower refresh failed.*no list/);
  assert.doesNotMatch(env.toasts().join('|'), /Updated/);
  assert.match(env.els.get('#towerNotice').textContent, /no list/);
  const again = find(env.els.get('#towerNotice'), n => n.textContent === 'Try again')[0];
  env.answer(overview);
  again._ls.click({ stopPropagation() {} });
  await sleep(0);
  assert.equal(env.reads(), 3);
  assert.equal(env.els.get('#towerNotice').hidden, true);
  // the retry fails: whoami alone is asked again, once
  env.arrive({ $status: 502, error: 'no whoami' });
  await sleep(0);
  await env.retry(2);
  assert.deepEqual([env.reads(), env.checks()], [3, 3]);
  readOnly(env);
});

test('a clear no ends retries even when whoami fails', async () => {
  let reads = 0;
  const env = await start(() => ++reads === 1 ? down() : { enabled: false }, down, true);
  await env.retry(1);
  env.app.resyncAll();
  await sleep(0);
  assert.equal(reads, 2);
  assert.equal(env.els.get('#tabTower').hidden, true);
  assert.equal(env.store.has(key), false);
  env.noRetry();
});

test('resync waits for an overview being read for Inbox, then reads once more', async () => {
  let reads = 0, finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const env = await start(() => ++reads === 1 ? overview : pending, () => allowed);
  env.app.showTab('inbox');
  env.app.resyncAll();
  await sleep(0);
  assert.equal(reads, 2, 'not alongside');
  finish(overview);
  await sleep(0);
  assert.equal(reads, 3);
  assert.equal(env.els.get('#screenInbox').hidden, false);
});

const ask = { id: 'q', key: 'ask:q', kind: 'ask', status: 'waiting', summary: 'Ready?', fold_ok: true, folded: true, blocks: [] };
const model = (...items) => ({ model: { header: 'List', sections: [{ id: 'waiting', title: 'Waiting', count: items.length, items }] } });
const empty = { enabled: true, overview: { waiting: [] } };
const opened = model({ ...ask, folded: false, blocks: [{ k: 'p', t: 'Full question' }] });

// Hold every read after boot, including any unexpected third attempt.
async function duringLoad({ inbox = false, initial = model(ask) } = {}) {
  const reads = [], models = [], posts = [];
  let hold = false;
  const env = await boot((url, opts) => {
    if (url === '/api/rc/tower/whoami') return allowed;
    if (url === '/api/rc/tower') return hold ? new Promise(resolve => reads.push(resolve)) : overview;
    if (url === '/api/rc/tower/model') return hold ? new Promise(resolve => models.push(resolve)) : initial;
    if (opts.method === 'POST' && url.startsWith('/api/rc/tower/')) {
      posts.push(JSON.parse(opts.body));
      if (inbox) return { $status: 409, code: 'ask_closed', error: 'closed' };
      return { requestId: 'r' };
    }
  }, ({ ctx }) => { ctx.setTimeout = () => 0; }, ['tower', 'showTab', 'towerAct', 'towerReply', 'sendChoice', 'resyncAll']);
  hold = true;
  env.app.showTab(inbox ? 'inbox' : 'tower');
  await sleep(5); // the fold timestamp must be later than the request's
  const list = () => find(env.els.get('#towerList'), n => n.textContent).map(n => n.textContent).join(' ');
  const counts = (n, m = n) => assert.deepEqual([reads.length, models.length], [n, m], 'overview and model requests');
  const finish = async (i, data, cards) => {
    reads[i](data);
    if (cards) models[i](cards);
    await sleep(0);
  };
  return { ...env.app, els: env.els, toasts: env.toasts, posts, reads, models, counts, finish, list };
}

test('unfold during a load waits for the next list without saying the text is missing', async () => {
  const t = await duringLoad();
  await t.tower.folds.set('ask:q', false);
  assert.deepEqual(t.posts, [{ op: 'unfold', id: 'q' }]);
  t.counts(1);
  await t.finish(0, overview, model(ask));
  assert.doesNotMatch(t.list(), /has none/);
  assert.match(t.list(), /Loading the text/);
  t.counts(2);
  await t.finish(1, overview, opened);
  assert.match(t.list(), /Full question/);
  assert.doesNotMatch(t.list(), /has none|Loading the text/);
  t.counts(2);
});

test('an answer sent during a load leaves the list drawn from after the answer', async () => {
  const t = await duringLoad({ initial: opened });
  assert.match(t.list(), /Full question/);
  await t.towerReply('q', 'Yes');
  assert.equal(t.posts[0].text, 'Yes');
  t.counts(1);
  await t.finish(0, overview, opened);
  t.counts(2);
  await t.finish(1, empty, model());
  assert.doesNotMatch(t.list(), /Full question/);
  assert.equal(t.tower.data.waiting.length, 0);
  t.counts(2);
});

test('three actions share one follow-up, after both parts of the old load finish', async () => {
  const t = await duringLoad();
  for (const id of ['a', 'b', 'c']) {
    assert.ok(await t.towerAct({ op: 'pick', id }, { dataset: { work: 'pick:' + id } }));
  }
  assert.equal(t.posts.length, 3);
  t.counts(1);
  t.reads[0](overview);
  await sleep(0);
  t.counts(1);
  t.models[0](model(ask));
  await sleep(0);
  t.counts(2);
  t.resyncAll();
  await sleep(0);
  t.counts(2);
  await t.finish(1, empty, model());
  t.counts(3); // for the resync, which came during the second
});

test('a failed load still runs the follow-up and loadText reports only its result', async () => {
  const t = await duringLoad();
  await t.tower.folds.set('ask:q', false);
  await t.finish(0, { $status: 502, error: 'old failure' }, model(ask));
  assert.doesNotMatch(t.list(), /old failure|has none/);
  t.counts(2);
  await t.finish(1, overview, opened);
  assert.match(t.list(), /Full question/);
  t.counts(2);
});

test('a closed ask in Inbox refreshes the overview after the pending Inbox read', async () => {
  const t = await duringLoad({ inbox: true });
  await t.sendChoice('q', 'rev', { reply: 'Yes' });
  assert.equal(t.posts[0].text, 'Yes');
  t.counts(1, 0);
  await t.finish(0, overview);
  t.counts(2, 0);
  await t.finish(1, empty);
  assert.equal(t.tower.data.waiting.length, 0);
  t.counts(2, 0);
});

test('loadText shows the follow-up error even when the first load also failed', async () => {
  const t = await duringLoad();
  await t.tower.folds.set('ask:q', false);
  await t.finish(0, { $status: 502, error: 'old failure' }, model(ask));
  t.counts(2);
  await t.finish(1, overview, { $status: 502, error: 'new failure' });
  assert.match(t.list(), /new failure/);
  assert.doesNotMatch(t.list(), /old failure|has none/);
  t.counts(2);
});

test('a typed resend checks a fresh overview without overlapping the earlier read', async () => {
  const t = await duringLoad();
  const reply = t.towerReply('q', 'Yes', true);
  await sleep(0);
  t.counts(1);
  await t.finish(0, overview, model(ask));
  t.counts(2, 1);
  await t.finish(1, empty);
  await reply;
  assert.equal(t.posts.length, 0, 'the question is gone');
  t.counts(3, 2);
  t.reads[2](empty);
  t.models[1](model());
  await sleep(0);
  t.counts(3, 2);
});

test('back in the app during a hung load: the list is read anew as soon as that one ends', async () => {
  const t = await duringLoad();
  t.counts(1);
  t.resyncAll();
  t.resyncAll();
  await sleep(0);
  t.counts(1);
  await t.finish(0, { $status: 502, error: 'hung' }, { $status: 502, error: 'hung' });
  t.counts(2);
  await t.finish(1, empty, model());
  assert.equal(t.tower.data.waiting.length, 0);
  t.counts(2);
});

test('Refresh during a load shows what the server has after the tap, or says that it failed', async () => {
  for (const [reply, said] of [[model(), /Tower refresh Updated/], [{ $status: 502, error: 'no list' }, /Tower refresh failed.*no list/]]) {
    const t = await duringLoad({ initial: opened });
    const tapped = t.els.get('#towerRefresh')._ls.click();
    await sleep(0);
    t.counts(1);
    await t.finish(0, overview, opened);
    t.counts(2);
    assert.equal(t.toasts().length, 0, 'not done yet');
    await t.finish(1, empty, reply);
    await tapped;
    assert.match(t.toasts().join('|'), said);
    if (reply.model) assert.doesNotMatch(t.list(), /Full question/);
    t.counts(2);
  }
});
