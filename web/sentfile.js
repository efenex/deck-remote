// Files a session sent with Claude Code's SendUserFile tool (sentfile.go):
// the card shown in the thread and the inbox, and the viewer's bridge to a
// sandboxed HTML file (its localStorage writes and blob downloads).
(function (root) {
  'use strict';

  const STORE_PREFIX = 'dr.sentfile.store:';
  const STORE_MAX = 1024 * 1024; // chars kept per file (its scores, settings…)
  const KEY_MAX = 256;
  const DOWNLOAD_MAX = 10 * 1024 * 1024;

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
    if (card.error && !f.delivered) return { ok: false, text: 'not delivered: ' + card.error };
    if (f.delivered) return { ok: true, text: 'delivered' };
    return { ok: false, text: 'not delivered' + (f.reason ? ': ' + f.reason : '') };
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
        const b = mk('button', 'sf-open', f.kind === 'download' ? 'Download' : 'Open');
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

  // ---- viewer bridge (the parent side of the shim in sentfile.go) ----

  function storeKey(path) { return STORE_PREFIX + path; }

  function loadStore(ls, path) {
    try { const o = JSON.parse(ls.getItem(storeKey(path)) || '{}'); return o && typeof o === 'object' ? o : {}; } catch (_) { return {}; }
  }

  // applyStore validates one {key, value} message from the framed file and
  // returns the new store, or null when it must be refused.
  function applyStore(store, key, value) {
    if (typeof key !== 'string' || !key || key.length > KEY_MAX) return null;
    if (value !== null && typeof value !== 'string') return null;
    const next = Object.assign({}, store);
    if (value === null) delete next[key]; else next[key] = value;
    if (JSON.stringify(next).length > STORE_MAX) return null;
    return next;
  }

  function saveStore(ls, path, store) {
    try { ls.setItem(storeKey(path), JSON.stringify(store)); return true; } catch (_) { return false; }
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
      return { drSentfile: 'download', blob: d.blob, name: safeName(d.name) };
    }
    return null;
  }

  function safeName(n) {
    n = String(n || 'download').replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 120);
    return n.replace(/^\.+/, '') || 'download';
  }

  const api = { humanSize, where, fileStatus, summary, cardEl, storeKey, loadStore, applyStore, saveStore, seedName, checkMessage, safeName, STORE_MAX, DOWNLOAD_MAX };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckSentFile = api;
})(typeof window !== 'undefined' ? window : globalThis);
