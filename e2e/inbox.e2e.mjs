// The real PWA and server, with playtest's isolated agent-deck and tmux.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startStack } from '../playtest/stack.mjs';
import { launchBrowser, withDefaults, E2E_TIMEOUT_MS } from './harness.mjs';

// A local, keyless subscription enables real sweep cards. Dismiss unused fake menus
// before subscribing, so those unrelated sessions cannot contribute to the badge.
async function sweepCards(st, keep) {
  for (const id of ['pt-other', 'pt-dismiss', 'pt-single', 'pt-resumed', 'pt-review', 'pt-unsupported']) {
    if (keep.includes(id)) continue;
    const args = ['session', 'send-keys', id, '--named-key', 'Escape'];
    const r = await fetch(st.fake + '/cli', { method: 'POST', body: JSON.stringify({ args }) });
    assert.equal((await r.json()).code, 0);
  }
  const headers = { Authorization: 'Bearer ' + st.token, 'Content-Type': 'application/json' };
  const api = st.origin + '/api/rc/';
  const sub = await fetch(api + 'push/subscribe', { method: 'POST', headers, body: JSON.stringify({ endpoint: 'https://127.0.0.1:1' }) });
  assert.ok(sub.ok);
  const deadline = Date.now() + E2E_TIMEOUT_MS;
  for (;;) {
    const { notifications } = await (await fetch(api + 'notifications', { headers })).json();
    if (keep.every(id => notifications.some(n => n.sessionId === id && n.promptId && !n.resolvedObs))) return;
    assert.ok(Date.now() < deadline, 'sweep recorded prompt IDs');
    await delay(250);
  }
}

