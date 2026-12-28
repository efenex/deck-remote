'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, find, sleep } = require('./apprig.testlib.js');

const overview = { enabled: true, overview: { waiting: [{ id: 'q', text: 'Ready?' }] } };
const allowed = { actions_enabled: true, act: true, caps: ['run:ro', 'run:mut', 'run:prog', 'prof:power'] };
const down = () => { throw new Error('did not respond'); };
const key = 'dr-tower-enabled';

function start(read, who = down, remembered = false) {
  return boot((url) => {
    if (url === '/api/rc/tower') return read();
    if (url === '/api/rc/tower/whoami') return who();
  }, ({ store, ctx }) => {
    if (remembered) store.set(key, '1');
    ctx.document.querySelector('#tabTower').hidden = true;
    ctx.setTimeout = (fn, ms) => setTimeout(fn, ms).unref();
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
