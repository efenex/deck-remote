// An ask in the Inbox: the whole question can be read there, next to its answers. Real page, UI fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockApi, openApp, launchBrowser, withDefaults } from './harness.mjs';

const shot = (page, name) => (process.env.E2E_SHOTS ? page.screenshot({ path: process.env.E2E_SHOTS + '/' + name + '.png' }) : null);
const DETAIL = 'Which folder goes first?\n\n(1) **The old one** is 4 GB and nobody has opened it for a year.\n(2) The new one is small. Read notes/plan.md for the list.\n\n<b>Nothing</b> is deleted before you answer.';

test('the Inbox card of an ask has the whole question, folded, as it is open now', { timeout: 60000 }, async (t) => {
  const base = await startMockApi(t);
  const browser = await launchBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  withDefaults(page.context());
  const problems = []; page.on('pageerror', (e) => problems.push(e.message));
  await page.addInitScript(() => { window.EventSource = class { constructor() { window.events = this; setTimeout(() => this.onopen?.({}), 0); } close() {} }; });
  const at = Date.now();
  const ask = { id: 'first', text: 'Which folder goes first?', detail: DETAIL, choices_rev: 'r1', choices: [{ reply: 'old', label: 'The old one', heavy: false }, { reply: 'new', label: 'The new one', heavy: false }] };
  let overview = { generated_at: new Date(at).toISOString(), counts: { waiting: 2 }, waiting: [ask, { id: 'second', text: 'No buttons here', detail: 'But there is more to read.' }, { id: 'third', text: 'Nothing more', choices_rev: 'r1', choices: [{ reply: 'ok', heavy: false }] }] };
  await page.route('**/api/rc/notifications*', (r) => r.fulfill({ json: { notifications: ['first', 'second', 'third', 'closed'].map((id, i) => ({ id: 'n' + i, kind: 'ask', title: 'ask: ' + id, body: 'An ask waits', at: at - i * 1000 })) } }));
  await page.route(/\/api\/rc\/tower(\?|$)/, (r) => r.fulfill({ json: { enabled: true, actions: true, choice_sends: {}, overview } }));
  await page.route('**/api/rc/tower/model*', (r) => r.fulfill({ status: 502, json: { error: 'none' } }));
  await page.route('**/api/rc/tower/whoami*', (r) => r.fulfill({ json: { actions_enabled: true, act: true, caps: [] } }));
  const sent = [];
  await page.route('**/api/rc/tower/reply*', (r) => { sent.push(r.request().postDataJSON().text); return r.fulfill({ status: 202, json: { requestId: 'x' } }); });
  await openApp(page, base + '/?token=fake');
  await page.click('.tab[data-tab="inbox"]');
  const card = (i) => page.locator(`#inboxList .notif[data-id="n${i}"]`);
  const fold = card(0).locator('.notif-detail');
  await fold.waitFor();
  assert.equal(await fold.evaluate((e) => e.open), false, 'folded: the list stays short');
  assert.ok((await fold.locator('summary').boundingBox()).height >= 44, 'as high as a finger');
  await fold.locator('summary').tap();
  assert.match(await fold.innerText(), /nobody has opened it for a year[\s\S]*<b>Nothing<\/b> is deleted/, 'text, never HTML');
  assert.equal(await fold.locator('b').first().innerText(), 'The old one');
  assert.equal(await card(0).evaluate((e) => e.classList.contains('open')), false, 'the card itself did not take the tap');
  const [f, b] = [await fold.boundingBox(), await card(0).locator('.tchoice').first().boundingBox()];
  assert.ok(f.y + f.height <= b.y, 'the answers stand under it');
  await shot(page, 'inbox-ask-detail');
  assert.equal(await card(1).locator('.notif-detail').count(), 1, 'also without buttons');
  assert.equal(await card(2).locator('.notif-detail').count(), 0, 'nothing to unfold');
  assert.equal(await card(3).locator('.notif-detail').count(), 0, 'an ask that is closed');

  // Tower changes the question: the card shows the new one, and what was open stays open.
  overview = { ...overview, waiting: [{ ...ask, detail: DETAIL + '\nNew: the old one is in use again.', choices_rev: 'r2' }, ...overview.waiting.slice(1)] };
  await page.evaluate(() => events.onmessage({ data: JSON.stringify({ type: 'tower-overview' }) }));
  await fold.filter({ hasText: 'in use again' }).waitFor();
  assert.equal(await fold.evaluate((e) => e.open), true);
  await card(0).locator('.tchoice').first().tap();
  await page.waitForFunction(() => document.querySelector('.tchoices .tchoice-status').textContent.includes('old'));
  assert.deepEqual([sent, problems], [['old'], []]);
});
