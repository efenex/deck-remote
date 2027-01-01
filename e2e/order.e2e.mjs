// The thread against the order of the transcript: a message sent while the agent is busy, then half an hour
// away. Made-up texts; the distances in time are those with which the message once ended under the newest reply.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockApi, openApp, launchBrowser, withDefaults } from './harness.mjs';

const ID = '2026-01-05T09:19:11', HASH = 'aaaaaaaaaaaa', MINE = 'And water the tomatoes too, please.';
const SUBJECTS = ['the beans', 'the peas', 'the leeks', 'the onions', 'the carrots', 'the salad', 'the beets', 'the herbs', 'the apples', 'the pears'];

async function rig(t, size) {
  const base = await startMockApi(t), browser = await launchBrowser();
  t.after(() => browser.close());
  const ctx = withDefaults(await browser.newContext({ viewport: size, hasTouch: true, serviceWorkers: 'block', reducedMotion: 'reduce' }));
  await ctx.addInitScript(() => {
    localStorage.setItem('deck_remote_token', 'fake');
    window.EventSource = function () { this.readyState = 1; this.close = () => {}; window.emit = (ev) => this.onmessage({ data: JSON.stringify(ev) }); setTimeout(() => this.onopen && this.onopen()); };
  });
  const page = await ctx.newPage(), errors = [], t0 = Math.floor(Date.now() / 1000) - 3000;
  page.on('pageerror', (e) => errors.push(e.message));
  const rows = []; // the transcript
  const say = (min, role, content, more) => rows.push({ id: role + min, role, content, ts: Math.round(t0 + min * 60), ...more });
  await page.route('**/api/rc/history?*', (r) => {
    const q = new URL(r.request().url()).searchParams, end = rows.length - Number(q.get('offset')), start = Math.max(0, end - Number(q.get('limit')));
    return r.fulfill({ json: { messages: rows.slice(start, Math.max(0, end)), hasMore: start > 0, total: rows.length } });
  });
  await page.route('**/api/rc/attention?*', (r) => r.fulfill({ json: { pending: false, obs: 1 } }));
  await page.route('**/api/rc/sessions?*', (q) => q.fulfill({ json: { sessions: [{ id: 's1', title: 'garden-planner', group: 'hobby', tool: 'claude', lastReply: '', working: false, lastActivity: t0, capabilities: { ask: true } }] } }));
  const asks = [];
  await page.route(/\/api\/rc\/ask(\?|$)/, (r) => { asks.push(r.request().postDataJSON()); return r.fulfill({ status: 202, json: { requestId: asks.at(-1).requestId, state: 'sent' } }); });
  const state = (ev) => page.evaluate((e) => window.emit(e), { type: 'ask-state', sessionId: 's1', ...ev });
  // what stands in the thread, top to bottom: the first line of every row
  const thread = () => page.locator('#convo .msg .body').evaluateAll((ns) => ns.map((n) => n.innerText.split('\n')[0]));
  const opened = async () => { await page.click('.card[data-id="s1"]'); await page.locator('#convo .msg').first().waitFor(); await page.waitForTimeout(250); };
  return { page, rows, say, t0, asks, state, thread, opened, base, errors };
}

