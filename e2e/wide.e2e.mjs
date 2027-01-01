// The layout for a tablet: panes side by side from 900 px (and 600 high), readable lines upright, and
// a phone that stays as it was. Made-up content only, nothing leaves the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { open } from './wide-fixture.mjs';

const LAND = { width: 1280, height: 800 }, UP = { width: 800, height: 1280 };
const box = async (l) => { const b = await l.boundingBox(); assert.ok(b, 'not on the screen'); return b; };
const inside = (b, size) => b.x >= 0 && b.y >= 0 && b.x + b.width <= size.width + 0.5 && b.y + b.height <= size.height + 0.5;
const reach = (page, l) => l.evaluate((n) => { const r = n.getBoundingClientRect(), t = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!t && (n === t || n.contains(t)); });
// the most letters on one line of a paragraph that is long enough to wrap
const lineLength = (l) => l.evaluateAll((ns) => Math.max(0, ...ns.map((n) => {
  const w = document.createTreeWalker(n, NodeFilter.SHOW_TEXT), lines = new Map(), r = document.createRange();
  for (let t; (t = w.nextNode());) for (let i = 0; i < t.length; i++) { r.setStart(t, i); r.setEnd(t, i + 1); const y = Math.round(r.getBoundingClientRect().top / 8); lines.set(y, (lines.get(y) || 0) + 1); }
  return Math.max(0, ...lines.values());
})));
// what can be tapped and is smaller than a finger: [text, width, height]
const small = (page) => page.evaluate(() => [...document.querySelectorAll(window.DeckTaps.TAP)].filter((n) => {
  if (n.closest('p,.body,.tblocks') || n.matches('.toggle')) return false; // a link in a line of text; a switch is pressed by its whole row
  const r = n.getBoundingClientRect(); if (!r.width || !r.height || getComputedStyle(n).visibility !== 'visible') return false;
  const t = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return t && (n === t || n.contains(t)) && (r.height < 43.5 || r.width < 43.5);
}).map((n) => [n.className || n.tagName, n.textContent.trim().slice(0, 20), Math.round(n.getBoundingClientRect().width), Math.round(n.getBoundingClientRect().height)].join(' ')));
const key = (page, ...keys) => keys.reduce((p, k) => p.then(() => page.keyboard.press(k)), Promise.resolve());

test('landscape: the sessions stay beside the open one, and nothing under it is dead', { timeout: 90e3 }, async (t) => {
  const { page, posts, errors } = await open(t, LAND);
  await page.locator('.wide-empty').waitFor();
  await page.click('.card[data-id="s1"]');
  await page.locator('#convo .msg.reply').first().waitFor();
  const list = await box(page.locator('#screenDeck')), sheet = await box(page.locator('#sheet'));
  assert.ok(list.x + list.width <= sheet.x + 1, 'the session must not lie over the list');
  assert.ok(list.width >= 300 && sheet.width >= 560, JSON.stringify([list, sheet]));
  assert.ok(inside(await box(page.locator('.send-btn')), LAND));
  assert.ok(await lineLength(page.locator('#convo .msg.reply p')) <= 85);
  // another one with one tap, no close first; the open one is marked
  await page.click('.card[data-id="s3"]');
  await page.locator('.sheet-title', { hasText: 'photo-index' }).waitFor();
  assert.equal(await page.locator('#sheet').count(), 1);
  assert.deepEqual(await page.locator('#deck .is-open').evaluateAll((ns) => ns.map((n) => n.dataset.id)), ['s3']);
  // the tabs are still there, and a tab brings its page in front
  for (const [tab, screen] of [['inbox', '#screenInbox'], ['tower', '#screenTower'], ['settings', '#screenSettings']]) {
    await page.click('.card[data-id="s1"]'); await page.locator('#sheet').waitFor();
    await page.click(`.tab[data-tab="${tab}"]`);
    assert.equal(await page.locator('#sheet').count(), 0, tab);
    const s = await box(page.locator(screen));
    assert.ok(s.x >= list.x + list.width - 1, tab + ' lies over the list');
    assert.ok(await reach(page, page.locator('.card[data-id="s1"]')));
  }
  assert.deepEqual([posts, errors], [[], []]);
});

