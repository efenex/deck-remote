/* The Tower tab, one ask at a time: the question and tower's advice first, the rest folded, the
 * answers at the thumb. Everything on a card comes from GET /api/rc/tower/card (tower_card.go);
 * Send posts that card's fingerprint back, and the server sends nothing when anything on it changed.
 *
 * An answer that tower did not mark `"heavy": false` needs Face ID (tower_heavy.go): the page asks for
 * it after Send, the server checks it.
 *
 * All text from data goes in through textContent. Loaded before app.js; the same file is required by
 * node --test (thumbcard.test.js).
 */
(function (root) {
  'use strict';

  const M = typeof module !== 'undefined' && module.exports ? require('./markdown.js') : root.DeckMarkdown;
  const DEAD_MS = 600; // a new card, or a new Send, takes no tap: the last one may still be coming down

  // ---- reading an ask ----

  const oneLine = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  // "[your choice, no hurry] Reply …" -> "Reply …"
  const untag = (s) => oneLine(s).replace(/^\[[^\]]{1,80}\]\s*/, '');
  const plain = (s) => M.unmarked(oneLine(s));
  const LEAD = /^(?:\(\d{1,2}\)|\([a-z]\)|\d{1,2}[.)])\s/;

  // inline(text) -> [{k: text|bold|code|boldcode, t}]
  const inline = (text) => M.marks(text).map((r) => ({ k: r.c ? (r.b ? 'boldcode' : 'code') : r.b ? 'bold' : 'text', t: r.t }));
  const leadLength = (t) => (LEAD.exec(t + ' ') || [''])[0].length;

  // Where a terminal line belongs, as far as the line itself says: 'laptop', 'here' (this server's
  // machine) or 'terminal' (it does not say).
  function where(line, host) {
    const s = String(line);
    if (/\/Users\//.test(s) || /(?:^|[\s|;&(])(?:pbcopy|pbpaste|yabai|open)(?:\s|$)/.test(s)) return 'laptop';
    if (host && new RegExp('\\b(?:ssh|scp)\\b[^|;&]*[\\s\'"]' + host.replace(/[^\w-]/g, '') + '(?::|[\\s\'"]|$)').test(s)) return 'laptop'; // it comes here from elsewhere
    return /(?:^|[\s'"=:(])\/home\//.test(s) ? 'here' : 'terminal';
  }
  // "ssh -t griffin less /a.md /b.md": a page to read, not a line to run.
  const reader = (line) => /^(?:ssh\s+(?:-t\s+)?[\w.-]+\s+)?less\s+(\S+(?:\s+\S+)*)$/.exec(String(line).trim());

  // body(detail, items, host) -> [{k: p|item|bullet|gap|line|pages, t, where}]: real lines kept, commands
  // recognised by their indent, a fence or "! ", as tower's own screen does.
  function body(detail, items, host) {
    const out = [];
    let fence = false;
    // A line that does not say where it belongs: a signed one runs here (the Run button), another goes
    // by the words above it ("On blackbird: …").
    const LAPTOP = /\b(?:laptop|blackbird|on (?:your|the) mac)\b/i;
    const says = () => { const words = out.filter((b) => b.k !== 'line' && b.k !== 'gap'); return [words[0], words[words.length - 1]].some((b) => b && LAPTOP.test(b.t)); };
    const line = (t, signed) => {
      const r = !signed && reader(t);
      const at = where(t, host);
      out.push(r ? { k: 'pages', t: r[1] } : { k: 'line', t, where: at !== 'terminal' ? at : signed ? 'here' : says() ? 'laptop' : at, signed: !!signed });
    };
    String(detail || '').split('\n').forEach((raw) => {
      const s = raw.trim();
      if (s.startsWith('```')) { fence = !fence; return; }
      if (!s) { if (out.length && out[out.length - 1].k !== 'gap') out.push({ k: 'gap', t: '' }); return; }
      const mark = /^[-*] /.test(s);
      if (fence || (/^(?: {4}|\t)/.test(raw) && !mark) || raw.startsWith('! ')) line(s.replace(/^! /, ''));
      else if (mark) out.push({ k: 'bullet', t: s.slice(2).trim() });
      else out.push({ k: LEAD.test(s + ' ') ? 'item' : 'p', t: s });
    });
    (items || []).forEach((x) => { if (typeof x === 'string') { if (x.startsWith('! ')) line(x.slice(2).trim(), true); else out.push({ k: 'p', t: x }); } });
    while (out.length && out[out.length - 1].k === 'gap') out.pop();
    return M.boldPerPiece(out, leadLength);
  }

  // The sentences of a paragraph. A full stop inside `code` or a number does not end one.
  const sentences = (t) => M.boldPerPiece((oneLine(t).match(/(?:`[^`]*`|[^.!?`]|[.!?](?!\s|\*\*|$))+(?:[.!?]+(?:\*\*)?|$)\s*/g) || []).map((x) => ({ k: 'p', t: x.trim() })).filter((x) => x.t)).map((x) => x.t);

  const ADVICE = /\badvi[cs]e\b/i;
  const WARNS = /\b(?:never|not|no|nor|neither|nobody|nothing|cannot|can't|don't|stop|until|only|before|undone|deletes?|but|without)\b/i;
  // At most n characters, whole sentences when they fit; "…" says that there is more (in the whole text).
  function cut(t, n) {
    if (t.length <= n) return t;
    let out = '';
    for (const x of sentences(t)) { if ((out + ' ' + x).length > n) break; out += (out ? ' ' : '') + x; }
    if (!out) { out = t.slice(0, n).replace(/\s+\S*$/, ''); if ((out.match(/\*\*/g) || []).length % 2) out += '**'; }
    return out + ' …';
  }

  // read(card) -> what stands on the card before anything is unfolded.
  //   question   the title, else the first line
  //   now        the first bold line of the text when it is not the question again
  //   advice     tower's advice: the marked answer, else the sentence that says so
  //   silent     no word of advice anywhere in the ask
  //   careful    bold warnings from the rest: a fold may not hide them
  function read(card) {
    const c = card || {};
    const blocks = body(c.detail, c.items, c.host);
    const texts = blocks.filter((b) => b.k === 'p' || b.k === 'item' || b.k === 'bullet').map((b) => b.t);
    const first = texts[0] || '';
    const question = cut(plain(c.title) || plain(untag(c.text)) || plain(first) || String(c.ask || ''), 160);
    const now = plain(first) && plain(first) !== question ? cut(first, 260) : '';
    const picked = (Array.isArray(c.choices) ? c.choices : []).find((x) => x && x.advice === true);
    let advice = picked ? String(picked.label || picked.reply) : '';
    if (!advice) {
      const block = texts.slice(1).concat([untag(c.text)]).find((t) => ADVICE.test(t) && !/^checked:/i.test(t));
      if (block) {
        const t = oneLine(block.replace(LEAD, '')), said = sentences(t).find((x) => ADVICE.test(x)) || t;
        const answer = /^`[^`]+`/.exec(t); // "`off`: … My advice when …": the sentence alone would lose the answer
        advice = answer && !said.startsWith(answer[0]) ? answer[0] + ' … ' + said : said;
      }
    }
    // '' must not read as "none" when the text says it somewhere: the first line, or behind each choice
    const silent = !advice && !ADVICE.test(String(c.text || '') + '\n' + String(c.detail || ''));
    const careful = [];
    texts.slice(1).concat(now && now !== first ? [first] : []).forEach((t) => {
      if (/^checked:/i.test(t)) return;
      (t.match(/\*\*[^*]+\*\*/g) || []).forEach((m) => {
        const w = m.slice(2, -2).trim();
        if (w.split(' ').length < 3 || !WARNS.test(w)) return;
        if (/:$/.test(w) && (t.trim().endsWith(m) || /^(?:later|way back|after)\b/i.test(w))) return; // a heading
        // the whole sentence it stands in, when that is short: tower often bolds only its core
        const whole = sentences(t).find((x) => x.includes(m) && x.length <= 180);
        const line = whole ? whole.replace(LEAD, '') : m;
        if (!careful.includes(line) && !now.includes(line)) careful.push(line);
      });
    });
    return { question, now, advice, silent, careful, blocks, lines: blocks.filter((b) => b.k === 'line').length };
  }

  // answers(card) -> { state: none|hold|bad|ready, list: [{reply, label, advice, heavy, marked}] }.
  // heavy: it needs Face ID; so does one that tower did not mark.
  function answers(card, readChoices) {
    const c = card || {};
    if (c.hold) return { state: 'hold', list: [] };
    if (!Array.isArray(c.choices) || !c.choices.length) return { state: 'none', list: [] };
    const data = readChoices(c); // choices.js: anything off, no buttons
    if (!data) return { state: 'bad', list: [] };
    return { state: 'ready', list: data.choices.map((x) => {
      const raw = c.choices.find((y) => y && y.reply === x.reply);
      return { reply: x.reply, label: x.label, advice: x.advice, heavy: x.heavy, marked: typeof raw.heavy === 'boolean' };
    }) };
  }

  // ---- which ask is in front ----

  // The order is tower's. "Later" and an answer move on; a refresh never does: the ask in front stays
  // until the operator leaves it, also when it is closed or answered elsewhere.
  function createDeck() {
    let ids = [], cur = null;
    const later = new Set(), trail = [];
    const sent = new Map(); // id -> the revisions it was answered as
    const next = () => ids.find((id) => id !== cur && !later.has(id) && !sent.has(id)) || null;
    const go = (id) => { if (cur && cur !== id) trail.push(cur); cur = id; return cur; };
    return {
      // stands(id, revs): that answer still counts. Without it nothing answered comes back.
      sync(list, stands) {
        ids = list.slice();
        if (stands) [...sent].forEach(([id, revs]) => { if (!stands(id, revs)) sent.delete(id); });
        [...later].forEach((id) => { if (!ids.includes(id)) later.delete(id); });
        if (!cur) cur = next();
        return cur;
      },
      current: () => cur,
      open: () => !!cur && ids.includes(cur),
      later() { if (cur) later.add(cur); return go(next()); },
      sent(...revs) { if (cur) { sent.set(cur, revs); later.delete(cur); } return go(next()); },
      skip() { return go(next()); },
      // an answer that did not arrive comes back
      show(id) { sent.delete(id); later.delete(id); return go(id); },
      back() { let id = null; while (trail.length && !id) { const x = trail.pop(); if (ids.includes(x)) id = x; } if (id) { later.delete(id); cur = id; } return cur; },
      canBack: () => trail.some((id) => ids.includes(id)),
      again() { later.clear(); cur = null; cur = next(); return cur; },
      left: () => ids.filter((id) => !later.has(id) && !sent.has(id)).length,
      laterCount: () => later.size,
      isLater: (id) => later.has(id),
    };
  }

  // One by one is the default once tower marks answers as light; until then every button asks for Face
  // ID, and the list, where one can also type, is the better start. asks = the open asks.
  const defaultView = (asks) => ((asks || []).some((a) => a && Array.isArray(a.choices) && a.choices.some((x) => x && x.heavy === false)) ? 'one' : 'list');

  // ---- the screen ----

  // mount(o): o = { doc, host, api, store, choices, openPage, copy, toList, changed, now }
  //   host      the element it fills         store    choices.js createStore(): one record for list and card
  //   openPage  (page, tapped, card) opens a page, only with the checksum on the card
  //   share     (ask, list, live) the box with what to pass on (askshare.js), null for none
  //   answer    (body, answer) sends it: Face ID, and again without a connection (app.js postAnswer)
  //   word      () what a slow send waits for
  //   toList    (ask) shows that ask in the list, where everything works as before
  //   changed   () the store changed here: the buttons in the list and the Inbox are drawn again
  //   painted   () the card was drawn again, maybe another one (the list beside it on a tablet)
  function mount(o) {
    const doc = o.doc, store = o.store, now = o.now || Date.now;
    const deck = createDeck();
    const el = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    let card = null;      // the card in front, as the server gave it
    let error = '';       // why there is none
    let picked = null;    // the answer that waits for Send
    let busy = false;     // a POST is under way
    let stale = '';       // why this card may not send any more: 'changed' | 'closed'
    let deadUntil = 0;
    let open = false;     // the rest unfolded
    let last = null;      // {id, title, rev, reply}: the answer before this card
    let all = [];         // the open asks of the last overview
    let seenRev = '';     // tower's revision of this ask in the overview when its card was asked for
    let shownRev = '';    // tower's revision of the ask in the last overview
    let seq = 0;
    let loading = '';     // the ask whose card is on its way
    // A refresh must not swap a button under a finger that is already down.
    let down = 0, pending = null;
    const quiet = (fn) => { if (down && now() - down < 5000) pending = fn; else fn(); };
    const up = () => { if (down) { down = 0; setTimeout(() => { const f = pending; pending = null; if (f) quiet(f); }, 300); } };
    o.host.addEventListener('pointerdown', () => { down = now(); });
    doc.addEventListener('pointerup', up, true);
    doc.addEventListener('pointercancel', up, true);

    const button = (cls, text, fn, tag) => {
      const b = el('button', cls, text);
      b.type = 'button';
      if (tag) b.append(el('span', 'tchoice-tag', tag));
      b.addEventListener('click', (e) => { e.stopPropagation(); if (now() >= deadUntil) fn(b); });
      return b;
    };
    // Nothing on a fresh card or a fresh Send takes a tap for DEAD_MS, counted from when it is drawn.
    function dead() {
      deadUntil = now() + DEAD_MS;
      o.host.classList.add('dead');
      setTimeout(() => { if (now() >= deadUntil) o.host.classList.remove('dead'); }, DEAD_MS + 20);
    }

    async function load(id) {
      const mine = ++seq;
      card = null; error = ''; picked = null; stale = ''; open = false; busy = false; loading = id || '';
      seenRev = id ? revOf(id) : '';
      paint();
      if (!id) return;
      try {
        const c = await o.api('GET', '/api/rc/tower/card?ask=' + encodeURIComponent(id));
        if (mine !== seq) return;
        loading = '';
        if (!c || c.ask !== id || typeof c.card_rev !== 'string' || !c.card_rev) throw new Error('the server sent no card');
        card = c;
        shownRev = c.choices_rev || '';
      } catch (e) {
        if (mine !== seq) return;
        loading = '';
        if (e && e.data && e.data.code === 'ask_closed') stale = 'closed';
        error = (e && e.message) || String(e);
      }
      paint();
      dead();
    }

    async function send() {
      const c = card, a = picked;
      if (!c || !a || busy || stale) return;
      if (store.tap(c.ask, c.choices_rev, { reply: a.reply, heavy: a.heavy }, now()) !== 'send') { picked = null; paint(); return; }
      busy = true;
      paint();
      setTimeout(() => { if (busy && card === c) paint(); }, 2050); // a word when it takes long
      let failed = null;
      try {
        const res = await o.answer({ ask: c.ask, text: a.reply, choice_rev: c.choices_rev, card_rev: c.card_rev }, a);
        store.accepted(c.ask, c.choices_rev, a.reply, res);
      } catch (e) {
        failed = e;
        // Only this card is out of date (title, page, hold). It is taken out of use below; the revision
        // is not, or the new card and the list would have dead buttons. A changed revision has its own.
        if (e && e.data && e.data.code === 'ask_changed') store.cancel(c.ask, c.choices_rev, a.reply);
        else store.refused(c.ask, c.choices_rev, a.reply, e);
      }
      if (o.changed) o.changed();
      if (card !== c) return; // the operator went to the list and back
      busy = false;
      picked = null;
      // the verdict can be here before the response: an answer that failed does not leave the screen
      if (!failed && store.outcome(c.ask, c.choices_rev) === 'answered') {
        last = { id: c.ask, title: read(c).question, rev: c.choices_rev, reply: a.reply };
        load(answeredHere());
        return;
      }
      const code = failed && failed.data && failed.data.code;
      if (code === 'ask_changed') stale = 'changed';
      else if (code === 'ask_closed') stale = 'closed';
      paint();
      dead();
    }

    // text with bold, code and links. Only pages that are on the card become links: those are in its fingerprint.
    function rich(parent, text) {
      const pages = new Map((card.pages || []).filter((p) => p.sha256).map((p) => [p.path, p]));
      inline(text).forEach((run) => {
        const box = run.k === 'text' ? parent : el(run.k.startsWith('bold') ? 'b' : 'code', '');
        const inner = run.k === 'boldcode' ? el('code', '') : box;
        String(run.t).split(/(https?:\/\/[^\s)\]>"']*[^\s)\]>"'.,;:]|[\w./~+-]+\.(?:md|markdown|txt)\b)/i).forEach((bit, i) => {
          if (!bit) return;
          if (i % 2 && /^https?:/i.test(bit)) {
            const a = el('a', 'tlink', bit);
            a.href = bit; a.target = '_blank'; a.rel = 'noopener noreferrer';
            inner.append(a);
          } else if (i % 2 && pages.has(bit)) {
            const a = el('a', 'doclinkcard', bit);
            a.href = '#';
            a.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (now() >= deadUntil) o.openPage(pages.get(bit), a, card); });
            inner.append(a);
          } else inner.append(doc.createTextNode(bit));
        });
        if (inner !== box) box.append(inner);
        if (box !== parent) parent.append(box);
      });
      return parent;
    }

    // The files and texts to pass on. One box per card: a redraw keeps what was fetched.
    let passed = { card: null, box: null };
    function passBox() {
      if (passed.card !== card) passed = { card, box: o.share(card.ask, card.share, () => now() >= deadUntil) };
      return passed.box;
    }

    let went = { card: null, box: null };
    function goBox() {
      if (went.card !== card) went = { card, box: root.DeckGo.box(doc, card.ask, card.go, { api: o.api, live: () => now() >= deadUntil }) };
      return went.box;
    }

    function lineRow(b) {
      const wrap = el('div', 'thumb-line');
      wrap.append(el('div', 'thumb-where ' + b.where, b.where === 'laptop' ? 'laptop' : b.where === 'here' ? 'terminal on ' + (card.host || 'the server') : 'terminal'));
      const row = el('div', 'tcmd');
      const pre = el('pre', '');
      const V = root.DeckRunBang;
      if (V) V.visibleParts(b.t).forEach((p) => pre.append(p.esc ? el('span', 'rbesc', p.s) : doc.createTextNode(p.s)));
      else pre.textContent = b.t;
      row.append(pre, button('tcopy', 'Copy', (btn) => o.copy(b.t, btn)));
      wrap.append(row);
      return wrap;
    }

    function head() {
      const h = el('div', 'thumb-head');
      const back = button('tbtn thumb-back', '‹', () => load(deck.back()));
      back.setAttribute('aria-label', 'Back');
      back.disabled = !deck.canBack() || busy;
      const n = deck.left();
      h.append(back, el('span', 'thumb-count', !deck.current() ? '' : n === 1 ? 'the last one' : n + ' to go'));
      if (deck.current()) {
        const l = button('tbtn thumb-later', 'later ›', () => load(deck.later()));
        l.disabled = busy;
        h.append(l);
      }
      return h;
    }

    // What became of the answer before this card. It stays in sight until the next answer.
    function strip() {
      if (!last) return null;
      const v = store.view(last.id, last.rev), out = store.outcome(last.id, last.rev);
      const s = el('div', 'thumb-strip ' + (v.kind || ''));
      s.setAttribute('role', 'status');
      s.append(el('span', '', (said(v, out) || 'sent: ' + last.reply) + ' · ' + last.title));
      if (out !== 'answered' && deck.current() !== last.id) s.append(button('tbtn', 'Show it again', () => { const id = last.id; last = null; load(deck.show(id)); }));
      return s;
    }

    function main() {
      const m = el('div', 'thumb-main');
      const s = strip();
      if (s) m.append(s);
      if (!deck.current()) {
        const bits = [], held = all.filter((a) => a.hold).length, wait = all.filter(answered).length;
        const unsure = all.filter((a) => outcome(a) === 'unsure'), later = deck.laterCount() - unsure.filter((a) => deck.isLater(a.id)).length;
        if (unsure.length) bits.push(unsure.length + ' not confirmed');
        if (later) bits.push(later + ' for later');
        if (wait) bits.push(wait + ' answered, waiting for tower');
        if (held) bits.push(held + ' on hold');
        m.append(el('h2', 'thumb-q', 'Nothing more to answer'), el('p', 'thumb-now', bits.length ? bits.join(' · ') : 'That was all.'));
        return m;
      }
      if (!card) {
        m.append(el('h2', 'thumb-q', deck.current()), el('p', 'thumb-now' + (error ? ' err' : ''), !error ? 'Loading…' : stale === 'closed' ? 'This ask is closed.' : 'No card: ' + error));
        return m;
      }
      const r = read(card);
      m.append(el('h2', 'thumb-q', r.question));
      const mine = all.find((a) => a.id === card.ask), ran = mine && o.ran ? o.ran(mine) : '';
      if (ran) m.append(el('p', 'thumb-ran', ran));
      if (r.advice || r.silent) {
        const adv = el('p', 'thumb-advice');
        if (!r.advice) adv.textContent = 'Tower gives no advice here.';
        else { if (!/^(?:my |tower's )?advice\b/i.test(plain(r.advice))) adv.append(el('b', '', 'Advice: ')); rich(adv, r.advice); }
        m.append(adv);
      }
      r.careful.forEach((t) => m.append(rich(el('p', 'thumb-careful'), t)));
      if (r.now) m.append(rich(el('p', 'thumb-now'), r.now));
      (card.pages || []).forEach((p) => {
        const name = p.path.split('/').pop();
        if (p.sha256) { m.append(button('tbtn thumb-page', 'Read ' + name, (b) => o.openPage(p, b, card), p.lines ? p.lines + (p.lines === 1 ? ' line' : ' lines') : '')); return; }
        m.append(el('p', 'thumb-nopage', name + ' cannot be opened here: ' + (p.why || 'not readable')));
      });
      const pass = o.share && passBox(), go = card.go && root.DeckGo && goBox();
      if (go) m.append(go);
      if (pass) m.append(pass);
      const more = el('details', 'thumb-more');
      more.open = open;
      more.addEventListener('toggle', () => { open = more.open; });
      more.append(el('summary', '', 'The whole text' + (r.lines ? ' · ' + r.lines + (r.lines === 1 ? ' line' : ' lines') + ' to copy' : '')));
      if (card.text) more.append(rich(el('p', 'thumb-text'), card.text));
      r.blocks.forEach((b) => {
        if (b.k === 'gap') more.append(el('div', 'tgap'));
        else if (b.k === 'line') more.append(lineRow(b));
        else {
          const bare = b.k === 'pages' || /^checked:/i.test(b.t);
          const p = el('p', 'thumb-p tk-' + b.k);
          if (b.k === 'bullet') p.append(doc.createTextNode('• '));
          if (bare && b.k !== 'pages') { inline(b.t).forEach((x) => p.append(doc.createTextNode(x.t))); } // what tower read: not in the fingerprint, so no link
          else rich(p, b.t);
          more.append(p);
        }
      });
      more.append(el('p', 'thumb-id', card.ask));
      m.append(more);
      return m;
    }

    function foot() {
      const f = el('div', 'thumb-foot');
      const say = (kind, text) => { const n = el('div', 'tchoice-status ' + kind, text); n.setAttribute('role', 'status'); f.append(n); };
      const list = (text) => f.append(button('tbtn thumb-list', text, () => o.toList(deck.current())));
      const id = deck.current();
      if (!id) { if (deck.laterCount()) f.append(button('tchoice advice', 'Go through the later ones', () => load(deck.again()))); return f; }
      if (stale || (!card && error)) {
        if (stale) say('warn', stale === 'closed' ? 'This ask is closed. Nothing was sent.' : 'This ask changed while it was in front of you. Nothing was sent.');
        f.append(stale === 'closed' ? button('tchoice advice', 'Next', () => load(deck.skip())) : button('tchoice advice', stale ? 'Show the new card' : 'Try again', () => load(id)));
        return f;
      }
      if (!card) return f;
      const old = Math.round((now() - Date.parse(card.generated_at)) / 60000);
      if (old > 15) say('warn', 'Tower wrote this ' + (old < 120 ? old + ' minutes' : Math.round(old / 60) + ' hours') + ' ago.'); // the server's feedMaxAge
      const a = answers(card, o.choices.read);
      if (a.state !== 'ready') {
        say('', a.state === 'hold' ? 'On hold' + (card.hold_label ? ' (' + card.hold_label + ')' : '') + ': ' + card.hold
          : a.state === 'bad' ? 'The answers of this ask cannot be shown as buttons.' : 'This ask has no answer buttons.');
        list('Answer in the list');
        return f;
      }
      const v = store.view(id, card.choices_rev), out = store.outcome(id, card.choices_rev);
      if (picked) {
        const box = el('div', 'thumb-confirm');
        box.setAttribute('role', 'group');
        box.append(el('div', 'thumb-sends', 'Send “' + picked.reply + '”'), el('div', 'thumb-for', 'for “' + read(card).question + '”'));
        const typed = o.typed && o.choices.typedNote(picked.reply, o.typed(id));
        if (typed) box.append(el('div', 'tchoice-status warn', typed));
        const going = busy && store.view(id, card.choices_rev).text;
        if (busy && o.word && store.slow(id, now())) { const n = el('div', 'tchoice-status', o.word()); n.setAttribute('role', 'status'); box.append(n); }
        if (/^No connection/.test(going)) { const n = el('div', 'tchoice-status warn', 'No connection, sending again'); n.setAttribute('role', 'status'); box.append(n); }
        const row = el('div', 'thumb-row');
        const go = button('tchoice advice thumb-send', busy ? 'Sending…' : picked.heavy ? 'Send with Face ID' : 'Send', send);
        const no = button('tchoice thumb-no', 'No', () => { picked = null; paint(); dead(); });
        go.disabled = no.disabled = busy;
        row.append(no, go);
        box.append(row);
        f.append(box);
        return f;
      }
      if (v.text) say(v.kind, said(v, out));
      // locked is not answered: an answer that is not confirmed is put with the later ones
      if (v.locked) { f.append(button('tchoice advice', 'Next', () => load(store.outcome(id, card.choices_rev) === 'answered' ? answeredHere() : deck.later())));
        if (store.mayReopen(id, card.choices_rev)) list('Answer again in the list');
        return f;
      }
      const lost = a.list.find((x) => x.reply === store.resend(id, card.choices_rev));
      if (lost) f.append(button('tchoice advice wide thumb-resend', 'Send again: ' + lost.label, () => { picked = lost; send(); }));
      const grid = el('div', 'thumb-answers');
      a.list.forEach((x) => {
        const b = button('tchoice' + (x.advice ? ' advice' : '') + (x.advice || x.label.length > 16 ? ' wide' : ''), x.label, () => { picked = x; paint(); warn(); dead(); }, [x.advice ? 'tower’s advice' : '', x.heavy ? 'Face ID' : ''].filter(Boolean).join(' · '));
        grid.append(b);
      });
      f.append(grid);
      if (a.list.some((x) => !x.marked)) say('', 'Tower did not mark ' + (a.list.every((x) => !x.marked) ? 'these answers' : 'every answer') + ' as light or heavy: Face ID then.');
      list('Answer in the list, or type something else');
      return f;
    }

    // Send comes up: a warning that is not in sight is brought there first.
    function warn() {
      const m = o.host.querySelector('.thumb-main'), end = m.scrollTop + m.clientHeight, top = m.offsetTop;
      const list = [...m.querySelectorAll('.thumb-careful')], last = list[list.length - 1];
      if (last && last.offsetTop - top + last.offsetHeight > end) m.scrollTop = Math.min(list[0].offsetTop - top, last.offsetTop - top + last.offsetHeight - m.clientHeight + 8);
    }

    function paint() {
      const old = o.host.querySelector('.thumb-main'), at = old && card && old.dataset.ask === card.ask ? old.scrollTop : 0;
      o.host.replaceChildren(head(), main(), foot());
      const m = o.host.querySelector('.thumb-main');
      m.dataset.ask = card ? card.ask : '';
      m.scrollTop = at;
      if (o.painted) o.painted();
    }

    return {
      // An overview read: asks = the model's waiting asks, in tower's order.
      update: (asks) => quiet(() => take(asks)),
      // A send record changed: an answer that failed comes back now, not at the next overview.
      refresh: () => quiet(() => { if (o.host.hidden || !resync()) paint(); }),
      reload: () => load(deck.current()),
      current: () => deck.current(),
      // The ask he points at in the list beside it. It only reads; false: nothing changed.
      show(id) {
        if (busy || id === deck.current() || !all.some((a) => a.id === id)) return false;
        load(deck.show(id));
        return true;
      },
    };

    // What became of the answer to an open ask, as tower has it now: 'answered', 'unsure' or ''.
    function outcome(a) { return !a.hold && a.choices_rev ? store.outcome(a.id, a.choices_rev) : ''; }
    function answered(a) { return outcome(a) === 'answered'; }
    // "Not sent" alone could read as "still to be sent".
    function said(v, out) { return out === 'unsure' && !/^not confirmed/i.test(v.text) ? 'Not confirmed. ' + v.text : v.text; }
    function revOf(id) { const a = all.find((x) => x.id === id); return (a && a.choices_rev) || ''; }
    // The overview may lag behind the card: the revision it had when the card was asked for is not a
    // change after the answer. One that came later is.
    function answeredHere() { return deck.sent(card.choices_rev, seenRev); }

    // Which asks still want an answer. true: another ask came in front, and it is being loaded.
    function resync() {
      const before = deck.current(), here = all.some((a) => a.id === before);
      const free = all.filter((a) => !a.hold && !answered(a)).map((a) => a.id);
      // the one in front stays in the count while it is open, whatever its state
      if (here && !free.includes(before)) free.unshift(before);
      deck.sync(free, (id, revs) => all.some((a) => a.id === id) && revs.includes(revOf(id)) && store.outcome(id, revs[0]) === 'answered');
      if (deck.current() === before) return false;
      load(deck.current());
      return true;
    }

    function take(asks) {
      all = asks;
      const before = deck.current(), here = asks.find((a) => a.id === before);
      if (resync()) return;
      if (before && !card && !stale && loading !== before) { load(before); return; }
      if (before && !busy && !stale && card) {
        if (!here) stale = 'closed';
        else if ((here.choices_rev || '') !== shownRev) stale = 'changed';
        if (stale) picked = null;
      }
      paint();
    }
  }

  const api = { DEAD_MS, inline, where, body, sentences, read, answers, createDeck, defaultView, mount };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckThumb = api;
})(typeof window !== 'undefined' ? window : globalThis);
