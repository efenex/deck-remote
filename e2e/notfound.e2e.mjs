// A tapped notification lands on its buttons, or says what is true. 27 December 2026: Tailscale was off
// on the phone, the push came through Apple, and the app said "Session not found". Fixture only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockApi, launchBrowser, withDefaults } from './harness.mjs';

const ID = 'new-1', TAP = '/?notif=nn&session=' + ID + '&kind=approval';
const shot = (page, name) => process.env.E2E_SHOTS && page.screenshot({ path: process.env.E2E_SHOTS + '/' + name + '.png' });

// net: 'up' | 'off' (requests fail at once) | 'silent' (they hang)
async function rig(t, o = {}) {
  const base = await startMockApi(t);
  const browser = await launchBrowser(); t.after(() => browser.close());
  const ctx = withDefaults(await browser.newContext({ viewport: { width: 393, height: 760 }, hasTouch: true, isMobile: true, serviceWorkers: 'block', userAgent: o.agent }));
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message)); t.after(() => assert.deepEqual(errors, []));
  const s = { page, base, net: 'up', list: 'ok', rows: [], gone: false, resolved: null, profile: 'default', asked: [] };
  const row = { id: ID, title: 'g-buildall39', group: 'rootlease', tool: 'claude', working: false, capabilities: { ask: true } };
  const old = { id: 's1', title: 'an old one', group: 'x', tool: 'claude', lastActivity: Date.now() / 1000 - 60, capabilities: { ask: true } };
  await page.addInitScript(([at, old]) => {
    if (localStorage.getItem('seeded')) return;
    localStorage.setItem('seeded', '1');
    localStorage.setItem('deck_remote_token', 'fixture-not-a-real-token');
    localStorage.setItem('deck_remote_profile', 'default');
    localStorage.setItem('dr-host', 'griffin');
    localStorage.setItem('dr-deck-cache', JSON.stringify({ at, profile: 'default', sessions: [old] }));
  }, [Date.now() - 5 * 3600000, old]);
  await page.route('**/api/rc/**', async (r) => {
    const u = new URL(r.request().url()), p = u.pathname.replace('/api/rc/', ''), id = u.searchParams.get('id');
    s.asked.push(p + u.search);
    if (s.net === 'silent') return; // no answer, ever
    if (s.net === 'proxy') return r.fulfill({ status: 502, body: '' }).catch(() => {}); // tailscale serve, deck-remote down
    if (s.net === 'off') return r.abort('internetdisconnected');
    const json = (j, status = 200) => r.fulfill({ status, json: j }).catch(() => {});
    if (p === 'sessions') {
      if (s.list === 'fails') return json({ error: 'session list unavailable' }, 502);
      if (s.list === 'silent') return;
      return json({ sessions: s.list === 'old' ? [old] : [old, ...(s.gone ? [] : [row])], view: { hidden: 0 } });
    }
    if (p === 'status') {
      if (s.old) return s.gone ? json({ error: 'session "' + id + '" not found' }, 404) : json({ id, title: row.title, status: 'waiting', tool: 'claude' });
      if (s.list === 'fails') return json({ error: 'session list: database is locked' }, 502);
      if (s.gone) return json({ error: 'session "' + id + '" not found', gone: true }, 404);
      return json({ id, title: row.title, profile: s.profile, session: row });
    }
    if (p === 'attention') return json(id === ID && !s.resolved ? { pending: true, kind: 'approval', id: 'att-9', obs: 9, promptId: 'p9', text: 'enter a folder\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No', actions: ['approve-once', 'decline'] } : { pending: false, obs: 10 });
    if (p === 'notifications') return json({ notifications: [Object.assign({ id: 'nn', title: 'g-buildall39', kind: 'approval', at: Date.now() - 60000, sessionId: ID, promptId: 'p9', body: 'Permission prompt: enter a folder — tap to review' }, s.resolved)] });
    if (p === 'profiles') return json({ profiles: [{ name: 'default', isDefault: true }, { name: 'work' }], current: 'default', proxyProfile: 'default' });
    if (p.startsWith('tower')) return p === 'tower/whoami' ? json({ host: 'griffin' }) : json({ enabled: false });
    return r.fallback();
  });
  s.dock = page.locator('#approveMount .approve-card');
  s.body = () => page.locator('body').innerText();
  s.lies = async () => assert.doesNotMatch(await s.body(), /Session not found|session is gone|no longer listed/i);
  s.onButtons = async () => { await s.dock.waitFor(); assert.match(await page.locator('#sheet').innerText(), /g-buildall39/); };
  return s;
}