test('landscape: what he typed is there when he comes back to the session', { timeout: 90e3 }, async (t) => {
  const { page, posts } = await open(t, LAND);
  await page.click('.card[data-id="s1"]');
  await page.fill('#composerInput', 'half a sentence');
  await page.click('.card[data-id="s3"]');
  await page.locator('.sheet-title', { hasText: 'photo-index' }).waitFor();
  assert.equal(await page.inputValue('#composerInput'), '');
  await page.click('.card[data-id="s1"]');
  assert.equal(await page.inputValue('#composerInput'), 'half a sentence');
  await page.click('.card[data-id="s1"]'); // the same one again changes nothing
  assert.equal(await page.inputValue('#composerInput'), 'half a sentence');
  await page.focus('#composerInput');
  await key(page, 'Escape'); // from the field: first out of the field
  assert.equal(await page.locator('#sheet').count(), 1);
  await key(page, 'Escape');
  assert.equal(await page.locator('#sheet').count(), 0);
  await page.click('.card[data-id="s1"]');
  assert.equal(await page.inputValue('#composerInput'), 'half a sentence');
  assert.deepEqual(posts, []);
});

test('landscape Tower: what waits on one side, the open card with its answers on the other', { timeout: 90e3 }, async (t) => {
  const { page, posts, asked } = await open(t, LAND);
  await page.click('#tabTower');
  const rows = page.locator('#towerWait [data-ask]'), q = page.locator('.thumb-q');
  await q.filter({ hasText: 'calendar' }).waitFor();
  assert.equal(await rows.count(), 5);
  const list = await box(page.locator('#screenDeck')), wait = await box(page.locator('#towerWait')), card = await box(page.locator('#towerThumb'));
  assert.ok(list.x + list.width <= wait.x + 1 && wait.x + wait.width <= card.x + 1, 'three panes side by side');
  assert.ok(card.width >= 560, 'the card has room: ' + card.width);
  assert.ok(inside(await box(page.locator('.thumb-answers button').first()), LAND), 'its answers are in sight');
  assert.ok(await lineLength(page.locator('.thumb-main p')) <= 90);
  assert.equal(await page.locator('#towerWait .is-open').getAttribute('data-ask'), 'calendar-view');
  await rows.nth(1).click();
  await q.filter({ hasText: 'without a date' }).waitFor();
  assert.equal(await page.locator('#towerWait .is-open').getAttribute('data-ask'), 'old-photos');
  assert.equal(await rows.count(), 5, 'the rest stays in sight');
  await rows.nth(4).click();
  await page.locator('.thumb-foot', { hasText: 'On hold' }).waitFor();
  // a session over it, and back to the same card
  await page.click('.card[data-id="s3"]'); await page.locator('#sheet').waitFor();
  await page.click('#sheetBack');
  assert.match(await q.textContent(), /Order the seeds/);
  assert.deepEqual([posts, [...new Set(asked)]], [[], ['calendar-view', 'old-photos', 'seed-list']]);
});

test('keys move, open, close and go to the field; no key answers or sends', { timeout: 90e3 }, async (t) => {
  const { page, posts } = await open(t, LAND, { touch: false });
  const at = () => page.locator('.key-at').evaluateAll((ns) => ns.map((n) => n.dataset.ask || n.dataset.id));
  await key(page, 'ArrowDown', 'ArrowDown');
  assert.deepEqual(await at(), ['s2']);
  await key(page, 'ArrowUp', 'Enter');
  await page.locator('.sheet-title', { hasText: 'garden-planner' }).waitFor();
  await key(page, 'r');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'composerInput');
  assert.equal(await page.inputValue('#composerInput'), '');
  await page.keyboard.type('r is a letter here'); await key(page, 'ArrowDown', 'Enter');
  assert.match(await page.inputValue('#composerInput'), /^r is a letter here\n$/);
  assert.deepEqual(await at(), [], 'the arrows stay in the text');
  await key(page, 'Escape', 'Escape');
  assert.equal(await page.locator('#sheet').count(), 0);
  await page.click('#tabTower');
  await page.locator('.thumb-q', { hasText: 'calendar' }).waitFor();
  await page.waitForTimeout(800); // past the time in which a new card takes no tap
  await key(page, 'Enter', 'Enter', 'Space', 'Enter'); // the tab had the pointer, nothing else may have it
  await key(page, 'ArrowDown');
  assert.deepEqual(await at(), ['old-photos']);
  await key(page, 'Enter');
  await page.locator('.thumb-q', { hasText: 'without a date' }).waitFor();
  await page.waitForTimeout(800);
  await key(page, 'Enter', 'Enter', 'Enter', 'Space', 'Space', 'Enter');
  assert.equal(await page.locator('.thumb-confirm').count(), 0, 'no answer was chosen');
  const order = await page.locator('#deck .card').evaluateAll((ns) => ns.map((n) => n.dataset.id));
  await key(page, 'ArrowLeft', 'ArrowDown');
  assert.deepEqual(await at(), [order[1]], 'left: back to the sessions');
  await key(page, 'ArrowRight', 'r'); // the field for a typed answer is in the list
  assert.equal(await page.evaluate(() => document.activeElement.dataset.ask), 'old-photos');
  assert.deepEqual(posts, []);
});

