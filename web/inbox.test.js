// Run: node --test web/
// Drives the real app.js against a minimal stub DOM to exercise the inbox
// "Mark all read" cursor (localStorage; there is no server-side read state).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function makeEnv(notifs, seenAt, routes) {
  const store = new Map([['deck_remote_token', 't']]);
  if (seenAt != null) store.set('dr-inbox-seen-at', String(seenAt));
  const listeners = new Map(); // selector -> {event -> fn}
  const els = new Map();
  const docLs = {};
  const mkEl = (sel) => {
    const e = {
      sel, hidden: false, value: '', textContent: '', className: '', dataset: {}, children: [], style: {}, _ls: {}, _html: '',
      get innerHTML() { return this._html; }, set innerHTML(v) { this._html = v; this.children = []; },
      classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
      addEventListener(ev, fn) { this._ls[ev] = fn; if (!listeners.has(sel)) listeners.set(sel, {}); listeners.get(sel)[ev] = fn; },
      removeEventListener() {}, append(...c) { this.children.push(...c); }, appendChild(c) { this.children.push(c); return c; },
      querySelector: s => s === '#sheetCheckPerm' || s === '#approvalActions' ? get(s) : mkEl('q'), querySelectorAll: () => [], remove() {}, focus() {}, scrollIntoView() {},
      closest: () => null, setAttribute() {}, getAttribute: () => null,
    };
    return e;
  };
  const get = (sel) => { if (!els.has(sel)) els.set(sel, mkEl(sel)); return els.get(sel); };
  const document = {
    querySelector: get, querySelectorAll: () => [], createElement: () => mkEl('new'), createTextNode: (t) => ({ textContent: String(t), children: [] }), addEventListener(ev, fn) { (docLs[ev] = docLs[ev] || []).push(fn); },
    body: mkEl('body'), documentElement: mkEl('html'), visibilityState: 'visible', getElementById: get,
  };
  const win = { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  const fetch = async (url, opts) => {
    const u = String(url);
    let body = u.includes('/api/rc/notifications') ? { notifications: notifs } :
      u.includes('/api/rc/sessions') ? { sessions: [] } :
      u === '/api/rc/tower' ? { enabled: false } : {};
    if (routes) { const r = await routes(u, opts || {}); if (r !== undefined) body = r; }
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body, body: null };
  };
  const ctx = {
    document, window: win, localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { serviceWorker: { addEventListener() {}, register: async () => ({}), ready: new Promise(() => {}) }, clipboard: {} }, location: { href: 'http://x/', origin: 'http://x', search: '', hash: '', pathname: '/' },
    history: { replaceState() {} }, fetch, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    URL, URLSearchParams, EventSource: function () { this.readyState = 1; this.close = () => { this.readyState = 2; }; Promise.resolve().then(() => { if (this.readyState === 1 && this.onopen) this.onopen(); }); }, WebSocket: function () { this.close = () => {}; },
    DeckRecovery: require('./recovery.js'), DeckNetwork: require('./network.js'), DeckGestures: { wireSwipeDismiss: () => () => {} }, DeckMarkdown: Object.assign({}, require('./markdown.js'), { render: (s) => String(s) }), DeckThread: {}, DeckPulse: require('./pulse.js'), DeckPair: require('./pair.js'), DeckVersion: require('./version.js'), DeckDrafts: require('./towerdraft.js'), DeckTaps: require('./taps.js'), DeckChoices: require('./choices.js'), Notification: { permission: 'default' },
    confirm: () => true, requestAnimationFrame: (f) => f(), AbortController, Date, Promise, JSON, Math, Set, Map, Array, Object, String, Number, Error,
  };
  ctx.window = Object.assign(win, ctx);
  ctx.self = ctx.globalThis = ctx.window;
  return { ctx, store, listeners, els, mkEl, docLs };
}

test('Terminal fallback navigates without exposing the stored bearer', async () => {
  const env = makeEnv([], null);
  const token = 'terminal-fallback-fixture-secret';
  env.store.set('deck_remote_token', token);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx);
  await new Promise((resolve) => setImmediate(resolve));
  let prevented = false;
  env.listeners.get('#escapeTerm').click({ preventDefault() { prevented = true; } });
  assert.strictEqual(prevented, true);
  assert.strictEqual(env.ctx.location.href, '/');
  assert.strictEqual(env.store.get('deck_remote_token'), token, 'authentication remains in localStorage');
});

test('Mark all read moves the cursor to the newest notification and clears the badge', async () => {
  const notifs = [{ id: 'c', at: 3000, kind: 'reply' }, { id: 'b', at: 2000, kind: 'approval' }, { id: 'a', at: 1000, kind: 'reply' }];
  const env = makeEnv(notifs, 1500);
  vm.createContext(env.ctx);
  const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  vm.runInContext(src, env.ctx, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 50));
  const badge = env.els.get('#inboxBadge');
  assert.ok(badge, 'inbox badge element was queried');
  assert.strictEqual(badge.textContent, '2', 'two items are newer than the seen cursor');
  env.listeners.get('#inboxMarkRead').click();
  assert.strictEqual(env.store.get('dr-inbox-seen-at'), '3000');
  assert.strictEqual(badge.hidden, true);
});

test('Mark all read also covers entries whose `at` is later than the newest-arrived one (clock stepped back)', async () => {
  // newest-first by arrival, but the server clock went backwards: the oldest entry carries the largest `at`.
  const notifs = [{ id: 'c', at: 2000, kind: 'reply' }, { id: 'b', at: 5000, kind: 'reply' }, { id: 'a', at: 1000, kind: 'reply' }];
  const env = makeEnv(notifs, 500);
  vm.createContext(env.ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 50));
  const badge = env.els.get('#inboxBadge');
  assert.strictEqual(badge.textContent, '3');
  env.listeners.get('#inboxMarkRead').click();
  assert.strictEqual(env.store.get('dr-inbox-seen-at'), '5000');
  assert.strictEqual(badge.hidden, true, 'no entry may stay unread after Mark all read');
});

function walk(n, fn) { fn(n); (n.children || []).forEach((c) => c && typeof c === 'object' && walk(c, fn)); }

test('Tower tab: Queue with tower POSTs op=pick for the suggestion after a confirm; declining sends nothing', async () => {
  const model = {
    header: 'TOWER 17:35Z', generated_at: new Date().toISOString(), palette: { sec: { fg: '#87d7ff', bold: true } }, legend: [],
    sections: [
      { id: 'waiting', title: 'WAITING ON YOU', count: '1', urgent: 0, folded: null, items: [
        { kind: 'ask', id: 'hh-flux-pr', key: 'ask:hh-flux-pr', status: 'waiting', glyph: '◐', style: 'st_wait', fold_ok: true, confirm_ok: true, folded: { since: '2026-10-19T16:45:47Z' }, summary: 'merge the flux fix', blocks: [], bangs: [], head: 'x' }] },
      { id: 'suggested', title: 'SUGGESTED', count: '1', urgent: 0, folded: null, items: [
        { kind: 'suggest', id: 'sg1', key: 'suggest:sg1', status: 'suggest', glyph: '✦', style: 'st_suggest', title: 'Do the thing', prompt: 'p', why_blocks: [{ k: 'p', t: 'because' }], action_blocks: [], bangs: [], head: 'sg1' }] },
    ],
  };
  const posts = [];
  const env = makeEnv([], null, (u, opts) => {
    if (u.startsWith('/api/rc/tower/whoami')) return { actions_enabled: true, act: true };
    if (u.startsWith('/api/rc/tower/model')) return { enabled: true, actions: true, model };
    if (u.startsWith('/api/rc/tower/act')) { posts.push(JSON.parse(opts.body)); return { ok: true, msg: 'queued → tower' }; }
    if (u.startsWith('/api/rc/tower')) return { enabled: true, mtime: 'x', overview: { generated_at: model.generated_at, counts: { waiting: 1 } } };
    return undefined;
  });
  vm.createContext(env.ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 100));
  const list = env.els.get('#towerList');
  const btns = []; const heads = [];
  walk(list, (n) => { if (/\btbtn\b/.test(n.className)) btns.push(n); if (/tsechead/.test(n.className)) heads.push(n); });
  assert.strictEqual(heads.length, 2, 'both sections rendered');
  const queue = btns.find((b) => b.textContent === 'Queue with tower');
  assert.ok(queue, 'a Queue button exists for the suggestion');
  assert.ok(btns.some((b) => b.textContent === 'Dismiss'));
  let asked = '';
  env.ctx.confirm = (m) => { asked = m; return true; };
  queue._ls.click({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 50));
  assert.match(asked, /Do the thing/);
  assert.deepStrictEqual(posts, [{ op: 'pick', id: 'sg1' }]);
  // declining the confirm sends nothing
  posts.length = 0;
  env.ctx.confirm = () => false;
  const dismiss = (() => { const b = []; walk(list, (n) => { if (n.textContent === 'Dismiss') b.push(n); }); return b[0]; })();
  dismiss._ls.click({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(posts, []);
});

test('Version banner: shown on server/web mismatch, dismissal sticks until the situation changes', async () => {
  let v = { server_sha: 'aaa1111', web_sha: 'bbb2222', built_at: new Date(Date.now() - 3600e3).toISOString(), web_dirty: false };
  const env = makeEnv([], null, (u) => (u.startsWith('/api/rc/version') ? v : undefined));
  vm.createContext(env.ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 80));
  const box = env.els.get('#versionBanner');
  assert.strictEqual(box.hidden, false);
  assert.match(env.els.get('#versionText').textContent, /server aaa1111 \u2260 web bbb2222: rebuild \+ restart needed \(server built 60 min ago\)/);
  env.listeners.get('#versionClose').click();
  assert.strictEqual(box.hidden, true);
  assert.ok(env.store.get('dr-version-dismissed'), 'dismissal is remembered');
});

