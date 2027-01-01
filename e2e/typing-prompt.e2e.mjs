// A permission, or a question, that comes in while he types a long text: its buttons are in sight above
// the keyboard at once, next to what it is about, and his text, caret and keyboard stay as they were.
// Real page, UI fixture, no live sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockApi, openApp, launchBrowser, withDefaults } from './harness.mjs';

const LONG = Array.from({ length: 80 }, (_, i) => `Sentence ${i + 1} is here to make a long message.`).join(' ');
const shot = (page, name) => (process.env.E2E_SHOTS ? page.screenshot({ path: process.env.E2E_SHOTS + '/' + name + '.png' }) : null);
const permission = { pending: true, kind: 'approval', id: 'p1', actions: ['approve-once', 'approve-prefix', 'decline'],
  text: 'Bash command\n\n  make release --dry-run --verbose\n  Build everything once more\n\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and do not ask again\n  3. No' };
const q = (id, name, n = 3) => ({ id, header: name, question: `Which ${name} should it be for the next step of this work?`, options: Array.from({ length: n }, (_, i) => ({ label: `${name} ${i + 1}`, description: 'What it means, in one line of text.' })) });
const one = { pending: true, id: 'm1', kind: 'question', menuState: 'v1', actions: ['answer', 'dismiss'], questions: [q('q0', 'Colour')] };
const two = { ...one, id: 'm2', questions: [q('q0', 'Colour'), q('q1', 'Size')] };

