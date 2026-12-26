/* One-tap answers for tower asks: the `choices` of an open ask as buttons. A tap sends the reply
 * text over the ordinary reply endpoint with the ask revision it was drawn from (choice_rev); the
 * server refuses a closed or changed ask and a second send (tower_choices.go).
 *
 * All text from data goes in through textContent. These buttons only answer: they never run a
 * command and have nothing to do with Run, arm or Face ID.
 */
(function (root) {
  'use strict';

  const MAX = 6;
  const ARM_MIN_MS = 600;   // a double tap is not a confirmation
  const ARM_MAX_MS = 8000;  // nor is a tap long after the first

  const oneLine = (s) => typeof s === 'string' && s.length > 0 && s === s.trim() && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s);

  // The ask's buttons, or null. No field, no buttons; anything off, no buttons.
  function read(ask) {
    const list = ask && ask.choices, rev = ask && ask.choices_rev;
    if (typeof rev !== 'string' || !rev || !Array.isArray(list) || !list.length || list.length > MAX) return null;
    const seen = new Set(), choices = [];
    for (const c of list) {
      if (!c || !oneLine(c.reply) || seen.has(c.reply) || (c.label != null && !oneLine(c.label))) return null;
      seen.add(c.reply);
      choices.push({ reply: c.reply, label: c.label || c.reply, advice: c.advice === true, confirm: c.confirm === true });
    }
    return choices.filter((c) => c.advice).length > 1 ? null : { rev, choices };
  }

  // What was tapped, per ask id. It lives here, not in the DOM: a refresh, or the same ask in the
  // Tower tab and the Inbox, must show the same state.
  function createStore() {
    const sends = new Map(); // ask id -> {rev, reply, phase: sending|waiting|sent|unknown|failed|stale, error}
    let armed = null;        // {id, rev, reply, at}: a confirm choice after its first tap
    const fromServer = (c) => c && typeof c.rev === 'string' && typeof c.reply === 'string' && {
      rev: c.rev, reply: c.reply, error: c.error || '',
      phase: ['failed', 'unknown', 'sent'].includes(c.state) ? c.state : 'waiting', // accepted, not delivered yet
    };
    const store = {
      supported: false, // true once the server has shown it checks taps
      armed: (id, rev, reply, now) => !!armed && armed.id === id && armed.rev === rev && armed.reply === reply && now - armed.at <= ARM_MAX_MS,
      // -> 'send' (and the ask is locked from this moment), 'arm' or 'ignore'
      tap(id, rev, choice, now) {
        const r = sends.get(id);
        if (r && (r.phase === 'sending' || (r.rev === rev && r.phase !== 'failed'))) return 'ignore';
        // the confirm step makes a button grow: a tap right after it may land where it did not aim
        if (armed && armed.id === id && armed.reply !== choice.reply && now - armed.at < ARM_MIN_MS) return 'ignore';
        if (choice.confirm) {
          const same = armed && armed.id === id && armed.rev === rev && armed.reply === choice.reply;
          if (same && now - armed.at < ARM_MIN_MS) { armed.at = now; return 'ignore'; } // a triple tap neither
          if (!same || now - armed.at > ARM_MAX_MS) { armed = { id, rev, reply: choice.reply, at: now }; return 'arm'; }
        }
        armed = null;
        sends.set(id, { rev, reply: choice.reply, phase: 'sending', error: '' });
        return 'send';
      },
      // The POST was accepted. A verdict that arrived before the response stays.
      accepted(id, rev, reply) {
        const r = sends.get(id);
        if (r && r.phase === 'sending' && r.rev === rev && r.reply === reply) r.phase = 'waiting';
      },
      // The POST was not accepted.
      refused(id, rev, reply, err) {
        const data = (err && err.data) || {};
        if (data.code === 'already_sent' && fromServer(data.choice)) { sends.set(id, fromServer(data.choice)); return; }
        const r = sends.get(id);
        if (!r || r.phase !== 'sending' || r.rev !== rev || r.reply !== reply) return;
        const msg = (err && err.message) || 'request failed';
        if (data.code === 'ask_closed' || data.code === 'ask_changed') { r.phase = 'stale'; r.error = msg; return; }
        r.phase = 'failed';
        r.error = err && !err.unsure ? 'Not sent: ' + msg
          : 'Not confirmed: ' + msg + '. Tap again: a reply that did arrive is not sent twice.';
      },
      // The operator said no to the HOLD question, or only the card was out of date (thumbcard.js):
      // nothing was sent, and this revision can still be answered.
      cancel(id, rev, reply) {
        const r = sends.get(id);
        if (r && r.phase === 'sending' && r.rev === rev && r.reply === reply) sends.delete(id);
      },
      // The delivery verdict (SSE).
      verdict(id, c) { const next = fromServer(c); if (next) sends.set(id, Object.assign(next, { final: true })); },
      // The server's records as of an overview read. A POST of our own in flight stays.
      sync(map) {
        Object.keys(map || {}).forEach((id) => {
          const r = sends.get(id), next = fromServer(map[id]);
          if (!next || (r && r.phase === 'sending')) return;
          // a read that left before the verdict arrived after it
          if (r && r.final && next.phase === 'waiting' && r.rev === next.rev && r.reply === next.reply) return;
          sends.set(id, next);
        });
      },
      // What became of an answer to this very revision: 'answered' (on its way, waiting for tower, or
      // there), 'unsure' (not confirmed, or it failed), '' (none, or a refused tap: nothing was sent).
      // Not the same as locked: "not confirmed" locks the buttons and is no answer.
      outcome(id, rev) {
        const r = sends.get(id);
        if (!r || r.rev !== rev || r.phase === 'stale') return '';
        return r.phase === 'unknown' || r.phase === 'failed' ? 'unsure' : 'answered';
      },
      // What to show under the buttons of this revision of the ask.
      view(id, rev) {
        const r = sends.get(id);
        const none = { locked: false, kind: '', text: '' };
        if (!r) return none;
        const sent = 'sent: ' + r.reply;
        if (r.phase === 'sending') return { locked: true, kind: 'warn', text: 'sending: ' + r.reply };
        if (r.phase === 'stale') return { locked: r.rev === rev, kind: 'err', text: r.error };
        if (r.rev !== rev) {
          if (r.phase === 'waiting') return { locked: false, kind: 'warn', text: 'waiting for tower: ' + r.reply + '. The ask has changed since.' };
          return r.phase === 'failed' ? none : { locked: false, kind: 'warn', text: 'sent earlier: ' + r.reply + '. The ask has changed since.' };
        }
        if (r.phase === 'waiting') return { locked: true, kind: 'warn', text: 'waiting for tower: ' + r.reply };
        if (r.phase === 'sent') return { locked: true, kind: 'sent', text: sent };
        if (r.phase === 'unknown') {
          return { locked: true, kind: 'warn', text: 'not confirmed: ' + r.reply + ' (tower may or may not have it. To send again, type it in the Tower tab.)' };
        }
        return { locked: false, kind: 'err', text: r.error.startsWith('Not ') ? r.error : 'Not sent: ' + r.error };
      },
    };
    return store;
  }

  // The buttons of one ask, or null. send(id, rev, choice) posts; changed() repaints every box.
  function box(doc, id, ask, store, send, changed) {
    const data = read(ask);
    if (!data) return null;
    const node = (tag, cls) => { const n = doc.createElement(tag); n.className = cls; return n; };
    const wrap = node('div', 'tchoices');
    wrap.dataset.ask = id;
    const status = node('div', 'tchoice-status');
    status.setAttribute('role', 'status');
    const buttons = data.choices.map((c) => {
      const b = node('button', 'tchoice' + (c.advice ? ' advice' : ''));
      b.type = 'button';
      // a tap must not blur a focused reply box first (the blur would let a pending refresh rebuild it)
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', (e) => {
        e.stopPropagation(); // an Inbox card opens and closes on click
        const act = store.tap(id, data.rev, c, Date.now());
        if (act === 'ignore') return;
        changed();
        if (act === 'arm') setTimeout(changed, ARM_MAX_MS + 100);
        else send(id, data.rev, c);
      });
      return b;
    });
    wrap.paint = () => {
      const v = store.view(id, data.rev), now = Date.now();
      data.choices.forEach((c, i) => {
        const b = buttons[i];
        b.disabled = v.locked;
        const confirming = !v.locked && store.armed(id, data.rev, c.reply, now);
        b.textContent = confirming ? 'Tap again to confirm: ' + c.label : c.label;
        const tag = (text) => { const n = node('span', 'tchoice-tag'); n.textContent = text; b.append(n); };
        if (confirming && c.reply !== c.label) tag('sends: ' + c.reply);
        if (c.advice) tag('tower\u2019s advice');
      });
      status.textContent = v.text;
      status.className = 'tchoice-status' + (v.kind ? ' ' + v.kind : '');
      status.hidden = !v.text;
    };
    wrap.append(...buttons, status);
    wrap.paint();
    return wrap;
  }

  // A button reply or a start for an ask on HOLD is refused once (code ask_held, tower_hold.go).
  // This shows the hold and, on a yes only, repeats the request with that very text as hold_ok.
  // A hold that changed meanwhile asks again. A no throws an error with .cancelled.
  async function held(api, confirmFn, path, body, question) {
    let send = body;
    for (;;) {
      try { return await api('POST', path, send); } catch (e) {
        const d = e && e.data;
        if (!d || d.code !== 'ask_held' || !d.hold || send.hold_ok === d.hold) throw e;
        if (!confirmFn('HOLD' + (d.hold_label ? ' (' + d.hold_label + ')' : '') + ': ' + d.hold + '\n\n' + question)) {
          const no = new Error('not started: on HOLD');
          no.status = 409;
          no.cancelled = true;
          throw no;
        }
        send = Object.assign({}, body, { hold_ok: d.hold });
      }
    }
  }

  // The page's api() for runner mode: its two starting posts go through held().
  const heldApi = (api, confirmFn) => (method, path, body, ...rest) => (method === 'POST' && /\/tower\/runner\/(start|gate)$/.test(path)
    ? held(api, confirmFn, path, body, 'Run it anyway?') : api(method, path, body, ...rest));

  const api = { read, createStore, box, held, heldApi, ARM_MIN_MS, ARM_MAX_MS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.DeckChoices = api;
}(typeof window !== 'undefined' ? window : globalThis));
