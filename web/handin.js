// What waits for his face from another device (device_answers.go): an answer that he gave on a tablet, or the
// key with which that tablet may confirm by its passcode. The phone shows all of it, as this server has it on
// disk; Confirm asks Face ID for exactly what stands here, and the words themselves never go back.
(function (root) {
  'use strict';

  const MOVED = 'It changed, or does not wait any more. This is what waits now';

  // deps: {doc, host, api, face(challenge) -> assertion, question(card) -> element, toast, when(unix seconds) -> text}
  function mount(deps) {
    const { doc, host } = deps;
    let items = [], drawn = '', busy = '', note = '', reads = 0;
    const el = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

    function button(label, cls, act) {
      const b = el('button', 'tcopy ' + cls, label);
      b.type = 'button';
      b.disabled = !!busy;
      b.addEventListener('click', act);
      return b;
    }
    function card(it) {
      const c = el('div', 'tcard handin');
      c.dataset.id = it.id;
      if (it.kind === 'key') {
        c.append(el('div', 'thint', 'From your tablet “' + it.device + '”'), el('b', '', 'May this tablet confirm answers with its passcode?'),
          el('div', 'handin-code', it.code), el('div', 'thint', 'The same twelve signs must stand on the tablet, on the sheet behind Aa. If one differs: throw it away.'));
      } else {
        c.append(el('div', 'thint', 'You answered on “' + it.device + '”' + (it.at ? ', by its clock ' + deps.when(it.at) : '')), el('div', 'handin-text', it.text));
        if (it.card) c.append(el('div', 'thint', 'The question, as it is now:'), deps.question(it.card));
        else c.append(el('div', 'thint', 'A message to tower, not an answer to a question.'));
      }
      const row = el('div', 'handin-row');
      row.append(button(busy === it.id ? 'One moment…' : it.kind === 'key' ? 'Let it in' : 'Confirm', 'handin-yes', () => settle(it, false)),
        button('Throw away', 'handin-no', () => settle(it, true)));
      c.append(row);
      return c;
    }
    function paint() {
      const now = JSON.stringify([items, busy, note]);
      if (now === drawn) return; // nothing moves under his finger
      drawn = now;
      host.replaceChildren(...(note ? [el('div', 'thint handin-note', note)] : []), ...items.map(card));
      host.hidden = !items.length && !note;
    }
    async function read() {
      const mine = ++reads;
      const r = await deps.api('GET', '/api/rc/tower/handin');
      if (mine !== reads || busy) return;
      items = (r && r.items) || [];
      paint();
    }
    // An older server does not know it, and a phone that may not answer gets a refusal: then nothing is shown.
    const refresh = () => read().catch(() => {});

    async function settle(it, drop) {
      if (busy) return;
      busy = it.id;
      note = '';
      paint();
      const what = { id: it.id, fp: it.fp };
      let gone = false;
      try {
        const assertion = drop ? undefined : await deps.face(() => deps.api('POST', '/api/rc/tower/handin/challenge', what));
        await deps.api('POST', '/api/rc/tower/handin/confirm', drop ? Object.assign({ drop: true }, what) : Object.assign({ assertion }, what));
        gone = true;
        deps.toast(drop ? 'Thrown away' : it.kind === 'key' ? 'The tablet may confirm with its passcode' : 'Confirmed: it goes to tower', '');
      } catch (e) {
        if (e.status === 409) note = MOVED;
        deps.toast(e.unsure ? 'Not confirmed: look whether it still waits' : 'Nothing was sent', e.message || String(e));
      }
      busy = '';
      if (gone) items = items.filter((x) => x.id !== it.id);
      paint();
      await refresh();
    }
    return { refresh, clear() { reads++; items = []; note = ''; paint(); }, show() { note = ''; return refresh().then(() => { if (host.scrollIntoView && items.length) host.scrollIntoView({ block: 'start' }); }); } };
  }

  const out = { mount };
  if (typeof module !== 'undefined' && module.exports) module.exports = out;
  else root.DeckHandin = out;
})(typeof window !== 'undefined' ? window : globalThis);
