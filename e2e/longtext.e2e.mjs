// A text of thousands of characters in the message box, with the on-screen keyboard up: its end, the
// caret and the send button stay within reach. Real page, UI fixture, no live sends.
// The order is the phone's: the box opens on focus, and the keyboard comes after it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockApi, openApp, launchBrowser, withDefaults } from './harness.mjs';

const LONG = Array.from({ length: 80 }, (_, i) => `Sentence ${i + 1} is here to make a long message.`).join(' ').padEnd(4000, '.');
const shot = (page, name) => (process.env.E2E_SHOTS ? page.screenshot({ path: process.env.E2E_SHOTS + '/' + name + '.png' }) : null);

async function openSheet(t, base, id, { perm = false } = {}) {
  const browser = await launchBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  withDefaults(page.context());
  page.problems = []; page.on('pageerror', (e) => page.problems.push(e.message));
  await page.addInitScript(() => {
    const vv = new EventTarget(); Object.assign(vv, { height: innerHeight, offsetTop: 0, pageTop: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: vv });
    window.keyboard = (height) => { vv.height = height; vv.dispatchEvent(new Event('resize')); };
  });
  if (!perm) await page.route('**/api/rc/attention?*', (r) => r.fulfill({ json: { pending: false } }));
  await openApp(page, base + '/?token=fake');
  await page.click(`.card[data-id="${id}"]`);
  await page.locator('#sheet').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  return page;
}
// Where things are painted, and what a finger at the send button would hit.
const look = (page) => page.evaluate(() => {
  const box = (s) => { const e = document.querySelector(s); const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height, x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
  const ta = document.querySelector('#composerInput'), send = box('.send-btn');
  return { seen: visualViewport.height, text: box('#composerInput'), send, head: box('.sheet-head'),
    hit: (document.elementFromPoint(send.x, send.y) || {}).className, line: parseFloat(getComputedStyle(ta).lineHeight),
    fromEnd: ta.scrollHeight - ta.scrollTop - ta.clientHeight, scrolls: ta.scrollHeight > ta.clientHeight,
    caret: ta.selectionStart, length: ta.value.length, focus: document.activeElement === ta };
});
function reachable(g, what) {
  assert.ok(g.send.bottom <= g.seen, `${what}: the send button ends at ${g.send.bottom}, the visible area at ${g.seen}`);
  assert.equal(g.hit, 'send-btn', `${what}: a tap at the send button hits it`);
  assert.ok(g.text.bottom <= g.send.top, `${what}: the text ends above the buttons`);
  assert.ok(g.text.top >= g.head.bottom - 1, `${what}: the text starts below the header`);
  assert.ok(g.text.height >= 2 * g.line, `${what}: two lines at least are readable (${g.text.height})`);
}

test('long text: its end, the caret and Send stay above the keyboard', { timeout: 120000 }, async (t) => {
  const page = await openSheet(t, await startMockApi(t), 's1');
  const ta = page.locator('#composerInput');
  await ta.fill(LONG);
  await ta.evaluate((el) => { el.blur(); });
  await page.waitForTimeout(200);
  await ta.evaluate((el) => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(50); // the box is open, the keyboard is not there yet
  await page.evaluate(() => keyboard(451));
  await page.waitForTimeout(700); // the last settle pass
  await shot(page, 'long-text-keyboard');
  let g = await look(page);
  reachable(g, 'keyboard up');
  assert.ok(g.scrolls && g.fromEnd <= 2, 'the caret at the end is in view: ' + JSON.stringify(g));
  assert.deepEqual([g.focus, g.caret], [true, LONG.length], 'focus and caret are untouched');

  // To the start and back to the end, by the box's own scrolling; a tap there places the caret.
  await ta.evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(50);
  await ta.evaluate((el) => { el.setSelectionRange(3, 3); el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(50);
  g = await look(page);
  await page.touchscreen.tap(g.text.x, g.text.bottom - 6 - g.line / 2); // the last line
  assert.ok((await look(page)).caret > LONG.length - 60, 'a tap on the last line puts the caret there');

  // A taller keyboard (emoji, dictation), then a smaller one.
  for (const h of [400, 520]) {
    await page.evaluate((v) => keyboard(v), h);
    await page.waitForTimeout(700);
    g = await look(page);
    reachable(g, 'visible height ' + h);
    assert.ok(g.fromEnd <= 2, `the end stays in view at ${h}: ${g.fromEnd}`);
  }
  // The keyboard goes, the box has the whole screen again.
  await page.evaluate(() => keyboard(innerHeight));
  await page.waitForTimeout(700);
  g = await look(page);
  assert.ok(g.text.height > 250, 'without a keyboard the box is as high as before: ' + g.text.height);
  reachable(g, 'keyboard down');
  assert.deepEqual(page.problems, []);
});

test('long text: the list page does not show through below the sheet', { timeout: 60000 }, async (t) => {
  const page = await openSheet(t, await startMockApi(t), 's1');
  await page.fill('#composerInput', 'short');
  await page.evaluate(() => keyboard(451));
  await page.waitForTimeout(700);
  // What is painted between the visible area and the keyboard: the colour of the sheet and nothing else.
  const strip = await page.screenshot({ clip: { x: 0, y: 453, width: 393, height: 60 } });
  const colours = await page.evaluate(async (b64) => {
    const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
    const c = new OffscreenCanvas(img.width, img.height).getContext('2d'); c.drawImage(img, 0, 0);
    const d = c.getImageData(0, 0, img.width, img.height).data, seen = new Set();
    for (let i = 0; i < d.length; i += 4) seen.add([d[i], d[i + 1], d[i + 2]].join());
    return [...seen];
  }, strip.toString('base64'));
  const panel = await page.locator('#sheet').evaluate((el) => getComputedStyle(el).backgroundColor);
  const want = panel.match(/\d+/g).map(Number); // the sheet's own shadow makes it a shade darker at the edge
  const other = colours.filter((c) => c.split(',').some((v, i) => Math.abs(v - want[i]) > 4));
  assert.deepEqual(other, [], 'only the colour of the sheet, ' + panel);
  await page.click('#sheetBack'); // and it is back at once when the sheet closes
  assert.equal(await page.locator('.card[data-id="s1"]').isVisible(), true);
  assert.deepEqual(page.problems, []);
});

// Work under way with its strips, and a question that waits: both take height from the box.
for (const [name, id, perm] of [['a turn under way', 's2', false], ['a permission that waits', 's1', true]]) {
  test('long text: Send stays in reach with ' + name, { timeout: 60000 }, async (t) => {
    const page = await openSheet(t, await startMockApi(t), id, { perm });
    if (perm) await page.locator('.approve-card').waitFor();
    else await page.locator('#deliveryRow').waitFor({ state: 'visible' });
    const ta = page.locator('#composerInput');
    await ta.focus();
    await ta.fill(LONG);
    await page.evaluate(() => keyboard(451));
    await page.waitForTimeout(700);
    await shot(page, 'long-text-' + id + (perm ? '-permission' : '-busy'));
    reachable(await look(page), name);
    assert.deepEqual(page.problems, []);
  });
}

test('a short text in the box looks the same with and without a keyboard', { timeout: 60000 }, async (t) => {
  const page = await openSheet(t, await startMockApi(t), 's1');
  await page.locator('#composerInput').focus();
  await page.fill('#composerInput', 'a short message');
  const sizes = () => page.evaluate(() => ['.composer', '#composerInput', '.composer-row', '.send-btn'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [s, r.width, r.height]; }));
  const before = await sizes();
  await page.evaluate(() => keyboard(451));
  await page.waitForTimeout(700);
  await shot(page, 'short-text-keyboard');
  const g = await look(page);
  reachable({ ...g, text: { ...g.text, height: 2 * g.line } }, 'short text');
  const after = await sizes();
  assert.deepEqual(after.slice(0, 2), before.slice(0, 2));
  assert.equal(after[0][2] < 110, true, 'one line: ' + after[0][2]);
});
