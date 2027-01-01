// Run: node --test web/
// An ask is unfolded while a list is on its way that was written before: tower trims what is folded, so
// that list has only the head. The card must ask for the text then, and never say "Loading" for ever.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, find, sleep } = require('./apprig.testlib.js');

const overview = { enabled: true, overview: { waiting: [{ id: 'q', text: 'Ready?' }] } };
const allowed = { actions_enabled: true, act: true, caps: [] };
const ask = { id: 'q', key: 'ask:q', kind: 'ask', status: 'waiting', summary: 'Ready?', fold_ok: true, folded: true, blocks: [] };
const text = [{ k: 'p', t: 'Full question' }];
const model = (...items) => ({ model: { header: 'List', sections: [{ id: 'waiting', title: 'Waiting', count: items.length, items }] } });

// Boot with the text in the list, then hold every read.
async function held(initial, { refuse = false } = {}) {
  const reads = [], models = [], posts = [];
  let hold = false;
  const env = await boot((url, opts) => {
    if (url === '/api/rc/tower/whoami') return allowed;
    if (url === '/api/rc/tower') return hold ? new Promise((go) => reads.push(go)) : overview;
    if (url === '/api/rc/tower/model') return hold ? new Promise((go) => models.push(go)) : initial;
    if (opts.method === 'POST' && url.startsWith('/api/rc/tower/')) {
      posts.push(JSON.parse(opts.body));
      return refuse ? { $status: 409, error: 'no such ask' } : { requestId: 'r' };
    }
  }, ({ ctx }) => { ctx.setTimeout = () => 0; }, ['tower', 'showTab', 'loadText']);
  hold = true;
  env.app.showTab('tower');
  await sleep(5); // the fold is later than the request
  return { ...env.app, posts, reads, models,
    list: () => find(env.els.get('#towerList'), (n) => n.textContent).map((n) => n.textContent).join(' '),
    counts: (n, why) => assert.deepEqual([reads.length, models.length], [n, n], why),
    finish: async (i, cards, ov = overview) => { reads[i](ov); models[i](cards); await sleep(0); await sleep(0); } };
}

test('the list that was on its way lacks the text: it is asked for once, and it comes', async () => {
  const t = await held(model({ ...ask, blocks: text }));
  await t.tower.folds.set('ask:q', false);
  assert.match(t.list(), /Full question/, 'drawn from the list it has');
  t.counts(1);
  await t.finish(0, model(ask));
  assert.match(t.list(), /Loading the text/);
  t.counts(2, 'the text is asked for');
  await t.finish(1, model({ ...ask, folded: false, blocks: text }));
  assert.match(t.list(), /Full question/);
  assert.doesNotMatch(t.list(), /Loading the text|did not come/);
  t.counts(2, 'and no more');
});

test('tower has no text: the card says so with a way to try again, and does not ask for ever', async () => {
  const t = await held(model({ ...ask, blocks: text }));
  await t.tower.folds.set('ask:q', false);
  await t.finish(0, model(ask));
  t.counts(2);
  await t.finish(1, model({ ...ask, folded: false }));
  assert.match(t.list(), /The text did not come/);
  assert.match(t.list(), /Try again/);
  assert.doesNotMatch(t.list(), /Loading the text/);
  t.counts(2);
});

test('the load of the text fails: the card says why, and does not ask for ever', async () => {
  const t = await held(model({ ...ask, blocks: text }));
  await t.tower.folds.set('ask:q', false);
  await t.finish(0, model(ask));
  await t.finish(1, { $status: 502, error: 'no list' });
  assert.match(t.list(), /The text did not come: no list/);
  t.counts(2);
});

test('nothing is asked for when he folded it again, or when the list has the text', async () => {
  const again = await held(model({ ...ask, blocks: text }));
  await again.tower.folds.set('ask:q', false);
  await again.tower.folds.set('ask:q', true);
  await again.finish(0, model(ask));
  again.counts(1);
  const there = await held(model({ ...ask, blocks: text }));
  await there.tower.folds.set('ask:q', false);
  await there.finish(0, model({ ...ask, blocks: text }));
  there.counts(1);
  assert.match(there.list(), /Full question/);
});

test('a section that was opened meanwhile gets its items the same way', async () => {
  const sec = (folded, items) => ({ model: { header: 'List', sections: [{ id: 'waiting', title: 'Waiting', count: 1, folded, items }] } });
  const t = await held(sec(true, [{ ...ask, folded: false, blocks: text }]));
  await t.tower.folds.set('section:waiting', false);
  await t.finish(0, sec(true, []));
  assert.match(t.list(), /Loading the text/);
  t.counts(2);
  await t.finish(1, sec(false, [{ ...ask, folded: false, blocks: text }]));
  assert.match(t.list(), /Full question/);
  t.counts(2);
});
