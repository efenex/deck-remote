// Fixture-only: what another device brought, on a phone-size screen: read whole, confirmed with a (virtual)
// passkey for exactly what stands there, and thrown away without one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockApi, openApp, launchBrowser, withDefaults } from './harness.mjs';

test('An answer from another device waits on top of the Tower tab for Face ID', { timeout: 90000 }, async t => {
  const base = await startMockApi(t);
  const browser = await launchBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await page.addInitScript(() => {
    window.seen = [];
    const some = new Uint8Array([1, 2, 3]).buffer;
    window.PublicKeyCredential = window.PublicKeyCredential || function () {};
    Object.defineProperty(navigator, 'credentials', { value: { get: async (o) => {
      window.seen.push(Array.from(new Uint8Array(o.publicKey.challenge)));
      return { id: 'k', rawId: some, type: 'public-key', getClientExtensionResults: () => ({}),
        response: { clientDataJSON: some, authenticatorData: some, signature: some, userHandle: null } };
    } } });
  });
  withDefaults(page.context());
  const long = 'Yes. ' + 'All of these words go to tower, so all of them stand here. '.repeat(40) + 'The end.';
  let items = [
    { id: 'key:slate', kind: 'key', device: 'slate', code: 'ABCD EFGH JKLM', fp: 'f1' },
    { id: 'a1', kind: 'words', device: 'slate', text: long, at: 1767000000, fp: 'f2',
      card: { ask: 'lamp', title: 'May the lamp stay on?', text: 'It burns **all night**.', detail: '', hold: '' } }];
  const posts = [];
  let moved = false;
  await page.route('**/api/rc/tower**', async r => {
    const p = new URL(r.request().url()).pathname;
    if (p.endsWith('/tower/handin')) return r.fulfill({ json: { items } });
    if (p.endsWith('/handin/challenge')) {
      posts.push(['challenge', r.request().postDataJSON()]);
      return r.fulfill({ json: { options: { publicKey: { challenge: 'AQID', rpId: 'localhost', allowCredentials: [], userVerification: 'required' } } } });
    }
    if (p.endsWith('/handin/confirm')) {
      const b = r.request().postDataJSON(); posts.push(['confirm', b]);
      if (moved) return r.fulfill({ status: 409, json: { code: 'handin_changed', error: 'it changed' } });
      items = items.filter(x => x.id !== b.id);
      return r.fulfill({ status: 202, json: { ok: true } });
    }
    if (p.endsWith('/whoami')) return r.fulfill({ json: { actions_enabled: true, act: true } });
    if (p.endsWith('/model')) return r.fulfill({ json: { model: { header: 'Fixture tower', sections: [] } } });
    return r.fulfill({ json: { enabled: true, choice_sends: {}, overview: { generated_at: new Date().toISOString(), counts: { waiting: 0 } } } });
  });
  await openApp(page, base + '/?token=fake');
  await page.locator('#tabTower').click();
  const card = id => page.locator(`.handin[data-id="${id}"]`);
  await card('a1').waitFor();

  assert.match(await card('key:slate').innerText(), /ABCD EFGH JKLM/);
  assert.equal(await card('a1').locator('.handin-text').innerText(), long);
  assert.match(await card('a1').locator('.handin-q').innerText(), /May the lamp stay on\?\s+It burns all night/);
  const wide = await page.evaluate(() => { const b = document.querySelector('#towerHandin'); return [b.scrollWidth, b.clientWidth, document.querySelector('.handin-text').getBoundingClientRect().right]; });
  assert.ok(wide[0] <= wide[1] && wide[2] <= 390, String(wide));
  for (const b of await card('a1').locator('button').all()) assert.ok((await b.boundingBox()).height >= 44);
  if (process.env.HANDIN_SHOT) await page.screenshot({ path: process.env.HANDIN_SHOT });

  moved = true; // a 409: nothing went, and the card stands there again
  await card('a1').locator('.handin-yes').click();
  await page.locator('.handin-note').waitFor();
  assert.equal(await card('a1').count(), 1);
  moved = false;
  posts.length = 0;
  await card('a1').locator('.handin-yes').click();
  await card('a1').waitFor({ state: 'detached' });
  assert.deepEqual(posts.map(x => [x[0], x[1].id, x[1].fp, !!x[1].assertion]), [['challenge', 'a1', 'f2', false], ['confirm', 'a1', 'f2', true]]);
  assert.deepEqual(await page.evaluate(() => window.seen), [[1, 2, 3], [1, 2, 3]]);
  assert.ok(posts.every(x => !JSON.stringify(x).includes('All of these words')), 'the words go back');

  posts.length = 0;
  await card('key:slate').locator('.handin-no').click();
  await card('key:slate').waitFor({ state: 'detached' });
  assert.deepEqual(posts, [['confirm', { drop: true, id: 'key:slate', fp: 'f1' }]]);
  assert.equal(await page.evaluate(() => window.seen.length), 2);
  assert.equal(await page.locator('#towerHandin').isVisible(), false);
});
