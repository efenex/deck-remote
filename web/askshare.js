/* What an ask hands the operator to pass on to somebody else: files and texts, with Open, Copy and
 * Share (tower_share.go). The page sends the ask, the place in its list and the checksum it was shown;
 * the server reads the file at that moment and refuses it when it is no longer the listed one.
 *
 * The iPhone opens its share sheet, and lets a page write the clipboard, only on a tap that did not
 * have to wait long. So the first tap fetches the file and tries; when the phone says no, the button
 * reads "Share now" and the second tap has the file at hand.
 *
 * Loaded before app.js; the same file is required by node --test (askshare.test.js).
 */
(function (root) {
  'use strict';

  const KEEP_MS = 2 * 60 * 1000; // a fetched file is used for that long, then it is read again

  // which(entry, can) -> the buttons of one entry. can: {share(name, type), words, home}
  //   share(name, type) the phone's share sheet takes such a file     words  it takes a text
  //   home              the home-screen app: a download would replace the whole app there
  function which(e, can) {
    if (!e || e.why) return [];
    if (e.kind === 'words') return ['copy'].concat(can.words ? ['share'] : []);
    const out = e.kind === 'download' ? [] : ['open'];
    if (e.kind === 'text') out.push('copy');
    if (can.share(e.name)) out.push('share');
    else if (!can.home) out.push('save');
    return out;
  }

  const title = (e) => e.label || e.name || (e.kind === 'words' ? 'A text' : 'A file');
  const FACE = { open: 'Open', copy: 'Copy', share: 'Share', save: 'Save' };
  const NOW = { copy: 'Copy now', share: 'Share now', save: 'Save now' };

  // box(doc, ask, list, o) -> an element with a row per entry, null when there is none.
  //   o = { can, get(ask, index, sha256) -> {name, type, blob}, open(ask, index, entry, button),
  //         write(text), share(data), save(blob, name), size(n), host, now, live }
  function box(doc, ask, list, o) {
    if (!Array.isArray(list) || !list.length) return null;
    const now = o.now || Date.now, live = o.live || (() => true);
    const mk = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const wrap = mk('div', 'pass');
    wrap.append(mk('div', 'pass-head', 'To pass on'));
    list.forEach((e, index) => {
      const row = mk('div', 'pass-row');
      const head = mk('div', 'pass-name', title(e));
      if (e.label && e.name) head.append(mk('span', 'pass-file', e.name));
      if (e.size) head.append(mk('span', 'pass-file', o.size(e.size)));
      row.append(head);
      if (e.kind === 'words' && e.text) row.append(mk('div', 'pass-words', e.text));
      const names = which(e, o.can);
      const say = mk('div', 'pass-say'); say.setAttribute('role', 'status');
      if (e.why) say.textContent = 'Cannot be passed on: ' + e.why + (e.path ? '. On ' + (o.host || 'the server') + ': ' + e.path : '');
      else if (e.kind !== 'words' && !names.includes('share') && !names.includes('save')) say.textContent = 'This phone cannot pass a file on from here.';
      const line = mk('div', 'pass-buttons'), all = {};
      let held = null, busy = false;
      const idle = () => { names.forEach((k) => { all[k].textContent = FACE[k]; all[k].disabled = false; }); };
      const fresh = () => held && now() - held.at < KEEP_MS;
      const act = {
        copy: async (f) => { await o.write(f ? await f.blob.text() : e.text); all.copy.textContent = 'Copied'; setTimeout(idle, 1500); },
        share: async (f) => { await o.share(f ? { file: f } : { text: e.text }); },
        save: async (f) => { o.save(f.blob, f.name); },
      };
      const press = async (k) => {
        if (busy || !live()) return;
        say.textContent = '';
        if (k === 'open') { o.open(ask, index, e, all.open); return; }
        busy = true;
        let got = false;
        try {
          if (e.kind !== 'words' && !fresh()) {
            held = null;
            names.forEach((n) => { all[n].disabled = true; });
            all[k].textContent = 'Fetching…';
            held = Object.assign({ at: now() }, await o.get(ask, index, e.sha256));
            idle();
          }
          got = true;
          await act[k](e.kind === 'words' ? null : held);
        } catch (err) {
          const name = err && err.name;
          idle();
          if (name === 'AbortError') return; // closed the share sheet
          if (got && name === 'NotAllowedError' && e.kind !== 'words' && all[k].dataset.again !== '1') {
            all[k].dataset.again = '1';
            all[k].textContent = NOW[k];
            return;
          }
          say.textContent = (got ? FACE[k] + ' did not work: ' : 'Nothing was passed on: ') + ((err && err.message) || String(err));
        } finally {
          if (all[k].textContent !== NOW[k]) delete all[k].dataset.again;
          busy = false;
        }
      };
      names.forEach((k) => {
        const b = all[k] = mk('button', 'tbtn pass-' + k, FACE[k]);
        b.type = 'button';
        b.addEventListener('click', (ev) => { ev.stopPropagation(); press(k); });
        line.append(b);
      });
      if (names.length) row.append(line);
      row.append(say);
      wrap.append(row);
    });
    return wrap;
  }

  // For the list, where only tower's overview is at hand: a button that asks for the card of this ask
  // and becomes the box. kept: Map of what was opened, so that a redraw of the list does not close it.
  function lazy(doc, ask, raw, o, kept) {
    if (!Array.isArray(raw) || !raw.length) return null;
    const key = ask + '\n' + JSON.stringify(raw), have = kept.get(key);
    if (have) return box(doc, ask, have, o);
    const wrap = doc.createElement('div'), b = doc.createElement('button');
    wrap.className = 'pass'; b.className = 'tbtn'; b.type = 'button';
    b.textContent = raw.length === 1 ? '1 thing to pass on' : raw.length + ' things to pass on';
    b.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      b.disabled = true;
      try {
        const list = await o.list(ask);
        kept.set(key, list);
        const full = box(doc, ask, list, o);
        if (full) wrap.replaceWith(full);
      } catch (e) { b.disabled = false; b.textContent = 'Not loaded: ' + ((e && e.message) || e) + '. Try again'; }
    });
    wrap.append(b);
    return wrap;
  }

  const api = { KEEP_MS, which, title, box, lazy };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckShare = api;
})(typeof window !== 'undefined' ? window : globalThis);
