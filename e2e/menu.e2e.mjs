// Browser/HTTP boundary against the local mock only. No terminal connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockApi, openApp, launchBrowser, withDefaults } from './harness.mjs';

const question = (id, name) => ({ id, header: name, question: `Choose ${name}`, options: [{ label: 'One' }, { label: 'Two' }] });
const menu = { pending: true, id: 'm1', kind: 'question', menuState: 'v1', actions: ['answer', 'dismiss'], questions: [question('q0', 'First')] };
async function openMenu(t, initial, respond) {
  const base = await startMockApi(t);
  const browser = await launchBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 680 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  withDefaults(page.context());
  await page.addInitScript(() => {
    window.EventSource = class {
      constructor() { window.menuEvents = this; setTimeout(() => this.onopen?.({}), 0); }
      close() {}
    };
  });
  let live = initial, obs = 0;
  const posts = [];
  await page.route('**/api/rc/attention?*', r => r.fulfill({ json: { ...live, obs: ++obs } }));
  await page.route('**/api/rc/attention/respond*', r => {
    const body = r.request().postDataJSON(); posts.push(body);
    const result = respond(body); live = result.next;
    return r.fulfill({ status: result.status || 200, json: result.reply });
  });
  await openApp(page, base + '/?token=fake'); await page.locator('.card[data-id="s1"]').tap();
  await page.locator('.question-card').waitFor();
  return { page, posts };
}
const closed = { next: { pending: false }, reply: { responded: true, cleared: true } };

test('single question: an entire native option button sends the selected row once', async t => {
  const { page, posts } = await openMenu(t, menu, () => closed);
  const two = page.getByRole('button', { name: 'Two', exact: true });
  const style = await two.evaluate(b => { const s = getComputedStyle(b); return [s.userSelect || s.webkitUserSelect, s.webkitTouchCallout]; });
  assert.equal(style[0], 'none');
  if (style[1]) assert.equal(style[1], 'none');
  await two.tap(); await page.locator('.question-card').waitFor({ state: 'detached' });
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].answers, [{ id: 'q0', answer: 'Two' }]);
  assert.equal(posts[0].menuState, 'v1');
});

test('unsupported menu: draft survives guarded Esc and Send waits for clearance', async t => {
  const { page, posts } = await openMenu(t, { ...menu, readOnly: true, actions: ['dismiss'] }, () => closed);
  assert.equal(await page.getByRole('link', { name: 'Answer in terminal' }).getAttribute('href'), '/terminal.html?id=s1');
  await page.locator('#composerInput').fill('after the menu');
  assert.equal(await page.locator('.send-btn').isDisabled(), true);
  await page.getByRole('button', { name: 'Dismiss (Esc)' }).tap();
  await page.locator('.question-card').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#composerInput').inputValue(), 'after the menu');
  assert.equal(await page.locator('.send-btn').isEnabled(), true);
  assert.equal(posts.length, 1); assert.equal(posts[0].action, 'dismiss');
});

test('two answers entered: same request becomes a review with reachable Submit; follow-up sends', async t => {
  const form = { ...menu, questions: [...menu.questions, question('q1', 'Second')] };
  const review = { ...form, menuState: 'review', text: 'First → Two\nSecond → One', actions: ['submit', 'dismiss'] };
  const { page, posts } = await openMenu(t, form, body => body.action === 'submit' ? closed :
    { status: 409, reply: { error: 'walk stopped on review', done: 2, total: 2 }, next: review });
  await page.locator('input[name=q0][value=Two]').check();
  await page.locator('input[name=q1][value=One]').check();
  const submit = page.getByRole('button', { name: 'Submit answers' });
  assert.equal(await submit.evaluate(b => !b.closest('.approve-body') && b.form.id === 'questionForm'), true);
  await submit.tap();
  await page.getByText('First → Two', { exact: false }).waitFor();
  await submit.tap();
  await page.locator('.question-card').waitFor({ state: 'detached' });
  assert.deepEqual(posts.map(p => [p.action, p.menuState]), [['answer', 'v1'], ['submit', 'review']]);
  assert.deepEqual(posts[0].answers, [{ id: 'q0', answer: 'Two' }, { id: 'q1', answer: 'One' }]);
  // A fast host can send delivery progress before the POST receipt arrives.
  await page.route('**/api/rc/ask?*', async r => {
    const { requestId } = r.request().postDataJSON(); // made by the page, echoed by the server
    await page.evaluate(id => window.menuEvents.onmessage({ data: JSON.stringify({ type: 'ask-state', sessionId: 's1', requestId: id, sendId: 's-follow', state: 'delivered' }) }), requestId);
    await r.fulfill({ status: 202, json: { requestId } });
  });
  const sent = page.waitForRequest(r => new URL(r.url()).pathname === '/api/rc/ask' && r.method() === 'POST');
  await page.locator('#composerInput').fill('follow up'); await page.locator('.send-btn').tap();
  assert.equal((await sent).postDataJSON().text, 'follow up');
  await page.locator('#convo').getByText(/landed/).waitFor();
});

