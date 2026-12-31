// Files a session sent with Claude Code's SendUserFile tool (sentfile.go):
// the card shown in the thread and the inbox, and the viewer's bridge to a
// sandboxed HTML file (its localStorage writes and blob downloads).
(function (root) {
  'use strict';

  // A sent file's own storage lives in the app origin's localStorage, next to
  // the app's token and prefs. It gets a bounded share: FILE_MAX chars per
  // file, TOTAL_MAX across all of them, least recently used file evicted first,
  // and the app's own writes (safeSet) drop it all before they would fail.
  const STORE_PREFIX = 'dr.sentfile.store:';
  const INDEX_KEY = 'dr.sentfile.index'; // {path: last used ms}
  const FILE_MAX = 256 * 1024;
  const TOTAL_MAX = 1024 * 1024;
  const KEY_MAX = 256;
  const DOWNLOAD_MAX = 10 * 1024 * 1024;
  // The whole file is held in memory for the share sheet. This is the server's own limit
  // (sentFileMaxBytes): a larger file has no button on its card, and the card says why.
  const FETCH_MAX = 30 * 1024 * 1024;

  function humanSize(n) {
    if (!n || n < 0) return '';
    const r = (x) => (Math.round(x * 10) / 10).toString();
    if (n >= 1 << 20) return r(n / (1 << 20)) + ' MiB';
    if (n >= 1 << 10) return r(n / (1 << 10)) + ' KiB';
    return n + ' B';
  }

  // where: the "on <host>: <path>" line shown when the file cannot open here.
  function where(card, f) { return 'on ' + (card.host || 'the host') + ': ' + f.path; }

  function fileStatus(card, f) {
    if (f.delivered) return { ok: true, text: 'delivered' };
    const reason = f.reason || card.error;
    if (f.partial === true) return { ok: false, text: reason };
    return { ok: false, text: 'not delivered' + (reason ? ': ' + reason : '') };
  }

  function summary(card) {
    const n = (card.files || []).length;
    const bad = (card.files || []).filter((f) => !f.delivered).length;
    const what = n === 1 ? 'Sent a file' : 'Sent ' + n + ' files';
    return bad ? what + ' · ' + (bad === n ? 'not delivered' : bad + ' not delivered') : what;
  }

  // cardEl builds the card. doc is the document (tests pass a fake). Buttons
  // carry data-sf-session / data-sf-card / data-sf-index; app.js delegates.
  function cardEl(doc, card, sessionId, fmtTime) {
    const mk = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const box = mk('div', 'sentfile');
    box.dataset.card = card.id || '';
    const top = mk('div', 'sf-top');
    top.appendChild(mk('span', 'sf-icon', '📎'));
    top.appendChild(mk('span', 'sf-sum', summary(card)));
    if (card.ts && fmtTime) top.appendChild(mk('span', 'sf-time', fmtTime(card.ts)));
    box.appendChild(top);
    if (card.caption) box.appendChild(mk('div', 'sf-caption', card.caption));
    (card.files || []).forEach((f, i) => {
      const row = mk('div', 'sf-file');
      const head = mk('div', 'sf-head');
      head.appendChild(mk('span', 'sf-name', f.name || f.path || 'file'));
      const sz = humanSize(f.size);
      if (sz) head.appendChild(mk('span', 'sf-size', sz));
      const st = fileStatus(card, f);
      head.appendChild(mk('span', 'sf-status ' + (st.ok ? 'ok' : 'bad'), st.text));
      row.appendChild(head);
      if (f.openable && sessionId) {
        const b = mk('button', 'sf-open', { download: 'Download', video: 'Play', audio: 'Play' }[f.kind] || 'Open');
        b.type = 'button';
        b.dataset.sfSession = sessionId;
        b.dataset.sfCard = card.id;
        b.dataset.sfIndex = String(i);
        row.appendChild(b);
      } else {
        const w = mk('div', 'sf-where', where(card, f) + (f.why ? ' — ' + f.why : ''));
        row.appendChild(w);
      }
      box.appendChild(row);
    });
    return box;
  }

  // refused: the server will not open this file (gone, changed, no longer its session's). The card then
  // says why in place of a button that cannot work. Not for 401/403: those are about this phone, not the file.
  function refused(card, index, err) {
    const f = card && card.files && card.files[index];
    if (!f || !err || ![404, 409, 413, 415].includes(err.status)) return false;
    f.openable = false;
    f.why = err.message;
    return true;
  }

  // canShare: this browser has a share sheet that takes this file. nav is navigator.
  function canShare(nav, name, type) {
    try { return !!(nav && nav.canShare && nav.share && nav.canShare({ files: [new root.File(['x'], name, { type })] })); } catch (_) { return false; }
  }

  // plan: how the page shows what the open call returned.
  //   link  the browser's own download, for a type that is never shown. Not in the iPhone home-screen
  //         app: iOS puts its file page in place of the whole app there, with no way back.
  //   tab   the "Open in tab" link, which could do the same there
  //   get   fetch the file for the buttons under the title; save and share say which of them there are
  function plan(kind, home, share) {
    const pass = kind === 'download' || kind === 'video' || kind === 'audio';
    const link = kind === 'download' && !home && !share;
    const get = !link && kind !== 'html' && (pass || home);
    return { link, tab: !pass && kind !== 'html' && !home, get, save: !home, share };
  }

  // ---- viewer bridge (the parent side of the shim in sentfile.go) ----

  function storeKey(path) { return STORE_PREFIX + path; }

  function readIndex(ls) {
    try { const o = JSON.parse(ls.getItem(INDEX_KEY) || '{}'); return o && typeof o === 'object' ? o : {}; } catch (_) { return {}; }
  }
  function writeIndex(ls, idx) { try { ls.setItem(INDEX_KEY, JSON.stringify(idx)); } catch (_) { /* best effort */ } }

  function loadStore(ls, path, now) {
    if (!path) return {};
    let o = {};
    try { o = JSON.parse(ls.getItem(storeKey(path)) || '{}'); } catch (_) { o = {}; }
    if (!o || typeof o !== 'object') o = {};
    const idx = readIndex(ls);
    if (ls.getItem(storeKey(path)) != null) { idx[path] = now || Date.now(); writeIndex(ls, idx); }
    return o;
  }

  // applyStore validates one {key, value} message from the framed file and
  // returns the new store, or null when it must be refused.
  function applyStore(store, key, value) {
    if (typeof key !== 'string' || !key || key.length > KEY_MAX) return null;
    if (value !== null && typeof value !== 'string') return null;
    const next = Object.assign({}, store);
    if (value === null) delete next[key]; else next[key] = value;
    if (JSON.stringify(next).length > FILE_MAX) return null;
    return next;
  }

  // evictOldest removes the least recently used store other than keep.
  function evictOldest(ls, idx, keep) {
    let old = null;
    for (const p of Object.keys(idx)) if (p !== keep && (old === null || idx[p] < idx[old])) old = p;
    if (old === null) return false;
    try { ls.removeItem(storeKey(old)); } catch (_) { /* ignore */ }
    delete idx[old];
    return true;
  }

  function saveStore(ls, path, store, now) {
    if (!path) return false;
    const body = JSON.stringify(store || {});
    if (body.length > FILE_MAX) return false;
    const idx = readIndex(ls);
    for (const p of Object.keys(idx)) if (ls.getItem(storeKey(p)) == null) delete idx[p]; // stale index rows
    const size = (p) => { const v = ls.getItem(storeKey(p)); return v == null ? 0 : v.length; };
    let total = body.length;
    for (const p of Object.keys(idx)) if (p !== path) total += size(p);
    while (total > TOTAL_MAX) {
      const before = Object.keys(idx).filter((p) => p !== path).map(size).reduce((a, b) => a + b, 0);
      if (!evictOldest(ls, idx, path)) return false;
      total -= before - Object.keys(idx).filter((p) => p !== path).map(size).reduce((a, b) => a + b, 0);
    }
    for (;;) {
      try { ls.setItem(storeKey(path), body); break; } catch (_) {
        if (!evictOldest(ls, idx, path)) { writeIndex(ls, idx); return false; }
      }
    }
    idx[path] = now || Date.now();
    writeIndex(ls, idx);
    return true;
  }

  // safeSet is the app's own write (token, prefs): when the origin quota is
  // full it drops every sent-file store first, then tries once more.
  function safeSet(ls, key, value) {
    try { ls.setItem(key, value); return true; } catch (_) { /* full: make room */ }
    const drop = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (k && (k.startsWith(STORE_PREFIX) || k === INDEX_KEY)) drop.push(k);
    }
    if (!drop.length) return false;
    drop.forEach((k) => { try { ls.removeItem(k); } catch (_) { /* ignore */ } });
    try { ls.setItem(key, value); return true; } catch (_) { return false; }
  }

  // seedName is the iframe name that hands the stored values to the shim
  // synchronously (it reads and clears window.name before the page runs).
  function seedName(store) { return 'drs:' + JSON.stringify(store || {}); }

  // checkMessage accepts only the two shim messages, only from the viewer's
  // own frame. Returns the message or null.
  function checkMessage(ev, frameWindow) {
    if (!frameWindow || ev.source !== frameWindow) return null;
    const d = ev.data;
    if (!d || typeof d !== 'object') return null;
    if (d.drSentfile === 'store') return d;
    if (d.drSentfile === 'download') {
      const B = root.Blob;
      if (!B || !(d.blob instanceof B) || d.blob.size > DOWNLOAD_MAX) return null;
      // Re-typed: the page picked the type, and a text/html blob must never be
      // something the app origin could render.
      return { drSentfile: 'download', blob: new B([d.blob], { type: 'application/octet-stream' }), name: safeName(d.name) };
    }
    return null;
  }

  function safeName(n) {
    n = String(n || 'download').replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 120);
    return n.replace(/^\.+/, '') || 'download';
  }

  const api = { humanSize, where, fileStatus, summary, cardEl, refused, canShare, plan, storeKey, loadStore, applyStore, saveStore, safeSet, seedName, checkMessage, safeName, FILE_MAX, TOTAL_MAX, DOWNLOAD_MAX, FETCH_MAX };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckSentFile = api;
})(typeof window !== 'undefined' ? window : globalThis);
