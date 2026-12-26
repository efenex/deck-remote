// Fixture-only: replies go to a route stub, never to the live Tower journal.
// The reason and HOLD of an ask on a phone-size screen, and the second question on HOLD.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockApi, openApp, launchBrowser, withDefaults } from './harness.mjs';

test('Tower shows reason and HOLD; a held button asks once more, a free one does not', { timeout: 90000 }, async t => {
  const base = await startMockApi(t);
  const browser = await launchBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await page.addInitScript(() => localStorage.setItem('dr-tower-view', 'list')); // the list; one ask at a time has thumb.e2e.mjs
  withDefaults(page.context());
  const choices = { choices: [{ reply: 'yes', label: 'Yes', heavy: false }], choices_rev: 'r1' };
  const ask = (id, more) => ({ kind: 'ask', id, key: 'ask:' + id, status: 'waiting', fold_ok: true, summary: 'Summary of ' + id,
    blocks: [{ k: 'p', t: 'Question ' + id }], ...more });
  // "plain" is what an older feed gives: none of the four fields
  const items = [ask('due', { reason: 'Fri 03:15', waits: ['The roll-out'], ...choices }), ask('plain', choices),
    ask('fresh', { folded: { since: '-', why: 'new' } }),
    ask('held', { status: 'hold', reason: 'HOLD', hold: 'key not back (until 13:25)', ...choices })];
  const posts = [], asked = [];
  let answer = false;
  page.on('dialog', d => { asked.push(d.message()); return answer ? d.accept() : d.dismiss(); });
  await page.route('**/api/rc/tower**', async r => {
    const p = new URL(r.request().url()).pathname;
    if (p.endsWith('/reply')) {
      const body = r.request().postDataJSON(); posts.push(body);
      if (body.ask === 'held' && body.hold_ok !== 'key not back') {
        return r.fulfill({ status: 409, json: { code: 'ask_held', error: 'on HOLD', hold: 'key not back', hold_label: 'until 13:25' } });
      }
      return r.fulfill({ status: 202, json: { requestId: 'fixture' } });
    }
    if (p.endsWith('/whoami')) return r.fulfill({ json: { actions_enabled: true, act: true } });
    if (p.endsWith('/model')) return r.fulfill({ json: { model: { header: 'Fixture tower',
      sections: [{ id: 'waiting', title: 'WAITING ON YOU', count: items.length, items }] } } });
    const generated_at = new Date(Date.now() - 3600e3).toISOString(); // an old feed: buttons work and say its age
    return r.fulfill({ json: { enabled: true, choice_sends: {}, overview: { generated_at, counts: { waiting: items.length } } } });
  });
  await openApp(page, base + '/?token=fake');
  await page.locator('#tabTower').click();
  const card = id => page.locator('.tcard', { has: page.locator('.tid', { hasText: id }) });
  const button = id => page.locator(`.tchoices[data-ask="${id}"] .tchoice`);
  await button('held').waitFor();

  assert.equal(await card('due').locator('.thead .treason').innerText(), 'Fri 03:15 · ');
  assert.match(await card('due').locator('.twaits').innerText(), /Waits for your answer: The roll-out/);
  assert.equal(await card('plain').locator('.treason, .thold, .twaits').count(), 0);
  assert.match(await card('fresh').innerText(), /NEW ·\s+fresh/);
  assert.doesNotMatch(await card('fresh').innerText(), /folded/);
  assert.equal(await card('held').locator('.tholdline').innerText(), 'HOLD: key not back (until 13:25)');
  assert.match(await card('plain').locator('.tchoice-age').innerText(), /^The overview is 1\.0 h old$/);

  const settled = () => page.waitForTimeout(500);
  await button('held').click(); await settled(); // no
  assert.deepEqual(asked, ['HOLD (until 13:25): key not back\n\nSend "yes" for held anyway?']);
  assert.equal(posts.length, 1);
  assert.equal(await button('held').isDisabled(), false);

  await button('plain').click(); await settled(); // one tap
  assert.equal(asked.length, 1);
  assert.deepEqual(posts.at(-1), { ask: 'plain', text: 'yes', choice_rev: 'r1' });

  answer = true;
  await button('held').click(); await settled();
  assert.equal(asked.length, 2);
  assert.deepEqual(posts.at(-1), { ask: 'held', text: 'yes', choice_rev: 'r1', hold_ok: 'key not back' });
});