async function typing(t, card, { text = LONG, width = 393, seen = 451 } = {}) {
  const base = await startMockApi(t);
  const browser = await launchBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 852 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  withDefaults(page.context());
  page.problems = []; page.on('pageerror', (e) => page.problems.push(e.message));
  await page.addInitScript(() => {
    const vv = new EventTarget(); Object.assign(vv, { height: innerHeight, offsetTop: 0, pageTop: 0, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: vv });
    window.keyboard = (height) => { vv.height = height; vv.dispatchEvent(new Event('resize')); };
    // The tap that was on its way to his text when the card came up, in the same moment.
    new MutationObserver(() => {
      const b = document.querySelector('.approve-card button');
      if (!b || window.slipped) return;
      window.slipped = 'on its way';
      setTimeout(() => {
        const touch = new Event('touchstart', { bubbles: true, cancelable: true });
        b.dispatchEvent(touch); b.click();
        window.slipped = touch.defaultPrevented ? 'held back' : 'let through';
      }, 0);
    }).observe(document, { childList: true, subtree: true });
    window.EventSource = class { constructor() { window.events = this; setTimeout(() => this.onopen?.({}), 0); } close() {} };
  });
  let live = { pending: false }, obs = 0;
  const posts = [];
  await page.route('**/api/rc/attention?*', (r) => r.fulfill({ json: { ...live, obs: ++obs } }));
  await page.route('**/api/rc/attention/respond*', (r) => {
    posts.push(r.request().postDataJSON()); live = { pending: false };
    return r.fulfill({ json: { responded: true, cleared: true } });
  });
  await openApp(page, base + '/?token=fake');
  await page.click('.card[data-id="s1"]');
  await page.locator('#sheet').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const ta = page.locator('#composerInput');
  await ta.focus();
  await ta.fill(text);
  await page.evaluate((h) => keyboard(h), seen);
  await page.waitForTimeout(700);
  live = card;
  await page.evaluate(() => events.onmessage({ data: JSON.stringify({ type: 'attention', sessionId: 's1' }) }));
  await page.locator('.approve-card').waitFor();
  await page.waitForTimeout(700);
  assert.equal(await page.evaluate(() => window.slipped), 'held back');
  assert.deepEqual(posts, [], 'a tap at the moment the card comes up answers nothing');
  return { page, posts };
}
// What a finger on the middle of each of these would hit, and whether all of it is in sight.
const look = (page, buttons) => page.evaluate((names) => {
  const box = (e) => { const r = e.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
  const all = [...document.querySelectorAll('.approve-card button, .approve-card a')];
  const ta = document.querySelector('#composerInput');
  return { seen: visualViewport.height, head: box(document.querySelector('.sheet-head')).bottom, send: box(document.querySelector('.send-btn')),
    card: box(document.querySelector('.approve-card')), text: box(ta), line: parseFloat(getComputedStyle(ta).lineHeight),
    fromEnd: ta.scrollHeight - ta.scrollTop - ta.clientHeight, caret: ta.selectionStart, length: ta.value.length, focus: document.activeElement === ta,
    buttons: names.map((n) => { const b = all.find((x) => x.textContent.startsWith(n)); if (!b) return { n }; const r = box(b); const hit = document.elementFromPoint(r.x, r.y); return { n, ...r, hit: !!hit && (hit === b || b.contains(hit)) }; }) };
}, buttons);
function inSight(g, what) {
  for (const b of g.buttons) {
    assert.ok(b.top >= g.card.top && b.bottom <= g.card.bottom && b.bottom <= g.text.top, `${what}: “${b.n}” is in sight: ${JSON.stringify(b)} in ${JSON.stringify(g.card)}`);
    assert.equal(b.hit, true, `${what}: a tap on “${b.n}” hits it`);
    assert.ok(b.bottom - b.top >= 44, `${what}: “${b.n}” is as high as a finger`);
  }
  assert.ok(g.card.top >= g.head - 1, `${what}: the card starts below the header`);
  assert.ok(g.send.bottom <= g.seen, `${what}: Send stays in reach`);
  assert.ok(g.text.bottom - g.text.top >= 1.9 * g.line, `${what}: two lines of his text stay readable`);
}

test('a permission while he types a long text: what it is, Decline and Approve are in sight', { timeout: 60000 }, async (t) => {
  for (const [width, seen] of [[393, 451], [375, 400]]) {
    const { page, posts } = await typing(t, permission, { width, seen });
    await shot(page, `typing-permission-${width}`);
    const g = await look(page, ['Decline', 'Hold to approve']);
    inSight(g, width + ' wide');
    assert.deepEqual([g.focus, g.caret], [true, LONG.length], 'keyboard and caret as they were');
    assert.ok(g.fromEnd <= 2, 'the end of his text stays in view');
    const what = await page.locator('.approve-cmd').evaluate((e) => { const r = e.getBoundingClientRect(), c = e.closest('.approve-card').getBoundingClientRect(); return r.top >= c.top && r.bottom <= c.bottom && e.textContent; });
    assert.match(String(what), /make release/, 'and so is the command');
    await page.getByRole('button', { name: 'Decline' }).tap();
    await page.locator('.approve-card').waitFor({ state: 'detached' });
    assert.deepEqual(posts.map((p) => p.action), ['decline']);
    assert.equal(await page.locator('#composerInput').inputValue(), LONG, 'his text is still there');
    await page.locator('#composerInput').focus();
    await page.waitForTimeout(100);
    assert.ok(await page.locator('#composerInput').evaluate((e) => e.clientHeight) > 120, 'and the text has its room again');
    assert.deepEqual(page.problems, []);
  }
});

test('questions while he types a long text: the question, Submit and the way out are in sight', { timeout: 60000 }, async (t) => {
  for (const [name, card, buttons] of [['one', one, ['Dismiss', 'Send other answer']], ['two', two, ['Dismiss', 'Submit answers']]]) {
    const { page, posts } = await typing(t, card);
    await shot(page, 'typing-question-' + name);
    const g = await look(page, buttons);
    inSight(g, name);
    const asked = await page.locator('.question-text').first().evaluate((e) => e.getBoundingClientRect().bottom);
    assert.ok(asked <= g.buttons[0].top, 'the question itself is above them');
    // the answers are reached by scrolling inside the card, and a tap there counts
    await page.locator('.question-option').nth(1).evaluate((e) => e.scrollIntoView({ block: 'center' }));
    inSight(await look(page, buttons), name + ', scrolled');
    await page.locator('.question-option').nth(1).tap();
    if (name === 'two') assert.equal(await page.locator('input[name=q0]').nth(1).isChecked(), true);
    else { await page.locator('.approve-card').waitFor({ state: 'detached' }); assert.equal(posts[0].answers[0].answer, 'Colour 2'); }
    assert.deepEqual(page.problems, []);
  }
});
