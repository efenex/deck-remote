// Run: node --test web/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const R = require('./runbang.js');
const D = require('./armdiag.js');

const VAULT = 'https://vault.example.ts.net';
const cfg = { vault: VAULT, mount: 'forgejo-oidc', role: 'runbang-signer', redirect: 'https://deck.example.ts.net/vault/callback' };
const fail = (m) => Object.assign(new TypeError(m || 'Load failed'), { name: 'TypeError' });
const resp = (o) => Object.assign({ ok: true, status: 200, type: 'cors', headers: { get: () => null }, body: null }, o);

// route: (url, init) -> response | throws. Records every call.
function harness(route, extra) {
  const calls = [];
  const doc = {
    referrer: '', listeners: [],
    addEventListener(t, f) { this.listeners.push(f); }, removeEventListener(t, f) { this.listeners = this.listeners.filter((x) => x !== f); },
    querySelector: () => null,
  };
  const opts = Object.assign({
    cfg, R, doc, settleMs: 0, rungMs: 500,
    win: { location: { origin: 'https://deck.example.ts.net' }, isSecureContext: true },
    nav: { onLine: true, userAgent: 'UA/1', serviceWorker: { controller: {} } },
    caches: null,
    fetchFn: async (url, init) => { calls.push({ url, init }); return route(url, init, doc); },
  }, extra || {});
  return { calls, doc, run: (o) => D.run(Object.assign(opts, o || {})) };
}
const byId = (rep, id) => rep.steps.find((s) => s.id === id);

test('the ladder: exact arm POST first, then one variation per rung, then the no-cors GET', async () => {
  const h = harness(() => resp({}));
  const rep = await h.run();
  assert.deepStrictEqual(rep.steps.slice(0, 8).map((s) => s.id),
    ['health_plain', 'health_xvr', 'auth_asis', 'auth_follow', 'auth_noref', 'auth_cache', 'auth_simple', 'health_nocors']);
  const init = (id) => h.calls[rep.steps.findIndex((s) => s.id === id)].init;
  const asis = init('auth_asis');
  const ref = R.vaultInit('POST', null, {});
  for (const k of ['method', 'credentials', 'cache', 'referrerPolicy', 'redirect', 'mode']) assert.strictEqual(asis[k], ref[k], k);
  assert.deepStrictEqual(asis.headers, ref.headers);
  assert.strictEqual(h.calls[2].url, VAULT + '/v1/auth/forgejo-oidc/oidc/auth_url');
  assert.deepStrictEqual(JSON.parse(asis.body).redirect_uri, cfg.redirect);
  assert.ok(!('redirect' in init('auth_follow')) && init('auth_follow').referrerPolicy === 'no-referrer');
  assert.ok(!('referrerPolicy' in init('auth_noref')) && init('auth_noref').redirect === 'error');
  assert.ok(!('cache' in init('auth_cache')) && init('auth_cache').redirect === 'error');
  assert.deepStrictEqual(init('auth_simple').headers, { 'Content-Type': 'text/plain' });
  assert.strictEqual(init('health_plain').headers, undefined);
  assert.strictEqual(init('health_xvr').headers['X-Vault-Request'], 'true');
  assert.strictEqual(init('health_nocors').mode, 'no-cors');
  assert.match(rep.verdict, /every rung|not a fetch-level/);
});

test('a rejection is recorded by name and message with a timing, never thrown', async () => {
  let t = 1000;
  const h = harness(() => { t += 7; throw fail(); }, { now: () => t });
  const rep = await h.run();
  assert.ok(rep.steps.every((s) => s.name === 'TypeError' && s.message === 'Load failed' && s.ms >= 0 && s.ok === false));
  assert.match(rep.verdict, /cannot reach .*no-cors|even a no-cors/);
});

test('opaque no-cors counts as reachable; a hanging fetch is aborted at the rung timeout', async () => {
  const h = harness((url, init) => {
    if (init.mode === 'no-cors') return resp({ type: 'opaque', status: 0, ok: false });
    if (url.includes('/sys/health')) throw fail();
    return new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  }, { rungMs: 20 });
  const rep = await h.run();
  assert.strictEqual(byId(rep, 'health_nocors').ok, true);
  assert.strictEqual(byId(rep, 'health_nocors').type, 'opaque');
  assert.strictEqual(byId(rep, 'auth_asis').name, 'AbortError');
  assert.match(rep.verdict, /Access-Control-Allow-Origin/);
});

test('verdict: preflight header, redirect:error, simple POST, Vault HTTP answer', async () => {
  const route = (rules) => (url, init) => { for (const [f, r] of rules) if (f(url, init)) return typeof r === 'function' ? r() : r; return resp({}); };
  let rep = await harness(route([[(u, i) => i.headers && i.headers['X-Vault-Request'] && !i.method.includes('POST'), () => { throw fail(); }]])).run();
  assert.match(rep.verdict, /X-Vault-Request fails/);
  rep = await harness(route([[(u, i) => i.redirect === 'error' && i.method === 'POST', () => { throw fail(); }]])).run();
  assert.match(rep.verdict, /redirect:'error'/);
  rep = await harness(route([[(u, i) => i.method === 'POST' && i.headers['X-Vault-Request'], () => { throw fail(); }]])).run();
  assert.match(rep.verdict, /preflight/);
  rep = await harness(route([[(u, i) => i.method === 'POST', resp({ ok: false, status: 400 })]])).run();
  assert.match(rep.verdict, /HTTP 400/);
});