test('Version banner: no banner when the shas match', async () => {
  const env = makeEnv([], null, (u) => (u.startsWith('/api/rc/version') ? { server_sha: 'aaa1111', web_sha: 'aaa1111', web_dirty: false } : undefined));
  vm.createContext(env.ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(env.els.get('#versionBanner').hidden, true);
});

test('Tower badge paints from the cheap overview without waiting for the slow model', async () => {
  const gen = new Date().toISOString();
  const env = makeEnv([], null, async (u) => {
    if (u.startsWith('/api/rc/tower/whoami')) return { actions_enabled: true, act: true };
    if (u.startsWith('/api/rc/tower/model')) { await new Promise((r) => setTimeout(r, 600)); return { enabled: true, model: { header: 'H', generated_at: gen, sections: [], palette: {}, legend: [] } }; }
    if (u.startsWith('/api/rc/tower')) return { enabled: true, mtime: 'x', overview: { generated_at: gen, counts: { waiting: 3, urgent: 0 } } };
    return undefined;
  });
  vm.createContext(env.ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(env.els.get('#towerBadge').textContent, '3', 'badge is set while the model is still loading');
  assert.ok(env.els.get('#towerList').children.length > 0, 'the legacy list shows meanwhile');
});

test('Tapping a .doclink opens the viewer via /api/rc/doc (tower tab: no session; thread: the open session)', async () => {
  const calls = [];
  const env = makeEnv([], null, async (u) => {
    if (u.includes('/api/rc/doc')) { calls.push(u); return { path: '/r/docs/a.md', root: '/r', size: 5, mtime: '', content: '# hi\n' }; }
  });
  vm.createContext(env.ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 50));
  let prevented = false;
  const tap = (anchorPath, line, inTower) => {
    const a = { dataset: { path: anchorPath, line }, closest: (sel) => (sel === 'a.doclink' ? a : (inTower && sel === '#screenTower' ? a : null)) };
    env.docLs.click.forEach((fn) => fn({ target: a, preventDefault() { prevented = true; } }));
  };
  tap('docs/a.md', '12', true);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(prevented);
  assert.strictEqual(calls.length, 1);
  assert.ok(calls[0].includes('path=docs%2Fa.md') && !calls[0].includes('session='), calls[0]);
  assert.strictEqual(env.els.get('#docView').hidden, false, 'overlay opened');
  assert.strictEqual(env.els.get('#docTitle').textContent, 'a.md');
});

test('A refused doc shows a Not readable toast and leaves the viewer closed', async () => {
  const env = makeEnv([], null, async () => undefined);
  const baseFetch = env.ctx.fetch;
  env.ctx.fetch = async (u, o) => (String(u).includes('/api/rc/doc')
    ? { ok: false, status: 403, text: async () => JSON.stringify({ error: 'path is outside the allowed roots' }) }
    : baseFetch(u, o));
  vm.createContext(env.ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx, { filename: 'app.js' });
  await new Promise((r) => setTimeout(r, 50));
  const a = { dataset: { path: '/etc/x.md' }, closest: (sel) => (sel === 'a.doclink' ? a : null) };
  env.docLs.click.forEach((fn) => fn({ target: a, preventDefault() {} }));
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!env.els.has('#docTitle'), 'the viewer was never populated');
  const toastEl = env.ctx.document.body.children.find((c) => /Not readable/.test(c.innerHTML));
  assert.ok(toastEl && toastEl.innerHTML.includes('path is outside the allowed roots'), 'toast carries the server refusal');
});

test('all tab refresh buttons stop spinning and toast when the host stops responding', async () => {
  let offline = false;
  const env = makeEnv([], null, async (u) => {
    if (offline) return new Promise(() => {});
    if (u.includes('/tower/whoami')) return {};
    if (u.includes('/tower/model')) return { model: { generated_at: '2026-10-25T15:02:00Z', header: 'TOWER', sections: [] } };
    if (u.includes('/tower')) return { enabled: true, overview: { generated_at: '2026-10-25T15:02:00Z', counts: {} } };
  });
  env.ctx.setTimeout = (fn, delay) => delay >= 1000 ? 0 : setTimeout(fn, delay);
  env.ctx.EventSource = function () { this.readyState = 0; this.close = () => { this.readyState = 2; }; Promise.resolve().then(() => { if (!offline && this.readyState !== 2) { this.readyState = 1; this.onopen(); } }); };
  const N = require('./network.js');
  env.ctx.DeckNetwork = { ...N, request: (f, u, o, read) => N.request(f, u, o, read, 20) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx);
  await new Promise(r => setTimeout(r, 50));
  offline = true;
  for (const [sel, label] of [['#goRefresh', 'Deck'], ['#inboxRefresh', 'Inbox'], ['#towerRefresh', 'Tower']]) {
    const pending = env.listeners.get(sel).click();
    assert.equal(env.els.get(sel).disabled, true);
    await pending;
    assert.equal(env.els.get(sel).disabled, false);
    assert.ok(env.ctx.document.body.children.some(c => c.innerHTML.includes(label + ' refresh failed') && c.innerHTML.includes('Host did not respond')));
  }
  assert.match(env.els.get('#towerAsOf').textContent, /^Data from 25 Oct \d\d:02 · [\d.]+ d ago$/, 'a time for a person; three slow answers are no lost connection');
  assert.equal(env.els.get('#connStrip').hidden, true, 'and no bar');
});

test('event stream retries have an owned deadline and grow, without a red bar', async () => {
  const env = makeEnv([]);
  const sockets = [], timers = new Map(); let seq = 0;
  env.ctx.EventSource = function () { this.close = () => {}; sockets.push(this); };
  env.ctx.setTimeout = (fn, delay) => { timers.set(++seq, { fn, delay }); return seq; };
  env.ctx.clearTimeout = (id) => timers.delete(id);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx);
  await new Promise(r => setImmediate(r));
  for (let i = 1; i <= 3; i++) {
    const n = sockets.length;
    sockets.at(-1).onerror();
    assert.ok(!/bad/.test(env.els.get('#connStrip').className), 'red after ' + i);
    const retry = [...timers.entries()].find(([, t]) => t.delay === Math.min(30000, 1000 * 2 ** i));
    assert.ok(retry, 'retry scheduled');
    timers.delete(retry[0]); retry[1].fn();
    assert.equal(sockets.length, n + 1);
  }
  sockets.at(-1).onopen();
  assert.equal(env.els.get('#connStrip').hidden, true);
  assert.ok(![...timers.values()].some(t => t.delay === 12000), 'connection deadline cleared on recovery');
});

