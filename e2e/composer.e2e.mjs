// Real hit testing and pointer activation against the UI fixture; no live sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockApi, openApp, launchBrowser, withDefaults } from './harness.mjs';

test('composer: keyboard geometry survives focus transfer and sends once per tap', { timeout: 60000 }, async t => {
  const base = await startMockApi(t);
  const browser = await launchBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  withDefaults(page.context());
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    const vv = new EventTarget(); Object.assign(vv, { height: innerHeight, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: vv });
  });
  await page.route('**/api/rc/attention?*', r => r.fulfill({ json: { pending: false } }));
  const sends = [];
  await page.route('**/api/rc/ask*', async r => {
    sends.push(r.request().postDataJSON());
    await r.fulfill({ status: 202, json: { requestId: 'r' + sends.length, status: 'queued' } });
  });
  await openApp(page, base + '/?token=fake'); await page.click('.card[data-id="s1"]');
  await page.locator('#sheet').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  await page.fill('#composerInput', 'go offload lane');
  await page.evaluate(() => {
    const vv = window.visualViewport; vv.height = 449; vv.offsetTop = 50; vv.dispatchEvent(new Event('resize'));
  });
  // Safari's native caret is not a DOM node; exercise the layout condition
  // we control. The focused text and accessory row must share document
  // coordinates through a late pan without modifying the user's selection.
  const editor = page.locator('#composerInput');
  await editor.evaluate(input => {
    input.setSelectionRange(1, 4, 'backward');
    const vv = window.visualViewport; vv.pageTop = 90; vv.dispatchEvent(new Event('resize'));
  });
  await page.waitForTimeout(700); // includes the last viewport settle pass
  const geometry = await editor.evaluate(input => {
    const sheet = input.closest('.sheet');
    const field = input.getBoundingClientRect();
    const camera = document.querySelector('[aria-label="Take a photo"]').getBoundingClientRect();
    return { position: getComputedStyle(sheet).position, top: sheet.getBoundingClientRect().top,
      separate: field.bottom <= camera.top, focus: document.activeElement === input,
      selection: [input.selectionStart, input.selectionEnd, input.selectionDirection] };
  });
  assert.deepEqual(geometry, { position: 'absolute', top: 90, separate: true, focus: true, selection: [1, 4, 'backward'] });
  const before = await page.locator('.send-btn').boundingBox();
  const x = before.x + before.width / 2, y = before.y + before.height / 2;
  assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.className, { x, y }), 'send-btn');
  // Pointer down can transfer focus BEFORE pointer up / click. The keyboard
  // has not resized yet, so moving the sheet here loses the original tap.
  const firstResponse = page.waitForResponse('**/api/rc/ask*');
  await page.mouse.move(x, y); await page.mouse.down();
  const during = await page.locator('.send-btn').boundingBox();
  await page.mouse.up();
  assert.equal(during.y, before.y, 'send target moved between pointer down and up');
  await firstResponse;
  await page.waitForFunction(() => document.querySelector('#composerInput').value === '');
  assert.equal(sends.length, 1);
  assert.equal(await page.locator('#composerInput').evaluate(el => el === document.activeElement), false, 'accepted send dismisses the keyboard');

  // A native touch tap uses the same click path, without a duplicate send.
  await page.fill('#composerInput', 'second');
  const secondResponse = page.waitForResponse('**/api/rc/ask*');
  await page.locator('.send-btn').tap();
  await secondResponse;
  await page.waitForFunction(() => document.querySelector('#composerInput').value === '');
  assert.equal(sends.length, 2);
  assert.equal(await page.locator('#composerInput').evaluate(el => el === document.activeElement), false, 'accepted touch send dismisses the keyboard');
  await page.fill('#composerInput', 'cancelled gesture');
  const target = await page.locator('.send-btn').boundingBox();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2);
  await page.mouse.down(); await page.mouse.move(200, 200); await page.mouse.up();
  assert.equal(sends.length, 2, 'pointerdown alone must never send');
  assert.equal(await page.locator('#composerInput').inputValue(), 'cancelled gesture');
  // Keyboard / accessibility activation still goes through the click handler.
  const thirdResponse = page.waitForResponse('**/api/rc/ask*');
  await page.locator('.send-btn').focus(); await page.keyboard.press('Enter');
  await thirdResponse;
  assert.equal(sends.length, 3);
  // Blur without a viewport resize must not reopen full-height layout over
  // the keyboard (e.g. the accessory bar's Done button / a photo control).
  await page.evaluate(() => document.activeElement.blur());
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#sheet').evaluate(el => el.style.height), '449px');
  assert.equal(await page.locator('#app').evaluate(el => el.inert), true);
  await page.evaluate(() => {
    const vv = window.visualViewport; vv.offsetTop = 0; vv.height = innerHeight; vv.dispatchEvent(new Event('resize'));
  });
  assert.equal(await page.locator('#sheet').evaluate(el => el.style.height), '');
  // Closing while keyboard metrics are still short must restore navigation
  // immediately, without waiting for another visualViewport event.
  await page.evaluate(() => {
    const vv = window.visualViewport; vv.height = 449; vv.dispatchEvent(new Event('resize'));
  });
  await page.click('#sheetBack');
  assert.equal(await page.locator('#app').evaluate(el => el.inert), false);
  assert.equal(await page.locator('html').evaluate(el => el.classList.contains('kb')), false);
  assert.equal(await page.locator('.tabbar').isVisible(), true);
  assert.deepEqual(errors, []);
});

test('composer: a refused send leaves the draft focused and ready to retry', { timeout: 60000 }, async t => {
  const base = await startMockApi(t);
  const browser = await launchBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  withDefaults(page.context());
  await page.route('**/api/rc/attention?*', r => r.fulfill({ json: { pending: false } }));
  const { promise: request, resolve: capture } = Promise.withResolvers();
  await page.route('**/api/rc/ask*', r => capture(r));
  await openApp(page, base + '/?token=fake'); await page.click('.card[data-id="s1"]');
  const editor = page.locator('#composerInput');
  const draft = '  keep this draft  ';
  await editor.fill(draft);
  await page.locator('.send-btn').tap();
  const route = await request;
  const readDraft = () => editor.evaluate(el => [el.value, document.activeElement === el]);
  assert.deepEqual(await readDraft(), [draft, true], 'pending send must not clear or blur');
  await route.fulfill({ status: 403, json: { error: 'Typed input refused' } });
  await page.waitForFunction(() => !document.querySelector('.send-btn').disabled);
  assert.deepEqual(await readDraft(), [draft, true], 'refused send must not clear or blur');
});
