// Made-up sessions, asks and notes for the wide layout (wide.e2e.mjs). Every request that is not a
// read is written down in `posts` and answered with nothing: a test can say that no key sent anything.
import { startMockApi, openApp, launchBrowser, withDefaults } from './harness.mjs';

const min = 60, now = () => Date.now() / 1000;
const PROSE = 'The export reads every row once and writes it in the order it came in. That is why a page that is turned while it runs shows a row twice, and sometimes leaves one out. ';
export const SESSIONS = () => [
  { id: 's1', title: 'garden-planner', group: 'hobby', tool: 'claude', lastReply: 'The sowing calendar now follows the chosen region.', working: false, lastActivity: now() - 10 * min, needsAttention: true, capabilities: { ask: true, images: true }, ctx: { pct: 41, tokens: 410000, window: 1000000, model: 'Opus', asOf: now() - 30 } },
  { id: 's2', title: 'recipe-import', group: 'hobby', tool: 'codex', lastReply: '', working: true, activity: 'Reading (2m 12s)', currentTool: 'Bash(go test ./...)', lastActivity: now() - 5, capabilities: { ask: true, steer: true, interrupt: true } },
  { id: 's3', title: 'photo-index', group: 'archive', tool: 'claude', lastReply: 'All 1,204 pictures have a date now.', working: false, lastActivity: now() - 3 * 3600, capabilities: { ask: true, images: true } },
  { id: 's4', title: 'train-times', group: 'tools', tool: 'claude', lastReply: 'The timetable is read again every hour.', working: false, lastActivity: now() - 5 * 3600, capabilities: { ask: true } },
  { id: 's5', title: 'choir-website', group: 'tools', tool: 'claude', lastReply: 'The agenda page is ready to look at.', working: false, lastActivity: now() - 9 * 3600, capabilities: { ask: true } },
  { id: 's6', title: 'book-list', group: 'archive', tool: 'claude', lastReply: 'Sorted by author.', working: false, lastActivity: now() - 20 * 3600, capabilities: { ask: true } },
];
const HISTORY = () => [
  { role: 'user', content: 'why does the export show a row twice?', ts: now() - 20 * min },
  { role: 'reply', content: PROSE.repeat(2) + '\n\n## What I would change\n- Sort by a fixed key before the first page\n- Keep that key in the link to the next page\n\n```go\nrows := db.Query("select id, name from plants order by id")\n```\n\n**Shall I make that change?**', ts: now() - 18 * min },
  { role: 'user', content: 'yes, and add a test for it', ts: now() - 12 * min },
  { role: 'reply', content: 'Done, see notes/export.md. The test turns a page while the export runs and counts the rows: 400 in, 400 out.', ts: now() - 10 * min },
];
const light = (reply, label, more) => ({ reply, label, heavy: false, ...more });
export const ASKS = {
  'calendar-view': { title: 'Which view opens first in the calendar?', detail: '**Now: pick one, one minute.** ' + PROSE + '\n\nMy advice is `month`: it is what you open most.\n1. `month`: the whole month.\n2. `week`: seven days, larger.\n**Never both: the page then loads twice.**\n\n' + PROSE.repeat(2), choices: [light('month', 'The month', { advice: true }), light('week', 'The week')] },
  'old-photos': { title: 'Keep the pictures without a date?', detail: 'There are 31 of them.\n\n' + PROSE, choices: [light('keep', 'Keep them'), { reply: 'remove', label: 'Remove them', heavy: true }] },
  'test-run': { title: 'Run the long test tonight?', detail: 'It takes 40 minutes. ' + PROSE, choices: [light('tonight', 'Tonight'), light('weekend', 'In the weekend')] },
  'name-it': { title: 'What should the new page be called?', detail: 'One or two words, please.' },
  'seed-list': { title: 'Order the seeds?', detail: 'The shop opens on Monday.', hold: 'the shop is closed until Monday', choices: [light('order', 'Order')] },
};
const PERMISSION = { pending: true, kind: 'approval', id: 'att-1', text: 'Bash command\n\n  npm run export -- --all --sorted --into build/plants.csv\n\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don\'t ask again for npm run export\n  3. No, and say what to do differently (esc)', actions: ['approve-once', 'approve-prefix', 'decline'] };
const NOTES = () => [
  { id: 'n1', title: 'photo-index', kind: 'reply', at: Math.round((now() - 30 * min) * 1000), sessionId: 's3', body: PROSE.repeat(2) },
  { id: 'n2', title: 'train-times', kind: 'reply', at: Math.round((now() - 50 * min) * 1000), sessionId: 's4', body: 'The timetable is read again every hour.' },
  { id: 'n3', title: 'deck-remote', kind: 'test', at: Math.round((now() - 90 * min) * 1000), body: 'Test push' },
];

