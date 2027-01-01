// End-to-end: the input row of a runner file (web/runner.js) in a real browser, at two phone widths: the box that grows,
// the eye of a hidden field, pasted lines, and the sheet above an open keyboard. The page and its CSS are the real ones;
// tower's answers are stubbed in the page. The keyboard is a stand-in too (a shorter visualViewport): no headless browser
// has one. SHOTS=<dir> also writes two screenshots. All data is made up.
import test from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { launchBrowser, startMockApi, withDefaults, openApp } from './harness.mjs';

const SECRET = 'Made-up Code 4711 xyz';
const LONG = 'A made-up answer that is long enough to wrap: the blue box stands on the second shelf, behind the red one, and the label on it says nothing at all.';

function stub() {
  const RUN = 'ask1:0:bbbbbbbb:r1';
  const top = {
    ask: 'ask1', status: 'open', arm_device: 'dev1', runner_device: 'phone', items: [{ index: 0, class: 'mut', run: { id: RUN, state: 'running', rc: null } }],
    seq: { title: 'Say hello', rev: '50b7656d9999e475', sig: 'ok', pointer: 0, state: 'running', steps: [{ index: 0, title: 's' }] },
    runner: { kind: 'file', line: '/usr/bin/bash /home/op/a.sh', here: 'testbox', mode: 'faceid', policy: { ok: true }, file: 'ok', needs_arm: false, look_first: false, phone_steps: [0], laptop_steps: [],
      elevation: { state: 'elevated', id: 'e1', device: 'dev1', exp: 4102444800 },
      source: { kind: 'file', v: 2, copy: 'locked', host: 'testbox', path: '/home/op/a.sh', sha256: 'e'.repeat(64), interpreter: 'bash', args: [], files: [{ name: 'a.sh', sha256: 'a'.repeat(64), size: 4 }], rerun: 'no',
        about: { goal: 'g', eta: '5 s', asks: 'the code of the test box', reader: 'b', report: { path: '/r', sha256: 'd'.repeat(64) }, undo: 'nothing' } } },
  };
  let n = 0;
  window.calls = [];
  const real = window.fetch.bind(window);
  window.fetch = (u, o) => (String(u).includes('run/stream') ? Promise.resolve(new Response(new ReadableStream({}))) : real(u, o));
  window.ask = (secret, text) => { window.q = { ticket: (++n).toString(16).padStart(32, '0'), state: 'waits', secret, text, open: true }; };
  window.ask(true, 'Code of the test box:');
  const el = (tag, cls, words) => { const e = document.createElement(tag); if (cls) e.className = cls; if (words != null) e.textContent = words; return e; };
  const api = async (method, url, body) => {
    if (url.includes('verify')) return top;
    if (url.includes('runner/gate')) return { pending: false, input_route: true, running: { step: 0, id: RUN, since: 1798828000, until: 4102444800, input: window.q } };
    window.calls.push(JSON.parse(JSON.stringify(body)));
    return { ok: true };
  };
  window.DeckRunner.mount({ api, el, toast() {}, authHeaders: () => ({}), R: window.DeckRunBang }).open('ask1');
}