test('a menu that is known one page at a time: each answer brings the next page, then the review sends them', async t => {
  const shot = name => process.env.E2E_SHOTS && page.screenshot({ path: process.env.E2E_SHOTS + '/' + name + '.png' });
  const of = (state, header, q, options, multiSelect) => ({ pending: true, id: 'claude-pages-1', kind: 'question', menuState: state, actions: ['answer', 'dismiss'],
    questions: [{ id: 'q0', header, question: q, multiSelect, options: options.map(label => ({ label, description: 'What it means.' })) }] });
  const pages = { p1: of('p1', 'Colour · Extras', 'Which colour do you want?', ['Red', 'Blue']), p2: of('p2', 'Colour ✔ · Extras', 'Pick several?', ['One', 'Two', 'Three'], true),
    review: { pending: true, id: 'claude-pages-1', kind: 'question', menuState: 'review', text: 'Colour:  Blue\n  Extras:  One, Three', actions: ['submit', 'dismiss'] } };
  const on = { responded: true, reason: '✓ answered; the menu goes on' };
  const { page, posts } = await openMenu(t, pages.p1, b => b.action === 'submit' ? closed : { next: b.menuState === 'p1' ? pages.p2 : pages.review, reply: on });
  await shot('menu-page');
  await page.getByRole('button', { name: /^Blue/ }).tap();
  await page.getByText('Pick several?').waitFor();
  await page.locator('input[type=checkbox]').nth(0).check(); await page.locator('input[type=checkbox]').nth(2).check();
  await page.getByRole('button', { name: 'Submit answers' }).tap();
  await page.getByText('Extras:  One, Three').waitFor();
  await shot('menu-review');
  await page.getByRole('button', { name: 'Submit answers' }).tap();
  await page.locator('.question-card').waitFor({ state: 'detached' });
  assert.deepEqual(posts.map(p => [p.action, p.menuState, p.answers]), [['answer', 'p1', [{ id: 'q0', answer: 'Blue' }]], ['answer', 'p2', [{ id: 'q0', options: [1, 3], answer: '' }]], ['submit', 'review', []]]);
  assert.equal(await page.getByText('the menu goes on').count(), 2);
});

test('a menu in a form that is not known: the card says so, and has the way to the terminal and no other button', async t => {
  const why = 'deck-remote does not know this form of Claude\'s menu, so it sends no keys. Answer it in the terminal.';
  const { page, posts } = await openMenu(t, { pending: true, id: 'u1', kind: 'question', readOnly: true, readOnlyReason: why,
    questions: [{ id: 'q0', header: 'Claude waits for a choice', question: 'Would you like to proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }] }, () => closed);
  await page.getByText(why).waitFor();
  if (process.env.E2E_SHOTS) await page.screenshot({ path: process.env.E2E_SHOTS + '/menu-unknown.png' });
  assert.equal(await page.locator('.question-card button').count(), 0);
  assert.equal(await page.getByRole('link', { name: 'Answer in terminal' }).getAttribute('href'), '/terminal.html?id=s1');
  assert.deepEqual(posts, []);
});