test('landscape: a page opens beside the sessions, and a tap on a session or a tab is never under it', { timeout: 90e3 }, async (t) => {
  const { page, posts } = await open(t, LAND);
  const list = await box(page.locator('#screenDeck'));
  const read = async () => { await page.locator('#convo a.doclink').first().click(); await page.locator('#docView').waitFor(); };
  await page.click('.card[data-id="s1"]'); await read();
  assert.ok((await box(page.locator('#docView'))).x >= list.x + list.width - 1);
  await key(page, 'ArrowDown', 'Enter'); // the page has the keys
  assert.equal(await page.locator('.key-at').count(), 0);
  await key(page, 'Escape'); // closes the page alone
  await page.locator('#docView').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#sheet').count(), 1);
  await read(); await page.click('.card[data-id="s3"]');
  await page.locator('#docView').waitFor({ state: 'hidden' });
  assert.ok(await reach(page, page.locator('.sheet-title', { hasText: 'photo-index' })));
  await read(); await page.click('.tab[data-tab="inbox"]');
  assert.ok(await reach(page, page.locator('#screenInbox .appbar-title')));
  // chosen photos are only in the open session: nothing beside it drops them
  await page.click('.card[data-id="s1"]');
  await page.locator('#sheet input[type=file]').last().setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
  await page.locator('#sheet .photo-preview').waitFor();
  await page.click('.card[data-id="s3"]'); await page.click('#tabTower'); await key(page, 'Escape');
  assert.equal(await page.locator('#sheet .photo-preview').count(), 1);
  assert.deepEqual(posts, []);
});

test('landscape with the keyboard on the screen: the field and Send stand above it, the sessions stay', { timeout: 90e3 }, async (t) => {
  const { page } = await open(t, LAND);
  await page.evaluate(() => { const v = new EventTarget(); Object.assign(v, { height: innerHeight, offsetTop: 0, pageTop: 0, scale: 1 }); Object.defineProperty(window, 'visualViewport', { value: v }); });
  await page.click('.card[data-id="s1"]');
  await page.fill('#composerInput', 'a line\n'.repeat(12));
  await page.evaluate(() => { visualViewport.height = 440; document.querySelector('#composerInput').blur(); document.querySelector('#composerInput').focus(); });
  await page.waitForFunction(() => document.documentElement.classList.contains('kb'));
  await page.waitForTimeout(700);
  const size = { width: LAND.width, height: 440 };
  for (const s of ['#sheetBack', '#composerInput', '.send-btn']) assert.ok(inside(await box(page.locator(s)), size), s);
  assert.ok((await box(page.locator('#sheet'))).x >= 300);
  assert.ok(await page.locator('.card[data-id="s1"]').isVisible());
});

for (const size of [LAND, UP]) test(`${size.width}x${size.height}: a permission shows whole, its buttons in reach, and no key grants it`, { timeout: 90e3 }, async (t) => {
  const { page, posts } = await open(t, size, { pending: true });
  await page.click('.card[data-id="s1"]');
  const card = page.locator('.approve-card'), buttons = page.locator('.approve-card button');
  await card.waitFor(); await buttons.first().waitFor();
  assert.ok(inside(await box(card), size));
  assert.ok((await box(card)).width <= 700, 'no wider than the text above it');
  assert.ok(await buttons.count() >= 2);
  for (const b of await buttons.all()) if (await b.isVisible()) { assert.ok(inside(await box(b), size)); assert.ok(await reach(page, b), await b.textContent()); }
  assert.match(await card.textContent(), /npm run export -- --all --sorted/);
  assert.deepEqual(await small(page), []);
  await page.waitForTimeout(700); // past the time in which a new card takes no tap
  await key(page, 'Enter', 'Enter', 'Space', 'ArrowDown', 'ArrowUp', 'ArrowRight', 'Enter', 'Space', 'r');
  await page.waitForTimeout(300);
  assert.deepEqual(posts, []);
});

