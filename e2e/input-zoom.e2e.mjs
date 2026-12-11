import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockApi, launchBrowser, withDefaults } from './harness.mjs';

test('terminal keyboard input is sized to avoid iOS focus zoom without disabling pinch zoom', { timeout: 60000 }, async t => {
  const base = await startMockApi(t);
  const browser = await launchBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  withDefaults(page.context());
  // Render the real xterm helper without attaching to a session.
  await page.route('**/api/rc/ws/ticket', r => r.fulfill({ status: 403, json: { error: 'fixture' } }));
  await page.addInitScript(() => {
    const vv = new EventTarget();
    Object.defineProperty(window, 'visualViewport', { value: vv });
  });
  await page.goto(base + '/terminal.html?id=fixture&token=fake');
  const fontSize = await page.locator('.xterm-helper-textarea').evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  assert.ok(fontSize >= 16, `Terminal input font must not trigger iOS focus zoom (got ${fontSize}px)`);
  const viewport = await page.locator('meta[name=viewport]').getAttribute('content');
  assert.doesNotMatch(viewport, /maximum-scale|user-scalable/i);
  const keyboardLayout = scale => page.evaluate(scale => {
    const vv = window.visualViewport;
    Object.assign(vv, { height: innerHeight - 300, offsetTop: 50, scale });
    vv.dispatchEvent(new Event('resize'));
    return document.getElementById('wrap').classList.contains('kb');
  }, scale);
  assert.equal(await keyboardLayout(1), true, 'keyboard still shrinks the terminal');
  assert.equal(await keyboardLayout(2), false, 'pinching must not trigger keyboard layout');
});
