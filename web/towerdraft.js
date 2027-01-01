// Tower tab reply drafts (G15): typed answers must survive every overview refresh.
// Pure helpers, no DOM of their own (elements are duck-typed). Loaded before app.js; the same
// file is required by node --test (towerdraft.test.js).
//
// renderTower rebuilds the whole list, so each refresh made a fresh <textarea> per ask and the
// operator's half-typed reply vanished. The rules, all of them here or wired from app.js:
//   1. a draft is kept per ask id (store: memory + localStorage, so a reload / PWA resume keeps it),
//      updated on every input, cleared only when its reply was sent OK (or the operator discards it);
//   2. a refresh never tears down a focused, non-empty reply box (shouldDefer): it waits for blur;
//   3. when the ask closes while a draft exists the draft is shown in an "ask closed" box (orphans);
//   4. a render that does run restores value, focus and caret (capture / restore).
(function (root) {
  'use strict';

  const KEY = 'dr-tower-drafts';
  const TTL_MS = 7 * 86400000; // an abandoned draft is forgotten after a week
  const MAX = 50;              // drafts kept; the oldest go first

  // createStore(storage[, {key, now}]): ask id -> text. `storage` is localStorage-like and may be
  // missing or throw (private mode, quota): the drafts then live in memory only.
  function createStore(storage, opts) {
    const o = opts || {};
    const key = o.key || KEY;
    const now = o.now || Date.now;
    const m = new Map(); // id -> { t: text, at: ms }

    function save() {
      if (!storage) return;
      try {
        if (!m.size) storage.removeItem(key);
        else storage.setItem(key, JSON.stringify(Object.fromEntries(m)));
      } catch (_) { /* memory copy still holds */ }
    }
    function prune() {
      const cut = now() - TTL_MS;
      for (const [id, d] of m) if (!(d.at > cut)) m.delete(id);
      if (m.size > MAX) {
        [...m.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, m.size - MAX).forEach(([id]) => m.delete(id));
      }
    }
    try {
      const raw = storage ? JSON.parse(storage.getItem(key) || '{}') : {};
      Object.keys(raw || {}).forEach((id) => {
        const d = raw[id];
        if (d && typeof d.t === 'string' && d.t.trim() && typeof d.at === 'number') m.set(id, { t: d.t, at: d.at });
      });
      prune();
    } catch (_) { /* corrupt entry: start empty */ }

    return {
      get(id) { const d = m.get(String(id)); return d ? d.t : ''; },
      // an empty (whitespace-only) text is "no draft"
      set(id, text) {
        const k = String(id);
        if (!String(text == null ? '' : text).trim()) { if (m.delete(k)) save(); return; }
        m.set(k, { t: String(text), at: now() });
        prune();
        save();
      },
      clear(id) { if (m.delete(String(id))) save(); },
      ids() { return [...m.keys()]; },
    };
  }

  // randomUUID needs https; the page also runs on plain http in the tailnet.
  const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');

  // createSends(storage[, {key, now, newId}]): what became of the last typed answer per ask. The
  // server keeps the records (tower_typed.go); this phone remembers, also over a reload, which one
  // is its own: only then does "sent" clear the draft here. phase: posting | noanswer (the request
  // got no answer: it may be there) | waiting | sent | failed | unknown.
  function createSends(storage, opts) {
    const o = opts || {};
    const key = o.key || 'dr-tower-sends';
    const now = o.now || Date.now;
    const newId = o.newId || randomId;
    const mine = new Map();  // ask -> {client, text, phase, id, error, at}
    const other = new Map(); // ask -> the server's record of an answer from elsewhere
    const word = (typeof module !== 'undefined' && module.exports ? require('./choices.js') : root.DeckChoices).waits;
    const early = new Map(); // request id -> a verdict that came before the response
    const open = (r) => !!r && ['posting', 'noanswer', 'waiting'].includes(r.phase);

    try {
      const raw = storage ? JSON.parse(storage.getItem(key) || '{}') : {};
      Object.keys(raw || {}).forEach((ask) => {
        const r = raw[ask];
        if (r && typeof r.client === 'string' && typeof r.text === 'string' && r.at > now() - TTL_MS) {
          mine.set(ask, Object.assign({}, r, { phase: r.phase === 'posting' ? 'noanswer' : r.phase }));
        }
      });
    } catch (_) { /* corrupt entry: start empty */ }
    function save() {
      if (!storage) return;
      const keep = {};
      mine.forEach((r, ask) => { if (open(r)) keep[ask] = r; });
      try { storage.setItem(key, JSON.stringify(keep)); } catch (_) { /* memory copy still holds */ }
    }
    function settle(r, phase, error) { r.phase = phase; r.error = error || ''; r.again = r.no = false; }
    const latest = (ask) => {
      const a = mine.get(ask), b = other.get(ask);
      return a && b ? (open(a) || a.at >= b.at ? a : b) : a || b;
    };

    return {
      // The answer to post. The same text again, while nobody knows about the first, is the same answer.
      begin(ask, text) {
        const r = mine.get(ask);
        if (open(r) && r.text === text) { settle(r, 'posting'); r.postedAt = now(); save(); return r.client; }
        const client = newId();
        mine.set(ask, { client, text, phase: 'posting', id: '', error: '', at: now(), postedAt: now() });
        save();
        return client;
      },
      accepted(ask, client, res) {
        const r = mine.get(ask);
        if (!r || r.client !== client || r.phase !== 'posting') return;
        r.id = (res && res.requestId) || '';
        const v = early.get(r.id) || { state: (res && res.state) || 'waiting', error: res && res.error };
        settle(r, v.state, v.error);
        save();
      },
      // No connection: the same answer goes out again by itself.
      again(ask, client) { const r = mine.get(ask); if (r && r.client === client && r.phase === 'posting') r.again = true; },
      // sure: the server said no. Otherwise the answer may be there.
      refused(ask, client, sure, message) {
        const r = mine.get(ask);
        if (!r || r.client !== client || r.phase !== 'posting') return;
        settle(r, sure ? 'failed' : 'noanswer', message);
        r.no = sure;
        save();
      },
      verdict(ask, id, state, error) {
        early.set(id, { state, error });
        const r = mine.get(ask);
        if (r && r.id === id) { settle(r, state, error); save(); }
      },
      // What a waiting answer waits for (SSE).
      waiting(ask, id, since, why) {
        [mine.get(ask), other.get(ask)].forEach((r) => { if (r && r.id === id && r.phase === 'waiting') { r.since = since; r.why = why; } });
      },
      // The records of an overview read, oldest first.
      sync(list) {
        if (!Array.isArray(list)) return;
        other.clear();
        list.forEach((x) => {
          const r = mine.get(x.ask);
          if (r && ((x.client && x.client === r.client) || x.id === r.id)) {
            // a read from before the verdict or the response changes nothing
            if (r.phase === 'posting' || (x.state === 'waiting' && !open(r))) return;
            r.id = x.id;
            settle(r, x.state, x.error);
            r.since = x.at; r.why = x.why;
          } else other.set(x.ask, { id: x.id, text: x.text || '', phase: x.state, error: x.error || '', at: x.at, since: x.at, why: x.why });
        });
        save();
      },
      // The text of an own answer that tower has now, once: the draft may go.
      takeDelivered(ask) {
        const r = mine.get(ask);
        if (!r || r.phase !== 'sent' || r.taken) return null;
        r.taken = true;
        return r.text;
      },
      asks: () => [...new Set([...mine.keys(), ...other.keys()])],
      busy(ask, text) { const r = latest(ask); return !!r && (r.phase === 'posting' || r.phase === 'waiting') && r.text === text; },
      // The latest answer that may have reached tower, from this phone or another. One that failed did not.
      typed(ask) { const r = latest(ask); return r && r.phase !== 'failed' ? r.text : ''; },
      // The line under the reply box. restore: a text that did not arrive. resend: it may go again with
      // one tap (never when the server said no to it).
      view(ask) {
        const r = latest(ask);
        if (!r) return null;
        const q = r.text ? ': “' + r.text + '”' : '';
        switch (r.phase) {
          case 'posting': return { kind: 'warn', text: r.again ? 'No connection, sending again' + q : 'Sending…', since: r.again ? 0 : r.postedAt };
          case 'waiting': return { kind: 'warn', text: 'Waiting for tower' + (r.why ? ' ' + (word(r.since, r.why) || '') : '') + q };
          case 'sent': return { kind: 'sent', text: 'Delivered to tower' + q };
          case 'failed': return { kind: 'err', text: 'Not delivered (' + (r.error || 'no reason given') + ')' + q, restore: r.text, resend: r === mine.get(ask) && !r.no ? r.text : '' };
          case 'unknown': return { kind: 'warn', text: 'Not confirmed: tower may or may not have this answer. Check before you send it again' + q, restore: r.text };
          default: return { kind: 'warn', text: 'Not confirmed: ' + (r.error || 'no answer from the server') + '. It may have been sent; it is never sent twice' + q, restore: r.text, resend: r.text };
        }
      },
    };
  }

  // Ask ids the data still lists, folded ones included (a folded ask renders no reply box but is
  // not closed). model: every kind==='ask' item of every section; legacy overview: waiting plus
  // waiting_folded. Both are read when both are given, so a source switch never looks like a close.
  function presentAskIds(model, overview) {
    const ids = new Set();
    ((model && model.sections) || []).forEach((s) => (s.items || []).forEach((it) => { if (it && it.kind === 'ask' && it.id != null) ids.add(String(it.id)); }));
    const o = overview || {};
    (o.waiting || []).concat(o.waiting_folded || []).forEach((w) => { if (w && w.id != null) ids.add(String(w.id)); });
    return ids;
  }

  // Drafts whose ask is no longer listed: [{id, text}], newest data first by insertion order.
  function orphans(store, present) {
    return store.ids().filter((id) => !present.has(id)).map((id) => ({ id, text: store.get(id) }));
  }

  // Is `active` (document.activeElement) a Tower reply box holding text? Then the list must not be rebuilt.
  function shouldDefer(active) {
    return !!(active && active.tagName === 'TEXTAREA' && active.dataset && active.dataset.ask && String(active.value || '').trim());
  }

  // capture(active) -> a snapshot of the focused reply box (any content), restore(list, snap) after a rebuild.
  function capture(active) {
    if (!active || active.tagName !== 'TEXTAREA' || !active.dataset || !active.dataset.ask) return null;
    return { id: active.dataset.ask, start: active.selectionStart, end: active.selectionEnd, dir: active.selectionDirection };
  }
  function restore(list, snap) {
    if (!snap || !list) return false;
    const ta = [...list.querySelectorAll('textarea')].find((t) => t.dataset && t.dataset.ask === snap.id);
    if (!ta) return false;
    try {
      ta.focus({ preventScroll: true });
      if (typeof snap.start === 'number') ta.setSelectionRange(snap.start, snap.end, snap.dir || 'none');
    } catch (_) { /* detached or unfocusable: the draft value is still there */ }
    return true;
  }

  const api = { KEY, TTL_MS, MAX, createStore, createSends, randomId, presentAskIds, orphans, shouldDefer, capture, restore };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckDrafts = api;
})(typeof window !== 'undefined' ? window : globalThis);
