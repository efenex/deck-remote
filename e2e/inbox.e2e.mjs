// The real PWA and server, with playtest's isolated agent-deck and tmux.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startStack } from '../playtest/stack.mjs';
import { launchBrowser, withDefaults, E2E_TIMEOUT_MS } from './harness.mjs';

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
    // No push subscriptions in the stack. Seed the same persisted notification via the local API.
    await api('push/notify', { sessionId, title: sessionId, kind, body: kind === 'approval'
      ? 'Permission requested — tap to review' : 'Question waiting — tap to answer' });
  }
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

  for (const [id] of prompts.slice(0, -1)) {
    const keys = id === 'pt-review' ? ['1', '1', '1'] : ['1'];
    const args = ['session', 'send-keys', id, ...keys.flatMap(k => ['--text', k]), '--enter'];
    const res = await fetch(st.fake + '/cli', { method: 'POST', body: JSON.stringify({ args }) });
    assert.equal((await res.json()).code, 0);
    const current = await api('attention?id=' + id);
    assert.ok(!current.unavailable && current.pending === false, id + ' answered in-session');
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
  const current = await api('attention?id=pt-unsupported');
  assert.ok(!current.unavailable && current.pending === false);
  await page.locator('#sheetBack').tap();
  await inbox.tap();
  await refresh();
  assert.deepEqual(await summary(), { handled: 5, unread: 0, dots: 0, prompts: 0, count: '0' });
  assert.ok(await badge.isHidden());
});