test('only cache:no-store requests fail: the cache verdict, not "ACAO" or "unreachable"', async () => {
  const rep = await harness((url, init) => { if (init.cache === 'no-store') throw fail(); return resp({}); }).run();
  assert.strictEqual(byId(rep, 'health_plain').name, undefined, 'the baseline GET is bare');
  assert.strictEqual(byId(rep, 'health_xvr').name, undefined);
  assert.strictEqual(byId(rep, 'auth_cache').name, undefined);
  assert.strictEqual(byId(rep, 'auth_asis').name, 'TypeError');
  assert.match(rep.verdict, /only with cache:'no-store'/);
});

test('CSP: a violation event names the directive and the policy in force; verdict blames the CSP', async () => {
  const policy = "default-src 'self'; connect-src 'self' wss://deck.example.ts.net; worker-src 'self'";
  const h = harness((url, init, doc) => {
    if (url.startsWith(VAULT) || url.includes('armdiag.invalid')) {
      doc.listeners.forEach((f) => f({ effectiveDirective: 'connect-src', blockedURI: url + '?state=SECRET&code=X', originalPolicy: policy }));
      throw fail();
    }
    return resp({});
  });
  const rep = await h.run();
  assert.strictEqual(rep.violations[0].directive, 'connect-src');
  assert.strictEqual(rep.violations[0].blocked, VAULT);
  assert.strictEqual(rep.env.csp_enforced_has_vault, 'no');
  assert.strictEqual(rep.env.csp_enforced_connect_src, "connect-src 'self' wss://deck.example.ts.net");
  assert.match(rep.verdict, /CSP blocks https:\/\/vault/);
  assert.ok(!JSON.stringify(rep).includes('SECRET'));
  assert.strictEqual(h.doc.listeners.length, 0, 'listener removed');
});

test('CSP: the service worker holds an older policy than the server sends', async () => {
  const hdr = (v) => ({ get: (n) => (n === 'content-security-policy' ? v : null) });
  const fresh = "connect-src 'self' " + VAULT, old = "connect-src 'self'";
  const h = harness((url) => (url === '/vault/callback' ? resp({ headers: hdr(fresh) }) : url.startsWith(VAULT) ? (() => { throw fail(); })() : resp({})), {
    caches: { match: async () => resp({ headers: hdr(old) }), keys: async () => ['deck-remote-v65'] },
  });
  const rep = await h.run();
  assert.strictEqual(rep.env.csp_fresh_has_vault, 'yes');
  assert.strictEqual(rep.env.csp_cached_has_vault, 'no');
  assert.strictEqual(rep.env.sw_cache_names, 'deck-remote-v65');
  assert.match(rep.verdict, /service worker holds a cached page/);
});

test('the throwaway nonce and response bodies never enter the report', async () => {
  let nonce = '';
  const h = harness((url, init) => {
    if (init.body && init.method === 'POST') nonce = JSON.parse(init.body).client_nonce;
    return resp({ body: { cancel() {} }, json() { throw new Error('body read'); }, text() { throw new Error('body read'); } });
  });
  const rep = await h.run();
  assert.ok(nonce.startsWith('armdiag-') && nonce.length > 12);
  assert.ok(!JSON.stringify(rep).includes(nonce));
});

test('format: verdict first, a line per rung, the sent line last', async () => {
  const rep = await harness(() => { throw fail(); }).run({ trigger: 'fail:auth_url' });
  assert.strictEqual(rep.trigger, 'fail:auth_url');
  const text = D.format(rep, '✓ sent');
  assert.ok(text.startsWith('→ '));
  assert.match(text, /✗ health_plain {2}TypeError: Load failed {2}\d+ ms/);
  assert.ok(text.endsWith('✓ sent'));
});

test('runbang: a Vault fetch that never answered is tagged for the self-diagnostic', async () => {
  await assert.rejects(R.vaultAuthURL(cfg, 'n', async () => { throw fail(); }), (e) => e.network === true && e.phase === 'auth_url' && /Load failed/.test(e.message));
});

test('armdiag.js is loaded before app.js, cached by the service worker, and the arm sheet wires Diagnose', () => {
  const fs = require('node:fs'), path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.match(html, /<script src="\/runbang\.js\?v=\d+"><\/script>[\s\S]*<script src="\/armdiag\.js\?v=\d+"><\/script>[\s\S]*<script src="\/app\.js/);
  assert.match(sw, /'\/armdiag\.js\?v=\d+'/);
  assert.match(app, /data-rb', 'diagnose'/);
  assert.match(app, /api\('POST', '\/api\/rc\/arm-diag'/);
  assert.match(app, /e && e\.network\) runDiag\('fail:'/);
});