test('a 502 of the proxy is no word from the server, its own error is; a stream that is opened again catches up', () => {
  const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const i = src.indexOf('  async function api('), body = src.slice(i, src.indexOf('\n  }\n', i) + 4);
  const run = async (status, text, fail) => {
    const seen = { heard: 0, started: 0 }, connection = { lastContact: 0 };
    const api = new Function('fetch', 'DeckNetwork', 'connection', 'heard', 'startStreams', 'evRC', 'renderConnection', 'authHeaders', 'withProfileParam', body + 'return api;')(
      async () => { if (fail) throw new Error('Failed to fetch'); return { status, ok: false, text: async () => text }; }, require('./network.js'), connection, () => { seen.heard++; }, () => { seen.started++; }, { readyState: 1 }, () => {}, () => ({}), (p) => p);
    await assert.rejects(api('GET', '/x'));
    return Object.assign(seen, { lost: connection.lost });
  };
  return Promise.all([run(502, 'Bad Gateway'), run(502, '{"error":"session list unavailable"}'), run(404, 'no'), run(0, '', true)]).then(([proxy, own, no, gone]) => {
    assert.deepEqual([proxy.heard, own.heard, no.heard], [0, 1, 1]);
    assert.deepEqual([gone.started, gone.lost], [1, true]);
  });
});

// A synced agent-deck view filter hides rows from /api/rc/sessions; the unfiltered
// list (?all=1) keeps inbox and toast lookups working for them.
function hiddenFilterEnv(hiddenNeedsAttention, onES) {
  const shown = { id: 'shown', title: 'Shown', status: 'idle' };
  const hidden = { id: 'hid', title: 'Hidden', status: 'stopped', needsAttention: hiddenNeedsAttention };
  const notifs = [{ id: 'n1', at: 1000, kind: 'approval', sessionId: 'hid', title: 'Approve?', resolvedObs: hiddenNeedsAttention ? 0 : 4 }];
  const env = makeEnv(notifs, null, (u) => {
    if (u.startsWith('/api/rc/sessions')) {
      return u.includes('all=1') ? { sessions: [shown, hidden] } : { sessions: [shown], view: { label: 'Open', hidden: 1 } };
    }
    return undefined;
  });
  env.ctx.DeckThread = require('./thread.js');
  if (onES) { const Base = env.ctx.EventSource; env.ctx.EventSource = function () { Base.call(this); onES(this); }; }
  vm.createContext(env.ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx, { filename: 'app.js' });
  return env;
}

test('Filtered view: a hidden session’s approval is handled on a server verdict', async () => {
  for (const [needs, handled] of [[true, false], [false, true]]) {
    const env = hiddenFilterEnv(needs);
    await new Promise((r) => setTimeout(r, 80));
    env.els.get('#screenInbox').hidden = false;
    env.listeners.get('#inboxRefresh').click();
    await new Promise((r) => setTimeout(r, 50));
    let card = null;
    walk(env.els.get('#inboxList'), (n) => { if (/\bnotif\b/.test(n.className || '')) card = n; });
    assert.ok(card, 'inbox card rendered');
    assert.strictEqual(/\bhandled\b/.test(card.className), handled, 'needsAttention=' + needs);
    assert.ok(!/Session no longer listed/.test(card.innerHTML), 'hidden session is still known');
  }
});

test('Filtered view: a foreground toast for a hidden session opens its sheet', async () => {
  const sources = [];
  const env = hiddenFilterEnv(false, (es) => sources.push(es));
  await new Promise((r) => setTimeout(r, 80));
  const es = sources[sources.length - 1];
  assert.ok(es && es.onmessage, 'event stream is open');
  es.onmessage({ data: JSON.stringify({ type: 'reply', sessionId: 'hid', error: 'boom' }) });
  const toastEl = env.ctx.document.body.children.find((c) => c && c.className === 'toast');
  assert.ok(toastEl && toastEl._ls.click, 'the toast is tappable');
  toastEl._ls.click();
  await new Promise((r) => setTimeout(r, 50));
  const opened = env.ctx.document.body.children.some((c) => c && c.id === 'sheet');
  assert.ok(opened, 'the hidden session\u2019s sheet opened');
});

// --- Tower tab BACKLOG (backlog.js) -------------------------------------------------

function backlogEnv(modelExtra, overviewExtra) {
  const model = Object.assign({
    header: 'TOWER', generated_at: new Date().toISOString(), palette: {}, legend: [],
    sections: [{ id: 'suggested', title: 'SUGGESTED', count: '2', urgent: 0, folded: null, items: [
      { kind: 'suggest', id: 'sg-a', key: 'suggest:sg-a', status: 'suggest', title: 'Shown', prompt: 'p', why_blocks: [], action_blocks: [], bangs: [], head: 'sg-a' },
      { kind: 'suggest', id: 'sg-b', key: 'suggest:sg-b', status: 'suggest', title: 'Hidden', prompt: 'p', why_blocks: [], action_blocks: [], bangs: [], head: 'sg-b', folded: { since: null } }] }],
  }, modelExtra);
  const posts = [];
  const env = makeEnv([], null, (u, opts) => {
    if (u.startsWith('/api/rc/tower/whoami')) return { actions_enabled: true, act: true };
    if (u.startsWith('/api/rc/tower/model')) return { enabled: true, actions: true, model };
    if (u.startsWith('/api/rc/tower/act')) { posts.push(JSON.parse(opts.body)); return { ok: true, msg: 'queued → tower' }; }
    if (u.startsWith('/api/rc/tower')) return { enabled: true, mtime: 'x', overview: Object.assign({ generated_at: model.generated_at, counts: { waiting: 0 } }, overviewExtra) };
    return undefined;
  });
  env.ctx.window.DeckBacklog = require('./backlog.js');
  env.ctx.confirm = () => true;
  vm.createContext(env.ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx, { filename: 'app.js' });
  const list = () => env.els.get('#towerList');
  const find = (pred) => { const out = []; walk(list(), (n) => { if (pred(n)) out.push(n); }); return out; };
  const text = (n) => { let t = n.textContent || ''; (n.children || []).forEach((c) => { if (c && typeof c === 'object') t += text(c); }); return t; };
  const click = async (n) => { n._ls.click({ stopPropagation() {} }); await new Promise((r) => setTimeout(r, 30)); };
  const backlogHead = () => find((n) => /\btbacklog\b/.test(n.className || ''))[0];
  return { env, posts, list, find, text, click, backlogHead };
}

const BACKLOG = [
  { id: 'T-42.fix_Thing', title: 'Fix the thing that has been broken for a while', status: 'backlog', age_days: 12.4, created: '2026-10-22T08:00:00Z', goal: 'g-home', project: 'p', class: 'c', not_before: null, deps_open: ['T-7'] },
  { id: 'T-43', title: 'Later', status: 'backlog', age_days: 3, goal: 'g-x', not_before: '2026-11-20T08:00:00Z', deps_open: [] },
  { id: 'T-44', title: 'Already deferred', status: 'backlog', age_days: 1, goal: '', deps_open: [] },
];

test('Tower tab BACKLOG: collapsed with the count, rows on open (age, id, goal, title, deps, not before)', async () => {
  const t = backlogEnv({ backlog: BACKLOG, counts: { backlog: 3 }, open_requests: ['pick-defer-t-44'] });
  await new Promise((r) => setTimeout(r, 100));
  const head = t.backlogHead();
  assert.ok(head, 'BACKLOG header rendered');
  assert.match(t.text(head), /BACKLOG \(3\)/);
  assert.match(t.text(head), /▸/, 'collapsed by default');
  assert.strictEqual(t.find((n) => /\btbrow\b/.test(n.className || '')).length, 0);
  await t.click(head);
  const rows = t.find((n) => /\btbrow\b/.test(n.className || ''));
  assert.strictEqual(rows.length, 3);
  const r0 = t.text(rows[0]);
  assert.match(r0, /12 d/); assert.match(r0, /T-42\.fix_Thing/); assert.match(r0, /g-home/); assert.match(r0, /waits on T-7/);
  assert.ok(!/not before/.test(r0));
  assert.match(t.text(rows[1]), /not before 2026-11-20/);
  assert.ok(!/waits on/.test(t.text(rows[1])));
  // T-44 has pick-defer-t-44 open with tower: no actions, "queued with tower"
  assert.match(t.text(rows[2]), /queued with tower/);
  assert.ok(!t.text(rows[2]).includes('Start'));
});

