// What a tap shows, on a phone-size screen, with a slow server and with none. Fixture only: the answers
// come from a route stub, never from a real tower.
// MEASURE=1 also prints the time from the tap to the first change on the screen, and to the result.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockApi, openApp, launchBrowser, withDefaults } from './harness.mjs';

const SLOW = 3000;

async function rig(t) {
  const base = await startMockApi(t);
  const browser = await launchBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 393, height: 760 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  withDefaults(page.context());
  await page.addInitScript(() => {
    localStorage.setItem('dr-tower-view', 'list');
    // the clock of a tap: from the finger's way down to the first change anywhere on the page
    window.addEventListener('DOMContentLoaded', () => {
      let t0 = 0;
      document.addEventListener('pointerdown', () => { t0 = performance.now(); window.felt = null; }, true);
      new MutationObserver((list) => {
        if (!t0 || window.felt) return;
        const m = list.find((x) => !(x.target.closest && x.target.closest('#connStrip,#connText,#sheetConnection,.title-led,#listFreshness,#towerAsOf')));
        if (m) window.felt = { ms: Math.round(performance.now() - t0), on: (m.target.className || m.target.id || m.target.nodeName).toString().slice(0, 60) };
      }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      window.sinceTap = () => Math.round(performance.now() - t0);
    });
  });
  const s = { page, slow: 0, dead: false, acts: [], replies: [], refuse: null, trim: new Set(), noModel: false, running: 0, most: 0, more: '',
    folded: new Set(['one', 'two', 'four']), closed: new Set(), sections: new Set() };
  const ask = (id, i) => ({ kind: 'ask', id, key: 'ask:' + id, status: 'waiting', fold_ok: true, confirm_ok: true, summary: 'Summary of ' + id, head: id, folded: s.folded.has(id) ? { since: '2026-12-26T21:00:00Z' } : null,
    blocks: s.trim.has(id) && (s.folded.has(id) || s.trim.has('always')) ? [] : [{ k: 'p', t: 'The question of ' + id + (id === 'three' ? s.more : '') }, { k: 'p', t: 'see reports/' + id + '.md' }, ...Array.from({ length: 6 }, (_, n) => ({ k: 'p', t: `line ${n} of ${id}` }))],
    ...(id === 'three' ? { choices: [{ reply: 'yes', label: 'Yes', heavy: false }], choices_rev: 'r1' } : {}) });
  const model = () => ({ header: 'Fixture', generated_at: new Date().toISOString(), sections: [
    { id: 'waiting', title: 'WAITING', count: 6, folded: null, items: ['one', 'two', 'three', 'four', 'five', 'six'].filter((x) => !s.closed.has(x)).map(ask) },
    { id: 'in_flight', title: 'IN FLIGHT', count: 1, folded: s.sections.has('section:in_flight') ? { since: '' } : null, items: [{ kind: 'task', id: 't1', key: 'task:t1', head: 'A task', status: '', body: [] }] }] });
  await page.route('**/api/rc/**', async (r) => {
    const u = new URL(r.request().url()), p = u.pathname, post = r.request().method() === 'POST';
    if (s.dead) return r.abort();
    if (!/\/tower|\/doc|\/push\/prefs/.test(p)) return r.fallback();
    const body = post ? r.request().postDataJSON() : null;
    if (s.slow) { s.running += post ? 1 : 0; s.most = Math.max(s.most, s.running); await new Promise((ok) => setTimeout(ok, s.slow)); s.running -= post ? 1 : 0; }
    const json = (j, status = 200) => r.fulfill({ status, json: j }).catch(() => {});
    if (p.endsWith('/act')) {
      s.acts.push([body.op, body.id]);
      if (s.refuse && s.refuse(body)) return json({ error: 'not a foldable open ask in the current overview' }, 404);
      const set = body.id.startsWith('section:') ? s.sections : s.folded;
      if (body.op === 'fold') set.add(body.id); else if (body.op === 'unfold') set.delete(body.id); else if (body.op === 'close') s.closed.add(body.id);
      return json({ ok: true, msg: 'ok' });
    }
    if (p.endsWith('/reply')) { s.replies.push(body); return json({ requestId: 'r' + s.replies.length }, 202); }
    if (p.endsWith('/whoami')) return json({ actions_enabled: true, act: true, host: 'griffin' });
    if (p.endsWith('/model')) return s.noModel ? r.abort() : json({ model: model() });
    if (p.endsWith('/doc')) return json({ path: '/x/reports/one.md', size: 9, content: '# A page\n', sha256: 'x' });
    if (p.endsWith('/tower')) return json({ enabled: true, choice_sends: {}, overview: { generated_at: new Date().toISOString(), counts: { waiting: 6 } } });
    return json({});
  });
  s.dialogs = 0;
  page.on('dialog', (d) => { s.dialogs++; d.accept(); });
  await openApp(page, base + '/?token=fake', '#tabTower', 'visible');
  await page.locator('#tabTower').tap();
  s.card = (id) => page.locator(`#towerList .tcard:has(.tid:text-is("${id}"))`);
  s.isOpen = (id) => s.card(id).evaluate((n) => n.classList.contains('topen'));
  s.head = (id) => s.card(id).locator('.thead');
  await s.card('six').waitFor();
  await page.waitForTimeout(400);
  s.felt = async () => { for (let i = 0; i < 60; i++) { const f = await page.evaluate(() => window.felt); if (f) return f; await page.waitForTimeout(100); } return { ms: Infinity, on: 'nothing' }; };
  s.reload = () => page.evaluate(() => document.querySelector('#towerRefresh').click());
  return s;
}

test('a slow server: a fold is drawn at once, a second tap counts too', { timeout: 120e3 }, async (t) => {
  const s = await rig(t);
  s.slow = SLOW;
  await s.head('one').tap();
  const first = await s.felt();
  assert.ok(first.ms < 100, 'the tap was felt after ' + first.ms + ' ms');
  assert.equal(await s.isOpen('one'), true, 'not open at once');
  // the second one, while the first is under way: not thrown away, and beside it
  await s.head('two').tap();
  assert.equal(await s.isOpen('two'), true);
  await s.page.locator('.tsechead', { hasText: 'IN FLIGHT' }).tap();
  await s.page.locator('.tsechead', { hasText: 'IN FLIGHT' }).getByText('▸').waitFor({ timeout: 500 });
  assert.equal(s.acts.length, 0, 'the server has not answered yet');
  await s.card('one').getByText('sending to griffin').waitFor(); // after two seconds: what it waits for
  await s.page.waitForTimeout(SLOW);
  assert.deepEqual(s.acts.map(String).sort(), ['fold,section:in_flight', 'unfold,one', 'unfold,two']);
  assert.equal(s.most, 3, 'they went one after the other');
  assert.equal(await s.card('one').locator('.tap-note:visible').count(), 0);
  assert.equal(await s.isOpen('one'), true);
});

test('a refused fold is put back with the reason, and can be tried again', { timeout: 60e3 }, async (t) => {
  const s = await rig(t);
  s.slow = 600;
  s.refuse = (b) => b.id === 'four';
  await s.head('four').tap();
  assert.equal(await s.isOpen('four'), true);
  await s.card('four').getByText('Not opened: not a foldable open ask').waitFor();
  assert.equal(await s.isOpen('four'), false, 'refused, and still open');
  s.refuse = null;
  await s.card('four').getByRole('button', { name: 'Try again' }).tap();
  assert.equal(await s.isOpen('four'), true);
  await s.page.waitForTimeout(1200);
  assert.deepEqual([await s.isOpen('four'), await s.card('four').locator('.tap-note:visible').count(), s.folded.has('four')], [true, 0, false]);
});

test('the text of an ask that the list had only the head of: it comes, or it says so and can be asked for again', { timeout: 60e3 }, async (t) => {
  const s = await rig(t);
  s.trim = new Set(['one', 'two']);
  await s.reload(); await s.page.waitForTimeout(400);
  s.slow = 500;
  await s.head('one').tap();
  await s.card('one').getByText('Loading the text…').waitFor({ timeout: 400 });
  const box = s.card('one').locator('textarea'); // he may type already: the box stays his
  await box.tap(); await box.pressSequentially('12');
  await s.card('one').getByText('The question of one').waitFor({ timeout: 5000 });
  assert.deepEqual([await box.inputValue(), await box.evaluate((n) => n === document.activeElement)], ['12', true]);
  assert.equal(await s.card('one').getByText('Loading the text').count(), 0);
  await box.fill(''); await box.evaluate((n) => n.blur());
  s.slow = 0; s.noModel = true;
  await s.head('two').tap();
  await s.card('two').getByText(/^The text did not come: /).waitFor({ timeout: 5000 });
  assert.equal(await s.isOpen('two'), true);
  s.slow = 500;
  await s.card('two').getByRole('button', { name: 'Try again' }).tap();
  await s.card('two').getByText('Loading the text…').waitFor({ timeout: 400 });
  await s.card('two').getByText(/^The text did not come: /).waitFor({ timeout: 5000 });
  s.slow = 0; s.noModel = false;
  await s.card('two').getByRole('button', { name: 'Try again' }).tap({ timeout: 3000 }).catch(() => {}); // it may have come by itself
  await s.card('two').getByText('The question of two').waitFor({ timeout: 5000 });
  s.trim = new Set(['four', 'always']); // tower has no text for it at all
  await s.reload(); await s.page.waitForTimeout(400);
  await s.head('four').tap();
  await s.card('four').getByText(/^The text did not come: tower’s list has none/).waitFor({ timeout: 5000 });
});

test('two actions, one right after the other: both reach the server', { timeout: 60e3 }, async (t) => {
  const s = await rig(t);
  s.slow = 1000;
  for (const id of ['five', 'six']) await s.card(id).locator('button', { hasText: 'Close' }).tap();
  await s.page.waitForTimeout(7000);
  assert.deepEqual(s.acts, [['close', 'five'], ['close', 'six']]);
});

test('an action that must wait says so on its button; a double tap on an answer sends once', { timeout: 120e3 }, async (t) => {
  const s = await rig(t);
  s.slow = SLOW;
  const close = (id) => s.card(id).locator('button', { hasText: 'Close' });
  await close('five').tap();
  assert.ok((await s.felt()).ms < 100);
  assert.equal(await close('five').innerText(), 'Close…');
  await close('six').tap();
  assert.equal(await close('six').innerText(), 'Close: in line');
  assert.equal(await close('six').isDisabled(), true);
  // the answer: "sending" at once, one request, and never "sent" before the server said so
  const yes = s.card('three').locator('.tchoice');
  await yes.dblclick();
  await s.card('three').getByText(/^sending: yes/).waitFor({ timeout: 500 });
  await s.card('three').getByText('sending: yes · sending to griffin').waitFor();
  await s.card('six').waitFor({ state: 'detached', timeout: 15e3 });
  assert.deepEqual(s.acts, [['close', 'five'], ['close', 'six']]);
  assert.equal(s.replies.length, 1);
  await s.card('three').getByText(/^waiting for tower: yes/).waitFor();
});

test('no connection: the fold stays drawn and goes out later; when it stays away it is put back', { timeout: 120e3 }, async (t) => {
  const s = await rig(t);
  s.dead = true;
  await s.head('one').tap();
  assert.ok((await s.felt()).ms < 100);
  await s.card('one').getByText('No connection, trying again').waitFor();
  assert.equal(await s.isOpen('one'), true);
  s.dead = false;
  for (let i = 0; i < 80 && !s.acts.length; i++) await s.page.waitForTimeout(100);
  assert.deepEqual(s.acts, [['unfold', 'one']]);
  s.dead = true;
  await s.head('two').tap();
  await s.card('two').getByText(/^Not opened: /).waitFor({ timeout: 40e3 });
  assert.equal(await s.isOpen('two'), false);
});

test('the list does not jump under the thumb when the overview comes in', { timeout: 60e3 }, async (t) => {
  const s = await rig(t);
  await s.card('five').evaluate((n) => { const sc = document.querySelector('#screenTower'); sc.scrollTop += n.getBoundingClientRect().top - sc.getBoundingClientRect().top - 120; });
  const top = () => s.card('five').evaluate((n) => Math.round(n.getBoundingClientRect().top));
  const before = await top();
  s.more = ' and a lot more. '.repeat(60); // an ask above it grew
  await s.reload();
  await s.card('three').getByText('and a lot more').waitFor({ state: 'attached' });
  assert.ok(Math.abs(await top() - before) <= 2, `it moved from ${before} to ${await top()}`);
});

test('every kind of thing that can be tapped has a pressed look, and it goes again', { timeout: 60e3 }, async (t) => {
  const s = await rig(t);
  const at = async (loc, name) => {
    const el = await loc.elementHandle();
    const look = await el.evaluate((n) => {
      const ev = (type) => n.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true }));
      const was = getComputedStyle(n).opacity;
      ev('pointerdown');
      const hit = n.closest('.pressed'), down = hit && getComputedStyle(hit).opacity;
      ev('pointercancel');
      return { was, down };
    });
    assert.equal(look.down, '0.5', name + ' shows nothing: ' + JSON.stringify(look));
    await s.page.waitForTimeout(160);
    assert.equal(await el.evaluate((n) => !!n.closest('.pressed')), false, name + ' stays pressed');
  };
  await at(s.head('one'), 'a folded head');
  await at(s.page.locator('.tsechead').first(), 'a section');
  await at(s.card('three').locator('.tchoice'), 'an answer');
  await at(s.card('three').locator('a.doclink'), 'a page');
  await at(s.page.locator('.tlegend summary'), 'the legend');
  await at(s.page.locator('.tab[data-tab="deck"]'), 'a tab');
  await s.page.locator('.tab[data-tab="deck"]').tap();
  await at(s.page.locator('.card[data-id="s1"]'), 'a session');
  await at(s.page.locator('.group-head').first(), 'a group');
  // no buttons, and not on this fixture's screens: an entry in the Inbox, the pill of runner mode, a notice with a target
  await s.page.evaluate(() => ['notif', 'rmpill', 'toast'].forEach((c) => { const n = document.createElement('div'); n.className = c + ' made'; n.textContent = c; if (c === 'toast') n.dataset.tap = ''; document.body.append(n); }));
  for (const c of ['notif', 'rmpill', 'toast']) await at(s.page.locator('.' + c + '.made'), c);
  await s.page.evaluate(() => document.querySelectorAll('.made').forEach((n) => n.remove()));
  await s.page.locator('.tab[data-tab="settings"]').tap();
  await at(s.page.locator('.set-row.tappable').first(), 'a switch');
});