test('Inbox refresh reconciles terminal answers, pending prompts and phone approvals', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dr-inbox-'));
  const st = await startStack({ dir });
  t.after(async () => { await st.stop(); rmSync(dir, { recursive: true, force: true }); });
  const api = async (path, data) => {
    const res = await fetch(st.origin + '/api/rc/' + path, {
      headers: { Authorization: 'Bearer ' + st.token, 'Content-Type': 'application/json' },
      method: data ? 'POST' : 'GET', body: JSON.stringify(data),
    });
    assert.equal(res.status, 200, path);
    return res.json();
  };
  const prompts = [
    ['pt-draft', 'approval'], ['pt-single', 'question'], ['pt-review', 'question'],
    ['pt-resumed', 'question'], ['pt-unsupported', 'approval'],
  ];
  for (const [sessionId, kind] of prompts) {
    if (kind === 'approval') {
      assert.ok((await fetch(st.fake + '/approval?id=' + sessionId, { method: 'POST' })).ok);
    }
  }
  await sweepCards(st, prompts.map(([id]) => id));
  // Wait for the first watcher sweep and list rebuild, not a fixed sleep.
  const deadline = Date.now() + E2E_TIMEOUT_MS;
  for (;;) {
    const { sessions } = await api('sessions');
    if (prompts.every(([id, kind]) => sessions.some(s => s.id === id && s.attentionKind === kind))) break;
    assert.ok(Date.now() < deadline, 'watcher saw every prompt');
    await delay(400);
  }
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  withDefaults(page.context());
  // Simulate missing the sweep event while away. Refresh has to work on its own.
  await page.addInitScript(() => {
    window.EventSource = class { readyState = 1; close() {} };
  });
  await page.goto(st.phoneURL);
  await page.locator('#deck .card.st-needs').first().waitFor();
  const inbox = page.locator('.tab[data-tab=inbox]');
  const refresh = async () => {
    await page.locator('#inboxRefresh').tap();
    await page.locator('#inboxRefresh[aria-busy=false]').waitFor();
  };
  await inbox.tap();
  await refresh();
  const badge = page.locator('#inboxBadge');
  const card = id => page.locator('.notif[data-session="' + id + '"]');
  assert.equal(await badge.textContent(), '5');
  assert.equal(await page.locator('.notif.unread .unread-dot').count(), 5);
  assert.match(await card('pt-draft').innerText(), /tap to review/);

  const pendingList = await api('sessions');
  // Lose the events and vary the list independently of the actual pane. Don't
  // issue an out-of-band probe that might do the phone's work for it.
  for (const [i, [id]] of prompts.slice(0, -1).entries()) {
    const list = structuredClone(pendingList);
    if (i === 1) Object.assign(list.sessions.find(s => s.id === id), {
      needsAttention: false, attentionState: 'none', attentionKind: '',
    });
    await page.route('**/api/rc/sessions*', route => route.fulfill(i === 2
      ? { status: 502, json: { error: 'list failed' } } : { json: list }));
    const keys = id === 'pt-review' ? ['1', '1', '1'] : ['1'];
    const args = ['session', 'send-keys', id, ...keys.flatMap(k => ['--text', k]), '--enter'];
    const res = await fetch(st.fake + '/cli', { method: 'POST', body: JSON.stringify({ args }) });
    assert.equal((await res.json()).code, 0);
    await refresh();
    await page.unroute('**/api/rc/sessions*');
    await t.test(id + ' answered in-session: ' + ['pending list', 'idle list', 'list 502', 'resumed'][i], async () => {
      assert.match(await card(id).getAttribute('class'), /handled/);
      assert.ok((await api('notifications')).notifications.find(n => n.sessionId === id).resolvedObs, id);
    });
  }
  await refresh();
  const summary = () => page.locator('.notif').evaluateAll(cards => ({
    handled: cards.filter(c => c.classList.contains('handled')).length,
    unread: cards.filter(c => c.classList.contains('unread')).length,
    dots: cards.filter(c => c.querySelector('.unread-dot')).length,
    prompts: cards.filter(c => /tap to (review|answer)/.test(c.innerText)).length,
    count: document.querySelector('#inboxBadge').textContent,
  }));
  assert.deepEqual(await summary(), { handled: 4, unread: 1, dots: 1, prompts: 1, count: '1' });
  const live = card('pt-unsupported');
  assert.match(await live.innerText(), /tap to review/);
  assert.equal(await live.locator('.unread-dot').count(), 1);
  await live.locator('.notif-open').tap();
  await page.locator('.attention-action.approve').click({ delay: 950 });
  await page.locator('.approve-card').waitFor({ state: 'detached' });
  assert.ok((await api('notifications')).notifications.find(n => n.sessionId === 'pt-unsupported').resolvedObs,
    'phone approval persisted without SSE');
  await page.locator('#sheetBack').tap();
  await inbox.tap();
  await refresh();
  assert.deepEqual(await summary(), { handled: 5, unread: 0, dots: 0, prompts: 0, count: '0' });
  assert.ok(await badge.isHidden());
});