test('Tower tab BACKLOG: start / defer / drop confirm, then POST tower/act with the exact task id', async () => {
  const t = backlogEnv({ backlog: BACKLOG, counts: { backlog: 3 } });
  await new Promise((r) => setTimeout(r, 100));
  await t.click(t.backlogHead());
  const btn = (row, label) => t.find((n) => /\btbtn\b/.test(n.className || '') && n.textContent === label)[row];
  // declining a confirm sends nothing
  t.env.ctx.confirm = () => false;
  await t.click(btn(0, 'Start'));
  await t.click(btn(0, 'Drop'));
  assert.deepStrictEqual(t.posts, []);
  // start
  let asked = '';
  t.env.ctx.confirm = (m) => { asked = m; return true; };
  await t.click(btn(0, 'Start'));
  assert.match(asked, /T-42\.fix_Thing/);
  assert.deepStrictEqual(t.posts, [{ op: 'backlog_start', id: 'T-42.fix_Thing' }]);
  // the row now reads "queued with tower" (the overview has not caught up yet)
  let rows = t.find((n) => /\btbrow\b/.test(n.className || ''));
  assert.match(t.text(rows[0]), /queued with tower/);
  // T-42 has no buttons now, so the first row with actions is T-43.
  // defer: the picker defaults to tomorrow; the confirm posts not_before at 08:00Z
  await t.click(btn(0, 'Defer…'));
  const inp = t.find((n) => n.className === 'tdate')[0];
  assert.ok(inp, 'date picker shown');
  const B = require('./backlog.js');
  assert.strictEqual(inp.value, B.tomorrow());
  inp.value = '2026-12-01';
  await t.click(btn(0, 'Defer'));
  assert.match(asked, /T-43 until 2026-12-01/);
  assert.deepStrictEqual(t.posts[1], { op: 'backlog_defer', id: 'T-43', not_before: '2026-12-01T08:00:00Z' });
  // T-43 is queued now too, so the remaining Drop belongs to T-44
  rows = t.find((n) => /\btbrow\b/.test(n.className || ''));
  assert.match(t.text(rows[1]), /queued with tower/);
  await t.click(btn(0, 'Drop'));
  assert.deepStrictEqual(t.posts[2], { op: 'backlog_drop', id: 'T-44' });
  assert.strictEqual(t.posts.length, 3);
});

test('Tower tab: an overview without backlog keys shows no BACKLOG section and no errors', async () => {
  const errors = [];
  const t = backlogEnv({});
  const orig = t.env.ctx.console;
  t.env.ctx.console = Object.assign({}, orig, { error: (...a) => errors.push(a) });
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(t.backlogHead(), undefined);
  assert.ok(t.find((n) => /tsechead/.test(n.className || '')).length === 1, 'the other sections still render');
  assert.deepStrictEqual(errors, []);
});

test('Tower tab legacy (overview only) lists the backlog read-only', async () => {
  const t = backlogEnv({}, { backlog: BACKLOG, counts: { waiting: 0, backlog: 3 } });
  t.env.ctx.fetch = ((f) => async (u, o) => (String(u).startsWith('/api/rc/tower/model') ? { ok: true, status: 200, text: async () => JSON.stringify({ enabled: true, error: 'x' }) } : f(u, o)))(t.env.ctx.fetch);
  await new Promise((r) => setTimeout(r, 100));
  const head = t.backlogHead();
  assert.ok(head);
  await t.click(head);
  assert.strictEqual(t.find((n) => /\btbrow\b/.test(n.className || '')).length, 3);
  assert.strictEqual(t.find((n) => n.textContent === 'Start').length, 0, 'no actions without the model');
});

test('Tower tab suggestions: folded ones hide behind "N folded"; Fold posts the ask fold shape', async () => {
  const t = backlogEnv({});
  await new Promise((r) => setTimeout(r, 100));
  const det = t.find((n) => /\btsugfolded\b/.test(n.className || ''))[0];
  assert.ok(det, 'a folded toggle exists');
  assert.match(t.text(det), /^1 folded/);
  assert.match(t.text(det), /Hidden/);
  const top = t.list().children.filter((c) => c !== det).map(t.text).join('|');
  assert.ok(top.includes('Shown') && !top.includes('Hidden'), 'the folded suggestion is not shown outside the toggle');
  const fold = t.find((n) => /\btbtn\b/.test(n.className || '') && n.textContent === 'Fold')[0];
  await t.click(fold);
  assert.deepStrictEqual(t.posts, [{ op: 'fold', id: 'sg-a' }]);
  assert.match(t.text(t.find((n) => /\btsugfolded\b/.test(n.className || ''))[0]), /^2 folded/, 'drawn at once');
  const unfold = t.find((n) => /\btbtn\b/.test(n.className || '') && n.textContent === 'Unfold').pop(); // sg-b, the one that was folded
  await t.click(unfold);
  assert.deepStrictEqual(t.posts[1], { op: 'unfold', id: 'sg-b' });
});

// --- Tower reply drafts (G15, towerdraft.js): the real app.js render path ----------------

test('Tower reply draft: typed text survives a refresh (same ask), shows as "Ask closed" when the ask is removed, and is cleared only when tower has it', async () => {
  let asks = ['ask-a', 'ask-b'], state = 'waiting';
  const replies = [];
  const model = () => ({ header: 'TOWER', generated_at: new Date().toISOString(), palette: {}, legend: [], sections: [{ id: 'waiting', title: 'WAITING', count: String(asks.length), urgent: 0, folded: null,
    items: asks.map((id) => ({ kind: 'ask', id, key: 'ask:' + id, status: 'waiting', blocks: [{ k: 'p', t: 'Q ' + id }], bangs: [] })) }] });
  const env = makeEnv([], null, (u, opts) => {
    if (u.startsWith('/api/rc/tower/whoami')) return { actions_enabled: true, act: true };
    if (u.startsWith('/api/rc/tower/model')) return { enabled: true, actions: true, model: model() };
    if (u.startsWith('/api/rc/tower/reply')) { replies.push(JSON.parse(opts.body)); return { requestId: 'r1' }; }
    const sends = replies.map((r) => ({ id: 'r1', client: r.client_id, ask: r.ask, text: r.text, state, error: state === 'failed' ? 'target busy' : '', at: 1 }));
    if (u.startsWith('/api/rc/tower')) return { enabled: true, mtime: 'x', typed_sends: sends, overview: { generated_at: new Date().toISOString(), counts: { waiting: asks.length } } };
    return undefined;
  });
  env.ctx.DeckChoices = env.ctx.window.DeckChoices = require('./choices.js');
  vm.createContext(env.ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx, { filename: 'app.js' });
  const wait = () => new Promise((r) => setTimeout(r, 100));
  const find = (pred) => { const out = []; walk(env.els.get('#towerList'), (n) => { if (pred(n)) out.push(n); }); return out; };
  const boxes = () => find((n) => n.dataset && n.dataset.ask);
  const text = (n) => { let t = n.textContent || ''; (n.children || []).forEach((c) => { if (c && typeof c === 'object') t += text(c); }); return t; };
  const refresh = async () => { await env.listeners.get('#towerRefresh').click(); await wait(); };
  await wait();
  const a1 = boxes().find((b) => b.dataset.ask === 'ask-a');
  assert.ok(a1, 'reply box for ask-a');
  a1.value = 'half-typed reply'; a1._ls.input();
  await refresh();
  const a2 = boxes().find((b) => b.dataset.ask === 'ask-a');
  assert.notStrictEqual(a2, a1, 'the list was rebuilt');
  assert.strictEqual(a2.value, 'half-typed reply');
  assert.strictEqual(boxes().find((b) => b.dataset.ask === 'ask-b').value, '');
  assert.strictEqual(find((n) => /\btdraft\b/.test(n.className || '')).length, 0);
  // the ask closes: no box for it, the draft is shown (with Copy) instead of dropped
  asks = ['ask-b'];
  await refresh();
  assert.ok(!boxes().some((b) => b.dataset.ask === 'ask-a'));
  const closed = find((n) => /\btdraft\b/.test(n.className || ''));
  assert.strictEqual(closed.length, 1);
  assert.match(text(closed[0]), /Ask closed.*ask-a.*half-typed reply/);
  assert.ok(find((n) => /\btbtn\b/.test(n.className || '') && n.textContent === 'Copy').length >= 1);
  // back again: restored into the box; it stays there until tower has the answer
  asks = ['ask-a', 'ask-b'];
  await refresh();
  const a3 = boxes().find((b) => b.dataset.ask === 'ask-a');
  assert.strictEqual(a3.value, 'half-typed reply');
  const rb = find((n) => n.textContent === 'Reply')[0];
  await rb._ls.click(); await wait();
  assert.strictEqual(replies.length, 1);
  assert.deepStrictEqual([replies[0].ask, replies[0].text, typeof replies[0].client_id], ['ask-a', 'half-typed reply', 'string']);
  const line = () => find((n) => /\btchoice-status\b/.test(n.className || '') && n.textContent).map((n) => n.textContent).join();
  assert.strictEqual(a3.value, 'half-typed reply');
  await refresh();
  assert.match(line(), /^Waiting for tower/);
  state = 'failed';
  await refresh();
  assert.match(line(), /^Not delivered \(target busy\)/);
  assert.strictEqual(boxes().find((b) => b.dataset.ask === 'ask-a').value, 'half-typed reply');
  await find((n) => n.textContent === 'Reply')[0]._ls.click(); await wait();
  assert.notStrictEqual(replies[1].client_id, replies[0].client_id, 'a new try after a failure is a new answer');
  replies.shift();
  state = 'sent';
  await refresh();
  assert.match(line(), /^Delivered to tower/);
  assert.strictEqual(boxes().find((b) => b.dataset.ask === 'ask-a').value, '');
  assert.strictEqual(env.store.get('dr-tower-drafts'), undefined);
});

