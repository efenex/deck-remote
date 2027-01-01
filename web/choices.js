/* One-tap answers for tower asks: the `choices` of an open ask as buttons. A tap sends the reply
 * text over the ordinary reply endpoint with the ask revision it was drawn from (choice_rev); the
 * server refuses a closed or changed ask and a second send (tower_choices.go).
 *
 * All text from data goes in through textContent. These buttons only answer: they never run a command.
 * An answer that tower did not mark `"heavy": false` is heavy: it takes a second tap and then Face ID.
 * The page only asks for it; the server decides from tower's own mark (tower_heavy.go).
 */
(function (root) {
  'use strict';

  const MAX = 6;
  const ARM_MIN_MS = 600;   // a double tap is not a confirmation
  const ARM_MAX_MS = 8000;  // nor is a tap long after the first
  const AGAIN_FOR_MS = 20000; // no connection: how long the same answer is sent again by itself
  const AGAIN_WAIT_MS = [1000, 2000, 3000, 4000, 5000];

  const net = typeof module !== 'undefined' && module.exports ? require('./network.js') : root.DeckNetwork;
  // "since 07:57, tower is busy": from when an answer waits, and what for
  const waits = (since, why) => [since ? 'since ' + net.clock(since) : '', why || ''].filter(Boolean).join(', ');
  const oneLine = (s) => typeof s === 'string' && s.length > 0 && s === s.trim() && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s);
  // another answer than what he typed; spaces around it and capitals do not matter
  const other = (reply, text) => { const t = typeof text === 'string' ? text.trim() : ''; return !!t && t.toLowerCase() !== reply.trim().toLowerCase(); };
  // what he typed as one short line: a quote, not the whole of it
  const quote = (s) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > 60 ? t.slice(0, 60) + '…' : t; };

  // The ask's buttons, or null. No field, no buttons; anything off, no buttons.
  function read(ask) {
    const list = ask && ask.choices, rev = ask && ask.choices_rev;
    if (typeof rev !== 'string' || !rev || !Array.isArray(list) || !list.length || list.length > MAX) return null;
    const seen = new Set(), choices = [];
    for (const c of list) {
      if (!c || !oneLine(c.reply) || seen.has(c.reply) || (c.label != null && !oneLine(c.label))) return null;
      seen.add(c.reply);
      choices.push({ reply: c.reply, label: c.label || c.reply, advice: c.advice === true, heavy: c.heavy !== false, confirm: c.confirm === true || c.heavy !== false });
    }
    return choices.filter((c) => c.advice).length > 1 ? null : { rev, choices };
  }

  // What was tapped, per ask id. It lives here, not in the DOM: a refresh, or the same ask in the
  // Tower tab and the Inbox, must show the same state.
  function createStore() {
    // ask id -> {rev, reply, phase: sending|waiting|sent|unknown|failed|stale, error, n, after, prior, again, lost}
    //   n      the server's count of sends for this revision    after  the n that this answer follows ("Answer again")
    //   prior  the record before it    again  no connection, being sent again    mine  tapped and confirmed on this phone since the app was loaded
    //   since, why, swap  of a waiting one, as the server says: from when, what for, and whether another answer can still take its place
    //   early  what the server said of it before its response came    note  why the answer that was to take its place did not
    //   lost   one tap may send it again: only one that is mine    maybe  a request with it got no answer: it may be there
    const sends = new Map();
    const reopened = new Map(); // ask id -> the record after which the operator wants to answer again
    let armed = null;        // {id, rev, reply, at}: a confirm choice after its first tap
    let slip = null;         // {id, rev, at}: a tap too soon after the first one, which sent nothing
    const same = (a, b) => !!a && !!b && a.rev === b.rev && a.n === b.n;
    const isOpen = (id, r) => !!r && (r.phase === 'sent' || r.phase === 'unknown') && same(reopened.get(id), r);
    const fromServer = (c) => c && typeof c.rev === 'string' && typeof c.reply === 'string' && {
      rev: c.rev, reply: c.reply, error: c.error || '', n: c.n || 0,
      t: c.t || 0, since: c.at || 0, why: c.why || '', swap: c.swap === true,
      phase: ['failed', 'unknown', 'sent'].includes(c.state) ? c.state : 'waiting', // accepted, not delivered yet
    };
    // The server's record; what this phone confirmed itself stays known as such.
    const take = (id, next) => {
      const r = sends.get(id);
      if (r && r.t && next.t && next.t < r.t) return; // word of an earlier answer, to an older revision or a replaced one
      next.mine = !!r && !!r.mine && r.reply === next.reply && same(r, next);
      next.lost = next.mine && next.phase === 'failed';
      if (r && r.note && next.phase === 'waiting' && same(r, next)) next.note = r.note;
      sends.set(id, next);
    };
    // nothing of the waiting one was typed yet: another answer takes its place
    const canSwap = (r, reply) => r.phase === 'waiting' && r.swap && r.reply !== reply;
    const store = {
      supported: false, // true once the server has shown it checks taps
      armed: (id, rev, reply, now) => !!armed && armed.at <= now && armed.id === id && armed.rev === rev && armed.reply === reply && now - armed.at <= ARM_MAX_MS,
      // a tap too soon after a first one sent nothing: say so for a while, unless a good tap follows
      slipped(id, rev, now) { return !!slip && slip.id === id && slip.rev === rev && now - slip.at <= ARM_MAX_MS; },
      // -> 'send' (and the ask is locked from this moment), 'arm' or 'ignore'
      tap(id, rev, choice, now) {
        const r = sends.get(id);
        if (r && (r.phase === 'sending' || (r.rev === rev && r.phase !== 'failed' && !canSwap(r, choice.reply) && !(choice.heavy && isOpen(id, r))))) return 'ignore';
        const first = armed && armed.at <= now ? armed : null; // the clock was set back: a first tap from the future is none
        // the confirm step makes a button grow: a tap right after it may land where it did not aim
        const tooSoon = () => { slip = { id, rev, at: now }; return 'ignore'; };
        if (first && first.id === id && first.reply !== choice.reply && now - first.at < ARM_MIN_MS) return tooSoon();
        if (choice.confirm) {
          const same = first && first.id === id && first.rev === rev && first.reply === choice.reply;
          if (same && now - first.at < ARM_MIN_MS) { first.at = now; return tooSoon(); } // a triple tap neither
          if (!same || now - first.at > ARM_MAX_MS) { armed = { id, rev, reply: choice.reply, at: now }; slip = null; return 'arm'; }
        }
        armed = null;
        slip = null;
        const after = !r || r.rev !== rev ? undefined : r.phase === 'failed' ? r.after : r.n;
        sends.set(id, { rev, reply: choice.reply, phase: 'sending', error: '', at: now, mine: true, maybe: !!r && r.phase === 'failed' && r.rev === rev && r.reply === choice.reply && !!r.maybe, n: after === undefined ? 0 : after + 1, after, prior: after === undefined ? null : r.phase === 'failed' ? r.prior : r });
        return 'send';
      },
      // under way for two seconds or more, and not for want of a connection
      slow(id, now) { const r = sends.get(id); return !!r && r.phase === 'sending' && !r.again && !r.face && now - r.at >= 2000; },
      // Face ID is open: nothing is being sent yet
      face(id, on, now) { const r = sends.get(id); if (r && r.phase === 'sending') { r.face = on; r.at = now; } },
      // What the request must carry besides the answer: {after} when it follows an earlier one.
      extra(id) { const r = sends.get(id); return r && r.after !== undefined ? { after: r.after } : {}; },
      // "Answer again": the heavy buttons of a revision that has an answer already (their typed form is
      // refused; a light answer can be typed).
      mayReopen(id, rev) { const r = sends.get(id); return !!r && r.rev === rev && (r.phase === 'sent' || r.phase === 'unknown') && !isOpen(id, r); },
      reopen(id) { const r = sends.get(id); if (r) reopened.set(id, r); },
      isOpen(id, rev) { const r = sends.get(id); return !!r && r.rev === rev && isOpen(id, r); },
      // The answer that did not arrive, for one tap on "Send again"; '' when the server said no to it.
      resend(id, rev) { const r = sends.get(id); return r && r.rev === rev && r.phase === 'failed' && r.lost ? r.reply : ''; },
      // No connection: the same request goes out again by itself.
      again(id, rev, reply) { const r = sends.get(id); if (r && r.phase === 'sending' && r.rev === rev && r.reply === reply) r.again = true; },
      // The POST was accepted. A verdict that arrived before the response stays.
      accepted(id, rev, reply, res) {
        const r = sends.get(id);
        if (!r || r.phase !== 'sending' || r.rev !== rev || r.reply !== reply) return;
        r.phase = 'waiting';
        r.t = (res && res.t) || 0;
        if (r.early) take(id, r.early);
      },
      // already_sent, and what the server has is this very answer. Its verdict can be here already.
      isMine(id, rev, reply, err) {
        const r = sends.get(id), c = err && err.data && err.data.code === 'already_sent' && fromServer(err.data.choice);
        return !!r && !!c && r.mine && c.rev === rev && c.reply === reply && r.reply === reply && c.n === r.n;
      },
      // The POST was not accepted.
      refused(id, rev, reply, err) {
        const data = (err && err.data) || {};
        if (data.code === 'already_sent' && fromServer(data.choice)) {
          const next = fromServer(data.choice), was = sends.get(id);
          if (!(was && was.final && next.phase === 'waiting' && same(was, next) && was.reply === next.reply)) take(id, next);
          return;
        }
        const r = sends.get(id);
        if (!r || r.phase !== 'sending' || r.rev !== rev || r.reply !== reply) return;
        const msg = (err && err.message) || 'request failed';
        // it did not take the place of the one that waits: that one still goes
        if (r.prior && r.prior.phase === 'waiting' && !(err && err.unsure) && !r.maybe && !['ask_closed', 'ask_changed'].includes(data.code)) {
          sends.set(id, Object.assign(r.prior, { note: 'Not replaced: ' + msg }));
          return;
        }
        if (data.code === 'ask_closed' || data.code === 'ask_changed') { r.phase = 'stale'; r.error = msg; return; }
        r.phase = 'failed';
        r.again = false;
        // its own no: it looks for an earlier one first. A lost Face ID request says nothing about that one.
        const no = !!err && (err.status < 500 || typeof data.error === 'string');
        r.maybe = (!!err && err.unsure === true) || (r.maybe && !no);
        r.lost = !(err && err.status) || r.maybe;
        r.error = err && !r.maybe ? 'Not sent: ' + msg
          : 'Not confirmed: ' + msg + '. It is never sent twice.';
      },
      // The operator said no to the HOLD question, or only the card was out of date (thumbcard.js):
      // nothing was sent, and this revision can still be answered.
      cancel(id, rev, reply) {
        const r = sends.get(id);
        if (r && r.phase === 'sending' && r.rev === rev && r.reply === reply) { if (r.prior) sends.set(id, r.prior); else sends.delete(id); }
      },
      // The delivery verdict (SSE).
      verdict(id, c) {
        const next = fromServer(c), r = sends.get(id);
        if (!next || (r && r.phase === 'sending' && !(same(r, next) && r.reply === next.reply))) return; // of the answer before this one
        take(id, Object.assign(next, { final: true }));
      },
      // The server's records as of an overview read. A POST of our own in flight stays.
      sync(map) {
        Object.keys(map || {}).forEach((id) => {
          const r = sends.get(id), next = fromServer(map[id]);
          if (!next) return;
          if (r && r.phase === 'sending') { if (same(r, next) && r.reply === next.reply) r.early = next; return; }
          // a read that left before the verdict arrived after it
          if (r && r.final && next.phase === 'waiting' && r.rev === next.rev && r.reply === next.reply && r.n === next.n) return;
          if (r && r.rev === next.rev && r.n > next.n && r.phase !== 'failed') return; // from before "Answer again"
          take(id, next);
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
        const sent = 'sent: ' + r.reply, on = r.phase === 'waiting' && waits(r.since, r.why);
        const waiting = 'waiting for tower: ' + r.reply + (on ? ' (' + on + ')' : '');
        if (r.phase === 'sending') return { locked: true, kind: 'warn', text: (r.again ? 'No connection, sending again: ' : 'sending: ') + r.reply };
        if (r.phase === 'stale') return { locked: r.rev === rev, kind: 'err', text: r.error };
        if (r.rev !== rev) {
          if (r.phase === 'waiting') return { locked: false, kind: 'warn', text: waiting + '. The ask has changed since.' };
          return r.phase === 'failed' ? none : { locked: false, kind: 'warn', text: 'sent earlier: ' + r.reply + '. The ask has changed since.' };
        }
        if (r.phase === 'waiting') {
          const v = { locked: true, kind: 'warn', text: (r.note ? r.note + '. Still ' : '') + waiting };
          return r.swap ? Object.assign(v, { swap: r.reply, text: v.text + '. Another button takes its place.' }) : v;
        }
        if (r.phase === 'sent') return { locked: true, kind: 'sent', text: sent };
        if (r.phase === 'unknown') {
          return { locked: true, kind: 'warn', text: 'not confirmed: ' + r.reply + ' (tower may or may not have it. To send again, type it in the Tower tab, or “Answer again” if it needs Face ID.)' };
        }
        return { locked: false, kind: 'err', text: r.error.startsWith('Not ') ? r.error : 'Not sent: ' + r.error };
      },
    };
    return store;
  }

  // The buttons of one ask, or null. word() says what a slow send waits for. send(id, rev, choice) posts; changed() repaints every box.
  // typed() says what he typed to this ask ('' when nothing): another answer than that takes a second tap.
  function box(doc, id, ask, store, send, changed, word, typed) {
    const data = read(ask);
    if (!data) return null;
    // once a button answered this revision, he has said already that it goes after what he typed
    const typedText = () => { const t = typeof typed === 'function' && !store.outcome(id, data.rev) ? typed() : ''; return typeof t === 'string' ? t : ''; };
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
        const now = Date.now(), said = typedText();
        // both would go out, so another answer than the typed one is confirmed first
        const act = store.tap(id, data.rev, other(c.reply, said) ? Object.assign({}, c, { confirm: true }) : c, now);
        if (act === 'ignore') {
          if (store.slipped(id, data.rev, now)) { changed(); setTimeout(changed, ARM_MAX_MS + 100); }
          return;
        }
        changed();
        if (act === 'arm') setTimeout(changed, ARM_MAX_MS + 100);
        else send(id, data.rev, c);
      });
      return b;
    });
    const extra = (label, fn) => {
      const b = node('button', 'tbtn tchoice-again');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
      return b;
    };
    // one tap: this answer was confirmed before it got lost on the way
    const resend = extra('Send again', () => {
      const c = data.choices.find((x) => x.reply === store.resend(id, data.rev));
      if (!c || store.tap(id, data.rev, Object.assign({}, c, { confirm: false }), Date.now()) !== 'send') return;
      changed();
      send(id, data.rev, c);
    });
    const reopen = extra('Answer again', () => { store.reopen(id); changed(); });
    wrap.paint = () => {
      const v = store.view(id, data.rev), now = Date.now(), open = store.isOpen(id, data.rev), lost = store.resend(id, data.rev);
      const slipped = store.slipped(id, data.rev, now), said = typedText();
      resend.hidden = !lost;
      resend.textContent = 'Send again' + (lost ? ': ' + (data.choices.find((c) => c.reply === lost) || { label: lost }).label : '');
      reopen.hidden = !(store.mayReopen(id, data.rev) && data.choices.some((c) => c.heavy));
      data.choices.forEach((c, i) => {
        const b = buttons[i];
        const locked = v.locked && !(open && c.heavy) && !(v.swap && v.swap !== c.reply);
        b.disabled = locked;
        const confirming = !locked && store.armed(id, data.rev, c.reply, now);
        b.textContent = confirming ? 'Tap again to confirm: ' + c.label : c.label;
        const tag = (text) => { const n = node('span', 'tchoice-tag'); n.textContent = text; b.append(n); };
        if (confirming && c.reply !== c.label) tag('sends: ' + c.reply);
        if (confirming && typedNote(c.reply, said)) tag(typedNote(c.reply, said));
        if (c.advice) tag('tower\u2019s advice');
        if (c.heavy) tag(confirming ? 'then Face ID' : 'Face ID');
      });
      status.textContent = (slipped ? 'Not sent, tap again.' + (v.text ? ' ' + v.text : '') : v.text) + (word && store.slow(id, now) ? ' · ' + word() : '');
      status.className = 'tchoice-status' + (slipped ? ' warn' : v.kind ? ' ' + v.kind : '');
      status.hidden = !slipped && !v.text;
    };
    wrap.append(...buttons, status, resend, reopen);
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

  // Sends one confirmed answer, and the same request again while no server has said anything: a few
  // times within AGAIN_FOR_MS and as soon as the connection is back. Only for a request that the server
  // recognises when it comes twice (a tap: ask revision; a typed answer: its client_id).
  //   post(timeout)   the request. An error with a status that is the server's own answer ends it.
  //   o.onAgain()     before each repeat; it may look first, and throws to stop. A look that fails
  //                   says nothing about the answer: that stays not confirmed
  //   o.look          also before the first one: "Send again" of an answer that got lost before
  //   o.back          a set of functions that the page calls when the connection is back
  const isLost = (e) => !!e && !e.local && (e.unsure === true || !e.status);
  async function persist(post, o) {
    const now = o.now || Date.now;
    let until = 0;
    for (let n = 0; ; n++) {
      let stop = false;
      try {
        if (n || o.look) {
          try { await o.onAgain(); } catch (e) {
            stop = e.local || (e.status > 0 && e.status < 500); // it has to stop, or the server refuses to be looked at
            e.unsure = true;
            throw e;
          }
        }
        return await post(n ? 8000 : undefined);
      } catch (e) {
        if (stop || !isLost(e)) throw e;
        if (!until) { until = now() + (o.forMs || AGAIN_FOR_MS); if (o.onLost) o.onLost(); }
        const pause = (o.waits || AGAIN_WAIT_MS)[Math.min(n, AGAIN_WAIT_MS.length - 1)];
        if (now() + pause > until) throw e;
        await new Promise((go) => {
          const done = () => { clearTimeout(timer); if (o.back) o.back.delete(done); go(); };
          const timer = setTimeout(done, pause);
          if (o.back) o.back.add(done);
        });
      }
    }
  }

  // The page's api() for runner mode: its two starting posts go through held().
  const heldApi = (api, confirmFn) => (method, path, body, ...rest) => (method === 'POST' && /\/tower\/runner\/(start|gate)$/.test(path)
    ? held(api, confirmFn, path, body, 'Run it anyway?') : api(method, path, body, ...rest));

  const typedNote = (reply, text) => (other(reply, text) ? 'you already typed: ' + quote(text) : '');

  const api = { read, typedNote, waits, createStore, box, held, heldApi, persist, isLost, ARM_MIN_MS, ARM_MAX_MS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.DeckChoices = api;
}(typeof window !== 'undefined' ? window : globalThis));