if (process.env.MEASURE) test('measured: from the tap to the first change, and to the result', { timeout: 180e3 }, async (t) => {
  const rows = [];
  const part = async ([net, slow], half) => {
    const things = {
      'folded ask': async (s) => { await s.head('one').tap(); return () => s.isOpen('one'); },
      'section head': async (s) => { const h = s.page.locator('.tsechead', { hasText: 'IN FLIGHT' }); await h.tap(); return async () => (await h.innerText()).includes('▸'); },
      'Fold button': async (s) => { await s.card('three').locator('button', { hasText: 'Fold' }).tap(); return async () => !(await s.isOpen('three')); },
      'Close button': async (s) => { await s.card('six').locator('button', { hasText: 'Close' }).tap(); return async () => !(await s.card('six').count()); },
      'answer button': async (s) => { await s.card('three').locator('.tchoice').tap(); return async () => /waiting for tower/.test(await s.card('three').innerText()); },
      'link to a page': async (s) => { await s.card('three').locator('a.doclink').tap(); return () => s.page.locator('#docView').isVisible(); },
      'Refresh': async (s) => { await s.page.locator('#towerRefresh').tap(); return async () => !(await s.page.locator('#towerRefresh').evaluate((b) => b.disabled)); },
      'Inbox tab': async (s) => { await s.page.locator('.tab[data-tab="inbox"]').tap(); return () => s.page.locator('#screenInbox').isVisible(); },
    };
    const s = await rig(t);
    for (const [name, go] of Object.entries(things).filter((_, i) => i % 2 === half)) {
      s.slow = 0; s.dead = false; s.folded = new Set(['one', 'two', 'four']); s.closed.clear(); s.sections.clear();
      await s.page.reload(); await s.page.locator('#tabTower').tap(); await s.card('six').waitFor(); await s.page.waitForTimeout(500);
      if (slow < 0) s.dead = true; else s.slow = slow;
      const ended = await go(s);
      let end = null;
      for (let i = 0; i < 70 && end == null; i++) { if (await ended().catch(() => false)) end = await s.page.evaluate(() => window.sinceTap()); else await s.page.waitForTimeout(100); }
      const f = await s.felt();
      rows.push([net, name, f.ms === Infinity ? 'nothing in 6 s' : f.ms + ' ms', end == null ? 'not within 7 s' : end + ' ms', f.on]);
    }
  };
  await Promise.all([['3 s per request', SLOW], ['no network', -1]].flatMap((net) => [part(net, 0), part(net, 1)]));
  rows.sort((a, b) => (a[0] + a[1]).localeCompare(b[0] + b[1]));
  console.log(rows.map((r) => 'MEASURED | ' + r.join(' | ')).join('\n'));
});
