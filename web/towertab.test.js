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

test('resync shares an overview already being read for Inbox', async () => {
  let reads = 0, finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const env = await start(() => ++reads === 1 ? overview : pending, () => allowed);
  env.app.showTab('inbox');
  env.app.resyncAll();
  await sleep(0);
  finish(overview);
  await sleep(0);
  assert.equal(reads, 2);
  assert.equal(env.els.get('#screenInbox').hidden, false);
});
