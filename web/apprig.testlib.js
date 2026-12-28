// The real app.js on a stub page, for tests that need no browser. Not a test itself.
'use strict';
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
      querySelector: s => s === '#sheetCheckPerm' || s === '#approvalActions' ? get(s) : mkEl('q'), querySelectorAll: () => [], remove() {}, focus() {}, blur() {}, dispatchEvent() {}, scrollIntoView() {},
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
    const status = (body && body.$status) || 200; // a route answers with an error: { $status: 502, error: '…' }
    if (body && body.$status) { body = Object.assign({}, body); delete body.$status; }
    return { ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body, body: null };
  };
  const ctx = {
    document, window: win, localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { serviceWorker: { addEventListener() {}, register: async () => ({}), ready: new Promise(() => {}) }, clipboard: {} }, location: { href: 'http://x/', origin: 'http://x', search: '', hash: '', pathname: '/' },
    history: { replaceState() {} }, fetch, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    URL, URLSearchParams, EventSource: function () { this.readyState = 1; this.close = () => { this.readyState = 2; }; Promise.resolve().then(() => { if (this.readyState === 1 && this.onopen) this.onopen(); }); }, WebSocket: function () { this.close = () => {}; },
    DeckRecovery: require('./recovery.js'), DeckNetwork: require('./network.js'), DeckGestures: { wireSwipeDismiss: () => () => {} }, DeckMarkdown: Object.assign({}, require('./markdown.js'), { render: (s) => String(s) }), DeckThread: {}, DeckPulse: require('./pulse.js'), DeckPair: require('./pair.js'), DeckVersion: require('./version.js'), DeckDrafts: require('./towerdraft.js'), DeckTaps: require('./taps.js'), Notification: { permission: 'default' },
    confirm: () => true, requestAnimationFrame: (f) => f(), AbortController, Event, Date, Promise, JSON, Math, Set, Map, Array, Object, String, Number, Error,
  };
  ctx.window = Object.assign(win, ctx);
  ctx.self = ctx.globalThis = ctx.window;
  return { ctx, store, listeners, els, mkEl, docLs };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function walk(n, fn) { fn(n); (n.children || []).forEach((c) => c && typeof c === 'object' && walk(c, fn)); }
const find = (root, f) => { const o = []; walk(root, (n) => { if (f(n)) o.push(n); }); return o; };
const strip = (h) => String(h).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
// expose: names from inside app.js that the test wants in env.app.
async function boot(routes, setup, expose = []) {
  const env = makeEnv([], null, routes);
  let es;
  env.ctx.window.EventSource = env.ctx.EventSource = function () { this.readyState = 1; this.close = () => {}; es = this; Promise.resolve().then(() => this.onopen && this.onopen()); };
  env.ctx.DeckThread = env.ctx.window.DeckThread = require('./thread.js');
  env.ctx.DeckChoices = env.ctx.window.DeckChoices = require('./choices.js');
  env.ctx.DeckRunBang = env.ctx.window.DeckRunBang = require('./runbang.js');
  env.ctx.crypto = env.ctx.window.crypto = globalThis.crypto; env.ctx.TextEncoder = TextEncoder; env.ctx.TextDecoder = TextDecoder; env.ctx.Uint8Array = Uint8Array;
  if (setup) setup(env);
  vm.createContext(env.ctx);
  const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8').replace(/\}\)\(\);\s*$/, 'window.testApp = { ' + expose.join(', ') + ' };\n})();\n');
  vm.runInContext(src, env.ctx, { filename: 'app.js' });
  env.app = env.ctx.window.testApp;
  await sleep(120);
  const body = env.ctx.document.body;
  env.toasts = () => body.children.filter((c) => c.className === 'toast').map((c) => strip(c.innerHTML));
  env.emit = (ev) => es.onmessage({ data: JSON.stringify(ev) });
  return env;
}

module.exports = { boot, sleep, find, strip, walk };