for (const [label, kind, body] of [
  ['permission', 'approval', 'Permission requested — tap to review'],
  ['question', 'question', 'Which file?'],
  ['AskUserQuestion', 'question', 'Which colour? (+1 more)'],
  ['menu review', 'question', 'Question waiting — tap to answer'],
]) {
  test('Inbox refresh excludes a handled ' + label + ' without reading other entries', async () => {
    const items = [
      { id: 'done', resolvedObs: 3, at: 3000, sessionId: 'done', kind, body },
      { id: 'live', at: 2000, sessionId: 'live', kind, body, state: 'open' },
      { id: 'other', at: 1000, sessionId: 'done', kind: 'reply', body: 'Reply' },
    ];
    const env = makeEnv(items, 500, u => {
      if (u.startsWith('/api/rc/sessions')) return { sessions: [
        { id: 'done', title: 'Done' },
        { id: 'live', title: 'Live', needsAttention: true, attentionKind: kind },
      ] };
      if (u.startsWith('/api/rc/attention?')) return { pending: true, kind };
    });
    env.ctx.DeckThread = require('./thread.js');
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx);
    await new Promise(resolve => setImmediate(resolve));
    env.els.get('#screenInbox').hidden = false;
    await env.listeners.get('#inboxRefresh').click();
    const card = id => env.els.get('#inboxList').children.find(c => c.dataset.id === id);
    assert.match(card('live').className, /\bunread\b/);
    assert.match(card('live').innerHTML, /unread-dot/);
    assert.ok(card('live').innerHTML.includes(body));
    assert.match(card('other').innerHTML, /unread-dot/);
    assert.match(card('done').className, /\bhandled\b/);
    assert.deepEqual({
      unread: /\bunread\b/.test(card('done').className),
      dot: card('done').innerHTML.includes('unread-dot'),
      prompt: /tap to|k-needs/.test(card('done').innerHTML),
      badge: env.els.get('#inboxBadge').textContent,
      seen: env.store.get('dr-inbox-seen-at'),
    }, { unread: false, dot: false, prompt: false, badge: '2', seen: '500' });
    if (body.startsWith('Which')) assert.ok(card('done').innerHTML.includes(body));
  });
}

test('Inbox follows attention events for a filtered session without moving the read cursor', async () => {
  const sources = [];
  const env = hiddenFilterEnv(true, es => sources.push(es));
  await new Promise(resolve => setImmediate(resolve));
  env.els.get('#screenInbox').hidden = false;
  const badge = env.els.get('#inboxBadge');
  assert.equal(badge.textContent, '1');
  const attention = (pending, kind) => sources.at(-1).onmessage({ data: JSON.stringify({
    type: 'attention', sessionId: 'hid', pending, kind, obs: pending ? 5 : 4, resolved: pending ? [] : ['n1'],
  }) });
  attention(false);
  assert.equal(badge.hidden, true);
  assert.match(env.els.get('#inboxList').children.at(-1).className, /handled/);
  attention(true, 'question');
  assert.equal(badge.hidden, true, 'a question cannot reopen an approval');
  assert.equal(env.store.has('dr-inbox-seen-at'), false);
});

test('Inbox badge reconciles when a filtered session arrives after notifications', async () => {
  const env = hiddenFilterEnv(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.els.get('#inboxBadge').hidden, true);
});

test('Inbox checks each pending session once and applies the second notifications read', async () => {
  const items = ['new', 'old', 'cleared'].map((id, i) => ({
    id, at: 3000 - i, sessionId: id === 'cleared' ? id : 'live', kind: 'approval',
  }));
  const probes = [];
  const env = makeEnv(items, null, u => {
    if (u.startsWith('/api/rc/sessions')) return { sessions: ['live', 'cleared'].map(id =>
      ({ id, title: id, needsAttention: true, attentionKind: 'approval' })) };
    if (u.startsWith('/api/rc/attention?')) {
      const id = new URL(u, 'http://x').searchParams.get('id');
      probes.push(id);
      if (id === 'cleared') items[2].resolvedObs = 4;
      items[1].resolvedObs = 3;
      return id === 'live' ? { pending: false, unavailable: true } : { pending: false, obs: 4 };
    }
  });
  env.ctx.DeckThread = require('./thread.js');
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx);
  await new Promise(resolve => setImmediate(resolve));
  env.els.get('#screenInbox').hidden = false;
  assert.deepStrictEqual(probes, [], 'no automatic live probes');
  await env.listeners.get('#inboxRefresh').click();
  assert.deepStrictEqual(probes.sort(), ['cleared', 'live']);
  const unread = env.els.get('#inboxList').children.filter(c => c.innerHTML.includes('unread-dot'));
  assert.deepStrictEqual(unread.map(c => c.dataset.id), ['new']);
  assert.equal(env.els.get('#inboxBadge').textContent, '1');
  assert.ok(env.ctx.document.body.children.some(c => c.innerHTML.includes('Inbox refresh failed')),
    'unavailable is not a successful live check');
});

test('Inbox refresh verifies a prompt newer than the idle session snapshot', async () => {
  const item = { id: 'fresh', at: Date.now(), sessionId: 's', kind: 'approval' };
  const env = makeEnv([item], null, u => {
    if (u.startsWith('/api/rc/sessions')) return { sessions: [{ id: 's', title: 'Session' }] };
    if (u.startsWith('/api/rc/attention?')) return { pending: true, kind: 'approval' };
  });
  env.ctx.DeckRecovery = { ...env.ctx.DeckRecovery, listResponse: () => ({ at: item.at - 5000 }) };
  env.ctx.DeckThread = require('./thread.js');
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx);
  await new Promise(resolve => setImmediate(resolve));
  env.els.get('#screenInbox').hidden = false;
  await env.listeners.get('#inboxRefresh').click();
  assert.equal(env.els.get('#inboxBadge').textContent, '1');
  assert.match(env.els.get('#inboxList').children.at(-1).innerHTML, /unread-dot/);
});

