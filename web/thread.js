/* deck-remote — pure thread-merge helpers.
 *
 * Loaded before app.js (window.DeckThread) and by the node tests
 * (web/thread.test.js). No DOM, no state: inputs in, arrays out.
 */
(function (root) {
  'use strict';

  // agent-deck appends generated attachment references to the caption. Parse
  // only that trailing transport suffix, never paths mentioned inside prose.
  function photoParts(content) {
    const text = String(content == null ? '' : content).trim();
    const suffix = /(?:\s+@\/(?:[^\s]+\/)?\.agentdeck-images\/\d+-\d+-[^\s]+\.(?:jpg|jpeg|png))+$/i.exec(text);
    return suffix ? { caption: text.slice(0, suffix.index).trim(), count: suffix[0].trim().split(/\s+/).length } : null;
  }
  function photoCount(content) { const p = photoParts(content); return p ? p.count : 0; }

  // Only a local photo echo may match by caption + attachment count. History
  // rows retain their full references in turnKey: two different uploads with
  // the same caption must remain distinct on subsequent polls and paging.
  function sameEcho(e, f) {
    if (turnKey(e) === turnKey(f)) return true;
    if (e.hist || e.role !== 'me' || !e.status || !e.images || f.role !== 'me' || (e.kind || '') !== (f.kind || '')) return false;
    const p = photoParts(f.content);
    return !!p && p.count === e.images && (!f.images || f.images === p.count) &&
      p.caption === String(e.content || '').trim();
  }

  // Identity of a turn for dedup: role, kind and trimmed content. Not ts —
  // live SSE rows carry ms-precision Date.now() stamps, the transcript whole
  // seconds.
  function turnKey(t) {
    // A SendUserFile card (sentfile.go) is its call: the tool_use id.
    if (t.role === 'file') return 'file\n' + ((t.file && t.file.id) || t.id || '');
    const k = t.role + '\n' + (t.kind || '') + '\n' + String(t.content == null ? '' : t.content).trim();
    // Bash-mode rows share a command across runs: their output tells them apart.
    if (t.role === 'bash') return k + '\n' + (t.stdout || '') + '\n' + (t.stderr || '');
    // Image-only prompts have no text: the count keeps two of them distinct.
    const images = t.images || (t.role === 'me' ? photoCount(t.content) : 0);
    return images ? k + '\n' + images + 'img' : k;
  }

  // The chip under/after a user prompt that carried images.
  function imagesLabel(n) {
    return '\uD83D\uDCF7 ' + n + (n === 1 ? ' image' : ' images');
  }

  function escHtml(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // One compact block for an operator `!` shell line: the command, stdout below,
  // stderr in its own (red) element. The `$` prompt is the row's gutter, not
  // part of this block (a second one here showed `$ $ cmd`). Everything is escaped — transcript content
  // is untrusted. Returns '' when there is nothing to show.
  function bashBlockHTML(t) {
    const cmd = String(t.content == null ? '' : t.content).trim();
    const out = String(t.stdout == null ? '' : t.stdout);
    const err = String(t.stderr == null ? '' : t.stderr);
    if (!cmd && !out.trim() && !err.trim()) return '';
    let h = '';
    if (cmd) h += '<div class="bash-cmd">' + escHtml(cmd) + '</div>';
    if (out.trim()) h += '<pre class="bash-out">' + escHtml(out) + '</pre>';
    if (err.trim()) h += '<pre class="bash-err">' + escHtml(err) + '</pre>';
    return h;
  }

  function firstLine(text) {
    const lines = String(text == null ? '' : text).split('\n');
    for (const l of lines) { if (l.trim()) return l.trim(); }
    return '';
  }

  // One-line summary of a collapsed peer / slash row. A peer shows who sent it
  // (the envelope's display name, else the session title for its id, else a short
  // id) and the first line of the message; a slash row shows the command + args.
  // nameOf(id) -> a title or ''.
  function foldSummary(t, nameOf) {
    if (t.role === 'slash') return firstLine(t.content);
    const id = String(t.origin || '').replace(/^peer:/, '');
    const who = t.sender || (id && nameOf && nameOf(id)) || (id ? id.slice(0, 8) : 'peer');
    return who + ' \u00b7 ' + firstLine(t.content);
  }

  // A transcript row is the same message as a live row if its key matches and
  // it is not older than the live row by more than this (the live stamp is
  // taken when the PWA sends or receives; the transcript's can lag or lead).
  const SAME_TURN_SECS = 120;

  // Row IDs deck-remote and agent-deck share are native ones (Claude line
  // uuid, Codex item id). Each side synthesizes its own for queue-absorbed
  // Claude prompts (queue:<ts>:<hash>: the hash is of the text, the times are
  // those of the queue and of the absorbed line, seconds apart) and for id-less
  // rows (codex:/line: here, none in deck-remote's Codex history), which never compare.
  function nativeRowId(id) { return !!id && !/^(queue|codex|line):/.test(id); }
  const QUEUE_ID = /^queue:(.+):([0-9a-f]+)$/, QUEUE_SKEW_MS = 10000;
  function sameRowId(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const x = QUEUE_ID.exec(a), y = QUEUE_ID.exec(b);
    return !!x && !!y && x[2] === y[2] && Math.abs(Date.parse(x[1]) - Date.parse(y[1])) <= QUEUE_SKEW_MS;
  }
  // Is transcript row f the landing of his own copy e? By the send itself: the server puts the send id
  // on the row (phonelog.go markSends), or the receipt names the row.
  function proves(e, f) {
    if (e.sendId && f.sendId) return e.sendId === f.sendId;
    return sameRowId(f.id, e.landedRowId);
  }
  // exact: one of the rows proves it, so the text does not count. Only without any proof (another harness,
  // an older server) the text does, one for one and bounded in time.
  function rowMatch(e, f, exact) {
    if (exact) return proves(e, f);
    if (e.receiptOnly) return false; // no message content survived the reload
    if (f.sendId && e.sendId) return false; // the row of another send
    if (e.landedRowId && nativeRowId(e.landedRowId) && nativeRowId(f.id)) return false;
    return sameEcho(e, f);
  }

  // ----- the order of a thread: one list, one rule -----
  // The transcript's rows stand in the transcript's own order. Everything else (his own copy of a message,
  // a reply that came live, a note) stands at its time: a message at its landing, or at its sending as long
  // as it has not landed. Its copy goes when the transcript has the row. So what landed is never below a
  // later reply, and nothing is put at the end only because it was not recognised.
  const hasLanded = (e) => e.role === 'me' && (!!e.hist || e.status === 'delivered' || e.status === 'seen');
  const placeTime = (e) => (e.role === 'me' && e.status === 'delivered' && e.statusTs) || e.ts || (e.kind === 'no-history' ? -Infinity : Infinity);
  // A live reply whose row is there already (Codex, Pi: the row can be first) is that row, one for one.
  function withoutDoubles(rows, own) {
    const used = new Set();
    return own.filter((e) => {
      if (e.role !== 'reply') return true;
      const f = rows.find((x) => !used.has(x) && turnKey(x) === turnKey(e) && (!x.ts || !e.ts || Math.abs(x.ts - e.ts) <= SAME_TURN_SECS));
      if (f) used.add(f);
      return !f;
    });
  }
  function place(rows, own) {
    own = withoutDoubles(rows, own);
    const out = [], rest = own.map((e, i) => [placeTime(e), i, e]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let last = -Infinity; // a row picked up late has an early time: what counts is how far the list has come
    rows.forEach((f) => {
      if (f.ts > last) last = f.ts;
      while (rest.length && rest[0][0] < last) out.push(rest.shift()[2]);
      out.push(f);
    });
    return out.concat(rest.map((x) => x[2]));
  }
  // Puts conv in order, in place: for an entry that was added or whose time changed. A receipt can come
  // after its row was drawn: then his copy takes the place of that row.
  function settle(conv) {
    const own = conv.filter((e) => !e.hist);
    const rows = conv.filter((e) => e.hist).map((f) => {
      const i = f.role === 'me' && !f.sendId ? own.findIndex((e) => e.role === 'me' && proves(e, f)) : -1;
      return i < 0 ? f : adopt(own.splice(i, 1)[0], f, true);
    });
    // What he sends now stands under what he was reading, also when his clock runs behind.
    const last = rows.reduce((t, f) => Math.max(t, f.ts || 0), 0);
    // A note without a time of its own gets that of what stands above it, once: it does not sink under later replies.
    own.forEach((e) => { if (!e.ts && last && e.kind !== 'no-history') e.ts = last; if (e.role === 'me' && e.queued && !e.sendId && !e.placed) { e.placed = true; if (e.ts < last) e.ts = last; } });
    const out = place(rows, own);
    conv.length = 0;
    out.forEach((e) => conv.push(e));
    return conv;
  }
  // Which entry of the thread is this transcript row? Per row of the page an entry of conv, or null.
  function pair(conv, page) {
    const used = new Set();
    const take = (f, ok) => { const all = conv.filter((x) => !used.has(x) && ok(x)), e = all.find((x) => x.sendId) || all[0]; if (e) used.add(e); return e || null; };
    const out = page.map((f) => take(f, (e) => e === f || (e.hist && (f.id && e.id ? f.id === e.id : turnKey(e) === turnKey(f) && (!e.ts || !f.ts || e.ts === f.ts)))));
    // a reply that came live, or a command he sent, has no id and another time; the row takes its place.
    // A message with a delivery status is promoteDelivered's: by its send.
    return out.map((e, i) => e || take(page[i], (x) => !x.hist && !x.status && x.content != null && turnKey(x) === turnKey(page[i]) && (!x.ts || !page[i].ts || page[i].ts >= x.ts - SAME_TURN_SECS)));
  }

  // The rows of a page that the thread does not have in any form.
  function missing(conv, page) { const has = pair(conv, page); return page.filter((f, i) => !has[i]); }

  // weave(conv, page, how, hasMore) -> the thread with a page of transcript rows in it, in order.
  //   how      'all': the page is the newest and replaces what was loaded (opening); 'tail': the newest rows,
  //            for a thread that is open; 'older': the page before what is loaded
  //   hasMore  the transcript has rows before this page
  // null (tail only, conv is untouched): the page is too short to tell. Ask for a longer one, or load with 'all'.
  function weave(conv, page, how, hasMore) {
    if (how === 'tail' && !hasMore) how = 'all'; // it is the whole transcript (short, or just after /clear)
    if (how === 'older' && !page.every((f) => f.id)) page = trimOverlap(page, conv.filter((e) => e.hist));
    if (how === 'tail' && conv.some((e) => e.hist) && !pair(conv, page).some((e) => e && e.hist)) return null;
    // The same for a queued row from before the page: this page cannot say whether the new row is that one or a repeat.
    if (how === 'tail') {
      const has = pair(conv, page), start = conv.findIndex((e) => e.hist && has.includes(e));
      if (page.some((f, i) => !has[i] && conv.some((e, j) => j < start && e.hist && QUEUE_ID.test(e.id || '') && turnKey(e) === turnKey(f) &&
        !conv.some((x) => !x.hist && x.role === 'me' && (proves(x, f) || sameEcho(x, f)))))) return null;
    }
    promoteDelivered(conv, page);
    const ids = new Set(page.map((f) => f.id).filter(Boolean));
    const found = pair(conv, page);
    // a fresh row wins (a command gets its output later), but his own message keeps what is known of its send
    const fresh = page.map((f, i) => (found[i] && found[i].hist && (found[i].sendId || found[i].unanswered || (how !== 'all' && found[i].status)) ? found[i] : f));
    const same = new Set(found.filter(Boolean));
    // The page is the end of the transcript without a hole: what stands after its first known row and is not in
    // it, is not in the transcript any more (a queued row gets another id when the session takes it up). What
    // stands before that row is only older than the page, and stays.
    const known = how === 'tail' ? conv.findIndex((e) => e.hist && same.has(e)) : Infinity;
    const loaded = conv.filter((e, i) => e.hist && !same.has(e) && !ids.has(e.id) && i < known);
    const rows = how === 'all' ? fresh : how === 'older' ? fresh.concat(loaded) : loaded.concat(fresh);
    const first = rows.find((f) => f.ts);
    return place(rows, conv.filter((e) => !e.hist && !same.has(e) &&
      // landed, and before what is loaded: it is on an older page, or in the conversation before /clear
      !(hasLanded(e) && first && placeTime(e) < first.ts)));
  }

  // ----- what came since he last looked -----
  const AGENT = { reply: 1, file: 1 };
  // The newest transcript row that is not his own (that one can wait at the end, with replies coming above it),
  // kept per session while the end of the thread is in sight.
  function lookMark(conv) {
    const rows = conv.filter((e) => e.hist && e.ts), seen = rows.filter((e) => e.role !== 'me').pop();
    if (seen) return { id: seen.id || '', ts: seen.ts };
    return rows.length ? { id: '', ts: rows[rows.length - 1].ts } : null; // only his own: by the time
  }
  // {index of the first new entry, before: the mark is on an older page}, or null.
  function sinceLook(conv, mark) {
    if (!mark || !mark.ts) return null;
    const at = mark.id ? conv.findIndex((e) => e.hist && e.id === mark.id) : -1;
    const fresh = (e, i) => !!AGENT[e.role] && e.kind !== 'commentary' && (at >= 0 ? i > at : e.ts > mark.ts);
    const index = conv.findIndex(fresh);
    if (index < 0) return null;
    const first = conv.find((e) => e.hist && e.ts);
    return { index, before: at < 0 && !!first && first.ts > mark.ts };
  }

  // Trim an older history page where it overlaps the thread's head. Paging is
  // by offset from the newest message, so turns appended since the last page
  // shift the window and its newest rows repeat the oldest ones shown. Only
  // the boundary is compared, so identical messages elsewhere are kept.
  function trimOverlap(older, head) {
    const max = Math.min(older.length, head.length);
    for (let k = max; k > 0; k--) {
      let match = true;
      for (let i = 0; i < k; i++) {
        if (turnKey(older[older.length - k + i]) !== turnKey(head[i])) { match = false; break; }
      }
      if (match) return older.slice(0, older.length - k);
    }
    return older;
  }

  // ----- phone-message delivery status -----
  // A bubble the operator sent from the phone walks sent (server accepted) ->
  // queued (n) (waiting its turn in agent-deck's queue) -> delivering ->
  // delivered (in the session's transcript), or failed / unconfirmed.
  const IN_FLIGHT = { sent: 1, queued: 1, delivering: 1, pending: 1 };

  // Apply an `ask-state` SSE event to the matching 'me' bubble. The bubble is
  // matched by requestId; the first event of a send (state "sent") can beat the
  // POST response that tags it, so an untagged 'sent' bubble is claimed too.
  // Returns the bubble, or null when none matches.
  function applyAskState(conv, ev) {
    let e = null;
    for (let i = conv.length - 1; i >= 0; i--) {
      if (conv[i].role === 'me' && conv[i].requestId === ev.requestId) { e = conv[i]; break; }
    }
    if (!e) {
      for (let i = 0; i < conv.length; i++) {
        if (conv[i].role === 'me' && !conv[i].requestId && conv[i].status === 'sent') { e = conv[i]; break; }
      }
      if (e) e.requestId = ev.requestId;
    }
    if (!e) return null;
    if (e.hist && e.sendId && !e.status) return e; // a row that the transcript gave with its send: nothing more to learn
    // Positive agent-deck proof is monotonic. A later landed receipt may add
    // the row ID, but a weaker status must not take delivery back.
    if (e.status === 'delivered' && ev.state !== 'delivered') return e;
    // An older poll or the initial acceptance event can arrive after a newer
    // receipt. Never let it erase delivery diagnostics or regress the state.
    if (e.sendId && !ev.sendId && ev.state === 'sent') return e;
    const recordTs = e.recordStatusTs ?? e.statusTs;
    if (!ev.operationId && ev.state !== 'delivered' && ev.statusTs && recordTs && ev.statusTs < recordTs) return e;
    if (ev.sendId) e.sendId = ev.sendId;
    if (ev.statusTs) {
      // Operation time is not the queue record's revision. A fresh status
      // read may reveal a terminal snapshot older than the tap's decision.
      if (!ev.operationId) e.recordStatusTs = ev.statusTs;
      else if (e.recordStatusTs === undefined) e.recordStatusTs = e.statusTs || 0;
      e.statusTs = ev.statusTs;
    }
    if (ev.reason !== undefined) e.reason = ev.reason;
    if (ev.targetStatus !== undefined) e.targetStatus = ev.targetStatus;
    if (ev.attempts !== undefined) e.attempts = ev.attempts;
    if (ev.redeliveryReason !== undefined) e.redeliveryReason = ev.redeliveryReason;
    if (ev.redeliveryOutcome) e.redeliveryOutcome = ev.redeliveryOutcome;
    if (ev.landedRowId) e.landedRowId = ev.landedRowId;
    if (ev.images) e.images = ev.images;
    e.status = ev.state;
    e.handover = !!ev.handover;
    if (ev.state === 'delivered') e.redeliveryReason = '';
    e.position = ev.position || 0;
    e.error = ev.error || '';
    e.retryable = !!ev.retryable;
    e.queued = !!IN_FLIGHT[ev.state];
    return e;
  }

  // Prefer the owner's landed row ID. Content-only matches are one-for-one,
  // time-bounded and labelled seen (unverified), since a human may have typed
  // the same text. Adopt history ownership to avoid re-appending old echoes.
  // Returns how many bubbles changed, including already-delivered SSE echoes.
  function adopt(e, f, exact) {
    if (e.receiptOnly || e.images) {
      // Keep the canonical references for later polls, without losing the
      // image chip when this transcript represents attachments as text only.
      e.images = f.images || photoCount(f.content) || e.images || 0;
      e.content = f.content;
      e.receiptOnly = false;
    }
    e.status = exact || e.landedRowId || e.status === 'delivered' ? 'delivered' : 'seen'; e.queued = false; e.error = ''; e.retryable = false;
    e.reason = e.status === 'delivered' ? 'Seen in the target transcript' : 'Content seen; delivery attribution is unverified'; e.redeliveryReason = '';
    if (f.ts) e.ts = e.statusTs = f.ts;
    e.hist = true;
    if (f.id) e.id = f.id;
    if (f.origin) e.origin = f.origin;
    return e;
  }
  function promoteDelivered(conv, tail) {
    const used = new Set();
    const recovered = [];
    const owner = new Map(); // the rows that are proven to be one of his sends, one for one
    const mine = conv.filter((e) => e.role === 'me'), theirs = tail.filter((f) => f.role === 'me');
    const apart = (e, f) => (f.sendId || f.id === e.landedRowId ? 0 : Math.abs(Date.parse(QUEUE_ID.exec(f.id)[1]) - Date.parse(QUEUE_ID.exec(e.landedRowId)[1])));
    mine.flatMap((e) => theirs.filter((f) => proves(e, f)).map((f) => [apart(e, f), e, f])).sort((a, b) => a[0] - b[0])
      .forEach(([, e, f]) => { if (!owner.has(f) && ![...owner.values()].includes(e)) owner.set(f, e); });
    let n = 0;
    conv.forEach((e) => {
      if (e.role !== 'me' || (!e.hist && !e.status)) return;
      const exact = tail.some(f => owner.get(f) === e);
      for (let i = 0; i < tail.length; i++) {
        const f = tail[i];
        if (used.has(i) || f.role !== 'me' || (owner.has(f) && owner.get(f) !== e)) continue;
        if (!rowMatch(e, f, exact)) continue;
        // Reserve rows already reconciled on an earlier poll, so the same
        // transcript "yes" cannot deliver another queued "yes" next time.
        if (!exact && e.hist && e.ts !== f.ts) continue;
        if (!exact && f.ts && e.ts && f.ts < e.ts - SAME_TURN_SECS) continue;
        used.add(i);
        if (e.hist && (!exact || e.id === f.id)) return;
        if (e.receiptOnly) recovered.push(e);
        adopt(e, f, exact);
        n++;
        return;
      }
    });
    // History may already contain the proven row when a reload receipt gets
    // its first landed ID. Attach the receipt there, preserving its position.
    recovered.forEach(e => {
      const row = conv.find(f => f !== e && f.hist && !f.sendId && f.id === e.id);
      if (row) {
        Object.assign(row, e);
        conv.splice(conv.indexOf(e), 1);
      }
    });
    return n;
  }

  function sendStatusLabel(e) {
    // A reply/slash-result clears `queued`: stale in-flight statuses go quiet.
    if (IN_FLIGHT[e.status] && !e.queued) return '';
    switch (e.status) {
      case 'queued': return e.position ? 'queued (' + e.position + ')' : 'queued';
      case 'delivering': return 'delivering…';
      case 'delivered': return e.origin === 'phone' ? 'you (phone) · landed' : 'landed';
      case 'lost':
      case 'blocked_unknown': return 'may have landed; not re-sent · check again';
      case 'unsupported': return 'unverifiable';
      case 'seen': return 'seen (unverified)';
      case 'pending': return 'in progress';
      case 'unconfirmed': return 'unconfirmed — check the terminal before resending';
      case 'failed': return 'failed' + (e.error ? ': ' + e.error : '');
      case 'refused': return 're-delivery unavailable';
      case 'sent': return e.handover && !e.sendId ? 'handing over…' : 'sent';
      default: return e.queued ? 'sent' : '';
    }
  }

  // Accepted by the server, or sent without an answer, and nothing heard since: ask by request id.
  function awaitsOutcome(e) {
    return e.role === 'me' && !!e.requestId && !e.sendId && !e.sending && (!!e.handover || !!e.unanswered);
  }

  // This action checks/releases the ORIGINAL durable ID, never copies the
  // text into /ask. agent-deck reconciles uncertain and already-landed sends.
  function canRetry(e) {
    return !!e.sendId && !!e.requestId && !e.redelivering &&
      ['queued', 'delivering', 'sent', 'failed', 'lost', 'unconfirmed', 'blocked_unknown', 'unsupported', 'pending', 'seen', 'refused'].includes(e.status);
  }

  // Only receipt IDs are persisted, never message text. An unfinished operation
  // survives a reload; completing it removes the key so the next tap is new.
  const REDELIVERY_PREFIX = 'deck.redelivery.';
  function operationSlot(profile, sessionId, sendId) {
    return REDELIVERY_PREFIX + JSON.stringify([profile, sessionId, sendId]);
  }
  function readRedelivery(storage, slot) {
    const raw = storage.getItem(slot); // storage access errors must still block sending
    let op;
    try { op = JSON.parse(raw); } catch (_) { return null; }
    if (!op || typeof op.profile !== 'string' || typeof op.sessionId !== 'string' || !op.sessionId ||
        typeof op.sendId !== 'string' || !op.sendId || typeof op.requestId !== 'string' || !op.requestId ||
        typeof op.operationId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(op.operationId) ||
        (op.ts !== undefined && (typeof op.ts !== 'number' || !Number.isFinite(op.ts))) ||
        operationSlot(op.profile, op.sessionId, op.sendId) !== slot) return null;
    return op;
  }
  function beginRedelivery(storage, profile, sessionId, entry, uuid, newCheck = false) {
    const slot = operationSlot(profile, sessionId, entry.sendId);
    const old = readRedelivery(storage, slot);
    if (!newCheck && old && old.requestId === entry.requestId) return old.operationId;
    const op = { profile, sessionId, sendId: entry.sendId, requestId: entry.requestId, operationId: uuid(), ts: entry.ts };
    storage.setItem(slot, JSON.stringify(op)); // failure must prevent the POST
    return op.operationId;
  }
  function finishRedelivery(storage, profile, sessionId, entry, operationId) {
    const slot = operationSlot(profile, sessionId, entry.sendId);
    const op = readRedelivery(storage, slot);
    if (op && op.operationId === operationId) storage.removeItem(slot);
  }
  function pendingRedeliveries(storage, profile, sessionId) {
    const pending = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key || !key.startsWith(REDELIVERY_PREFIX)) continue;
      const op = readRedelivery(storage, key);
      if (op && op.profile === profile && op.sessionId === sessionId) pending.push({
        role: 'me', receiptOnly: true,
        requestId: op.requestId, sendId: op.sendId, ts: op.ts, redeliveryOperationId: op.operationId,
        status: 'unconfirmed', reason: 'Previous check has no confirmed response; retry to recover it',
      });
    }
    return pending;
  }
  function retryLabel(e) {
    if (e.redeliveryOperationId) return 'Retry check';
    return ['lost', 'blocked_unknown', 'unsupported', 'seen', 'unconfirmed'].includes(e.status) ? 'Check again' : 'Re-deliver';
  }

  // Live fields the server drops from a session row when they are falsy
  // (`omitempty`): a session that stopped working is simply sent without
  // `working`. Merging a fresh row over the previous one must reset them first,
  // or last night's `working:true` / "Channelling…" / needsAttention survive
  // every refresh until the app is restarted.
  const LIVE_DEFAULTS = {
    working: false, stalled: false, needsAttention: false,
    attentionKind: '', attentionN: 0, attentionState: '', attentionObs: 0, promptId: '',
    activity: '', currentTool: '', state: '', degradedReason: '', ctx: null,
  };
  // lastReply / lastActivity are deliberately not reset: a transient snapshot
  // failure server-side omits them, and blanking would fold the group and drop
  // the preview for a blip.

  // The previous row only keeps what the server never sends (client-side
  // annotations); everything the server owns comes from the fresh row.
  function mergeSessionRow(prev, fresh) {
    return Object.assign({}, prev || {}, LIVE_DEFAULTS, fresh);
  }

  // The Deck row's badge for a session that needs the operator: what is waiting, not just "needs you".
  function attentionChipLabel(s) {
    if (!s || !s.needsAttention) return '';
    if (s.attentionKind === 'question') {
      const n = Number(s.attentionN) || 0;
      return n > 1 ? n + ' questions' : 'question';
    }
    if (s.attentionKind === 'approval') return 'approval';
    return 'needs you';
  }

  // One line for an answer walk's progress event ({step, n, total}); '' for an unknown step.
  function answerProgressLabel(ev) {
    if (!ev) return '';
    const of = ev.total > 1 ? ' ' + ev.n + '/' + ev.total : '';
    switch (ev.step) {
      case 'checking': return 'Checking the menu…';
      case 'answering': return 'Answering' + of + '…';
      case 'verifying': return 'Verifying the answers…';
      case 'submitting': return 'Submitting…';
      default: return '';
    }
  }

  // What the card says when an answer walk did not finish. The host reports how many answers are
  // already in the menu ({done,total}); a sending tap again finishes the rest. A request that got no
  // reply at all may still be landing on the host, so it is not called "Not sent".
  function answerFailureLabel(err) {
    const e = err || {};
    const d = e.data || {};
    // A review that disagrees with the phone's answers refuses the same way every time: say so
    // instead of inviting another tap.
    if (d.total > 0 && d.done > 0 && /review shows/.test(e.message || '')) {
      return d.done + ' of ' + d.total + ' answers are entered, but the terminal does not match your choices, so nothing was submitted. ' + e.message;
    }
    if (d.total > 0 && d.done > 0) {
      return d.done >= d.total
        ? 'All ' + d.total + ' answers are entered; submission is not confirmed. Check the current menu.'
        : d.done + ' of ' + d.total + ' answers entered. Check the current menu before continuing.';
    }
    if (!e.status && /did not respond/.test(e.message || '')) {
      return 'No reply from the host yet: your answers may still be going in. Re-checking the menu; review it before continuing.';
    }
    if (e.status === 409 && /already being sent/.test(e.message || '')) {
      return 'Still sending the earlier tap; the host is working through your answers.';
    }
    if (/key was sent/i.test(e.message || '')) return 'Menu closure not confirmed: ' + e.message;
    return 'Not sent: ' + (e.message || 'unknown error');
  }

  // Thread scroll policy. renderConvo() rebuilds the whole list, which resets scrollTop,
  // and used to snap to the bottom for every caller that did not pass keepScroll (SSE
  // ask-state/reply events, pending clears, redelivery checks, the "Loading older…" render)
  // so a reader scrolled back in time was thrown to the newest message (phone 2026-11-15).
  // Now the position is only released to the bottom when the reader was already there (or
  // the caller asked: their own send, opening the sheet).
  const NEAR_BOTTOM_PX = 80;
  function nearBottom(scrollHeight, scrollTop, clientHeight, threshold) {
    return (scrollHeight - scrollTop - clientHeight) < (threshold == null ? NEAR_BOTTOM_PX : threshold);
  }
  // Where scrollTop must be after a rebuild. `before` is measured BEFORE the DOM is cleared:
  // {top, wasNear}. Returns a number, or null when the caller restores it itself (keepScroll).
  function scrollAfterRender(before, opts, scrollHeight) {
    const o = opts || {};
    if (o.keepScroll) return null;
    if (o.stick || !before || before.wasNear) return scrollHeight; // browsers clamp to the max
    return Math.max(0, Math.min(before.top, scrollHeight));
  }

  const api = { nearBottom, scrollAfterRender, NEAR_BOTTOM_PX, beginRedelivery, finishRedelivery, pendingRedeliveries, retryLabel, attentionChipLabel, answerProgressLabel, answerFailureLabel, mergeSessionRow, firstLine, foldSummary, weave, missing, settle, lookMark, sinceLook, turnKey, photoCount, imagesLabel, bashBlockHTML, trimOverlap, applyAskState, promoteDelivered, sendStatusLabel, canRetry, awaitsOutcome };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckThread = api;
})(typeof window !== 'undefined' ? window : globalThis);