test('a turn of the tablet with a session open: one page over the other, and side by side again', { timeout: 90e3 }, async (t) => {
  const { page, errors } = await open(t, LAND);
  await page.click('.card[data-id="s1"]');
  assert.equal(await page.locator('#app').evaluate((n) => n.inert), false);
  await page.setViewportSize(UP);
  await page.waitForFunction(() => document.querySelector('#app').inert);
  assert.equal(Math.round((await box(page.locator('#sheet'))).width), UP.width);
  assert.ok(await lineLength(page.locator('#convo .msg.reply p')) <= 85);
  await page.setViewportSize(LAND);
  await page.waitForFunction(() => !document.querySelector('#app').inert);
  await page.click('.card[data-id="s3"]');
  await page.locator('.sheet-title', { hasText: 'photo-index' }).waitFor();
  assert.deepEqual(errors, []);
});

for (const size of [LAND, UP]) test(`${size.width}x${size.height}: nothing to tap is smaller than 44 px, nothing runs off the side`, { timeout: 90e3 }, async (t) => {
  const { page } = await open(t, size);
  const look = async (where) => {
    assert.deepEqual(await small(page), [], where);
    assert.ok(await page.evaluate(() => [...document.querySelectorAll('.screen,#convo')].every((n) => n.scrollWidth <= n.clientWidth + 1)), where + ' scrolls sideways');
  };
  await look('sessions');
  await page.click('.card[data-id="s2"]'); await page.locator('#convo .msg').first().waitFor(); await look('an open session');
  await page.click('#sheetBack');
  await page.click('.tab[data-tab="inbox"]'); await look('inbox');
  assert.ok(await lineLength(page.locator('.notif-body p')) <= 85);
  await page.click('.tab[data-tab="settings"]'); await look('settings');
  await page.click('#tabTower');
  await page.locator('.thumb-q').waitFor({ state: 'attached' });
  await page.locator('#towerView [data-v="one"]').click(); await page.locator('.thumb-q').waitFor(); await look('tower, one card');
  await page.locator('#towerView [data-v="list"]').click(); await page.locator('#towerList .tcard').first().waitFor(); await look('tower, the list');
  assert.ok(await lineLength(page.locator('#towerList .tpara')) <= 85);
});

test('a phone, upright or on its side, and a low or narrow window have no panes and no keys', { timeout: 90e3 }, async (t) => {
  const { page } = await open(t, { width: 375, height: 812 });
  for (const [width, height] of [[375, 812], [430, 932], [932, 430], [899, 800], [1280, 599]]) {
    await page.setViewportSize({ width, height });
    await key(page, 'ArrowDown');
    assert.equal(await page.locator('#deck .key-at').count(), 0);
    await page.locator('.card[data-id="s1"]').click();
    const s = await box(page.locator('#sheet'));
    assert.deepEqual([s.x, s.y, s.width, s.height].map(Math.round), [0, 0, width, height], width + 'x' + height);
    assert.equal(await page.locator('#app').evaluate((n) => n.inert), true);
    await page.click('#sheetBack');
    assert.equal(await page.locator('.wide-empty').isVisible(), false);
  }
});

test('the shortcuts on the icon open Tower and the Inbox', { timeout: 90e3 }, async (t) => {
  const { page, base } = await open(t, UP, { url: '/?tab=inbox' });
  await page.locator('#screenInbox').waitFor();
  assert.equal(new URL(page.url()).search, '');
  await page.goto(base + '/?tab=tower');
  await page.locator('#screenTower').waitFor();
  await page.goto(base + '/?tab=nonsense');
  await page.locator('#screenDeck').waitFor();
});

test('the page of before the update with the script of after it: Tower still draws its answers', { timeout: 90e3 }, async (t) => {
  const { page, base, errors, posts } = await open(t, { width: 390, height: 844 });
  await page.route(base + '/', async (r) => {
    const res = await r.fetch(), html = await res.text(), old = html.replace(/<nav[^>]*id="towerWait"[^>]*><\/nav>/, '').replace(/<script src="\/wide\.js[^>]*><\/script>/, '');
    assert.ok(old.length < html.length - 80, 'both are taken out');
    return r.fulfill({ response: res, body: old });
  });
  await page.goto(base + '/');
  await page.locator('#tabTower').click();
  await page.locator('#towerView [data-v="one"]').click();
  await page.locator('.thumb-answers button').first().waitFor();
  await page.locator('#towerView [data-v="list"]').click();
  await page.locator('#towerList .tcard').first().waitFor();
  assert.equal(await page.locator('#towerWait').count(), 0);
  assert.deepEqual([errors, posts], [[], []]);
});