// Only a server verdict retires a prompt. Exercise stale bodies independently of observations:
// the session list is served stale-while-revalidate, and a live check can fail.
function pendingEnv({ at = Date.now(), ageMs = 0, buildMs = 0, cachedAt, skew = 0 } = {}) {
  const note = { id: 'n', at, sessionId: 's', title: 'S', kind: 'approval', body: 'Permission prompt: run a command — tap to review', state: 'open', stateObs: 3, promptId: 'P' };
  const server = { probes: 0, row: { attentionState: 'none', attentionObs: 1 }, ageMs, buildMs, listStatus: 200,
    attention: { pending: true, kind: 'approval', obs: 3, id: 'B', actions: ['decline'] }, attentionStatus: 200, items: [note] };
  const env = makeEnv([], null), sources = [];
  if (cachedAt) env.store.set('dr-deck-cache', JSON.stringify({ at: cachedAt, profile: '', view: {}, sessions: [{ id: 's', title: 'S' }] }));
  const base = env.ctx.fetch, Source = env.ctx.EventSource;
  const reply = (status, body, headers) => ({ ok: status === 200, status, headers: new Headers(headers), text: async () => JSON.stringify(status === 200 ? body : { error: 'unavailable' }) });
  env.ctx.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('/api/rc/notifications')) {
      const items = structuredClone(server.items), status = server.notificationsStatus || 200;
      await server.delay;
      return reply(status, { notifications: items });
    }
    if (u.includes('/api/rc/attention/respond')) return reply(200, server.response);
    if (u.includes('/api/rc/attention?')) {
      server.probes++;
      if (server.resolveOnProbe) note.resolvedObs = server.attention.obs;
      return reply(server.attentionStatus, server.attention);
    }
    if (u.includes('/api/rc/sessions')) return reply(server.listStatus, { sessions: [{ id: 's', title: 'S', ...server.row }] },
      { 'X-Sessions-Cache': 'stale', 'X-Sessions-Age-Ms': String(server.ageMs), 'Server-Timing': 'list;dur=1, build;dur=' + server.buildMs });
    return base(url, opts);
  };
  env.ctx.EventSource = function () { Source.call(this); sources.push(this); };
  const clock = { skew }, timers = [];
  env.ctx.setInterval = (fn, ms) => { timers.push([fn, ms]); return timers.length; };
  env.ctx.Date = class extends Date { static now() { return Date.now() + clock.skew; } };
  env.ctx.DeckThread = require('./thread.js');
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx);
  env.els.get('#screenInbox').hidden = false;
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  return {
    server, note, settle, clock,
    poll: () => timers.filter(([, ms]) => ms === 20000).at(-1)[0](),
    card: id => env.els.get('#inboxList').children.find(c => c.dataset.id === id),
    decline: () => env.els.get('#approvalActions').children[0].children[0]._ls.click(),
    chip() {
      let found = false;
      walk(env.els.get('#deck'), c => { if (c.className === 'attention-chip') found = true; });
      return found;
    },
    event: ev => sources.at(-1).onmessage({ data: JSON.stringify(ev) }),
    // From another tab: leaving the Inbox marks it read.
    openSheet() {
      env.els.get('#screenInbox').hidden = true;
      this.event({ type: 'reply', sessionId: 's', error: 'boom' });
      env.ctx.document.body.children.findLast(c => c.className === 'toast')._ls.click();
      assert.ok(env.ctx.document.body.children.some(c => c.id === 'sheet'), 'sheet opened');
      env.els.get('#screenInbox').hidden = false;
    },
    tap: async id => { await env.listeners.get(id).click(); await settle(); },
    view(id = 'n') {
      const card = env.els.get('#inboxList').children.find(c => c.dataset.id === id), badge = env.els.get('#inboxBadge');
      assert.ok(card, 'card ' + id + ' is still listed');
      return { unread: /\bunread\b/.test(card.className), dot: card.innerHTML.includes('unread-dot'),
        prompt: card.innerHTML.includes('tap to review'), handled: /\bhandled\b/.test(card.className), badge: badge.hidden ? '0' : badge.textContent };
    },
  };
}
const PENDING = { unread: true, dot: true, prompt: true, handled: false, badge: '1' };
const RESOLVED = { unread: false, dot: false, prompt: false, handled: true, badge: '0' };
// Pending must not mean stuck: a later successful check that finds nothing resolves the card.
async function answeredInSession(env) {
  Object.assign(env.server, { row: {}, ageMs: 0, buildMs: 0, listStatus: 200, attention: { pending: false, obs: 6 }, resolveOnProbe: true, attentionStatus: 200 });
  await env.tap('#inboxRefresh');
  assert.deepStrictEqual(env.view(), RESOLVED, 'resolved by a successful check');
}

test('Inbox keeps a prompt pending when the session row is older than it', async () => {
  const env = pendingEnv({ ageMs: 5000 });
  await env.settle();
  assert.deepStrictEqual(env.view(), PENDING);
  await answeredInSession(env);
});

test('Inbox keeps a prompt pending on a cached deck while the session list is down', async () => {
  const env = pendingEnv({ cachedAt: Date.now() - 3600000 });
  env.server.listStatus = 502;
  await env.settle();
  assert.deepStrictEqual(env.view(), PENDING);
  await env.tap('#inboxRefresh');
  assert.deepStrictEqual(env.view(), PENDING, 'a failed refresh answers nothing');
  await answeredInSession(env);
});

for (const [label, change] of [
  ['fails', { attentionStatus: 502 }],
  ['is unavailable', { attention: { pending: false, unavailable: true } }],
]) {
  test('Inbox refresh keeps a prompt pending when its live check ' + label, async () => {
    const env = pendingEnv({ ageMs: 5000 });
    Object.assign(env.server, change);
    await env.settle();
    await env.tap('#inboxRefresh');
    assert.deepStrictEqual(env.view(), PENDING);
    await answeredInSession(env);
  });
}

for (const [label, list] of [
  ['an older list', { ageMs: 20000 }],
  // The body is stamped when its build ends, but the rows were read while it ran.
  ['a list whose build started before the prompt', { buildMs: 5000 }],
]) {
  test('Inbox keeps a live prompt pending when a poll returns ' + label, async () => {
    const env = pendingEnv();
    env.server.items = [];
    await env.settle();
    env.event({ type: 'attention', sessionId: 's', pending: true, kind: 'approval', n: 0, obs: 2 });
    env.note.at = Date.now();
    env.event({ type: 'notification', notification: env.note });
    env.server.items = [env.note];
    assert.deepStrictEqual(env.view(), PENDING, 'before the poll');
    Object.assign(env.server, list);
    await env.tap('#goRefresh');
    assert.deepStrictEqual(env.view(), PENDING, 'after the poll');
    assert.ok(env.chip());
    await answeredInSession(env);
  });
}

test('Inbox resolves a prompt answered in the session after the last live event', async () => {
  const env = pendingEnv({ at: Date.now() - 60000 });
  env.server.row = { needsAttention: true, attentionKind: 'approval' };
  await env.settle();
  assert.deepStrictEqual(env.view(), PENDING);
  await answeredInSession(env);
});

test('Inbox keeps a prompt pending when an answer was sent but neither cleared nor verified', async () => {
  const env = pendingEnv({ at: Date.now() - 60000 });
  env.server.row = { needsAttention: true, attentionKind: 'approval' };
  await env.settle();
  env.openSheet();
  await env.settle();
  Object.assign(env.server, { attentionStatus: 502, ageMs: 20000 });
  env.event({ type: 'attention-result', sessionId: 's', responded: true });
  await env.settle();
  await env.tap('#inboxRefresh');
  assert.deepStrictEqual(env.view(), PENDING);
  env.event({ type: 'attention-result', sessionId: 's', responded: true, cleared: true });
  assert.deepStrictEqual(env.view(), PENDING);
});

test('Inbox keeps a prompt resolved when a poll returns a list from before the answer', async () => {
  const env = pendingEnv({ at: Date.now() - 60000 });
  env.server.row = { needsAttention: true, attentionKind: 'approval' };
  await env.settle();
  env.event({ type: 'attention', sessionId: 's', pending: false, obs: 4, resolved: ['n'] });
  assert.deepStrictEqual(env.view(), RESOLVED);
  env.server.ageMs = 20000;
  await env.tap('#goRefresh');
  assert.deepStrictEqual(env.view(), RESOLVED);
});

const liveRow = { needsAttention: true, attentionKind: 'approval', attentionState: 'pending', attentionObs: 2 };
async function startLive() {
  const env = pendingEnv({ at: Date.now() - 60000 });
  env.server.row = liveRow;
  await env.settle();
  assert.deepStrictEqual(env.view(), PENDING);
  assert.ok(env.chip());
  return env;
}

for (const failure of ['check', 'list']) {
  test('Inbox keeps_when_' + failure + '_fails_with_known_row', async () => {
    const env = await startLive();
    if (failure === 'list') {
      env.server.row = { attentionState: 'none', attentionObs: 3 };
      await env.tap('#goRefresh');
      env.server.listStatus = 502;
    }
    env.server.attentionStatus = 502;
    await env.tap('#inboxRefresh');
    env.server.listStatus = 200; // let the scheduled retry settle
    assert.deepStrictEqual(env.view(), PENDING);
    assert.equal(env.server.probes, 1);
  });
}

test('Inbox keeps_B_when_A_idle_event_is_late', async () => {
  const env = await startLive();
  await env.tap('#inboxRefresh');
  env.event({ type: 'attention', sessionId: 's', pending: false, obs: 1, resolved: ['A'] });
  assert.deepStrictEqual(env.view(), PENDING);
  assert.ok(env.chip());
});