test('the input row on a phone', async (t) => {
  const base = await startMockApi(t);
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const [width, height, keys] of [[375, 667, 336], [430, 932, 346]]) {
    await t.test(width + ' wide', async (t) => {
      const ctx = withDefaults(await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true, serviceWorkers: 'block' }));
      t.after(() => ctx.close());
      const engine = browser.browserType().name();
      if (engine === 'chromium') await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
      const page = await ctx.newPage();
      const problems = [];
      page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) problems.push(m.text()); });
      page.on('pageerror', (e) => problems.push(e.message));
      await openApp(page, base + '/?token=fake');
      await page.evaluate(stub);
      const sheet = page.locator('.rmsheet');
      const rm = (k) => sheet.locator('[data-rm="' + k + '"]');
      const field = rm('ask-input');
      const eye = rm('ask-eye');
      await field.waitFor();
      const state = () => field.evaluate((e) => ({ tag: e.tagName, type: e.type, value: e.value, focus: document.activeElement === e, at: e.selectionStart, to: e.selectionEnd, height: Math.round(e.getBoundingClientRect().height), font: parseFloat(getComputedStyle(e).fontSize), wide: e.scrollWidth > e.clientWidth }));
      const calls = () => page.evaluate(() => window.calls.filter((c) => 'text' in c).map((c) => c.text));
      const ask = async (secret, text) => {
        await page.evaluate(([s, x]) => window.ask(s, x), [secret, text]);
        await sheet.locator('[data-rm="ask-text"]', { hasText: text }).waitFor();
        await page.waitForFunction(() => !document.querySelector('[data-rm="ask-send"]').disabled);
      };
      const paste = async (text) => {
        if (engine !== 'chromium') return page.keyboard.insertText(text);
        await page.evaluate((x) => navigator.clipboard.writeText(x), text);
        await page.keyboard.press('ControlOrMeta+V');
      };
      const shot = async (name) => { if (process.env.SHOTS && width === 430) await page.screenshot({ path: path.join(process.env.SHOTS, name + '.png') }); };
      // Send and Stop, each one whole and on top at its own middle, in the part of the page that the keys leave
      const inSight = async (high, when) => {
        for (const k of ['ask-send', 'stop']) {
          await page.waitForFunction(([key, h]) => {
            const b = document.querySelector('.rmsheet [data-rm="' + key + '"]'), r = b.getBoundingClientRect();
            return r.top >= 0 && r.bottom <= h + 0.5 && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b;
          }, [k, high], { timeout: 3000 }).catch(async () => assert.fail(when + ': ' + k + ' is out of sight ' + JSON.stringify(await rm(k).boundingBox()) + ' in ' + high));
        }
      };
      const keyboard = async (up) => page.evaluate((h) => {
        if (h) Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => h });
        else delete window.visualViewport.height;
        window.visualViewport.dispatchEvent(new Event('resize'));
      }, up ? height - keys : 0);

      // --- hidden: one tall line, full width, the eye inside it ---
      let s = await state();
      assert.deepStrictEqual([s.tag, s.type], ['INPUT', 'password']);
      const box = await field.boundingBox(), hit = await eye.boundingBox(), line = await rm('ask-under').boundingBox();
      assert.ok(box.height >= 48 && box.width >= line.width - 1 && s.font >= 16, JSON.stringify({ box, line, font: s.font }));
      assert.ok(hit.width >= 44 && hit.height >= 44 && hit.x >= box.x && hit.x + hit.width <= box.x + box.width && hit.y >= box.y && hit.y + hit.height <= box.y + box.height, JSON.stringify({ box, hit }));
      await field.tap();
      await page.keyboard.type(SECRET);
      for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft');
      const before = await state();
      await eye.tap();
      s = await state();
      assert.deepStrictEqual([s.type, s.value, s.focus, s.at, s.to], ['text', SECRET, true, before.at, before.to], 'shown: same text, same cursor, the field keeps the focus');
      assert.strictEqual(await page.getByRole('button', { name: 'Hide what I typed', pressed: true }).count(), 1);
      await page.waitForFunction(() => !document.querySelector('.rbeye.pressed')); // the press shows for a moment
      await shot('2-hidden-eye-open');
      await eye.tap();
      s = await state();
      assert.deepStrictEqual([s.type, s.value, s.focus, s.at], ['password', SECRET, true, before.at]);
      assert.strictEqual(await page.getByRole('button', { name: 'Show what I typed', pressed: false }).count(), 1);
      await eye.tap();
      await rm('ask-send').tap();
      await page.waitForFunction(() => window.calls.length === 1);
      assert.deepStrictEqual(await calls(), [SECRET]);
      s = await state();
      assert.deepStrictEqual([s.type, s.value], ['password', '']);

      // the page goes to the background with the eye open
      await ask(true, 'Second code:');
      await field.tap();
      await page.keyboard.type(SECRET);
      await eye.tap();
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.visibilityState;
      });
      s = await state();
      assert.deepStrictEqual([s.type, s.value], ['password', '']);

      // pasted lines into the hidden row: said, and none of them in the value
      await field.tap();
      await paste('abc\ndef');
      s = await state();
      if (engine === 'chromium') assert.match(await rm('ask-lines').textContent(), /more than one line/);
      assert.ok(!/[\r\n]/.test(s.value), JSON.stringify(s.value));
      await field.fill('');

      await field.evaluate((e) => e.blur());
      await keyboard(true);
      assert.strictEqual(await page.locator('.rbback.rmkb').count(), 0, 'keys up for something else: the sheet stays as it was');
      await field.tap();
      await inSight(height - keys, 'hidden question, keyboard up');
      await keyboard(false);

      // --- shows: a box of two lines that grows to five and wraps ---
      await ask(false, 'Where does it stand?');
      s = await state();
      assert.deepStrictEqual([s.tag, await eye.isVisible()], ['TEXTAREA', false]);
      const two = s.height;
      assert.ok(two >= 70 && two <= 90 && s.font >= 16, 'two lines: ' + two);
      await field.tap();
      await page.keyboard.type(LONG);
      await page.keyboard.press('Enter');
      await page.keyboard.press('Shift+Enter');
      s = await state();
      assert.strictEqual(s.value, LONG, 'Enter put no line break in it');
      assert.ok(s.height > two && s.height <= 148 && !s.wide, 'grown and wrapped: ' + JSON.stringify(s));
      await page.evaluate(() => { document.querySelector('.rmsheet [data-rm="ask-msg"]').textContent = ''; });
      await shot('1-normal-long-answer');
      await page.keyboard.type(' ' + LONG + ' ' + LONG);
      assert.strictEqual((await state()).height, 148, 'about five lines, then it scrolls');
      await keyboard(true);
      await inSight(height - keys, 'long answer, keyboard up');
      await keyboard(false);
      assert.strictEqual(await page.locator('.rbback').evaluate((e) => e.style.height + e.style.top), '', 'the sheet is as before');
      await rm('ask-send').tap();
      await page.waitForFunction(() => window.calls.length === 2);
      assert.strictEqual((await calls())[1], LONG + ' ' + LONG + ' ' + LONG);
      s = await state();
      assert.deepStrictEqual([s.value, s.height], ['', two]);

      // typed with the keys already up: the box grows, Send stays in sight, and the whole box too
      await ask(false, 'And while the keys are up?');
      await field.tap();
      await keyboard(true);
      await page.keyboard.type(LONG + ' ' + LONG);
      await inSight(height - keys, 'typing, keyboard up');
      assert.ok(await field.evaluate((e) => { const r = e.getBoundingClientRect(), d = e.closest('.rmdetail').getBoundingClientRect(); return r.top >= d.top - 0.5 && r.bottom <= d.bottom + 0.5; }), 'the whole box stays in sight while he types');
      await keyboard(false);
      await field.fill('');

      // the keys go and no resize says so (iOS leaves the last one out): leaving the field gives the page back
      await field.tap();
      await keyboard(true);
      await page.locator('.rbback.rmkb').waitFor();
      await page.waitForTimeout(700); // past the late fits of an opening keyboard
      await page.evaluate(() => { delete window.visualViewport.height; });
      await field.evaluate((e) => e.blur());
      await page.locator('.rbback:not(.rmkb)').waitFor({ timeout: 3000 });
      assert.strictEqual(await page.locator('.rbback').evaluate((e) => e.style.height + e.style.top), '');

      // a pasted text of two lines
      await ask(false, 'And the note?');
      await field.tap();
      await keyboard(true);
      await page.locator('.rbback.rmkb').waitFor();
      await page.waitForTimeout(700); // past the late fits of an opening keyboard
      await paste('first line\nsecond line');
      assert.match(await rm('ask-lines').textContent(), /This has 2 lines/);
      await inSight(height - keys, 'two lines, keyboard up');
      await rm('ask-send').tap();
      assert.match(await rm('ask-msg').textContent(), /^Not sent: /);
      assert.deepStrictEqual([(await calls()).length, (await state()).value], [2, 'first line\nsecond line']);
      await field.tap();
      await rm('ask-join').tap();
      s = await state();
      assert.deepStrictEqual([s.value, s.focus, await rm('ask-lines').isVisible()], ['first line second line', true, false]);
      await rm('ask-send').tap();
      await page.waitForFunction(() => window.calls.length === 3);
      assert.strictEqual((await calls())[2], 'first line second line');
      await keyboard(false);

      // the sheet closes with the eye open
      await ask(true, 'Last code:');
      await field.tap();
      await page.keyboard.type(SECRET);
      await eye.tap();
      await sheet.getByRole('button', { name: 'Hide', exact: true }).tap();
      await page.locator('.rmpill').tap();
      s = await state();
      assert.deepStrictEqual([s.type, s.value], ['password', '']);
      assert.deepStrictEqual(problems, []);
    });
  }
});
