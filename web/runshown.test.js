// Run: node --test web/
// The Run sheet says which folder and time limit it showed, so the server can refuse when the line was re-signed with others since.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, sleep, find } = require('./apprig.testlib.js');
const { createHash } = require('node:crypto');

const LINE = '! ls /tmp', SHA = createHash('sha256').update(LINE.slice(2)).digest('hex');
async function tapRun(cls, answer) {
  const posts = [];
  const env = await boot((u, o) => {
    if (u.startsWith('/api/rc/tower/run/verify')) {
      return { items: [{ index: 0, sha256: SHA, class: cls, phone_ok: true, sig: 'ok', runnable: true, run: null, cwd: '/srv/x', timeout: 60 }] };
    }
    if (o && o.method === 'POST' && u.startsWith('/api/rc/tower/run')) { posts.push([u, JSON.parse(o.body)]); return answer; }
  }, (e) => { // a phone with passkeys; the server refuses before one is asked for
    e.ctx.window.PublicKeyCredential = function () {};
    e.ctx.navigator.credentials = { get: async () => { throw new Error('no Face ID may be asked here'); } };
  }, ['openRunSheet', 'tower']);
  env.app.tower.runRo = env.app.tower.runMut = true;
  await env.app.openRunSheet('ask1', LINE, { index: 0, sha256: SHA });
  const by = (sel) => find(env.ctx.document.body, (n) => n.textContent && sel.test(n.textContent));
  const run = by(/^Run( with Face ID)?$/)[0];
  await run._ls.click();
  await sleep(20);
  return { posts, run, said: by(/Re-signed|Refused/).map((n) => n.textContent).join('|') };
}

for (const [cls, path] of [['ro', '/api/rc/tower/run'], ['mut', '/api/rc/tower/run/challenge']]) {
  test('class ' + cls + ': the folder and limit of the sheet go along, and a refusal ends this sheet', async () => {
    const r = await tapRun(cls, { $status: 409, error: 'the folder or time limit of this line was re-signed since the sheet opened', refused: 'params-changed' });
    assert.equal(r.posts.length, 1);
    assert.equal(r.posts[0][0], path);
    assert.deepEqual([r.posts[0][1].cwd, r.posts[0][1].timeout], ['/srv/x', 60]);
    assert.match(r.said, /Re-signed since this sheet opened/);
    assert.equal(r.run.disabled, true);
  });
}