test('Inbox phone_clock_+30s_probes_and_keeps', async () => {
  const env = pendingEnv({ skew: 30000, ageMs: 5000 });
  await env.settle();
  await env.tap('#inboxRefresh');
  assert.deepStrictEqual(env.view(), PENDING);
  assert.equal(env.server.probes, 1);
  assert.ok(env.chip());
});

test('Inbox slow clock -20s still resolves', async () => {
  const env = pendingEnv({ skew: -20000 });
  await env.settle();
  await answeredInSession(env);
});

test('Inbox cleared_for_A_keeps_B even if recheck fails', async () => {
  const env = await startLive();
  env.openSheet();
  await env.settle();
  env.event({ type: 'attention', sessionId: 's', attentionId: 'B', pending: true, obs: 4, kind: 'approval' });
  await env.settle();
  env.server.attentionStatus = 502;
  env.event({ type: 'attention-result', sessionId: 's', attentionId: 'A', responded: true, cleared: true });
  await env.settle();
  assert.deepStrictEqual(env.view(), PENDING);
  assert.ok(env.chip());
});

for (const reply of [null, {}, { pending: false }, { obs: 5 }]) {
  test('Inbox sheet_reply_is_unknown ' + JSON.stringify(reply), async () => {
    const env = await startLive();
    env.server.attention = reply;
    env.openSheet();
    await env.settle();
    assert.deepStrictEqual(env.view(), PENDING);
    assert.ok(env.chip());
  });
}

test('Inbox card_not_reopened by fresh list or stale notifications', async () => {
  const env = await startLive();
  env.server.attention = { pending: false, obs: 5 };
  env.server.resolveOnProbe = true;
  await env.tap('#inboxRefresh');
  assert.deepStrictEqual(env.view(), RESOLVED);
  delete env.note.resolvedObs;
  await env.tap('#goRefresh');
  await env.tap('#inboxRefresh');
  assert.deepStrictEqual(env.view(), RESOLVED);
  assert.equal(env.server.probes, 1);
  assert.ok(!env.chip());
});

for (const action of ['sheet', 'respond']) {
  test('Inbox ' + action + '_after_row_replaced', async () => {
    const env = await startLive();
    env.openSheet();
    await env.settle();
    await env.tap('#goRefresh');
    if (action === 'sheet') {
      env.server.attention = { pending: false, obs: 4 };
      await env.tap('#sheetCheckPerm');
    } else {
      env.server.response = { pending: false, obs: 4, cleared: true, responded: true };
      env.server.attentionStatus = 502;
      await env.decline();
    }
    assert.ok(!env.chip(), 'current deck row changed');
    assert.deepStrictEqual(env.view(), PENDING, 'no verdict yet');
    env.event({ type: 'attention', sessionId: 's', pending: false, obs: 4, resolved: ['n'] });
    assert.deepStrictEqual(env.view(), RESOLVED);
  });
}

test('Inbox question_survives_permission', async () => {
  const env = pendingEnv({ at: 100 });
  env.note.kind = 'question';
  env.server.row = { ...liveRow, attentionKind: 'question' };
  await env.settle();
  env.event({ type: 'attention', sessionId: 's', pending: true, obs: 3, kind: 'approval' });
  env.event({ type: 'notification', notification: { ...env.note, id: 'B', kind: 'approval' } });
  assert.deepStrictEqual(env.view(), { ...PENDING, badge: '2' });
  env.event({ type: 'attention', sessionId: 's', pending: true, obs: 4, kind: 'question', resolved: ['B'] });
  assert.deepStrictEqual(env.view(), PENDING);
});

test('Inbox stale_notifications_reply_keeps_new_card', async () => {
  const env = pendingEnv();
  env.server.items = [];
  let release;
  env.server.delay = new Promise(resolve => { release = resolve; });
  await env.settle();
  env.event({ type: 'notification', notification: { ...env.note, id: 'B' } });
  release();
  await env.settle();
  assert.deepStrictEqual(env.view('B'), PENDING);
});

test('Inbox old_server_payload_never_resolves', async () => {
  const env = pendingEnv({ at: 100 });
  env.server.row = {};
  env.server.attention = { pending: false };
  await env.settle();
  await env.tap('#inboxRefresh');
  env.event({ type: 'attention', sessionId: 's', pending: false });
  assert.deepStrictEqual(env.view(), PENDING);
  env.server.row = { needsAttention: true, attentionKind: 'approval' };
  await env.tap('#goRefresh');
  assert.ok(env.chip());
});

test('Inbox hidden_row_arrival_enables_open', async () => {
  let release;
  const delay = new Promise(resolve => { release = resolve; });
  const shown = { id: 'shown', title: 'Shown' }, hidden = { id: 'hid', title: 'Hidden', ...liveRow };
  const env = makeEnv([{ id: 'n', at: 1000, sessionId: 'hid', kind: 'approval' }], null, async u => {
    if (u.startsWith('/api/rc/sessions')) {
      if (!u.includes('all=1')) return { sessions: [shown], view: { hidden: 1 } };
      await delay;
      return { sessions: [shown, hidden] };
    }
    if (u.startsWith('/api/rc/attention?')) return { pending: true, kind: 'approval', obs: 3 };
  });
  env.ctx.DeckThread = require('./thread.js');
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx);
  env.els.get('#screenInbox').hidden = false;
  await new Promise(resolve => setImmediate(resolve));
  const refreshing = env.listeners.get('#inboxRefresh').click();
  await new Promise(resolve => setImmediate(resolve));
  const card = () => env.els.get('#inboxList').children.find(c => c.dataset.id === 'n');
  assert.doesNotMatch(card().innerHTML, /no longer listed/, 'the full list is not here yet: nothing is known');
  release();
  await refreshing;
  assert.match(card().innerHTML, /Open session/);
});

test('Inbox says "no longer listed" only from a list that is newer than the entry', async () => {
  for (const [name, at, gone] of [['rang after the list was made', Date.now() + 60000, false], ['the list is newer', 1000, true]]) {
    const env = makeEnv([{ id: 'n', at, sessionId: 'new', kind: 'approval' }], null, async u => {
      if (u.startsWith('/api/rc/sessions')) return { sessions: [{ id: 'other', title: 'Other' }] };
    });
    env.ctx.DeckThread = require('./thread.js');
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx);
    env.els.get('#screenInbox').hidden = false;
    await new Promise(resolve => setImmediate(resolve));
    await env.listeners.get('#inboxRefresh').click();
    const card = env.els.get('#inboxList').children.find(c => c.dataset.id === 'n');
    assert.equal(/no longer listed/.test(card.innerHTML), gone, name);
  }
});

test('Inbox probes at most four sessions and skips only missing rows', async () => {
  const sessions = Array.from({ length: 10 }, (_, i) => ({ id: 's' + i, title: 'S', ...liveRow }));
  const notes = sessions.map(({ id }) => ({ id, at: 100, sessionId: id, kind: 'question' }));
  let active = 0, peak = 0, total = 0;
  const env = makeEnv(notes, null, async u => {
    if (u.startsWith('/api/rc/sessions')) return { sessions: sessions.slice(1) };
    if (u.startsWith('/api/rc/attention?')) {
      total++;
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return { pending: true, obs: 5, kind: 'question' };
    }
  });
  env.ctx.DeckThread = require('./thread.js');
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'), env.ctx);
  await new Promise(resolve => setImmediate(resolve));
  await env.listeners.get('#inboxRefresh').click();
  assert.equal(peak, 4);
  assert.equal(total, 9);
});

test('Inbox unknown row retains its last definitive mark across a stale list', async () => {
  const env = pendingEnv();
  env.server.row = { ...liveRow, attentionState: 'unknown' };
  await env.settle();
  assert.ok(env.chip());
  env.server.row = { attentionState: 'none', attentionObs: 1 };
  await env.tap('#goRefresh');
  assert.ok(env.chip());
  assert.deepStrictEqual(env.view(), PENDING);
});

test('Inbox late notification cannot undo an earlier resolution event', async () => {
  const env = pendingEnv();
  env.server.items = [];
  await env.settle();
  env.event({ type: 'attention', sessionId: 's', pending: false, obs: 7, resolved: ['n'] });
  env.event({ type: 'notification', notification: env.note });
  assert.deepStrictEqual(env.view(), RESOLVED);
});