test('Inbox keeps a pending approval through an older list and a failed live check', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dr-inbox-'));
  const st = await startStack({ dir });
  t.after(async () => { await st.stop(); rmSync(dir, { recursive: true, force: true }); });
  const call = (path, data) => fetch(st.origin + '/api/rc/' + path, {
    headers: { Authorization: 'Bearer ' + st.token, 'Content-Type': 'application/json' },
    method: data ? 'POST' : 'GET', body: JSON.stringify(data),
  });
  const id = 'pt-draft';
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  withDefaults(page.context());
  await page.route('**/api/rc/version*', route => route.fulfill({ json: {} })); // no drift banner over the buttons
  await page.goto(st.phoneURL);
  await page.locator('#deck .card').first().waitFor();
  const older = await (await call('sessions')).text();
  assert.ok(!JSON.parse(older).sessions.find(s => s.id === id).needsAttention, 'no prompt yet');

  // The prompt reaches the page through the watcher's own attention event.
  assert.ok((await fetch(st.fake + '/approval?id=' + id, { method: 'POST' })).ok);
  await page.locator('#deck .card.st-needs[data-id="' + id + '"]').waitFor();
  await sweepCards(st, [id]);
  await page.locator('#inboxBadge', { hasText: /^1$/ }).waitFor();
  const card = page.locator('.notif[data-session="' + id + '"]');
  const view = async () => ({
    badge: await page.locator('#inboxBadge').isVisible() && await page.locator('#inboxBadge').textContent(),
    dots: await card.locator('.unread-dot').count(), prompt: /tap to review/.test(await card.innerText()),
    handled: await card.evaluate(c => c.classList.contains('handled')),
  });
  const pending = { badge: '1', dots: 1, prompt: true, handled: false };
  const refresh = async button => {
    await page.locator(button).tap();
    await page.locator(button + '[aria-busy=false]').waitFor();
  };

  await page.route('**/api/rc/sessions*', route => route.fulfill({ contentType: 'application/json', body: older,
    headers: { 'X-Sessions-Cache': 'stale', 'X-Sessions-Age-Ms': '20000' } }));
  await refresh('#goRefresh');
  await page.locator('.tab[data-tab=inbox]').tap();
  assert.deepEqual(await view(), pending, 'after an older list');
  await page.route('**/api/rc/attention?*', route => route.fulfill({ status: 502, json: { error: 'unavailable' } }));
  await refresh('#inboxRefresh');
  assert.deepEqual(await view(), pending, 'after a failed live check');
  assert.equal((await (await call('attention?id=' + id)).json()).pending, true, 'the session is still at the prompt');

  await page.unrouteAll();
  assert.ok((await fetch(st.fake + '/approval?id=' + id + '&unreadable=1', { method: 'POST' })).ok);
  assert.equal((await (await call('attention?id=' + id)).json()).unavailable, true);
  await refresh('#inboxRefresh');
  assert.deepEqual(await view(), pending, 'an unreadable pane is not an answer');
  assert.equal(await page.locator('#deck .card.st-needs[data-id="pt-draft"]').count(), 1);
  assert.ok((await fetch(st.fake + '/approval?id=' + id, { method: 'POST' })).ok);
  await page.route('**/api/rc/version*', route => route.fulfill({ json: {} }));
  const answer = await fetch(st.fake + '/cli', { method: 'POST', body: JSON.stringify({ args: ['session', 'send-keys', id, '--text', '1', '--enter'] }) });
  assert.equal((await answer.json()).code, 0);
  await refresh('#inboxRefresh');
  assert.deepEqual(await view(), { badge: false, dots: 0, prompt: false, handled: true }, 'answered in the session');
});