for (const size of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) test(`${size.width}: sent while busy, then away: the message stands where it landed, and the new replies are pointed at`, { timeout: 90e3 }, async (t) => {
  const r = await rig(t, size), { page, rows, say, thread } = r;
  say(1, 'user', 'How is the garden?'); say(2, 'reply', 'Dry. I start with the lawn.');
  await openApp(page, r.base + '/');
  await r.opened();
  assert.equal(await page.locator('#lookLine').count(), 0, 'the first time there is nothing to compare with');
  await page.fill('#composerInput', MINE);
  await Promise.all([page.waitForResponse(/\/api\/rc\/ask(\?|$)/), page.click('.send-btn')]);
  await page.waitForFunction(() => document.querySelectorAll('#convo .msg.me').length === 2);
  const req = r.asks[0].requestId, at = Math.floor(Date.now() / 1000);
  // it is picked up in the middle of a turn: the receipt and the row have another time in their id
  await r.state({ state: 'queued', requestId: req, sendId: 'S1', statusTs: at, position: 1 });
  await r.state({ state: 'delivered', requestId: req, sendId: 'S1', statusTs: at + 3, landedRowId: `queue:${ID}.300Z:${HASH}`, targetStatus: 'running', attempts: 1, reason: 'Seen in the target transcript' });
  const row = { id: `queue:${ID}.100Z:${HASH}`, role: 'user', content: MINE, ts: at + 1, queued: true };
  rows.push(row);
  rows.push({ id: 'busy', role: 'reply', content: 'The tomatoes are in.', ts: at + 90 });
  await page.click('#sheetBack');
  // away: 30 rows, so the page that opens starts just after his message
  for (let i = 0; i < 29; i++) rows.push({ id: 'l' + i, role: i % 3 === 2 ? 'peer' : 'reply', content: `Report ${i + 1}: ${SUBJECTS[i % 10]} are done.`, ts: at + 120 + i * 60 });
  await r.opened();
  const seen = await thread();
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/order-${size.width}.png` });
  assert.ok(!seen.includes(MINE), 'his message of before the page does not stand in it, least of all at the end: ' + seen.slice(-2).join(' | '));
  // the button brings him to the line above the first new one
  const pill = page.locator('#lookPill');
  assert.equal(await pill.textContent(), '↑ New replies');
  assert.equal(await page.locator('#lookLine').isVisible(), true);
  if (size.width >= 900) assert.ok((await pill.boundingBox()).height >= 44, 'room for a finger on a tablet');
  await pill.click();
  await page.waitForFunction(() => document.querySelector('#lookPill').hidden);
  const line = await page.locator('#lookLine').boundingBox(), convo = await page.locator('#convo').boundingBox();
  assert.ok(line.y >= convo.y - 1 && line.y < convo.y + 120, 'the line is at the top: ' + JSON.stringify([line, convo]));
  const next = await page.evaluate(() => document.querySelector('#lookLine').nextElementSibling.innerText);
  assert.match(next, /The tomatoes are in/);
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/order-${size.width}-line.png` });
  // all of it, once, in the order of the transcript
  const all = (await page.locator('#convo').innerText());
  let pos = -1;
  for (const m of rows) { const p = all.indexOf(m.content); assert.ok(p > pos, 'out of order or missing: ' + m.content); assert.equal(all.indexOf(m.content + '\n', p + 1) >= 0 && m.content === MINE, false); pos = p; }
  assert.equal((await thread()).filter((x) => x === MINE).length, 1);
  // he has seen it: back again there is no line
  await page.evaluate(() => { const c = document.querySelector('#convo'); c.scrollTop = c.scrollHeight; });
  await page.waitForTimeout(200);
  await page.click('#sheetBack'); await r.opened();
  assert.equal(await page.locator('#lookLine').count(), 0);
  assert.deepEqual(r.errors, []);
});

test('the app was asleep on the open thread: nothing is missing when it wakes, and the line says from where', { timeout: 90e3 }, async (t) => {
  const r = await rig(t, { width: 390, height: 844 }), { page, rows, say } = r;
  say(1, 'user', 'How is the garden?'); say(2, 'reply', 'Dry.');
  await openApp(page, r.base + '/');
  await r.opened();
  const show = (v) => page.evaluate((s) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s }); document.dispatchEvent(new Event('visibilitychange')); }, v);
  say(3, 'reply', 'One more, while he looks.');
  await page.locator('#convo', { hasText: 'while he looks' }).waitFor();
  assert.equal(await page.locator('#lookLine').count(), 0, 'he was there when it came');
  await page.waitForTimeout(200);
  await show('hidden');
  for (let i = 0; i < 18; i++) say(4 + i, 'reply', `Report ${i + 1}: ${SUBJECTS[i % 10]}.`); // more than one poll brings
  await show('visible');
  await page.locator('#convo', { hasText: 'Report 18' }).waitFor();
  const text = await page.locator('#convo').innerText();
  for (const m of rows) assert.ok(text.includes(m.content), 'missing: ' + m.content);
  await page.locator('#lookLine').waitFor();
  assert.match(await page.evaluate(() => document.querySelector('#lookLine').nextElementSibling.innerText), /^‹?\s*Report 1:/);
  const line = await page.locator('#lookLine').boundingBox(), convo = await page.locator('#convo').boundingBox();
  assert.ok(line.y > convo.y && line.y < convo.y + convo.height, 'they fit on one screen: the line is in sight');
  assert.equal(await page.locator('#lookPill').isVisible(), false, 'and needs no button');
  assert.deepEqual(r.errors, []);
});
