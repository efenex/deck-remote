/* Arm self-diagnostic (task deckremote-arm-diag-1129).
 *
 * Safari reports every failed Vault fetch from the arm sheet as a bare TypeError "Load failed"
 * and Web Inspector may not attach. run() walks a probe ladder against the Vault origin, varying
 * one thing per rung from the exact request the arm sheet makes, plus what the page can see of its
 * own CSP / service worker; the sheet shows the result and POSTs it to /api/rc/arm-diag (server log
 * + GET /api/rc/arm-diag). Only statuses, error names/messages, timings and policy text are kept:
 * the throwaway client_nonce is never recorded and no response body is ever read.
 */
(function (root) {
  'use strict';
  const RUNG_MS = 8000;
  const SETTLE_MS = 60; // a securitypolicyviolation event is queued, not synchronous

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const originOf = (u) => { try { return new URL(u).origin; } catch (_) { return String(u || '').split(/[?#]/)[0].slice(0, 120); } };
  const connectSrc = (policy) => ((String(policy || '').match(/(?:^|;)\s*(connect-src[^;]*)/) || [])[1] || '').trim();

  // rung(): one fetch; never throws; reads no body. ok = the browser got an answer and it was a 2xx
  // (or an opaque one for no-cors, which proves the network path); status says the rest.
  async function rung(fetchFn, id, what, url, init, deps) {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const t0 = (deps.now || Date.now)();
    const timer = ctl ? setTimeout(() => ctl.abort(), deps.rungMs || RUNG_MS) : null;
    const st = { id, what, ok: false, ms: 0 };
    try {
      const res = await fetchFn(url, ctl ? Object.assign({}, init, { signal: ctl.signal }) : init);
      st.type = res.type || '';
      st.status = res.status || 0;
      st.ok = res.type === 'opaque' || !!res.ok;
      try { if (res.body && typeof res.body.cancel === 'function') res.body.cancel(); } catch (_) { /* unread */ }
    } catch (e) {
      st.name = String((e && e.name) || 'Error');
      st.message = String((e && e.message) || e);
    } finally { if (timer) clearTimeout(timer); }
    st.ms = Math.max(0, Math.round((deps.now || Date.now)() - t0));
    return st;
  }

  // headerOf(res, name): '' when unreadable.
  const headerOf = (res, name) => { try { return (res.headers && res.headers.get(name)) || ''; } catch (_) { return ''; } };

  // analyse(steps, violations, env, vault) -> one sentence: where the ladder says the bug is.
  function analyse(steps, violations, env, vault) {
    const by = {};
    steps.forEach((s) => { by[s.id] = s; });
    const threw = (id) => by[id] && by[id].name;
    const ok = (id) => by[id] && !by[id].name && by[id].ok;
    const answered = (id) => by[id] && !by[id].name;
    const vOrigin = originOf(vault);
    if ((violations || []).some((v) => /connect-src/.test(v.directive) && v.blocked === vOrigin)) {
      return 'this page\'s CSP blocks ' + vOrigin + ' (connect-src): the page was loaded with an older policy (stale service-worker copy?). Reload after a deploy / remove and re-add the app.';
    }
    if (env.csp_cached && env.csp_fresh && /^no/.test(env.csp_cached_has_vault || '') && /^yes/.test(env.csp_fresh_has_vault || '')) {
      return 'the service worker holds a cached page whose CSP lacks the Vault origin, the server\'s current one has it: stale shell. Close the app fully and reopen, or remove and re-add it.';
    }
    // A cors-mode Vault rung that was answered shows the origin and CORS answers work: the
    // "unreachable" and "ACAO" readings below only hold when none was.
    const corsAnswered = steps.some((s) => /^(health_plain|health_xvr|auth_)/.test(s.id) && !s.name);
    if (threw('health_plain') && threw('health_nocors') && !corsAnswered) {
      return 'even a no-cors GET to Vault fails: the browser cannot reach ' + vOrigin + ' from this page (network, TLS, DNS or a content block), not a CORS matter.';
    }
    if (threw('health_plain') && answered('health_nocors') && !corsAnswered) return 'Vault is reachable (no-cors answers) but a plain CORS GET is rejected: Vault\'s Access-Control-Allow-Origin does not match this page\'s origin.';
    if (ok('health_plain') && threw('health_xvr')) return 'a plain GET works, adding X-Vault-Request fails: the CORS preflight does not allow that header (Access-Control-Allow-Headers).';
    if (answered('auth_asis')) {
      return by.auth_asis.ok ? 'every rung, including the arm\'s own POST, succeeds from this page: the failure is not a fetch-level one (run Diagnose again from the failing step).'
        : 'the POST reaches Vault and is answered HTTP ' + by.auth_asis.status + ': a Vault-side answer (role / redirect_uri / mount), not a browser block.';
    }
    if (threw('auth_asis')) {
      if (ok('auth_simple') || answered('auth_simple')) return 'the arm POST fails but a simple POST (text/plain, no custom header, no preflight) is answered: the preflight for POST + JSON + X-Vault-Request is what Safari rejects.';
      if (answered('auth_follow')) return 'the arm POST fails only with redirect:\'error\': something redirects the request (or Safari treats a preflight redirect as one).';
      if (answered('auth_noref')) return 'the arm POST fails only with referrerPolicy:\'no-referrer\'.';
      if (answered('auth_cache')) return 'the arm POST fails only with cache:\'no-store\'.';
      return 'GETs work but every POST variant fails: POST-specific (preflight response or Vault\'s CORS config for POST).';
    }
    return 'no single rung explains it: read the rung list.';
  }

  async function run(opts) {
    const deps = opts || {};
    const cfg = deps.cfg || {};
    const R = deps.R || root.DeckRunBang;
    const doc = deps.doc || (typeof document !== 'undefined' ? document : null);
    const win = deps.win || (typeof window !== 'undefined' ? window : {});
    const nav = deps.nav || (typeof navigator !== 'undefined' ? navigator : {});
    const fetchFn = deps.fetchFn || ((u, i) => win.fetch(u, i));
    const cachesApi = deps.caches !== undefined ? deps.caches : (typeof caches !== 'undefined' ? caches : null);
    const vault = String(cfg.vault || '');
    const base = vault + '/v1';
    const violations = [];
    const onViolation = (e) => {
      violations.push({ directive: e.effectiveDirective || e.violatedDirective || '', blocked: originOf(e.blockedURI), policy: String(e.originalPolicy || '') });
    };
    if (doc && doc.addEventListener) doc.addEventListener('securitypolicyviolation', onViolation);

    const authBody = () => ({ role: cfg.role, redirect_uri: cfg.redirect, client_nonce: 'armdiag-' + R.nonce() });
    const asIs = () => R.vaultInit('POST', null, authBody());
    const authURL = base + '/auth/' + cfg.mount + '/oidc/auth_url';
    const healthURL = base + '/sys/health';
    const plain = { method: 'GET', mode: 'cors', credentials: 'omit' }; // bare: nothing here may add a preflight trigger
    const without = (init, ...keys) => { const c = Object.assign({}, init); keys.forEach((k) => delete c[k]); return c; };
    const simple = Object.assign(without(asIs(), 'headers'), { headers: { 'Content-Type': 'text/plain' } });

    const ladder = [
      ['health_plain', 'GET sys/health, cors, no custom headers', healthURL, plain],
      ['health_xvr', 'GET sys/health + X-Vault-Request', healthURL, Object.assign({}, plain, { headers: { 'X-Vault-Request': 'true' } })],
      ['auth_asis', 'POST auth_url exactly as the arm sheet does', authURL, asIs()],
      ['auth_follow', 'POST auth_url without redirect:error', authURL, without(asIs(), 'redirect')],
      ['auth_noref', 'POST auth_url without referrerPolicy', authURL, without(asIs(), 'referrerPolicy')],
      ['auth_cache', 'POST auth_url without cache:no-store', authURL, without(asIs(), 'cache')],
      ['auth_simple', 'POST auth_url text/plain, no custom header (no preflight)', authURL, simple],
      ['health_nocors', 'GET sys/health no-cors (opaque = reachable)', healthURL, { method: 'GET', mode: 'no-cors', credentials: 'omit', cache: 'no-store' }],
    ];
    const steps = [];
    for (const [id, what, url, init] of ladder) steps.push(await rung(fetchFn, id, what, url, init, deps));

    // CSP control: a host no sane policy allows. If this document's policy is 'self'-only it is
    // blocked at once and the violation event carries the policy in force.
    steps.push(await rung(fetchFn, 'csp_control', 'GET a host the CSP should block (reads the policy in force)', 'https://armdiag.invalid/', { method: 'GET', mode: 'no-cors', credentials: 'omit', cache: 'no-store' }, deps));
    await sleep(deps.settleMs === undefined ? SETTLE_MS : deps.settleMs);
    if (doc && doc.removeEventListener) doc.removeEventListener('securitypolicyviolation', onViolation);

    // Same-origin views of the CSP: what the server sends now, and what the service worker kept.
    // /vault/callback is wrapped by the same withCSP as the shell but the service worker never
    // touches /vault/, so the header read here is the server's, not a cached copy; it is a static
    // file with no side effects.
    const env = {};
    const vOrigin = originOf(vault);
    const hasVault = (p) => (p ? (connectSrc(p).split(/\s+/).includes(vOrigin) ? 'yes' : 'no') : 'n/a');
    const set = (k, v) => { env[k] = v === undefined || v === null ? '' : String(v); };
    try {
      const res = await fetchFn('/vault/callback', { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
      set('csp_fresh', headerOf(res, 'content-security-policy'));
    } catch (e) { set('csp_fresh_error', (e && e.name) + ': ' + (e && e.message)); }
    try {
      if (cachesApi && cachesApi.match) {
        const hit = await cachesApi.match('/');
        set('csp_cached', hit ? headerOf(hit, 'content-security-policy') : '');
        set('sw_cache_hit', hit ? 'yes' : 'no');
      }
    } catch (e) { set('sw_cache_error', (e && e.name) + ': ' + (e && e.message)); }
    try { if (cachesApi && cachesApi.keys) set('sw_cache_names', (await cachesApi.keys()).join(',')); } catch (_) { /* optional */ }
    set('csp_fresh_has_vault', hasVault(env.csp_fresh));
    set('csp_cached_has_vault', hasVault(env.csp_cached));
    const first = violations.find((v) => v.policy);
    set('csp_enforced_connect_src', first ? connectSrc(first.policy) : '(no violation seen: policy not observable)');
    set('csp_enforced_has_vault', first ? hasVault(first.policy) : 'n/a');

    set('online', nav.onLine);
    set('location_origin', win.location && win.location.origin);
    set('page_referrer_origin', doc && doc.referrer ? originOf(doc.referrer) : '');
    const meta = doc && doc.querySelector ? doc.querySelector('meta[name="referrer"]') : null;
    set('referrer_meta', meta ? meta.content : '');
    set('secure_context', win.isSecureContext);
    set('standalone', (win.matchMedia && win.matchMedia('(display-mode: standalone)').matches) || nav.standalone === true);
    set('sw_controller', nav.serviceWorker && nav.serviceWorker.controller ? 'yes' : 'no');
    const script = doc && doc.querySelector ? doc.querySelector('script[src*="armdiag.js"]') : null;
    set('asset_version', script ? (script.getAttribute('src').match(/[?&]v=([^&]+)/) || [])[1] : '');
    set('user_agent', nav.userAgent);

    const verdict = analyse(steps, violations, env, vault);
    return { trigger: deps.trigger || 'button', verdict, vault, env, steps, violations: violations.slice(0, 8) };
  }

  // format(report, sent) -> the text the arm sheet shows (also what a screenshot should carry).
  function format(rep, sent) {
    const lines = ['→ ' + rep.verdict, ''];
    rep.steps.forEach((s) => {
      const r = s.name ? s.name + ': ' + s.message : (s.type || '') + ' HTTP ' + s.status + (s.ok ? ' ok' : '');
      lines.push((s.name ? '✗ ' : s.ok ? '✓ ' : '· ') + s.id + '  ' + r + '  ' + s.ms + ' ms');
    });
    if (rep.violations.length) lines.push('', 'CSP violations: ' + rep.violations.map((v) => v.directive + ' ' + v.blocked).join('; '));
    lines.push('');
    ['csp_enforced_connect_src', 'csp_enforced_has_vault', 'csp_fresh_has_vault', 'csp_cached_has_vault', 'sw_controller', 'standalone', 'online', 'location_origin', 'asset_version', 'user_agent']
      .forEach((k) => { if (rep.env[k] !== undefined) lines.push(k + ': ' + rep.env[k]); });
    if (sent) lines.push('', sent);
    return lines.join('\n');
  }

  const api = { run, format, analyse, connectSrc, RUNG_MS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckArmDiag = api;
})(typeof window !== 'undefined' ? window : globalThis);
