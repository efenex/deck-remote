/* A session on another machine that waits for one word: how it stands, and the link to that machine's own
 * page, where the go is given (tower_go.go). This page sends no go and asks for no Face ID. All text from data
 * goes in through textContent. Loaded before app.js; the same file is required by node --test (askgo.test.js).
 */
(function (root) {
  'use strict';

  // said(look, now) -> one line about the session
  function said(g, now) {
    const at = g && g.since ? new Date(g.since) : null;
    if (!g) return 'Looking at the session…';
    if (g.state === 'ready') {
      if (!at || isNaN(at)) return 'Ready.';
      const min = Math.max(0, Math.round((now - at) / 60000));
      return 'Ready since ' + at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + (min < 60 ? '' : min < 2880 ? ', ' + Math.round(min / 60) + ' hours ago' : ', ' + Math.round(min / 1440) + ' days ago') + '.';
    }
    return { busy: 'Busy now.', other: 'Not ready: it does not wait for this word now.', gone: 'This session is not there any more.',
      asleep: 'The laptop does not answer: it sleeps or has no network. The page below opens only when it is awake.' }[g.state] || 'I cannot tell how the session stands.';
  }

  function box(doc, ask, links, o) {
    if (!Array.isArray(links) || !links.length) return null;
    const mk = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const now = o.now || Date.now, wrap = mk('div', 'pass');
    wrap.append(mk('div', 'pass-head', 'Waits for your go, on the laptop'));
    const lines = links.map((g) => {
      const row = mk('div', 'pass-row'), say = mk('div', 'pass-file go-state', said(null));
      say.setAttribute('role', 'status');
      const a = mk('a', 'go-link', g.word + ' ›');
      a.href = g.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
      a.addEventListener('click', (e) => { e.stopPropagation(); if (!o.live()) e.preventDefault(); });
      row.append(mk('div', 'pass-name', g.title + (g.label ? ' · ' + g.label : '')), say, a);
      wrap.append(row);
      return say;
    });
    wrap.append(mk('div', 'pass-file', 'Opens the laptop’s own page. You see its last answer there and give the go with Face ID.'));
    o.api('GET', '/api/rc/tower/go?ask=' + encodeURIComponent(ask), undefined, false, 45000)
      .then((r) => lines.forEach((n, i) => { n.textContent = said((r.go || [])[i] || {}, now()); }), () => lines.forEach((n) => { n.textContent = said({}); }));
    return wrap;
  }

  const api = { said, box };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckGo = api;
})(typeof window !== 'undefined' ? window : globalThis);