for (const net of ['off', 'silent']) {
  test(`no connection (${net}): the tap says so, and lands on the buttons when it is back`, { timeout: 90e3 }, async (t) => {
    const s = await rig(t, { agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X)' }), { page } = s;
    s.net = net;
    await page.goto(s.base + TAP);
    await page.getByText('No connection to griffin. Is Tailscale on?').first().waitFor({ timeout: 20000 });
    const card = page.locator('.seek');
    assert.match(await card.innerText(), /Last contact: .*\d\d:\d\d[^]*If Tailscale is on, then griffin does not answer[^]*Try again[^]*Open Tailscale/);
    assert.equal(await card.locator('a').getAttribute('href'), 'tailscale://navigate/main/devices');
    await s.lies();
    // and at the top of the app, with its own button
    const strip = page.locator('#connStrip');
    await strip.getByText('No connection to griffin. Is Tailscale on?').waitFor({ timeout: 20000 });
    await shot(page, 'no-connection-' + net);
    await strip.locator('.conn-again').click({ force: true });
    await page.waitForTimeout(1500);
    assert.equal(await strip.isVisible(), true, 'the line stays until something came');
    await s.lies();
    s.net = 'up';
    await s.onButtons();
    await strip.waitFor({ state: 'hidden' });
    assert.equal(await card.count(), 0);
  });
}

test('Try again, by hand', { timeout: 60e3 }, async (t) => {
  const s = await rig(t), { page } = s;
  await page.clock.install(); // nothing goes by itself
  s.net = 'off';
  await page.goto(s.base + TAP);
  await page.locator('.seek .conn-again').waitFor();
  assert.equal(await page.locator('.seek a').isVisible(), false, 'no Tailscale link where it is not known to work');
  s.net = 'up';
  await page.locator('.seek .conn-again').tap();
  await s.onButtons();
});

for (const [name, set] of [['the list never comes', { list: 'silent' }], ['the list is older than the session', { list: 'old' }], ['another profile is chosen on the phone', { other: true }]]) {
  test('a tapped question lands on its buttons: ' + name, { timeout: 60e3 }, async (t) => {
    const s = await rig(t), { page } = s;
    if (set.list) s.list = set.list;
    if (set.other) await page.addInitScript(() => { if (!sessionStorage.getItem('p')) { sessionStorage.setItem('p', '1'); localStorage.setItem('deck_remote_profile', 'work'); } });
    if (set.other) await page.route('**/api/rc/sessions?*profile=work*', (r) => r.fulfill({ json: { sessions: [], view: { hidden: 0 } } }));
    await page.goto(s.base + TAP);
    await s.dock.waitFor({ timeout: 8000 });
    await s.onButtons();
    if (set.other) assert.equal(await page.evaluate(() => localStorage.getItem('deck_remote_profile')), 'default');
  });
}

test('griffin answers but cannot list: not gone, and it opens later', { timeout: 60e3 }, async (t) => {
  const s = await rig(t), { page } = s;
  s.list = 'fails';
  await page.goto(s.base + TAP);
  await page.locator('.seek').getByText('griffin does not answer yet').waitFor();
  await s.lies();
  assert.doesNotMatch(await s.body(), /Tailscale/);
  s.list = 'ok';
  await s.onButtons();
});

test('the page is newer than the server: it still lands, and does not say gone', { timeout: 60e3 }, async (t) => {
  const s = await rig(t), { page } = s;
  s.old = true;
  await page.goto(s.base + TAP);
  await s.onButtons();
  s.gone = true;
  await page.evaluate(() => localStorage.removeItem('dr-deck-cache')); // this phone does not know the session
  await page.goto(s.base + TAP);
  await page.locator('.seek').getByText('griffin does not answer yet').waitFor();
  assert.doesNotMatch(await page.locator('.seek').innerText(), /gone/);
});

test('griffin is reached, deck-remote does not run: no word of Tailscale', { timeout: 90e3 }, async (t) => {
  const s = await rig(t), { page } = s;
  s.net = 'proxy';
  await page.goto(s.base + TAP);
  await page.locator('.seek').getByText('griffin can be reached, but deck-remote does not run on it.').waitFor();
  await page.locator('#connStrip').getByText('griffin can be reached, but deck-remote does not run on it.').waitFor({ timeout: 25000 });
  assert.doesNotMatch(await s.body(), /Tailscale/);
  s.net = 'up';
  await s.onButtons();
});

test('gone, and answered already: each is said', { timeout: 60e3 }, async (t) => {
  const s = await rig(t), { page } = s;
  s.gone = true; s.resolved = { resolvedObs: 10, resolvedBy: 'gone' };
  await page.goto(s.base + TAP);
  await page.locator('.seek').getByText('This session is gone').waitFor();
  assert.equal(await page.locator('.seek .conn-again').isVisible(), false);
  await page.locator('.toast').getByText('This question is no longer open').waitFor();
  await page.locator('.seek-x').tap();
  assert.equal(await page.locator('.seek').count(), 0);
  s.gone = false; s.resolved = { resolvedObs: 10 };
  await page.goto(s.base + TAP);
  await page.locator('.toast').getByText('it was answered somewhere else, or it went away by itself').waitFor();
  assert.match(await page.locator('#sheet').innerText(), /g-buildall39/);
  s.resolved = { resolvedObs: 10, resolvedBy: 'phone' };
  await page.goto(s.base + TAP);
  await page.locator('.toast').getByText('Already answered from the phone').waitFor();
});

test('he goes on to something else: the late answer does not pull him away', { timeout: 60e3 }, async (t) => {
  const s = await rig(t), { page } = s;
  s.net = 'off';
  await page.goto(s.base + TAP);
  await page.locator('.seek .conn-again').waitFor();
  await page.locator('.tab[data-tab="deck"]').tap();
  await page.locator('.card[data-id="s1"]').tap();
  await page.locator('#sheet').waitFor();
  assert.equal(await page.locator('.seek').count(), 0);
  s.net = 'up';
  await page.waitForTimeout(6500);
  assert.match(await page.locator('#sheet').innerText(), /an old one/);
});