// The state chip and the body of a prompt card, as the operator reads them.
function cardText(env, id = 'n') {
  const html = env.card(id).innerHTML;
  return { state: html.match(/card-state (k-\w+)">([^<]+)/).slice(1).join(' '), body: /tap to review/.test(html) };
}
const OPEN = { state: 'k-needs Open', body: true };

for (const [by, label] of [['phone', 'Answered from the phone'], ['gone', 'Session or pane ended'], [undefined, 'No longer open'], ['someone', 'No longer open']]) {
  for (const via of ['event', 'list']) {
    test('Inbox card closed by ' + by + ' via ' + via + ' says so', async () => {
      const env = pendingEnv();
      await env.settle();
      assert.deepStrictEqual(cardText(env), OPEN);
      if (via === 'event') env.event({ type: 'attention', sessionId: 's', pending: false, obs: 9, resolved: ['n'], resolvedBy: by && { n: by } });
      else { Object.assign(env.note, { resolvedObs: 9, resolvedBy: by, state: 'closed' }); await env.tap('#inboxRefresh'); }
      assert.deepStrictEqual(cardText(env), { state: 'k-done ' + label, body: false });
    });
  }
}

test('Inbox card without a server sighting never says Open', async () => {
  for (const state of ['unconfirmed', undefined]) {
    const env = pendingEnv();
    env.note.state = state;
    await env.settle();
    assert.deepStrictEqual(cardText(env), { state: 'k-stall Not confirmed as open', body: true });
    assert.equal(env.view().badge, '1', 'still counted: nobody knows that it is closed');
    assert.match(env.card('n').innerHTML, /kind-chip k-needs">Approval/, 'the kind is not grey either');
    assert.ok(!env.view().handled);
  }
});

test('Inbox card stops saying Open when the phone was asleep or cut off', async () => {
  const env = pendingEnv();
  await env.settle();
  assert.deepStrictEqual(cardText(env), OPEN);
  env.clock.skew = 60000;
  env.server.notificationsStatus = 502;
  await env.tap('#inboxRefresh');
  assert.equal(cardText(env).state, 'k-stall Not confirmed as open');
  env.server.notificationsStatus = 200;
  await env.tap('#inboxRefresh');
  assert.deepStrictEqual(cardText(env), OPEN, 'confirmed again');
});

test('Inbox list that was asked for long ago does not say Open', async () => {
  const env = pendingEnv();
  await env.settle();
  let release;
  env.server.delay = new Promise(resolve => { release = resolve; });
  const refresh = env.tap('#inboxRefresh');
  await env.settle();
  env.clock.skew = 60000; // the phone slept while the request was out
  env.server.notificationsStatus = 502; // only that late reply arrives
  release();
  await refresh;
  assert.equal(cardText(env).state, 'k-stall Not confirmed as open');
});

test('Inbox redraws a card when overlapping lists disagree', async () => {
  const env = pendingEnv();
  env.note.state = 'unconfirmed';
  await env.settle();
  let first, second;
  env.note.state = 'open';
  env.server.delay = new Promise(resolve => { first = resolve; });
  const a = env.tap('#inboxRefresh');
  await env.settle();
  env.note.state = 'unconfirmed';
  env.server.delay = new Promise(resolve => { second = resolve; });
  env.poll();
  await env.settle();
  first(); await env.settle();
  assert.deepStrictEqual(cardText(env), OPEN);
  second(); await env.settle();
  assert.equal(cardText(env).state, 'k-stall Not confirmed as open');
  env.server.delay = null;
  await a;
});

test('Inbox list from before a replacement does not say Open again', async () => {
  const env = pendingEnv();
  env.note.stateObs = 3;
  await env.settle();
  let release;
  env.server.delay = new Promise(resolve => { release = resolve; });
  env.poll();
  await env.settle();
  env.event({ type: 'attention', sessionId: 's', pending: true, kind: 'approval', obs: 9, promptId: 'other' });
  release(); await env.settle();
  assert.equal(cardText(env).state, 'k-stall Not confirmed as open');
  env.note.stateObs = 10; // seen again, later
  env.server.delay = null;
  env.poll(); await env.settle();
  assert.deepStrictEqual(cardText(env), OPEN);
});

test('Inbox on screen is checked every poll and redrawn only for a change', async () => {
  const env = pendingEnv();
  await env.settle();
  const drawn = env.card('n');
  env.poll(); await env.settle();
  assert.equal(env.card('n'), drawn, 'nothing changed, nothing rebuilt under the reader');
  Object.assign(env.note, { resolvedObs: 9, state: 'closed' });
  env.poll(); await env.settle();
  assert.equal(cardText(env).state, 'k-done No longer open');
});

test('Inbox card counts the age the server gives', async () => {
  const env = pendingEnv();
  env.note.stateAge = 25000;
  await env.settle();
  assert.deepStrictEqual(cardText(env), OPEN);
  env.clock.skew = 16000;
  env.server.notificationsStatus = 502;
  env.poll(); await env.settle();
  assert.equal(cardText(env).state, 'k-stall Not confirmed as open');
});

test('Inbox card replaced by another prompt does not say Open', async () => {
  const env = pendingEnv();
  env.server.row.attentionObs = env.note.stateObs = 5;
  await env.settle();
  env.event({ type: 'attention', sessionId: 's', pending: true, kind: 'approval', obs: 4, promptId: 'older' });
  assert.deepStrictEqual(cardText(env), OPEN, 'a late event changes nothing');
  env.event({ type: 'attention', sessionId: 's', pending: true, kind: 'approval', obs: 9, promptId: 'other' });
  assert.equal(cardText(env).state, 'k-stall Not confirmed as open');
});

// Replay actual probe verdicts: run go test -v -run TestConfirmRedraw . > log, then set PROMPT_REPLAY=log.
if (process.env.PROMPT_REPLAY) for (const name of ['realDashWidth','realCursor','wrappedAmend','codexCursor']) {
  test('confirm replay ' + name, async () => {
    const log = fs.readFileSync(process.env.PROMPT_REPLAY, 'utf8');
    const sample = log.split('=== RUN   TestConfirmRedraw/' + name + '\n')[1].split('=== RUN')[0];
    const [, pending, unknown, resolved] = sample.match(/probe: pending=(\w+) unknown=(\w+) sameRun=\w+ oldResolved=(\d+)/);
    assert.equal(pending, 'true'); assert.equal(unknown, 'false');
    const env = pendingEnv(); await env.settle(); assert.deepStrictEqual(env.view(), PENDING);
    env.server.attention.obs = 4; env.server.resolveOnProbe = Number(resolved) !== 0;
    await env.tap('#inboxRefresh');
    assert.deepStrictEqual(env.view(), PENDING);
    await answeredInSession(env);
  });
}

// A prompt whose push waits: the card says so, follows a claim, and says afterwards why nothing rang.
test('Inbox held_prompt_says_who_has_it', async () => {
  const env = pendingEnv({ at: Date.now() });
  await env.settle();
  const soon = Date.now() + 60000;
  const card = (id, hold, more) => env.event({ type: 'notification', notification: { ...env.note, id, state: 'open', stateObs: 9, stateAge: 0, hold, ...more } });
  const html = (id) => env.card(id).innerHTML;
  card('H', { kind: 'worktree', until: soon });
  assert.match(html('H'), /card-state k-needs">Open, no notification before \d/);
  assert.match(html('H'), /data-open="s"/, 'he can open it himself meanwhile');
  card('H', { kind: 'worktree', until: soon + 90000, grant: 'some<grant' });
  assert.match(html('H'), /card-state k-needs">Tower has this until \d/);
  assert.doesNotMatch(html('H'), /No notification sent/);
  card('H', { kind: 'worktree', until: Date.now() - 1, grant: 'some<grant' });
  assert.match(html('H'), /card-state k-needs">Open</, 'a hold that is over claims nothing');
  env.event({ type: 'attention', sessionId: 's', pending: false, obs: 10, resolved: ['H'] });
  card('H', { kind: 'worktree', until: soon, grant: 'some<grant', end: 'closed', after: 41000 }, { resolvedObs: 10, state: 'closed' });
  assert.match(html('H'), /card-state k-done">No longer open</);
  assert.match(html('H'), /No notification sent: it was over after 41 s\. Tower had it \(some&lt;grant\)\./);
  card('S', { kind: 'worktree', until: soon, end: 'sent', after: 90000 }, { stateObs: 11 });
  assert.match(html('S'), /card-state k-needs">Open</);
  assert.doesNotMatch(html('S'), /No notification sent/);
});
