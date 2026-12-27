/* What a tap shows: that it was felt (at once, everywhere), that it works, and how it ended, at the thing
 * that was tapped. Nothing here says "done" before the server did, except a fold: that has no consequence,
 * so it is drawn first and put back when the server refuses it.
 *
 * No sound and no vibration. All text goes in through textContent. Loaded before app.js; the same file is
 * required by node --test (taps.test.js).
 */
(function (root) {
  'use strict';

  const SLOW_MS = 2000; // from here on a word says what it waits for
  const SEEN_MS = 120;  // a quick tap keeps its pressed look this long

  // Everything that can be tapped. Labels, heads and rows that are no button carry data-tap.
  const TAP = 'button,summary,select,a[href],input[type=date],input[type=file],[data-tap],.card,.group-head,.slash-opt,.set-row.tappable,.toggle,.question-option,.tsechead,.tfoldhead,.grabber,.notif,.rmpill';

  // The pressed look, on the finger's way down. One listener for the whole app: what is drawn later has it too.
  function wirePress(doc, later) {
    const wait = later || setTimeout;
    let on = null, at = 0;
    const off = () => {
      const el = on;
      on = null;
      if (el) wait(() => { if (on !== el) el.classList.remove('pressed'); }, Math.max(0, SEEN_MS - (Date.now() - at)));
    };
    doc.addEventListener('pointerdown', (e) => {
      off();
      const el = e.target && e.target.closest && e.target.closest(TAP);
      if (!el || el.disabled) return;
      on = el; at = Date.now();
      el.classList.add('pressed');
    }, true);
    // a scroll that starts on it is no tap: the browser cancels the pointer
    ['pointerup', 'pointercancel'].forEach((ev) => doc.addEventListener(ev, off, true));
  }

  // What a slow request waits for. phase: line (behind another one) | send | server. again: it is sent
  // again by itself when there is no connection
  function word(phase, offline, host, again) {
    if (phase === 'line') return 'waits for the one before it';
    if (offline) return again ? 'no connection, trying again' : 'no connection';
    if (phase === 'server') return 'waiting for ' + (host || 'the server');
    return 'sending to ' + (host || 'the server');
  }

  // --- work: the state of what was tapped, by key. It lives here, not in the DOM: the list is drawn
  // again while a request runs, and the new button must say the same thing.
  // state: line (kept in line) -> send -> done | failed; done and failed stay until clear().
  function createWork(o) {
    const now = (o && o.now) || Date.now, changed = (o && o.changed) || (() => {});
    const all = new Map(); // key -> {state, at, text}
    let line = Promise.resolve();
    const set = (key, state, text) => { all.set(key, { state, at: now(), text: text || '' }); changed(key); };
    return {
      get: (key) => all.get(key) || null,
      busy: (key) => { const w = all.get(key); return !!w && w.state !== 'failed'; },
      running: () => [...all.values()].some((w) => w.state === 'line' || w.state === 'send'),
      // run(key, fn): fn starts when what was tapped before it is through; nothing is thrown away. A
      // second tap on the same thing while it is under way is the same tap. fn answers with a word for
      // "done", and throws an error whose message is shown.
      run(key, fn) {
        const w = all.get(key);
        if (w && w.state !== 'failed') return Promise.resolve(false);
        const wait = [...all.values()].some((x) => x.state === 'line' || x.state === 'send');
        set(key, wait ? 'line' : 'send');
        const mine = line.then(async () => {
          if (wait) set(key, 'send');
          try { set(key, 'done', await fn()); return true; } catch (e) { set(key, 'failed', (e && e.message) || String(e)); return false; }
        });
        line = mine;
        return mine;
      },
      // the list shows the truth again: what is done is no longer news. A failure stays to be read.
      clear() { [...all].forEach(([k, w]) => { if (w.state === 'done') all.delete(k); }); },
      forget(key) { all.delete(key); },
    };
  }

  // --- folds: drawn at once, sent behind it, side by side for different things. --------------------
  // send(key, folded) posts one; it must be safe to send twice.
  function createFolds(o) {
    const now = o.now || Date.now, changed = o.changed || (() => {});
    const all = new Map(); // key -> {want, base, state: sending|again|sent, at}
    const notes = new Map(); // key -> {text, want}: why the last one was put back
    async function push(key) {
      const f = all.get(key);
      for (;;) {
        const sent = f.want;
        try { await o.send(key, sent, () => { f.state = 'again'; changed(key, false); }); } catch (e) {
          if (f.want !== sent) { f.state = 'sending'; continue; } // tapped again meanwhile: that one counts
          all.delete(key);
          notes.set(key, { text: (sent ? 'Not folded' : 'Not opened') + ': ' + ((e && e.message) || e), want: sent });
          changed(key, true);
          return;
        }
        f.base = sent;
        if (f.want === sent) { f.state = 'sent'; f.at = now(); changed(key, false); return; }
        f.state = 'sending';
      }
    }
    const folds = {
      // what to draw, given what tower's list says
      folded: (key, says) => { const f = all.get(key); return f ? f.want : !!says; },
      get: (key) => all.get(key) || null,
      note: (key) => (notes.get(key) || { text: '' }).text,
      // the one that was put back, once more
      retry(key) { const n = notes.get(key); return n ? folds.set(key, n.want) : Promise.resolve(); },
      set(key, want) {
        notes.delete(key);
        const f = all.get(key);
        if (f && f.state !== 'sent') { f.want = want; changed(key, true); return Promise.resolve(); }
        all.set(key, { want, state: 'sending', at: now() });
        changed(key, true);
        return push(key);
      },
      // A list that was asked for after the server had the fold is the truth; an older one is not.
      // says(key): folded in that list? A failure is no news once the list shows what was wanted.
      read(askedAt, says) {
        [...all].forEach(([k, f]) => { if (f.state === 'sent' && f.at <= askedAt) all.delete(k); });
        if (says) [...notes].forEach(([k, n]) => { if (says(k) === n.want) notes.delete(k); });
      },
      running: () => [...all.values()].some((f) => f.state !== 'sent'),
    };
    return folds;
  }

  // --- one button or link that starts a request and is not drawn again meanwhile -------------------
  // during(el, run, o): working look at once, after SLOW_MS a word under it, and how it failed, there.
  // o: { doc, say: text on it while it runs (a button is locked then; for anything else o.text is where
  // the text stands), word: () => what it waits for }
  // Tapped again meanwhile: no second request, and both taps get the one answer.
  const jobs = new WeakMap();
  function during(el, run, o) {
    if (jobs.has(el)) return jobs.get(el);
    const job = work(el, run, o).finally(() => jobs.delete(el));
    jobs.set(el, job);
    return job;
  }
  async function work(el, run, o) {
    const doc = o.doc, after = o.after || el;
    const isButton = el.tagName === 'BUTTON' && !!o.say, face = o.say && (o.text || (isButton && el)), label = face && face.textContent;
    const old = after.nextElementSibling;
    if (old && old.classList.contains('tap-note')) old.remove();
    let note = null;
    const say = (kind, text) => {
      if (!note) { note = doc.createElement('div'); note.setAttribute('role', 'status'); after.after(note); }
      note.className = 'tap-note ' + kind;
      note.textContent = text;
    };
    el.classList.add('working');
    el.setAttribute('aria-busy', 'true');
    if (isButton) el.disabled = true;
    if (face) face.textContent = o.say;
    const slow = setTimeout(() => say('', o.word()), SLOW_MS);
    const end = () => {
      clearTimeout(slow);
      el.classList.remove('working');
      el.setAttribute('aria-busy', 'false');
      if (isButton) el.disabled = false;
      if (face) face.textContent = label;
    };
    try {
      const out = await run();
      end();
      if (note) note.remove();
      return out;
    } catch (e) {
      end();
      if (el.isConnected !== false) say('err', (e && e.message) || String(e));
      throw e;
    }
  }

  // keepPlace(scroller, els, draw): draw() builds the list anew; what stood in sight stays where it was.
  // els() -> the parts that can be found again, by data-key.
  function keepPlace(scroller, els, draw) {
    if (!scroller || !scroller.getBoundingClientRect || scroller.hidden) return draw();
    const top = scroller.getBoundingClientRect().top, seen = [];
    for (const el of els()) {
      const r = el.getBoundingClientRect();
      if (r.bottom > top) seen.push([el.dataset.key, r.top]);
      if (seen.length > 7) break;
    }
    // what begins in sight comes first: a part whose head is above it may grow into it
    seen.sort((a, b) => (a[1] < top) - (b[1] < top));
    const out = draw();
    const now = new Map([...els()].map((el) => [el.dataset.key, el]));
    const hit = seen.find(([key]) => now.has(key));
    if (hit) {
      const moved = now.get(hit[0]).getBoundingClientRect().top - hit[1];
      if (Math.abs(moved) >= 1) scroller.scrollTop += moved;
    }
    return out;
  }

  const api = { SLOW_MS, SEEN_MS, TAP, wirePress, word, createWork, createFolds, during, keepPlace, underWay: (el) => jobs.has(el) };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckTaps = api;
})(typeof window !== 'undefined' ? window : globalThis);