// open(t, {width, height}) -> { page, ctx, posts, asked, errors, base, browser }. act: false is a device
// that may only read; pending: garden-planner asks for a permission.
export async function open(t, size, { act = true, url = '/', touch = true, context = {}, fixed = 0, pending = false } = {}) {
  const base = await startMockApi(t);
  const browser = await launchBrowser(); t.after(() => browser.close());
  const ctx = withDefaults(await browser.newContext({ viewport: size, hasTouch: touch, serviceWorkers: 'block', reducedMotion: 'reduce', ...context }));
  await ctx.addInitScript(() => localStorage.setItem('deck_remote_token', 'fake'));
  const page = await ctx.newPage();
  if (fixed) await page.clock.setFixedTime(fixed); // for pictures that are compared
  const posts = [], errors = [], asked = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/api/**', async (r) => {
    const q = r.request(), u = new URL(q.url()), p = u.pathname, json = (j) => r.fulfill({ json: j });
    if (q.method() !== 'GET') { if (!/\/(presence|focus|seen|phonelog)/.test(p)) posts.push(p); return json({ ok: true }); }
    if (p === '/api/rc/events') return r.continue();
    if (p === '/api/rc/sessions') return json({ sessions: SESSIONS() });
    if (p === '/api/rc/history') return json({ messages: Number(u.searchParams.get('offset')) ? [] : HISTORY(), hasMore: false });
    if (p === '/api/rc/activity') { const s = SESSIONS().find((x) => x.id === u.searchParams.get('id')) || {}; return json({ working: s.working, activity: s.activity, currentTool: s.currentTool }); }
    if (p === '/api/rc/attention') return json(pending && u.searchParams.get('id') === 's1' ? { ...PERMISSION, obs: 1 } : { pending: false, obs: 1 });
    if (p === '/api/rc/notifications') return json({ notifications: NOTES() });
    if (p === '/api/rc/profiles') return json({ profiles: [{ name: 'default', isDefault: true }], current: 'default', proxyProfile: 'default' });
    if (p === '/api/rc/tower/whoami') return json({ actions_enabled: true, act, caps: [], host: 'workshop' });
    if (p === '/api/rc/tower/model') return json({ model: { generated_at: new Date(now() * 1000).toISOString(), header: 'made-up list', sections: [
      { id: 'waiting', title: 'WAITING ON YOU', count: Object.keys(ASKS).length, items: Object.entries(ASKS).map(([id, a]) => ({ kind: 'ask', id, key: 'ask:' + id, status: id === 'test-run' ? 'urgent' : 'waiting', fold_ok: true, summary: a.title, hold: a.hold || '', blocks: a.detail.split('\n').filter(Boolean).map((t) => ({ k: 'p', t })), ...(a.choices ? { choices: a.choices, choices_rev: 'r1' } : {}) })) },
      { id: 'flight', title: 'IN FLIGHT', count: 0, items: [] },
    ] } });
    if (p === '/api/rc/tower/card') {
      const id = u.searchParams.get('ask'), a = ASKS[id]; asked.push(id);
      return json({ ask: id, title: a.title, text: '', detail: a.detail, items: [], pages: [], choices: a.choices || [], choices_rev: a.choices ? 'r1' : '', hold: a.hold || '', hold_label: '', card_rev: 'c-' + id, host: 'workshop', generated_at: new Date(now() * 1000).toISOString() });
    }
    if (p === '/api/rc/doc') return json({ path: '/home/me/notes/export.md', content: '# Export\n\n' + PROSE, mtime: 0, size: 200 });
    if (p === '/api/rc/tower') return json({ enabled: true, choice_sends: {}, overview: { generated_at: new Date(now() * 1000).toISOString(), counts: { waiting: Object.keys(ASKS).length }, waiting: Object.entries(ASKS).map(([id, a]) => ({ id, text: a.title, detail: a.detail, hold: a.hold, choices: a.choices, choices_rev: a.choices ? 'r1' : undefined })) } });
    return json({});
  });
  await openApp(page, base + url, '.card[data-id="s1"]');
  await page.locator('#tabTower').waitFor({ state: 'visible' });
  return { page, ctx, posts, asked, errors, base, browser };
}