test('Inbox keeps B after delayed idle A and probes with phone clock +30s', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'order-'));
  const st = await startStack({ dir });
  t.after(async () => { await st.stop(); rmSync(dir, { recursive: true, force: true }); });
  const call = (path, data) => fetch(st.origin + '/api/rc/' + path, {
    headers: { Authorization: 'Bearer ' + st.token, 'Content-Type': 'application/json' },
    method: data ? 'POST' : 'GET', body: JSON.stringify(data),
  });
  const id = 'pt-draft';
  const prompt = async () => assert.ok((await fetch(st.fake + '/approval?id=' + id, { method: 'POST' })).ok);
  const browser = await launchBrowser();
  t.after(() => browser.close());
  async function phone() {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    withDefaults(page.context());
    await page.route('**/api/rc/version*', route => route.fulfill({ json: {} }));
    return page;
  }
  async function refresh(page) {
    await page.locator('.tab[data-tab=inbox]').tap();
    await page.locator('#inboxRefresh').tap();
    await page.locator('#inboxRefresh[aria-busy=false]').waitFor();
  }
  const view = page => page.evaluate(() => {
    const card = document.querySelector('.notif[data-session="pt-draft"]');
    return {
      badge: document.querySelector('#inboxBadge').textContent, dots: card.querySelectorAll('.unread-dot').length,
      prompt: /tap to review/.test(card.innerText), handled: card.classList.contains('handled'),
      deck: !!document.querySelector('#deck .card.st-needs[data-id="pt-draft"] .attention-chip'),
    };
  });
  const p = await phone();
  await p.addInitScript(() => {
    window.buf = [];
    window.EventSource = class extends window.EventSource {
      set onmessage(cb) {
        this.addEventListener('message', e => {
          if (window.hold) window.buf.push({ ev: JSON.parse(e.data), deliver: () => cb(e) });
          else cb(e);
        });
      }
    };
  });
  await p.goto(st.phoneURL);
  await p.locator('#deck .card').first().waitFor();
  await prompt();
  await p.locator('#deck .card.st-needs[data-id="pt-draft"]').waitFor();
  await p.evaluate(() => { window.hold = true; });
  const args = ['session', 'send-keys', id, '--text', '1', '--enter'];
  const answer = await fetch(st.fake + '/cli', { method: 'POST', body: JSON.stringify({ args }) });
  assert.equal((await answer.json()).code, 0);
  const waitSweep = pending => p.waitForFunction(value => window.buf.some(({ ev }) =>
    ev.type === 'attention' && ev.sessionId === 'pt-draft' && ev.pending === value), pending);
  await waitSweep(false);
  const older = await call('sessions?all=1');
  const body = await older.text(), captured = Date.now() - Number(older.headers.get('x-sessions-age-ms'));
  assert.ok(!JSON.parse(body).sessions.find(s => s.id === id).needsAttention);
  await prompt();
  await waitSweep(true);
  await sweepCards(st, [id]);
  const note = (await (await call('notifications')).json()).notifications[0];
  const live = { badge: '1', dots: 1, prompt: true, handled: false, deck: true };
  await refresh(p);
  assert.deepEqual(await view(p), live);
  // Release the real stream in order, stopping just after A's idle event.
  const ts = await p.evaluate(() => {
    while (window.buf.length) {
      const { ev, deliver } = window.buf.shift();
      deliver();
      if (ev.type === 'attention' && ev.sessionId === 'pt-draft' && !ev.pending) return ev.ts;
    }
  });
  assert.ok(ts * 1000 < note.at);
  await t.test('delayed idle A', async () => assert.deepEqual(await view(p), live));
  await p.evaluate(() => { window.hold = false; window.buf.splice(0).forEach(({ deliver }) => deliver()); });
  const fast = await phone();
  await fast.addInitScript(() => {
    const clock = Date.now;
    Date.now = () => clock() + 30000;
    window.EventSource = class { readyState = 1; close() {} };
  });
  let probes = 0;
  fast.on('request', req => { if (req.url().includes('/api/rc/attention?')) probes++; });
  await fast.route('**/api/rc/sessions*', route => route.fulfill({ body, contentType: 'application/json', headers: {
    'X-Sessions-Cache': 'stale', 'X-Sessions-Age-Ms': String(Date.now() - captured), 'Server-Timing': older.headers.get('server-timing'),
  } }));
  await fast.goto(st.phoneURL);
  await fast.locator('#deck .card').first().waitFor();
  await refresh(fast);
  assert.equal((await (await call('attention?id=' + id)).json()).pending, true);
  await t.test('phone clock +30s', async () => {
    assert.deepEqual(await view(fast), live);
    assert.ok(probes > 0);
  });
  // This time, keep SSE and check the response itself before another refresh.
  await p.locator('.notif-open').tap();
  const response = p.waitForResponse(r => new URL(r.url()).pathname.endsWith('/attention/respond'));
  await p.locator('.attention-action.approve').click({ delay: 950 });
  const result = await (await response).json();
  assert.equal(result.pending, false);
  assert.ok(result.obs > 0);
  await p.locator('#sheetBack').tap();
  await p.locator('.tab[data-tab=inbox]').tap();
  await p.locator('.notif.handled').waitFor();
});
