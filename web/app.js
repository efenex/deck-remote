/* deck-remote — live PWA frontend
 *
 * Vanilla JS, no build step, no external deps. Drives the dark Tokyo Night UI
 * from the approved mockup against deck-remote's real APIs.
 *
 * Detail-first model: the deck leads with each session's real last reply.
 * agent-deck's `status` field is intentionally NOT rendered — it's unreliable
 * in this environment. Attention panels are gated on a live rollout/dialog
 * (GET /api/rc/attention), never on status.
 *
 * Contract (same-origin, bearer-token auth):
 *   GET  /api/rc/sessions    -> {sessions:[{id,title,path,group,tool,lastReply,working,activity,currentTool,ctx:{pct,tokens,window,model,asOf},...}],
 *                               quota:[{groups,fiveHour:{pct,resetsAt},sevenDay,asOf}]}
 *   GET  /api/rc/activity?id -> {working:bool, activity?:string, currentTool?:string, promptSuggestion?:string} (live probe)
 *   GET  /api/rc/reply?id    -> {claude_session_id,content,role,timestamp}
 *   GET  /api/rc/attention?id -> {pending,kind,id,text?,questions?,actions?}
 *   POST /api/rc/attention/respond {sessionId,attentionId,action,answers}
 *   POST /api/rc/tower/reply {ask,text[,choice_rev,assertion]} (choice_rev: a tap on one of the ask's choices, choices.js)
 *   POST /api/rc/ask         {sessionId,text,delivery} -> 202 {requestId,sessionId,status}
 *   POST /api/rc/slash       {sessionId,text} -> same
 *   POST /api/rc/interrupt   {sessionId} -> {sessionId,stopped,state}
 *   GET  /api/rc/events      (SSE) -> ask-state | reply | slash-result | attention (pending request appeared/changed/gone) | attention-progress (answer walk step) | attention-result
 *   GET  /api/rc/push/config    -> {enabled,publicKey?}
 *   POST /api/rc/push/subscribe   = PushSubscription JSON
 *   POST /api/rc/push/presence    {focused:bool}
 *   POST /api/rc/ws/ticket    {session} -> {ticket} (act cap + operator identity, header bearer only)
 *   /ws/session/<id>?ticket=   terminal WebSocket (consumed by /terminal.html, the embedded xterm.js page)
 *
 * EventSource cannot set headers, so the SSE token is appended as ?token=. The terminal WebSocket
 * never carries a bearer: terminal.html first fetches a 30 s single-use ticket with the header.
 */
(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Token + auth
  // ---------------------------------------------------------------------------
  const TOKEN_KEY = 'deck_remote_token';
  const PREFS_KEY = 'deck_remote_prefs';
  const COLLAPSE_KEY = 'deck_remote_group_collapse'; // {groupName: bool} manual overrides
  const PROFILE_KEY = 'deck_remote_profile'; // selected agent-deck profile (empty = daemon default)

  // Multi-profile state. The CLI-first /api/rc/* surface is per-call profile-
  // switchable; the proxied terminal + Web Push stay bound to PROXY_PROFILE
  // (one agent-deck web instance). See /api/rc/profiles + main.go.
  let CURRENT_PROFILE = localStorage.getItem(PROFILE_KEY) || '';
  let PROXY_PROFILE = '';
  let PROFILES = [];

  function readToken() {
    const url = new URL(location.href);
    const fromUrl = url.searchParams.get('token');
    if (fromUrl) {
      lsSet(TOKEN_KEY, fromUrl);
      // Strip the token from the address bar so it isn't left in history.
      url.searchParams.delete('token');
      history.replaceState(null, '', url.pathname + url.search + url.hash);
      return fromUrl;
    }
    return localStorage.getItem(TOKEN_KEY) || '';
  }

  let TOKEN = readToken();

  function authHeaders(extra) {
    return Object.assign({ Authorization: 'Bearer ' + TOKEN }, extra || {});
  }

  // tokenURL appends the bearer as a query param (for SSE / WS which can't set headers).
  function tokenURL(path) {
    const u = new URL(path, location.origin);
    u.searchParams.set('token', TOKEN);
    return u.toString();
  }

  // withProfileParam scopes a /api/rc/* GET path to the selected profile, except
  // for profile-independent endpoints (profiles list, push, events stream).
  function withProfileParam(path) {
    if (!CURRENT_PROFILE) return path;
    if (!path.startsWith('/api/rc/')) return path;
    if (path.startsWith('/api/rc/profiles') || path.startsWith('/api/rc/push') || path.startsWith('/api/rc/events')) return path;
    return path + (path.includes('?') ? '&' : '?') + 'profile=' + encodeURIComponent(CURRENT_PROFILE);
  }

  async function api(method, path, body, raw = false, timeoutMs, onResponse) {
    const opts = { method, headers: authHeaders() };
    if (method === 'GET' && /^\/api\/rc\/(sessions|version)(\?|$)/.test(path)) opts.cache = 'no-store';
    const multipart = typeof FormData !== 'undefined' && body instanceof FormData;
    if (multipart) opts.body = body;
    else if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    try {
      return await DeckNetwork.request(fetch, withProfileParam(path), opts, async (res) => {
        if (res.status < 500) heard(); else connection.proxyAt = Date.now(); // taken back below when it is the server's own error
        if (res.status === 401) {
          // A refresh is not a request to unpair. Keep the credential and drafts;
          // Settings still offers the explicit Forget token action for re-pairing.
          const error = new Error('Unauthorized — check pairing in Settings');
          error.status = 401;
          throw error;
        }
        let data = null;
        const text = await res.text();
        if (raw && res.ok) return text;
        if (text) { try { data = JSON.parse(text); } catch (_) { data = { raw: text }; } }
        if (res.status >= 500 && data && typeof data.error === 'string') { connection.proxyAt = 0; heard(); } // its own error, not that of a proxy in front of a dead server
        if (!res.ok) {
          const msg = (data && (data.error || data.raw)) || ('HTTP ' + res.status);
          const e = new Error(msg);
          e.status = res.status;
          e.data = data;
          throw e;
        }
        if (onResponse) onResponse(res);
        return data;
      }, timeoutMs || (multipart ? 60000 : 12000));
    } catch (e) {
      e.unsure = DeckNetwork.unsure(method, path, e.status, e.data);
      if (!e.status && e.message !== 'unauthorized') {
        // One slow answer says nothing about the connection. A request that could not be made does, and
        // so does an event stream that seems open while nothing has come for a while (iOS).
        const slow = /did not respond/.test(e.message || '');
        if (!slow) connection.offline = true;
        if (evRC && evRC.readyState === 1 && (!slow || Date.now() - connection.lastContact > 30000)) { connection.lost = true; startStreams(); }
        renderConnection();
      }
      throw e;
    }
  }

  // ---------------------------------------------------------------------------
  // Small DOM helpers
  // ---------------------------------------------------------------------------
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function fmtTime(ts) {
    let d;
    if (typeof ts === 'number') d = new Date(ts * 1000);
    else if (ts) d = new Date(ts);
    else d = new Date();
    if (isNaN(d.getTime())) d = new Date();
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  // ---------------------------------------------------------------------------
  // Preferences (notify toggles)
  // ---------------------------------------------------------------------------
  function loadPrefs() {
    let p = {};
    try { p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); } catch (_) {}
    // Default to "only notify when a session needs you": approve (waiting on a
    // permission prompt) + stall (a frozen/hung spinner) + error ON; finished
    // (every completed turn) and idle OFF — turn-completion pings are opt-in.
    // sortGroupsByActivity ON by default (most-recent/working groups float up).
    return Object.assign({ approve: true, finished: false, stall: true, files: true, error: true, idle: false, quietOn: false, quietStart: '22:00', quietEnd: '07:00', sortGroupsByActivity: true }, p);
  }
  // The app's own storage writes (token, prefs): a sent file's stores share the
  // origin quota, so a full quota drops those first (sentfile.js safeSet).
  function lsSet(k, v) {
    if (window.DeckSentFile && DeckSentFile.safeSet(localStorage, k, v)) return;
    localStorage.setItem(k, v); // no sent-file data to drop: fail as before
  }
  function savePrefs(p) { lsSet(PREFS_KEY, JSON.stringify(p)); }
  let prefs = loadPrefs();

  // Per-group manual collapse overrides. A value here OVERRIDES the stale default
  // (true=collapsed, false=expanded). Absent => follow the stale default.
  function loadCollapse() {
    let m = {};
    try { m = JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '{}'); } catch (_) {}
    return (m && typeof m === 'object') ? m : {};
  }
  function saveCollapse(m) { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(m)); }
  let collapseOverrides = loadCollapse();

  // ---------------------------------------------------------------------------
  // App state
  // ---------------------------------------------------------------------------
  const state = {
    sessions: new Map(),      // id -> session object
    quota: [],                // per-account 5h/7d usage from the server (pulse.js)
    convos: new Map(),        // id -> array of turn entries {role, content, ts, requestId, kind}
    pending: new Map(),       // id -> {requestId, ctx} active turn
    history: new Map(),       // id -> {loaded, hasMore, loading} scroll-back paging state
    pushConfig: null,         // {enabled, publicKey}
    openSheetId: null,        // session id whose sheet is open
    get wide() { return !!(wideQuery && wideQuery.matches); }, // panes side by side (wide.js)
    look: null,               // what he had seen of it when he came (startLook)
    view: {},                 // {label, hidden}: agent-deck TUI filter applied server-side
    allSessions: new Map(),   // unfiltered list, kept only while a synced view filter hides rows (inbox/toast/sheet lookups)
    showAll: false,           // bypass that filter for this visit (?all=1)
    activityTimer: null,      // interval id for the open sheet's live-activity poll
    convoScrollHandler: null, // scroll listener attached to the open sheet's #convo
    swipeTeardown: null,      // removes the open sheet's swipe-dismiss listeners (gestures.js)
    lastWorking: new Map(),   // id -> last-seen working flag from the activity poll
    reconciling: new Set(),   // ids with an in-flight transcript-tail reconcile
  };

  // How often the open detail sheet probes /api/rc/activity for live state.
  const ACTIVITY_MS = 3000;
  // How many transcript-tail messages to fetch when reconciling a finished turn
  // into the open thread (catches replies driven from the agent-deck TUI, not
  // just PWA-originated /api/rc/ask turns).
  const RECONCILE_TAIL = 12;
  // How many history messages to load per page (open-load and each scroll-up).
  const HISTORY_PAGE = 30;
  // Pixels from the top of the convo that trigger an older-window fetch.
  const SCROLL_TOP_THRESHOLD = 80;

  // ---------------------------------------------------------------------------
  // Token screen
  // ---------------------------------------------------------------------------
  const tokenScreen = $('#tokenScreen');
  const appEl = $('#app');

  function showTokenScreen(errMsg) {
    tokenScreen.hidden = false;
    appEl.hidden = true;
    $('#tokenErr').textContent = errMsg || '';
    $('#tokenInput').value = '';
  }
  function forgetToken(msg) {
    localStorage.removeItem(TOKEN_KEY);
    TOKEN = '';
    teardownStreams();
    showTokenScreen(msg);
  }
  $('#tokenSave').addEventListener('click', () => {
    const v = $('#tokenInput').value.trim();
    if (!v) { $('#tokenErr').textContent = 'Enter a token.'; return; }
    lsSet(TOKEN_KEY, v);
    TOKEN = v;
    tokenScreen.hidden = true;
    appEl.hidden = false;
    boot();
  });
  $('#tokenInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#tokenSave').click();
  });

  // Pairing by QR (pair.go, pair.js). The laptop's QR holds a single-use code, not a token; the
  // redeem mints this phone's device token and, for an act token, allows one passkey enrol without
  // the 6-digit code.
  let pairScanner = null;
  function enterApp(tok) {
    lsSet(TOKEN_KEY, tok);
    TOKEN = tok;
    tokenScreen.hidden = true;
    appEl.hidden = false;
    boot();
  }
  function pairUI(state, msg) {
    $('#pairBox').hidden = state !== 'scan';
    $('#pairDone').hidden = state !== 'done';
    $('#pairScan').hidden = state === 'scan' || state === 'done';
    $('#tokenInput').hidden = $('#tokenSave').hidden = state === 'done';
    $('#tokenErr').textContent = state === 'error' ? msg : '';
    if (state === 'done') $('#pairMsg').textContent = msg;
  }
  async function redeemPair(code) {
    pairUI('busy');
    $('#tokenErr').textContent = 'Pairing…';
    let data = {};
    try {
      const res = await fetch('/api/rc/devices/pair/redeem', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
      });
      data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    } catch (e) {
      pairUI('error', 'Not paired: ' + (e.message || e));
      return;
    }
    lsSet(TOKEN_KEY, data.token);
    TOKEN = data.token;
    const canPasskey = data.passkeyGrant > 0 && window.PublicKeyCredential && navigator.credentials;
    if (!canPasskey) { enterApp(data.token); return; }
    $('#pairFaceID').hidden = false;
    pairUI('done', '✓ Paired as ' + data.name + '. Set up Face ID now (within ' + Math.round(data.passkeyGrant / 60) + ' min) to run mutating lines; no code needed.');
  }
  $('#pairScan').addEventListener('click', async () => {
    pairUI('scan');
    pairScanner = DeckPair.scan($('#pairVideo'));
    let text;
    try { text = await pairScanner.result; } catch (e) {
      pairUI(e.message === 'cancelled' ? 'idle' : 'error', 'Scan failed: ' + (e.message || e));
      return;
    } finally { pairScanner = null; }
    const p = DeckPair.parse(text, location.origin);
    if (p.error) { pairUI('error', p.error); return; }
    if (p.token) { pairUI('idle'); enterApp(p.token); return; }
    redeemPair(p.code);
  });
  $('#pairCancel').addEventListener('click', () => { if (pairScanner) pairScanner.stop(); });
  $('#pairContinue').addEventListener('click', () => enterApp(TOKEN));
  $('#pairFaceID').addEventListener('click', async () => {
    const btn = $('#pairFaceID'), label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Waiting for Face ID…';
    try {
      const opts = await api('POST', '/api/rc/passkey/register/begin', { code: '' });
      const cred = await navigator.credentials.create({ publicKey: DeckRunBang.creationOptions(opts) });
      if (!cred) throw new Error('cancelled');
      const done = await api('POST', '/api/rc/passkey/register/finish', { code: '', credential: DeckRunBang.credentialJSON(cred) });
      $('#pairMsg').textContent = '✓ Passkey ' + done.cred + ' enrolled.';
      btn.hidden = true;
      $('#pairContinue').textContent = 'Open deck-remote';
    } catch (e) {
      $('#pairMsg').textContent = 'Face ID not set up: ' + (e.message || e) + '. Continue, and enrol later in Settings with a code.';
    } finally { btn.disabled = false; btn.textContent = label; }
  });

  // ---------------------------------------------------------------------------
  // Tab navigation
  // ---------------------------------------------------------------------------
  // A tablet on its side (wide.js, and the last block of the style sheet): the sessions stay beside what
  // is open. Everything here does nothing on a smaller screen.
  const wideQuery = window.DeckWide && window.matchMedia ? window.matchMedia(window.DeckWide.MEDIA) : null;
  const keys = { list: 'deck', at: '' };  // the marker of the arrow keys: in which list, on which row
  const unsent = new Map();               // session id -> the text in its field when another one was opened
  // A session lies over the whole app on a phone, and over the page beside the sessions on a tablet.
  function layers() {
    const open = !!$('#sheet'), w = state.wide;
    $('#app').inert = open && !w;
    ['#screenInbox', '#screenSettings', '#screenTower'].forEach((s) => { $(s).inert = open && w; });
    if (w) paintMarks();
  }
  // Chosen photos exist only in the open session: they are not dropped by a tap beside it.
  function mayLeave() {
    if (!$('#sheet .photo-preview')) return true;
    toast('Photos are not sent yet', 'Send or remove them first.');
    return false;
  }
  function closeViewers() {
    if (!$('#sfView').hidden) closeSentFile();
    if (!$('#docView').hidden) { docv.stack.length = 0; docBack(); }
  }
  function pickSession(id) {
    if (!state.wide) { openSheet(id); return; }
    const same = state.openSheetId === id && $('#sheet');
    if (!same && !mayLeave()) return;
    closeViewers();
    keys.list = 'deck'; keys.at = ''; // the arrows go on from what is open
    if (!same) openSheet(id); else paintMarks();
  }
  function pickTab(tab) {
    if (state.wide) {
      if (tab !== 'deck' && $('#sheet')) { if (!mayLeave()) return; closeSheet(); }
      closeViewers();
      keys.list = tab === 'tower' ? 'wait' : tab === 'inbox' ? 'inbox' : 'deck'; keys.at = '';
    }
    showTab(tab);
    if (state.wide) paintMarks();
  }
  function pickAsk(id) {
    keys.list = 'wait'; keys.at = '';
    if (!thumb.show(id)) paintMarks();
  }

  const LISTS = { deck: '#deck .card,#deck .group-head', wait: '#towerWait .wait-row', inbox: '#inboxList .notif' };
  const rowId = (n) => n.dataset.ask || n.dataset.id || 'group:' + $('.tree', n).textContent;
  function paintMarks() {
    for (const [list, sel] of Object.entries(LISTS)) $$(sel).forEach((n) => {
      const id = rowId(n);
      n.classList.toggle('key-at', list === keys.list && id === keys.at);
      if (list !== 'inbox') n.classList.toggle('is-open', id === (list === 'deck' ? state.openSheetId : thumb && thumb.current()));
    });
  }
  // The list beside the sessions that the arrows can go to, if it is in sight.
  const mainList = () => ($('#sheet') ? '' : !$('#screenInbox').hidden ? 'inbox' : !$('#screenTower').hidden && !$('#towerWait').hidden ? 'wait' : '');
  const FIELD = 'input,textarea,select,[contenteditable]', CONTROL = 'button,a[href],summary,[tabindex]';
  function onKey(e) {
    if (!state.wide || $('#app').hidden) return;
    const on = document.activeElement, has = (sel) => !!(on && on.matches && on.matches(sel));
    const does = DeckWide.action(e, { typing: has(FIELD), onControl: has(CONTROL), busy: !!$('.rbback') || !$('#docView').hidden || !$('#sfView').hidden });
    if (!does) return;
    if (keys.list !== 'deck' && keys.list !== mainList()) { keys.list = 'deck'; keys.at = ''; } // it is not in sight any more
    const rows = () => $$(LISTS[keys.list]), marked = () => rows().find((n) => rowId(n) === keys.at);
    if (does === 'open' && !marked()) return;
    e.preventDefault();
    if (does === 'blur') { on.blur(); return; }
    if (does === 'close') { if ($('#sheet')) { if (mayLeave()) closeSheet(); } else { keys.at = ''; paintMarks(); } return; }
    if (does === 'write') { toField(); return; }
    if (does === 'open') { if (keys.list === 'wait') pickAsk(keys.at); else marked().click(); return; }
    if (has(CONTROL)) on.blur(); // or Enter would press what was tapped last, not open what is marked
    if (does === 'left' || does === 'right') {
      const to = does === 'left' ? 'deck' : mainList();
      if (!to || to === keys.list) return;
      keys.list = to; keys.at = '';
    }
    const ids = rows().map(rowId);
    const from = keys.at || (keys.list === 'deck' ? state.openSheetId : keys.list === 'wait' && thumb.current()) || '';
    keys.at = does === 'up' || does === 'down' ? DeckWide.step(ids, from, does === 'up' ? -1 : 1) : ids.includes(from) ? from : ids[0] || '';
    paintMarks();
    if (marked()) marked().scrollIntoView({ block: 'nearest' });
  }
  // To the text field of what is open. An ask has its field in the list view.
  function toField() {
    if ($('#sheet')) { $('#composerInput').focus(); return; }
    if ($('#screenTower').hidden) return;
    const id = !$('#towerThumb').hidden && thumb.current();
    if (id) askInList(id);
    const box = $$('#towerList textarea[data-ask]').find((b) => !id || b.dataset.ask === id);
    if (box) box.focus();
  }
  if (wideQuery) {
    document.addEventListener('keydown', onKey, true); // before the viewers' own Escape, which then closes only them
    wideQuery.addEventListener('change', () => { layers(); applyViewport(); if (tower.loaded) paintTowerView(); });
  }

  function showTab(tab) {
    // Leaving the inbox marks what was shown as read (dots stay during the visit).
    if (tab !== 'inbox' && !$('#screenInbox').hidden && inbox.loaded) markInboxSeen();
    $('#screenDeck').hidden = tab !== 'deck';
    $('#screenInbox').hidden = tab !== 'inbox';
    $('#screenSettings').hidden = tab !== 'settings';
    $('#screenTower').hidden = tab !== 'tower';
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    if (tab === 'settings') { refreshPushUI(); refreshDevicesUI(); }
    if (tab === 'inbox') { renderInbox(); loadInbox(); refreshTowerData(); }
    if (tab === 'tower') { tower.unseen = false; renderTowerBadge(); loadTower(); }
  }

  // ---------------------------------------------------------------------------
  // Document viewer. Any `a.doclink` (rendered by markdown.js, or built by
  // linkifyDocs for plain-text rows) opens a full-screen overlay that GETs
  // /api/rc/doc. There is no up-front existence check: the server decides on
  // tap and a refusal shows a "Not readable" toast. Links inside a document
  // resolve relative to that document; elsewhere, relative paths resolve against
  // the project directory of the session in play (the open sheet, or the inbox
  // entry's session), or tower's checkout (Tower tab / no session).
  // ---------------------------------------------------------------------------
  const docv = { stack: [], seq: 0, given: new Map() }; // given: pages of an ask that came by openShare, for Back

  // Plain text -> parent, with document references as .doclink anchors.
  function linkifyDocs(parent, text) {
    text = String(text == null ? '' : text);
    const re = new RegExp(DeckMarkdown.DOC_PATH.source, 'gi');
    let pos = 0;
    let m;
    while ((m = re.exec(text))) {
      if (!DeckMarkdown.docOK(m[2])) continue;
      const start = m.index + m[1].length;
      if (start > pos) parent.append(document.createTextNode(text.slice(pos, start)));
      const a = el('a', 'doclink', m[2] + (m[3] ? ':' + m[3] : ''));
      a.href = '#';
      a.dataset.path = m[2];
      if (m[3]) a.dataset.line = m[3];
      parent.append(a);
      pos = m.index + m[0].length;
    }
    if (pos < text.length) parent.append(document.createTextNode(text.slice(pos)));
    return parent;
  }

  function docDir(p) { const i = p.lastIndexOf('/'); return i > 0 ? p.slice(0, i) : '/'; }
  function docJoin(dir, rel) {
    const out = [];
    (dir + '/' + rel).split('/').forEach((seg) => {
      if (!seg || seg === '.') return;
      if (seg === '..') out.pop(); else out.push(seg);
    });
    return '/' + out.join('/');
  }

  function showDoc(d, line) {
    const view = $('#docView');
    $('#docTitle').textContent = d.path.split('/').pop();
    $('#docSub').textContent = d.path + ' · ' + (d.size < 1024 ? d.size + ' B' : Math.round(d.size / 1024) + ' KB');
    const body = $('#docBody');
    body.innerHTML = '';
    if (/\.(?:md|markdown)$/i.test(d.path)) {
      body.innerHTML = DeckMarkdown.render(d.content, { levels: true });
    } else {
      const pre = el('pre', 'doc-pre');
      d.content.split('\n').forEach((t, i) => {
        const row = el('span', 'dl', t + '\n');
        row.id = 'dl-' + (i + 1);
        pre.append(row);
      });
      body.append(pre);
    }
    view.hidden = false;
    const sc = $('#docScroll');
    sc.scrollTop = 0;
    // Line targets work for .txt/.log (one span per source line); rendered
    // markdown has no source mapping, so it opens at the top.
    const hit = line && $('#dl-' + line, body);
    if (hit) { hit.classList.add('hit'); hit.scrollIntoView({ block: 'center' }); }
  }

  // want: the checksum of the page a card was drawn with; another text is not shown for it.
  async function openDoc(path, line, session, want, from) {
    const seq = ++docv.seq;
    let q = '/api/rc/doc?path=' + encodeURIComponent(path);
    if (session) q += '&session=' + encodeURIComponent(session);
    let d;
    try { d = await during(from, () => api('GET', q)); } catch (e) {
      if (seq === docv.seq) toast('Not readable', path.split('/').pop() + ': ' + (e.message || String(e)));
      return;
    }
    if (seq !== docv.seq) return; // a newer tap won
    if (want && d.sha256 !== want) { toast('This page changed', 'The card is drawn again.'); if (thumb) thumb.reload(); return; }
    if (!$('#docView').hidden) docv.stack.push($('#docBody').dataset.doc);
    $('#docBody').dataset.doc = d.path;
    showDoc(d, line);
  }

  async function docBack() {
    const prev = docv.stack.pop(), seq = ++docv.seq, back = $('#docBack');
    if (docv.given.has(prev)) { $('#docBody').dataset.doc = prev; showDoc(docv.given.get(prev)); return; }
    if (!prev) { docv.given.clear(); $('#docView').hidden = true; $('#docBody').innerHTML = ''; delete $('#docBody').dataset.doc; return; }
    const get = () => api('GET', '/api/rc/doc?path=' + encodeURIComponent(prev));
    try {
      const d = await (DeckTaps.underWay(back) ? get() : during(back, get, { after: $('#docSub') })); // twice Back is two pages back
      if (seq !== docv.seq) return;
      $('#docBody').dataset.doc = d.path;
      showDoc(d);
    } catch (e) { if (seq === docv.seq) toast('Not readable', e.message || String(e)); }
  }

  $('#docBack').addEventListener('click', docBack);

  // ---- Sent-file viewer (SendUserFile cards, sentfile.go/sentfile.js) ----
  // The server finds the path from the session's own transcript; we only send
  // ids. The returned URL carries a 2-minute ticket for that one file. HTML runs
  // in a sandboxed frame without allow-same-origin (the response CSP enforces the
  // same even top-level): it cannot reach this page, its storage or the API.
  const sfv = { frame: null, path: '', seq: 0, dl: null, abort: null, again: null };
  const NO_WAY_ON = 'This iPhone cannot pass a file on from here. Open deck-remote in Safari for that.';
  const homeApp = () => navigator.standalone === true; // the iPhone home-screen app: one window and no Back of its own
  function sfCard(sessionId, cardId) {
    const conv = state.convos && state.convos.get ? state.convos.get(sessionId) : null;
    const hit = conv && conv.find((t) => t.role === 'file' && t.file && t.file.id === cardId);
    if (hit) return hit.file;
    const n = inbox.items.find((x) => x.file && x.file.id === cardId);
    return n ? n.file : null;
  }
  async function openSentFile(sessionId, cardId, index, from) {
    const seq = ++sfv.seq;
    const card = sfCard(sessionId, cardId) || { files: [] };
    const f = card.files[index] || { name: 'file', path: '' };
    let r;
    try { r = await during(from, () => api('POST', '/api/rc/sentfile/open', { session: sessionId, card: cardId, index }), { say: 'Opening…' }); } catch (e) {
      if (seq === sfv.seq) toast('Cannot open ' + (f.name || 'file'), (f.path ? DeckSentFile.where(card, f) + ' — ' : '') + (e.message || String(e)));
      const box = from && from.closest('.sentfile');
      if (box && DeckSentFile.refused(card, index, e)) box.replaceWith(DeckSentFile.cardEl(document, card, sessionId, $('.sf-time', box) ? fmtTime : null));
      return;
    }
    if (seq !== sfv.seq) return;
    showSentFile(r, seq, { name: f.name, path: f.path, where: DeckSentFile.where(card, f),
      link: () => api('POST', '/api/rc/sentfile/open', { session: sessionId, card: cardId, index }), again: (b) => openSentFile(sessionId, cardId, index, b) });
  }
  // f: {name, path, where, link() -> a new link to it, again(tapped) opens it once more}
  function showSentFile(r, seq, f) {
    const name = r.name || f.name || 'download';
    const how = DeckSentFile.plan(r.kind, homeApp(), DeckSentFile.canShare(navigator, name, r.type || 'application/octet-stream'));
    if (how.link) {
      const a = document.createElement('a');
      a.href = r.url; a.download = name; a.rel = 'noopener';
      document.body.appendChild(a); a.click(); a.remove();
      return;
    }
    dropSentFile();
    const body = $('#sfBody');
    $('#sfTitle').textContent = r.name || f.name || 'File';
    $('#sfSub').textContent = f.where + (r.size ? ' · ' + DeckSentFile.humanSize(r.size) : '');
    // "Open in tab" only for passive types: a top-level HTML page could navigate
    // anywhere carrying its own content (the frame keeps it inside the viewer).
    const tab = $('#sfTab');
    tab.href = r.url;
    tab.hidden = !how.tab;
    sfv.path = f.path || '';
    if (r.kind === 'video' || r.kind === 'audio') {
      body.appendChild(sentPlayer(r, seq, f.link, f.again));
    } else if (r.kind === 'download') {
      body.appendChild(el('div', 'sf-plain', name + (r.size ? '\n' + DeckSentFile.humanSize(r.size) : '')));
    } else if (r.kind === 'image') {
      const img = el('img', 'sf-img');
      img.alt = r.name || '';
      img.src = r.url;
      body.appendChild(img);
    } else {
      const fr = document.createElement('iframe');
      fr.className = 'sf-frame';
      fr.title = r.name || 'file';
      fr.referrerPolicy = 'no-referrer';
      if (r.kind === 'html') {
        fr.setAttribute('sandbox', 'allow-scripts allow-downloads');
        fr.name = DeckSentFile.seedName(DeckSentFile.loadStore(localStorage, sfv.path));
      } else if (r.kind !== 'pdf') {
        fr.setAttribute('sandbox', ''); // text: no script at all
      }
      fr.src = r.url;
      body.appendChild(fr);
      sfv.frame = fr;
    }
    $('#sfView').hidden = false;
    if (how.get) {
      sfv.again = () => f.again($('#sfShare'));
      fetchSentFile(r, name, how, seq);
    }
  }
  // ---- Files and texts of an ask (askshare.js, tower_share.go) ----
  const shareLink = (ask, index, sha256) => api('POST', '/api/rc/tower/share/open', { ask, index, sha256 });
  async function shareBytes(r) {
    const res = await fetch(r.url, { cache: 'no-store' });
    if (!res.ok) throw new Error(((await res.json().catch(() => null)) || {}).error || 'HTTP ' + res.status);
    return res.blob();
  }
  async function openShare(ask, index, f, from) {
    const seq = ++sfv.seq, page = ++docv.seq;
    const view = async () => {
      const r = await shareLink(ask, index, f.sha256);
      r.url += '?view=1';
      return r;
    };
    try {
      const r = await during(from, view, { say: 'Opening…' });
      if (seq !== sfv.seq) return;
      if (/\.(?:md|markdown|txt)$/i.test(f.path) && r.kind === 'text') { // a page: shown as one
        const content = await during(from, async () => (await shareBytes(r)).text(), { say: 'Opening…' });
        if (page !== docv.seq) return;
        const d = { path: f.path, size: r.size, content };
        if (!$('#docView').hidden) docv.stack.push($('#docBody').dataset.doc);
        docv.given.set(d.path, d);
        $('#docBody').dataset.doc = d.path;
        showDoc(d);
        return;
      }
      showSentFile(r, seq, { name: f.name, path: f.path, where: 'on ' + (tower.host || 'the server') + ': ' + f.path, link: view, again: (b) => openShare(ask, index, f, b) });
    } catch (e) { if (seq === sfv.seq) toast('Cannot open ' + (f.name || 'file'), e.message || String(e)); }
  }
  const shareKept = new Map(); // what was unfolded in the list
  const shareBox = (live) => ({
    live, host: tower.host, size: DeckSentFile.humanSize, open: openShare,
    can: { share: (name) => DeckSentFile.canShare(navigator, name, 'application/octet-stream'), words: !!navigator.share, home: homeApp() },
    list: async (ask) => (await api('GET', '/api/rc/tower/card?ask=' + encodeURIComponent(ask))).share || [],
    get: async (ask, index, sha) => { const r = await shareLink(ask, index, sha); return { name: r.name, type: r.type, blob: await shareBytes(r) }; },
    write: (text) => navigator.clipboard.writeText(text),
    share: (d) => navigator.share(d.file ? { files: [new File([d.file.blob], d.file.name, { type: d.file.type.split(';')[0] })] } : { text: d.text }),
    save: saveBlob,
  });
  function askShare(ask) { // in the list: from tower's overview
    const o = tower.data || {}, w = (o.waiting || []).concat(o.waiting_folded || []).find((x) => x.id === ask);
    return window.DeckShare && w ? DeckShare.lazy(document, ask, w.share, shareBox(), shareKept) : null;
  }
  function givenPage(path) { // a page that an ask names and lists: the document viewer may not have the right to it
    const o = tower.data || {};
    for (const w of (o.waiting || []).concat(o.waiting_folded || [])) {
      const index = (Array.isArray(w.share) ? w.share : []).findIndex((e) => e && e.file === path);
      if (index >= 0) return { ask: w.id, index, f: { name: path.split('/').pop(), path, sha256: w.share[index].sha256 } };
    }
    return null;
  }
  // The server streams a video or a sound to the page's own player. The link lives 2 minutes, a pause can
  // be longer: then a new one is asked for, and it goes on where it was.
  function sentPlayer(r, seq, reopen, retry) {
    const p = document.createElement(r.kind);
    p.className = 'sf-media';
    p.controls = true; p.playsInline = true; p.preload = 'metadata';
    p.src = r.url;
    let at = Date.now();
    p.addEventListener('error', async () => {
      if (seq !== sfv.seq || !p.isConnected) return;
      const cannot = (why, again) => {
        if (seq !== sfv.seq || !p.isConnected) return;
        const box = el('div', 'sf-plain', why);
        if (again) { const b = el('button', 'sf-open', 'Try again'); b.type = 'button'; b.addEventListener('click', () => again(b)); box.append(b); }
        p.replaceWith(box);
      };
      if (Date.now() - at < 100e3) {
        // A film that does not come and one of a wrong kind end in the same error. One byte tells them apart.
        try {
          await DeckNetwork.request(fetch, p.src, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' }, (res) => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.arrayBuffer(); }, 8000);
        } catch (e) { cannot('The file did not come: ' + (e.name === 'TypeError' ? 'no connection' : e.message || e) + '.', retry); return; }
        cannot('This browser cannot play it.');
        return;
      }
      const time = p.currentTime, paused = p.paused;
      at = Date.now();
      try {
        const next = await reopen();
        if (seq !== sfv.seq) return;
        p.src = next.url;
        p.addEventListener('loadedmetadata', () => { p.currentTime = time; if (!paused) p.play().catch(() => {}); }, { once: true });
      } catch (e) { cannot(e.message || String(e), retry); }
    });
    return p;
  }
  // iOS opens its share sheet only on a tap that did not have to wait. So the file comes first, into
  // memory, and then the button.
  async function fetchSentFile(r, name, how, seq) {
    const share = $('#sfShare'), save = $('#sfSave');
    const bar = (text, face) => {
      $('#sfDlName').textContent = text;
      save.hidden = !(sfv.dl && how.save);
      share.hidden = !face; share.disabled = face === 'Fetching…'; share.textContent = face || 'Share';
      $('#sfBar').hidden = false;
    };
    const label = name + (r.size ? ' (' + DeckSentFile.humanSize(r.size) + ')' : '');
    if (!how.save && !how.share) { bar(NO_WAY_ON, ''); return; }
    if (r.size > DeckSentFile.FETCH_MAX) { bar(label + ' is too large to pass on from here', ''); return; }
    bar(label, 'Fetching…');
    const ctl = sfv.abort = new AbortController();
    try {
      const res = await fetch(r.url, { signal: ctl.signal, cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      if (seq !== sfv.seq) return;
      sfv.dl = { name, blob };
      bar(label, how.share ? 'Share' : '');
    } catch (_) {
      if (seq === sfv.seq) bar(label + ': not fetched', 'Try again');
    }
  }
  // Nothing of the file stays: not the fetch, not the player's stream, not the copy in memory.
  function dropSentFile() {
    if (sfv.abort) sfv.abort.abort();
    const p = $('#sfBody .sf-media');
    if (p) { p.pause(); p.removeAttribute('src'); p.load(); }
    $('#sfBody').innerHTML = '';
    $('#sfBar').hidden = true;
    $$('#sfBar .tap-note').forEach((n) => n.remove()); // why "Try again" failed for the file before this one
    sfv.frame = sfv.dl = sfv.abort = sfv.again = null;
  }
  function closeSentFile() {
    $('#sfView').hidden = true;
    sfv.seq++;
    dropSentFile();
  }
  $('#sfBack').addEventListener('click', closeSentFile);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#sfView').hidden) closeSentFile(); });
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[data-sf-card]');
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    openSentFile(b.dataset.sfSession, b.dataset.sfCard, Number(b.dataset.sfIndex) || 0, b);
  });
  window.addEventListener('message', (ev) => {
    const m = DeckSentFile.checkMessage(ev, sfv.frame && sfv.frame.contentWindow);
    if (!m) return;
    if (m.drSentfile === 'store') {
      const next = DeckSentFile.applyStore(DeckSentFile.loadStore(localStorage, sfv.path), m.key, m.value);
      if (next) DeckSentFile.saveStore(localStorage, sfv.path, next);
      return;
    }
    // A download from inside the file (e.g. its Export JSON): offer it here,
    // on a tap of our own, where Save and the share sheet work.
    sfv.dl = m;
    const share = $('#sfShare');
    share.hidden = !DeckSentFile.canShare(navigator, m.name, m.blob.type || 'application/octet-stream');
    share.disabled = false; share.textContent = 'Share';
    $('#sfSave').hidden = homeApp(); // there it opens a page without a way back
    $('#sfDlName').textContent = homeApp() && share.hidden ? NO_WAY_ON : m.name + ' (' + DeckSentFile.humanSize(m.blob.size) + ')';
    $('#sfBar').hidden = false;
  });
  function saveBlob(blob, name) {
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = u; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 60000);
  }
  $('#sfSave').addEventListener('click', () => { if (sfv.dl) saveBlob(sfv.dl.blob, sfv.dl.name); });
  $('#sfShare').addEventListener('click', async () => {
    if (!sfv.dl) { if (sfv.again) sfv.again(); return; }
    const file = new File([sfv.dl.blob], sfv.dl.name, { type: sfv.dl.blob.type || 'application/octet-stream' });
    try { await navigator.share({ files: [file] }); } catch (e) { if (e && e.name !== 'AbortError') toast('Share failed', e.message || String(e)); }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#docView').hidden) docBack(); });
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a.doclink');
    if (!a) return;
    e.preventDefault();
    let path = a.dataset.path;
    let session = '';
    const cur = $('#docBody').dataset.doc;
    if (a.closest('#docView') && cur && !path.startsWith('/') && !path.startsWith('~/')) path = docJoin(docDir(cur), path);
    else if (a.closest('.notif')) session = a.closest('.notif').dataset.session || ''; // inbox entry: the session that produced it
    else if (!a.closest('#docView') && !a.closest('#screenTower')) session = state.openSheetId || '';
    const given = a.closest('#screenTower') && givenPage(path);
    if (given) openShare(given.ask, given.index, given.f, a); else openDoc(path, a.dataset.line, session, '', a);
  });

  // ---------------------------------------------------------------------------
  // Tower tab (optional feature): the operator's "what's open" overview, served
  // by deck-remote from tower's overview.json (--tower-overview). Copy is free;
  // "Reply" answers an open ask and needs an act-capable device token plus the
  // Tailscale identity (the server refuses otherwise). Nothing is ever sent
  // automatically; "send to session" is deliberately not in this version.
  // ---------------------------------------------------------------------------
  // --- what a tap shows (taps.js) ---
  DeckTaps.wirePress(document);
  const hostName = () => (typeof tower !== 'undefined' && tower.host) || 'the server';
  const waitWord = (phase, again) => DeckTaps.word(phase, connection.offline, hostName(), again);
  // A button or link that starts a request: working at once, a word after 2 s, a failure under it.
  const during = (node, run, o) => (node && node.after ? DeckTaps.during(node, run, Object.assign({ doc: document, word: () => waitWord('send') }, o)) : run());
  const later = (fn) => setTimeout(fn, DeckTaps.SLOW_MS + 30);

  const tower = { enabled: false, host: localStorage.getItem('dr-host') || '', data: null, model: null, mtime: '', act: false, actReason: '', unseen: false, loaded: false, open: new Set(), localFold: new Map(), runRo: false, runMut: false, runProg: false, profPower: false, runLocal: new Map(),
    // BACKLOG section (backlog.js): collapsed by default; the row whose defer picker is open;
    // request ids posted from this tab (shown "queued with tower" until the overview has them).
    backlogOpen: false, backlogDefer: null, backlogQueued: new Set(),
    // GA TODO section (gatodo.js): collapsed by default; its filter text, the expanded row keys and
    // the exact keys started from this tab (shown queued until the overview's pending has them).
    gatodoOpen: false, gatodoFilter: '', gatodoExpanded: new Set(), gatodoQueued: new Map(), // key -> posted at (ms)
    // The date typed into the open defer picker (kept across renders), and the reply drafts (G15,
    // towerdraft.js): per ask id, persisted. renderPending: a refresh deferred while the operator
    // is typing / mid-tap / sending; replyInFlight: a reply is being confirmed or posted.
    backlogDeferDate: '', drafts: window.DeckDrafts.createStore((() => { try { return localStorage; } catch (_) { return null; } })()),
    sends: window.DeckDrafts.createSends((() => { try { return localStorage; } catch (_) { return null; } })()),
    renderPending: false, replyInFlight: false, ptrDown: false, ptrAt: 0,
    view: (() => { try { const v = localStorage.getItem('dr-tower-view'); return v === 'list' || v === 'one' ? v : ''; } catch (_) { return ''; } })(), // 'one' (one ask at a time) or 'list', as chosen in the title bar; '' = not chosen
    viewDefault: 'list' }; // then this one: the list, until an open ask has an answer that a card may send (thumbcard.js)

  tower.work = DeckTaps.createWork({ changed: () => paintTaps() });
  tower.folds = DeckTaps.createFolds({
    changed: (key, redraw) => {
      if (redraw) redrawFold(key); else paintTaps();
      const f = tower.folds.get(key);
      if (f && f.state === 'sent' && !f.want && lacksText(key)) loadText(key);
    },
    // folding twice is the same as once, so a lost request goes again by itself (choices.js persist)
    send: (key, folded, lost) => window.DeckChoices.persist((ms) => api('POST', '/api/rc/tower/act', { op: folded ? 'fold' : 'unfold', id: key.startsWith('section:') ? key : key.slice(key.indexOf(':') + 1) }, false, ms), { back: connectionBack, onLost: lost, onAgain: () => {} }),
  });

  // The parts of the list that fold: an ask, a request or a suggestion by its key, a section by section:<id>.
  function foldItem(key) {
    const secs = (tower.model && tower.model.sections) || [];
    return key.startsWith('section:') ? secs.find((x) => 'section:' + x.id === key) : secs.flatMap((x) => x.items || []).find((x) => x.key === key);
  }
  const fingerDown = () => tower.ptrDown && Date.now() - tower.ptrAt < 5000;
  // Tower trims what is folded when its list gets too long. The text is asked for when tower knows that
  // it is open; it comes, or it says that it did not, with one way to try again.
  const texts = new Map(); // key -> 'loading', or why it did not come
  function lacksText(key) {
    const x = foldItem(key);
    if (!x) return false;
    return key.startsWith('section:') ? parseInt(x.count, 10) > 0 && !(x.items || []).length : x.kind === 'ask' && !(x.blocks || []).length;
  }
  async function loadText(key) {
    if (texts.get(key) === 'loading') return;
    const again = texts.has(key);
    texts.set(key, 'loading');
    if (again) redrawFold(key); // else the card says so already
    let why = '';
    try { await reloadTower(true); } catch (e) { why = e.message || String(e); }
    if (lacksText(key)) texts.set(key, why || 'tower’s list has none'); else texts.delete(key);
    if (fingerDown()) tower.renderPending = true; else redrawFold(key); // the answers must not move under a finger
  }
  function textNote(key) {
    const why = texts.get(key);
    if (!lacksText(key) || (!why && !tower.folds.get(key))) return null;
    if (!why || why === 'loading') return el('div', 'thint', 'Loading the text…');
    const n = el('div', 'thint', 'The text did not come: ' + why + ' ');
    n.append(towerBtn('Try again', '', () => loadText(key)));
    return n;
  }
  // A list from before the unfold can arrive after it, without the text: tower trims what is folded. No
  // tap asks for the text then, so the list does, once: what texts has was asked for already.
  function loadLackingTexts() {
    ((tower.model && tower.model.sections) || []).forEach((sec) => {
      ['section:' + sec.id].concat((sec.items || []).map((it) => it.key)).forEach((key) => {
        const f = tower.folds.get(key);
        if (!f || f.state !== 'sent' || f.want || texts.has(key) || !lacksText(key)) return;
        loadText(key); // not waited for: loadText waits for the very load this runs in
      });
    });
  }

  // localStorage is per origin. Remember only the tab, never permission to act.
  const towerKey = 'dr-tower-enabled';
  let towerKnown = false, whoKnown = false;
  let towerFlight, towerRetry, towerFailures = 0;
  function initTower() {
    try { tower.enabled = localStorage.getItem(towerKey) === '1'; } catch (_) {}
    $('#tabTower').hidden = !tower.enabled;
    return loadTower();
  }

  // Inbox also refreshes just the overview.
  let overviewFlight;
  function readTowerOverview(timeoutMs) {
    if (!overviewFlight) overviewFlight = fetchTowerOverview(timeoutMs).finally(() => { overviewFlight = null; });
    return overviewFlight;
  }

  async function fetchTowerOverview(timeoutMs) {
    const notice = $('#towerNotice');
    let r;
    try {
      r = await api('GET', '/api/rc/tower', undefined, false, timeoutMs);
      if (!r || typeof r.enabled !== 'boolean') throw new Error('Invalid overview response');
      towerKnown = true;
      tower.enabled = r.enabled;
      $('#tabTower').hidden = !tower.enabled;
      try {
        if (tower.enabled) localStorage.setItem(towerKey, '1');
        else localStorage.removeItem(towerKey);
      } catch (_) {}
      if (!tower.enabled) return;
      if (!r.overview) throw new Error(r.error || 'Missing overview');
    } catch (e) {
      if (!tower.loaded) $('#towerList').innerHTML = '';
      notice.hidden = false;
      notice.textContent = 'The overview did not come. ' + e.message + ' ';
      notice.append(towerBtn('Try again', '', () => loadTower()));
      throw e;
    }
    notice.hidden = true;
    tower.data = r.overview; tower.mtime = r.mtime || ''; tower.loaded = true;
    renderTowerBadge();
    takeChoiceSends(r);
    if (!$('#screenInbox').hidden && inboxChoiceKey() !== inbox.choiceKey) renderInbox();
    return r;
  }

  // Whoami is no part of a list load: nobody who wants the list waits for it. It draws the
  // buttons when it comes, and is asked for again alone when it does not.
  let whoFlight;
  function readTowerWho() {
    if (!whoFlight) whoFlight = fetchTowerWho().catch(() => {}).finally(() => { whoFlight = null; retryTower(); });
    return whoFlight;
  }
  async function fetchTowerWho() {
    const who = await api('GET', '/api/rc/tower/whoami');
    if (who && typeof who.actions_enabled === 'boolean') {
      whoKnown = true;
      tower.act = who.actions_enabled && who.act === true && !who.would_refuse;
      tower.actReason = who.would_refuse || '';
      tower.host = who.host || '';
      try { localStorage.setItem('dr-host', tower.host); } catch (_) {}
      // run-bang phase 1: Run needs act (above) AND the run:ro cap; the server checks both again.
      tower.runRo = tower.act && (who.caps || []).includes('run:ro');
      tower.runMut = tower.act && (who.caps || []).includes('run:mut');
      tower.runProg = tower.act && (who.caps || []).includes('run:prog');
      tower.profPower = tower.act && (who.caps || []).includes('prof:power'); // may post the Vault-signed arm (V-2)
    }
    if (!$('#screenInbox').hidden && inboxChoiceKey() !== inbox.choiceKey) renderInbox();
    if (whoKnown && tower.enabled && tower.loaded) renderTower();
  }

  // A read begun before a change cannot show it. Wait once for the current
  // requests, even on failure. All waiters then join the same new read.
  let towerNext;
  function afterTowerRead() {
    if (!towerNext) {
      towerNext = Promise.allSettled([towerFlight, overviewFlight]).then(() => { towerNext = null; });
    }
    return towerNext;
  }
  async function reloadTower(userInitiated = false) {
    if (towerFlight || overviewFlight) await afterTowerRead();
    return loadTower(userInitiated);
  }
  function refreshAfterAnswer() {
    if (!$('#screenTower').hidden) reloadTower(); else refreshTowerData(true);
  }

  // Boot, reconnect, opening the tab and Try again share the same attempt.
  async function loadTower(userInitiated = false) {
    // An Inbox read may already have a refresh queued. Join that refresh
    // instead of starting a model alongside the old overview.
    if (!towerFlight && towerNext) await towerNext;
    if (towerKnown && !tower.enabled) { if (userInitiated) throw new Error('Tower is unavailable'); return; }
    if (!towerFlight) {
      clearTimeout(towerRetry);
      towerFlight = fetchTower().finally(() => { towerFlight = null; retryTower(); });
    }
    const failure = await towerFlight;
    if (userInitiated && failure) throw failure;
  }

  // Called when a load or whoami ends. The last of the two sets the one timer for what is still
  // missing; a missing whoami alone need not download the whole overview again.
  function retryTower() {
    if (towerFlight || whoFlight || (towerKnown && (whoKnown || !tower.enabled))) return;
    clearTimeout(towerRetry);
    towerRetry = setTimeout(() => (towerKnown ? readTowerWho() : loadTower()), DeckNetwork.retryDelay(++towerFailures));
  }

  async function fetchTower() {
    let failure = null;
    if (handin) handin.refresh();
    const askedAt = Date.now();
    if (!whoKnown) readTowerWho();
    const initial = !towerKnown;
    const ovP = readTowerOverview().then(() => {
      if (tower.enabled && !tower.model) renderTower();
    }, (e) => { failure = e; });
    // Start the model only once the server has confirmed the feature.
    if (initial) {
      await ovP;
      if (!tower.enabled || failure) return failure;
    }
    const mdP = api('GET', '/api/rc/tower/model').then((r) => {
      tower.model = (r && r.model) || null;
      tower.modelError = tower.model ? '' : ((r && r.error) || 'model unavailable');
      if (tower.model) { tower.folds.read(askedAt, (key) => { const x = foldItem(key); return !!x && !!x.folded; }); tower.work.clear(); }
    }, (e) => { failure = e; tower.modelError = e.message || 'model unavailable'; });
    await Promise.all([ovP, mdP]);
    if (tower.enabled && tower.loaded) { renderTower(); loadLackingTexts(); }
    return failure;
  }

  function renderTowerBadge() {
    const b = $('#towerBadge');
    if (!b) return;
    const c = tower.data && tower.data.counts;
    const n = c ? (c.waiting || 0) : 0;
    b.textContent = n ? String(n) : '';
    b.hidden = !n && !tower.unseen;
    b.classList.toggle('k-needs', !!(c && c.urgent));
  }

  const towerStamp = (gen) => (gen ? 'Data from ' + DeckNetwork.clock(Date.parse(gen)) + ' · ' + towerAgo(gen) + ' ago' : 'Data, time unknown') + (connection.offline ? ' · no connection' : '');
  function towerAgo(iso) {
    if (!iso) return '?';
    const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
    if (isNaN(m)) return '?';
    if (m < 60) return m + ' min';
    if (m < 2880) return (m / 60).toFixed(1) + ' h';
    return (m / 1440).toFixed(1) + ' d';
  }

  async function towerCopy(text, btn) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
      else {
        const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); ta.remove();
      }
      if (btn) { btn.textContent = 'Copied'; btn.classList.add('done'); setTimeout(() => { btn.textContent = 'Copy'; btn.classList.remove('done'); }, 1500); }
    } catch (e) { toast('Copy failed', e.message || String(e)); }
  }

  // Called when the connection is back: a waiting repeat of an answer goes out at once (choices.js persist).
  const connectionBack = new Set();
  function connectionIsBack() { [...connectionBack].forEach((go) => go()); }
  window.addEventListener('online', connectionIsBack);

  // The question as this phone shows it, to see whether it changed. No text answer carries a revision.
  function askSeen(overview, askId) {
    const o = overview || {}, w = (o.waiting || []).concat(o.waiting_folded || []).find((x) => x.id === askId);
    return w ? JSON.stringify([w.text, w.detail, w.items, w.choices_rev, w.hold]) : '';
  }

  const seenWhenSent = new Map(); // ask id -> the question that a typed answer was confirmed for; not over a reload
  // resend: one tap for a text that was confirmed before, as long as the question is the same one
  async function towerReply(askId, text, resend) {
    tower.replyInFlight = true; // no rebuild between the confirm and the answer: the box stays live
    let changed = false;
    try {
      const confirmed = resend && seenWhenSent.has(askId) && seenWhenSent.get(askId) === askSeen(tower.data, askId);
      if (!confirmed && !confirm('Send this answer to tower for ask "' + askId + '"?\n\n' + text)) return;
      const client = tower.sends.begin(askId, text), seen = askSeen(tower.data, askId);
      seenWhenSent.set(askId, seen);
      paintTyped();
      later(paintTyped);
      try {
        const r = await window.DeckChoices.persist((ms) => api('POST', '/api/rc/tower/reply', { ask: askId, text, client_id: client }, false, ms), {
          back: connectionBack, look: resend,
          onLost: () => { tower.sends.again(askId, client); paintTyped(); },
          onAgain: async () => { // the server does not check the question of a typed answer: look first
            if (towerFlight || overviewFlight) await afterTowerRead();
            const now = await readTowerOverview(8000);
            if (now && now.overview && askSeen(now.overview, askId) === seen) return;
            changed = true;
            throw Object.assign(new Error('the ask changed meanwhile, so it was not sent again'), { local: true, unsure: true });
          },
        });
        tower.sends.accepted(askId, client, r); // the draft stays until tower has it
        reloadTower();
      } catch (e) {
        const sure = !e.unsure;
        tower.sends.refused(askId, client, sure, e.message || String(e));
        toast(sure ? 'Reply refused' : 'Not confirmed', sure ? e.message || String(e) : 'Your answer may have been sent. Look under the reply box.');
      }
      paintTyped();
    } finally {
      tower.replyInFlight = false;
      if (changed) reloadTower().then(() => renderTower(true)); // also over a focused box, its text is kept: he sees the question as it is now; "Send again" then asks first
      towerFlush();
    }
  }

  // Shows what became of typed answers, and drops a draft only once tower has that very text
  // (more typed meanwhile stays).
  function paintTyped() {
    tower.sends.asks().forEach((askId) => {
      const text = tower.sends.takeDelivered(askId);
      if (text == null) return;
      if (tower.drafts.get(askId).trim() === text) tower.drafts.clear(askId);
      $$('#towerList textarea').forEach((t) => { if (t.dataset.ask === askId && (t.value || '').trim() === text) t.value = ''; });
    });
    $$('.treplywrap').forEach((b) => { if (b.paint) b.paint(); });
  }

  // One-tap answers (choices.js): the same road as a typed reply, plus the ask revision tapped.
  const choiceStore = window.DeckChoices ? window.DeckChoices.createStore() : null;
  // Every tower read carries the server's send records; an older server has none and gets no buttons.
  function takeChoiceSends(r) {
    if (r && r.typed_sends) { tower.sends.sync(r.typed_sends); paintTyped(); }
    if (!choiceStore || !r || !r.overview) return;
    choiceStore.supported = !!r.choice_sends;
    choiceStore.sync(r.choice_sends);
    paintChoices();
  }
  function paintChoiceBoxes() { $$('.tchoices').forEach((b) => { if (b.paint) b.paint(); }); }
  function paintChoices() { paintChoiceBoxes(); if (thumb) thumb.refresh(); }
  // What he typed to this ask before. When the question changed since, it was an answer to another one.
  function typedEarlier(askId) {
    return seenWhenSent.has(askId) && seenWhenSent.get(askId) !== askSeen(tower.data, askId) ? '' : tower.sends.typed(askId);
  }
  function towerChoiceBox(askId, ask) {
    if (!choiceStore || !choiceStore.supported || !tower.act) return null;
    const box = window.DeckChoices.box(document, askId, ask, choiceStore, sendChoice, paintChoices, () => waitWord('send', true), () => typedEarlier(askId));
    if (!box) return box;
    const old = el('div', 'tchoice-age');
    const paint = box.paint;
    box.paint = () => {
      paint();
      const gen = (tower.data && tower.data.generated_at) || (tower.model && tower.model.generated_at);
      const stale = Date.now() - Date.parse(gen) > 15 * 60000; // the server's feedMaxAge
      old.textContent = stale ? 'The overview is ' + towerAgo(gen) + ' old' : '';
      old.hidden = !stale;
    };
    box.append(old);
    box.paint();
    return box;
  }
  // postHeld: a POST that asks once more when the ask is on HOLD (choices.js).
  const postHeld = (path, body, question) => window.DeckChoices.held(api, (q) => window.confirm(q), path, body, question);
  // One tapped answer, from the list, the Inbox or a card: Face ID first when it is heavy, then the
  // request, again by itself while there is no connection. question: what HOLD asks; a card has none.
  async function postAnswer(body, choice, question) {
    const repeat = { back: connectionBack, onAgain: () => {}, onLost: () => { choiceStore.again(body.ask, body.choice_rev, body.text); paintChoices(); } };
    const send = Object.assign({}, body, choiceStore.extra(body.ask));
    if (choice.heavy) {
      choiceStore.face(body.ask, true, Date.now());
      try {
        send.assertion = await passkeyAssert(() => window.DeckChoices.persist((ms) => api('POST', '/api/rc/tower/reply/challenge', send, false, ms), repeat));
      } catch (e) { e.unsure = false; throw e; } // nothing was sent yet
      finally { choiceStore.face(body.ask, false, Date.now()); }
      later(paintChoices);
    }
    const post = async (path, b) => {
      try { return await window.DeckChoices.persist((ms) => api('POST', path, b, false, ms), repeat); } catch (e) {
        // a repeat that finds this very answer: the first one did arrive
        if (!choiceStore.isMine(body.ask, body.choice_rev, body.text, e)) throw e;
        choiceStore.refused(body.ask, body.choice_rev, body.text, e); // the record as the server has it
        return {};
      }
    };
    const result = question
      ? await window.DeckChoices.held((_, path, b) => post(path, b), (q) => window.confirm(q), '/api/rc/tower/reply', send, question)
      : await post('/api/rc/tower/reply', send);
    refreshAfterAnswer();
    return result;
  }
  async function sendChoice(askId, rev, choice) {
    later(paintChoices); // a word when it takes long
    try {
      const res = await postAnswer({ ask: askId, text: choice.reply, choice_rev: rev }, choice, 'Send "' + choice.reply + '" for ' + askId + ' anyway?');
      choiceStore.accepted(askId, rev, choice.reply, res);
      paintChoices();
    } catch (e) {
      if (e.cancelled) { choiceStore.cancel(askId, rev, choice.reply); paintChoices(); return; }
      choiceStore.refused(askId, rev, choice.reply, e);
      paintChoices();
      const code = e.data && e.data.code;
      toast(code === 'already_sent' ? 'Already answered' : e.unsure ? 'Reply not confirmed' : e.status ? 'Reply refused' : 'Not sent', e.message || String(e));
      if (code === 'ask_closed' || code === 'ask_changed') refreshAfterAnswer();
    }
  }

  // One reply box: the textarea comes back with its draft, every keystroke updates the draft store.
  function towerReplyBox(askId) {
    const rr = el('div', 'treply');
    const ta = document.createElement('textarea'); ta.placeholder = 'Answer this ask… (goes to tower)';
    ta.dataset.ask = askId;
    ta.value = tower.drafts.get(askId);
    ta.addEventListener('input', () => { tower.drafts.set(askId, ta.value); wrap.paint(); });
    const rb = el('button', '', 'Reply');
    // a tap on Reply must not blur the box first (the blur would let a pending refresh rebuild it)
    rb.addEventListener('mousedown', (e) => e.preventDefault());
    rb.addEventListener('click', () => { const text = (ta.value || '').trim(); if (text) towerReply(askId, text); else ta.focus(); });
    rr.append(ta, rb);
    const wrap = el('div', 'treplywrap');
    const line = el('div', 'tchoice-status');
    line.setAttribute('role', 'status');
    const back = towerBtn('Use this text again', '', () => {
      const v = tower.sends.view(askId);
      ta.value = (v && v.restore) || '';
      tower.drafts.set(askId, ta.value);
      wrap.paint();
    });
    // one tap: this very text was confirmed before it got lost on the way
    const again = towerBtn('Send again', 'tprimary', () => { const v = tower.sends.view(askId); if (v && v.resend) towerReply(askId, v.resend, true); });
    wrap.paint = () => {
      const v = tower.sends.view(askId), text = (ta.value || '').trim();
      line.hidden = !v;
      line.textContent = v ? v.text + (v.since && Date.now() - v.since >= DeckTaps.SLOW_MS ? ' ' + waitWord('send', true) : '') : '';
      line.className = 'tchoice-status' + (v ? ' ' + v.kind : '');
      again.hidden = !(v && v.resend);
      back.hidden = !(v && v.restore && !text);
      rb.disabled = tower.sends.busy(askId, text);
    };
    wrap.append(rr, line, again, back);
    wrap.paint();
    return wrap;
  }

  // A draft whose ask is gone (closed, or answered elsewhere) is never dropped silently: it shows
  // here, copyable, until the operator discards it.
  function towerDraftBox(list) {
    const gone = window.DeckDrafts.orphans(tower.drafts, window.DeckDrafts.presentAskIds(tower.model, tower.data));
    gone.forEach((d) => {
      const card = el('div', 'tcard tdraft');
      const head = el('div', 'thead'); head.append(el('b', '', 'Ask closed'), el('span', 'tid', ' ' + d.id), el('span', 'tmeta', ' — your unsent draft:'));
      const body = el('pre', 'tdrafttext'); body.textContent = d.text;
      const acts = el('div', 'tactions');
      acts.append(towerBtn('Copy', 'tprimary', (b) => towerCopy(d.text, b)),
        towerBtn('Discard', '', () => { tower.drafts.clear(d.id); card.remove(); }));
      card.append(head, body, acts);
      list.append(card);
    });
  }

  // Background refreshes wait while a typed reply is focused, a tap is in progress or a reply is
  // being sent: rebuilding then would eat the text / the tap. Flushed on blur, pointer-up, send end.
  function towerFlush() { if (tower.renderPending) renderTower(); }
  (function wireTowerDraftGuard() {
    const list = $('#towerList');
    if (!list) return;
    list.addEventListener('focusout', () => setTimeout(towerFlush, 300));
    list.addEventListener('pointerdown', () => { tower.ptrDown = true; tower.ptrAt = Date.now(); });
    const up = () => { if (tower.ptrDown) { tower.ptrDown = false; setTimeout(towerFlush, 300); } };
    document.addEventListener('pointerup', up, true);
    document.addEventListener('pointercancel', up, true);
  })();

  function towerCard(cls, headHTML) {
    const c = el('div', 'tcard' + (cls ? ' ' + cls : ''));
    c.innerHTML = headHTML;
    return c;
  }

  // One `! ` command. rb (tower_model.py, = tower_tui.run_choices) is present only for an ask's
  // `items` entries: those get the class + signature badge, and a Run button when the line is a
  // signed runnable ro line and this phone holds run:ro. Everything else stays copy-only.
  function towerCmdRow(text, rb, askId) {
    const wrap = el('div', 'tcmdwrap');
    const b0 = rb && window.DeckRunBang ? DeckRunBang.badge(rb, askId) : null;
    if (b0) {
      const line = el('div', 'trb');
      line.append(el('span', 'trbcls trb-' + b0.cls, b0.cls), el('span', 'trbsig trb-' + b0.tone, b0.mark));
      if (b0.offer === 'phase2') line.append(el('span', 'trbnote', 'needs phase 2'));
      else if (b0.offer === 'laptop') line.append(el('span', 'trbnote', 'laptop only'));
      else if (b0.offer === 'never') line.append(el('span', 'trbnote', 'copy-only'));
      else if (b0.offer === 'blocked') line.append(el('span', 'trbnote', b0.why));
      else if (b0.offer === 'runner') line.append(el('span', 'trbnote', b0.why));
      else if (b0.offer === 'arm') line.append(el('span', 'trbnote', b0.why));
      wrap.append(line);
      if (b0.hint) wrap.append(el('div', 'trbhint', '↳ ' + b0.hint));
    }
    const row = el('div', 'tcmd');
    const pre = el('pre', '');
    // Invisible / bidi characters are drawn as ⟨U+XXXX⟩ so what the phone shows is what runs.
    if (window.DeckRunBang) DeckRunBang.visibleParts(text).forEach((p) => pre.append(p.esc ? el('span', 'rbesc', p.s) : document.createTextNode(p.s)));
    else pre.textContent = text;
    const b = el('button', 'tcopy', 'Copy');
    b.addEventListener('click', () => towerCopy(text, b));
    row.append(pre, b);
    if (b0 && b0.offer === 'run' && (b0.passkey ? (b0.cls === 'prog' ? tower.runProg : tower.runMut) : tower.runRo)) {
      const rbtn = el('button', 'tcopy trun', b0.passkey ? 'Run…' : 'Run');
      rbtn.addEventListener('click', (e) => { e.stopPropagation(); openRunSheet(askId, text, rb); });
      row.append(rbtn);
    }
    if (b0 && b0.offer === 'arm' && tower.runProg && tower.profPower) {
      const abtn = el('button', 'tcopy trun', 'Arm…');
      abtn.addEventListener('click', (e) => { e.stopPropagation(); openArmSheet(askId, null); });
      row.append(abtn);
    }
    wrap.append(row);
    const local = rb && tower.runLocal.get(askId + ':' + rb.index + ':' + rb.sha256);
    const rs = window.DeckRunBang && rb ? DeckRunBang.runState(local || rb.run, tower.host) : null;
    if (rs) {
      const st = el('div', 'trbrun trb-' + rs.tone, rs.glyph + ' ' + rs.text);
      const tail = ((local || rb.run || {}).tail || []);
      wrap.append(st);
      if (rs.glyph === '✗' && tail.length) wrap.append(el('pre', 'trbtail', tail.slice(-5).join('\n')));
      const run = local || rb.run;
      if (tower.act && run.id) wrap.append(runLogButton(run.id));
    }
    return wrap;
  }

  // Every signed line in this ask ran well: that stays on it until tower closes it, whatever his answer is waiting for.
  function towerRan(it) { return window.DeckRunBang ? DeckRunBang.askRan(it, tower.runLocal, tower.host) : ''; }

  function runLogButton(id) {
    const button = el('button', 'tcopy', 'Unfold log');
    button.type = 'button';
    button.addEventListener('click', () => openRunLog(id));
    return button;
  }

  function openRunLog(id) {
    const back = el('div', 'rbback');
    const sheet = el('div', 'rbsheet');
    const out = el('pre', 'rbout', 'Loading log…');
    out.setAttribute('data-rb', 'full-log');
    const close = el('button', 'tbtn', 'Close');
    close.addEventListener('click', () => back.remove());
    back.addEventListener('click', e => { if (e.target === back) back.remove(); });
    const refresh = el('button', 'tbtn', 'Refresh log');
    const load = () => refreshButton(refresh, 'Run log', async () => {
      try { out.textContent = (await api('GET', '/api/rc/tower/run/log?id=' + encodeURIComponent(id), undefined, true)) || '(empty log)'; }
      catch (e) { out.textContent = 'Log unavailable: ' + e.message; throw e; }
    });
    refresh.addEventListener('click', load);
    sheet.append(el('div', 'rbtitle', 'Run log'), el('div', 'rbnote', id), out, refresh, close);
    back.append(sheet); document.body.append(back);
    load();
  }

  async function sha256Hex(s) {
    if (!(window.crypto && crypto.subtle)) throw new Error('no WebCrypto here (needs the https tailnet URL)');
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
    return Array.from(new Uint8Array(d)).map((x) => x.toString(16).padStart(2, '0')).join('');
  }

  // The per-line confirm sheet (§3.4; phase 2: review §2 "Confirm sheet"). Every fact comes from
  // a fresh `run_bang.py verify` (DeckRunBang.sheet), never from the feed's HTML; the line itself
  // is the feed's text bound by its sha256 to the verify item, drawn with textContent and with
  // invisible characters shown as ⟨U+XXXX⟩. A mut line needs one Face ID (passkey assertion) per run.
  async function openRunSheet(askId, text, rb) {
    const R = DeckRunBang;
    const back = el('div', 'rbback');
    const sh = el('div', 'rbsheet');
    back.append(sh);
    const close = () => { back.remove(); if (sh._abort) sh._abort.abort(); };
    back.addEventListener('click', (e) => { if (e.target === back) close(); });
    const title = el('div', 'rbtitle', 'Run this line?');
    sh.append(title);
    const line = el('pre', 'rbline');
    line.setAttribute('data-rb', 'line');
    R.visibleParts(text).forEach((p) => line.append(p.esc ? el('span', 'rbesc', p.s) : document.createTextNode(p.s)));
    sh.append(line);
    if (R.hasInvisible(text)) sh.append(el('div', 'rbwarn', '⚠ this line holds invisible or direction-changing characters (shown as ⟨U+…⟩): do not run it from the phone'));
    const facts = el('div', 'rbfacts', 'checking with the runner…');
    facts.setAttribute('data-rb', 'facts');
    sh.append(facts);
    const note = el('div', 'rbnote', '');
    note.setAttribute('data-rb', 'note');
    sh.append(note);
    const out = el('pre', 'rbout');
    out.hidden = true;
    const status = el('div', 'rbstatus', '');
    sh.append(out, status);
    const btns = el('div', 'rbbtns');
    const cancel = el('button', 'tbtn', 'Cancel');
    const copy = el('button', 'tbtn', 'Copy');
    const run = el('button', 'tbtn tprimary', 'Run');
    run.setAttribute('data-rb', 'run');
    copy.setAttribute('data-rb', 'copy');
    run.disabled = true;
    run.hidden = true;
    cancel.addEventListener('click', close);
    copy.addEventListener('click', () => towerCopy(text, copy));
    btns.append(cancel, copy, run);
    sh.append(btns);
    document.body.append(back);
    let v = null;
    let top = null;
    let sha = '';
    try {
      sha = await sha256Hex(text.slice(2));
      top = await api('GET', '/api/rc/tower/run/verify?ask=' + encodeURIComponent(askId));
      v = (top.items || []).find((x) => x.index === rb.index) || null;
    } catch (e) { facts.textContent = 'check failed: ' + (e.message || e); return; }
    if (!v) { facts.textContent = 'This line is no longer in the open ask: refresh.'; return; }
    // the server runs it on its own machine: only the server can say which one that is
    const host = typeof top.host === 'string' && top.host ? top.host : 'the machine of this server (it did not say which)';
    title.textContent = 'Run this line on ' + host + '?';
    const m = R.sheet(v, top);
    facts.innerHTML = '';
    m.facts.forEach(([k, val]) => {
      const d = el('div', 'rbfact');
      d.setAttribute('data-rb', 'fact-' + k);
      d.append(el('span', 'rbk', k), el('span', 'rbv', val));
      facts.append(d);
    });
    if (m.prev && m.prev.tail.length) facts.append(el('pre', 'trbtail', m.prev.tail.join('\n')));
    if (v.run && v.run.id) facts.append(runLogButton(v.run.id));
    (rb.learnings || []).forEach((h) => facts.append(el('div', 'rbwarn', '⚠ ' + h)));
    if (v.sha256 !== sha) { note.textContent = 'The line changed since this tab loaded: refresh before running.'; return; }
    if (R.hasInvisible(text)) { note.textContent = 'Copy only.'; return; }
    if (m.state === 'arm' && tower.runProg && tower.profPower) {
      note.textContent = m.why;
      const arm = el('button', 'tbtn tprimary', 'Arm…');
      arm.addEventListener('click', () => { close(); openArmSheet(askId, null); });
      btns.append(arm);
      return;
    }
    if (m.state !== 'run') { note.textContent = m.why + (m.hint ? '\n↳ ' + m.hint : ''); return; }
    const capNeed = v.class === 'prog' ? 'run:prog' : 'run:mut';
    if (m.passkey && !(v.class === 'prog' ? tower.runProg : tower.runMut)) { note.textContent = 'This phone lacks the ' + capNeed + ' capability: copy the line.'; return; }
    if (!m.passkey && !tower.runRo) { note.textContent = 'This phone lacks the run:ro capability: copy the line.'; return; }
    note.textContent = 'Runs as you on ' + host + ' with your credentials.' + (m.passkey ? ' Face ID confirms this one line, once.' : ' One tap, one run.');
    run.hidden = false;
    run.disabled = false;
    if (m.passkey) run.textContent = 'Run with Face ID';
    const label = run.textContent;
    const started = (id, what) => {
      run.hidden = true;
      cancel.textContent = 'Close';
      note.textContent = what;
      out.hidden = false;
      status.textContent = '⏳ running…';
      btns.append(runLogButton(id));
      streamRun(sh, askId, rb, id, out, status, () => {
        // rc=0: nothing more to do with this line here: drop Copy now, close the sheet once the ✓ was seen
        copy.hidden = true;
        setTimeout(close, RUN_OK_CLOSE_MS);
      });
    };
    // The start may have happened without an answer: ask the runner before offering Run again.
    let unsure = '';
    const recheck = async () => {
      run.disabled = true;
      run.textContent = 'Checking…';
      note.textContent = 'Not confirmed: ' + unsure + '\nThe line may have started. Checking…';
      try {
        const t = await api('GET', '/api/rc/tower/run/verify?ask=' + encodeURIComponent(askId));
        const now = (t.items || []).find((x) => x.index === rb.index);
        if (!now) throw new Error('the line is no longer in the open ask');
        if (now.run && now.run.id && now.run.id !== (v.run && v.run.id)) { started(now.run.id, 'It did start: ' + now.run.id); return; }
        note.textContent = 'Not confirmed: ' + unsure + '\nNo new run of this line is listed.';
        unsure = '';
        run.textContent = label;
      } catch (e) {
        note.textContent = 'Not confirmed: ' + unsure + '\nThe line may have started, and the check failed: ' + (e.message || e);
        run.textContent = 'Check again';
      }
      run.disabled = false;
    };
    run.addEventListener('click', async () => {
      if (unsure) { recheck(); return; }
      run.disabled = true;
      run.textContent = m.passkey ? 'Waiting for Face ID…' : 'Starting…';
      let slow = null;
      // the folder and limit as this sheet shows them: the server refuses when the line was re-signed with others since
      const shown = { ask: askId, item: rb.index, sha256: sha, cwd: v.cwd || '', timeout: v.timeout || 0 };
      const body = Object.assign({}, shown);
      let res;
      try {
        if (m.passkey) body.assertion = await passkeyAssert(() => api('POST', '/api/rc/tower/run/challenge', shown));
        if (m.passkey) run.textContent = 'Starting…';
        slow = later(() => { status.textContent = waitWord('send'); }); // not while Face ID is open
        res = await postHeld('/api/rc/tower/run', body, 'Start this line of ' + askId + ' anyway?');
        clearTimeout(slow);
      } catch (e) {
        clearTimeout(slow);
        status.textContent = '';
        if (e.unsure) { unsure = e.message || String(e); await recheck(); return; }
        const resigned = e.status === 409 && /re-signed/.test(e.message || '');
        note.textContent = e.cancelled ? 'Not started: on HOLD.' : resigned ? 'Re-signed since this sheet opened: close it and try again.' : 'Refused: ' + (e.message || e) + (e.data && e.data.hint ? '\n↳ ' + e.data.hint : '');
        run.textContent = label;
        run.disabled = resigned;
        return;
      }
      started(res.id, 'started ' + res.id + ' (timeout ' + res.timeout + ' s)');
    });
  }

  // --- V-2: the Vault-signed power arm (docs/design/run-bang-vault-sign.md §2.4) ---
  // The sheet is built from a fresh run/verify only (DeckRunBang.armCheck recomputes the
  // run-bang-arm/v2 string from what it shows and must equal the runner's). Signing: Vault's OIDC
  // flow in this tab (auth_url → Forgejo → /vault/callback → back here), then oidc/callback for a
  // 5-minute sign-only token that lives in one local variable, one transit sign, and the signature
  // (never the token) goes to POST /api/rc/tower/run/arm. Across the Forgejo hop only the nonce,
  // Vault's state and the shown fields sit in sessionStorage; the diff baseline (titles and hashes
  // of the last armed revision's prog steps) sits in localStorage.
  const ARM_LAST = 'deckArmLast';
  const ARM_PENDING = 'deckArmPending';
  const ARM_CALLBACK = 'deckArmCallback';
  const ARM_HOP_MAX = 10 * 60 * 1000;
  const ARM_SAME = ['ask', 'seq_rev', 'n', 'seq_sha256', 'device', 'profile'];

  function armLast(askId) {
    try { return (JSON.parse(localStorage.getItem(ARM_LAST) || '{}') || {})[askId] || null; } catch (_) { return null; }
  }
  function armRemember(askId, chk) {
    try {
      const all = JSON.parse(localStorage.getItem(ARM_LAST) || '{}') || {};
      all[askId] = { rev: chk.fields.seq_rev, at: Date.now(), steps: chk.prog.map((p) => ({ index: p.index, title: p.title, sha256: p.sha256 })) };
      const keep = Object.keys(all).sort((a, b) => (all[b].at || 0) - (all[a].at || 0)).slice(0, 30);
      localStorage.setItem(ARM_LAST, JSON.stringify(Object.fromEntries(keep.map((k) => [k, all[k]]))));
    } catch (_) { /* the diff baseline is a convenience */ }
  }
  // takeArmCallback: the pending arm and the callback's state/code, read once and removed at once.
  function takeArmCallback() {
    let p = null;
    let cb = null;
    try {
      p = JSON.parse(sessionStorage.getItem(ARM_PENDING) || 'null');
      cb = JSON.parse(sessionStorage.getItem(ARM_CALLBACK) || 'null');
    } catch (_) { /* fall through */ }
    try { sessionStorage.removeItem(ARM_PENDING); sessionStorage.removeItem(ARM_CALLBACK); } catch (_) { /* gone anyway */ }
    return p && cb ? { p, cb } : null;
  }
  function resumeArm() {
    const r = takeArmCallback();
    if (!r) { toast('Arm', 'No arm was waiting in this window: open the step and tap Arm again.'); return; }
    if (r.cb.error) { toast('Vault sign-in failed', r.cb.error); return; }
    if (!r.cb.code || r.cb.state !== r.p.state) { toast('Arm refused', 'The sign-in answer does not belong to this arm (state mismatch): tap Arm again.'); return; }
    if (Date.now() - (r.p.at || 0) > ARM_HOP_MAX) { toast('Arm', 'The sign-in took over 10 minutes: tap Arm again.'); return; }
    openArmSheet(r.p.ask, r);
  }

  async function openArmSheet(askId, resume) {
    const R = DeckRunBang;
    const back = el('div', 'rbback');
    const sh = el('div', 'rbsheet');
    sh.setAttribute('data-rb', 'arm-sheet');
    back.append(sh);
    const close = () => back.remove();
    back.addEventListener('click', (e) => { if (e.target === back) close(); });
    sh.append(el('div', 'rbtitle', resume ? 'Sign this arm with Vault?' : 'Arm this revision\'s prog steps for the phone?'));
    const facts = el('div', 'rbfacts', 'checking with the runner…');
    facts.setAttribute('data-rb', 'facts');
    const steps = el('div', 'rbsteps');
    const note = el('div', 'rbnote', '');
    note.setAttribute('data-rb', 'note');
    const btns = el('div', 'rbbtns');
    const cancel = el('button', 'tbtn', 'Cancel');
    const go = el('button', 'tbtn tprimary', resume ? 'Sign with Vault & arm' : 'Sign in to Vault…');
    go.setAttribute('data-rb', 'arm');
    go.hidden = true;
    cancel.addEventListener('click', close);
    // Diagnose (armdiag.js): the probe ladder against Vault; also run on its own when a Vault fetch fails.
    const diagBtn = el('button', 'tbtn', 'Diagnose');
    diagBtn.setAttribute('data-rb', 'diagnose');
    diagBtn.hidden = true;
    const diagOut = el('pre', 'rbline');
    diagOut.setAttribute('data-rb', 'diag-out');
    diagOut.hidden = true;
    let diagBusy = false;
    async function runDiag(trigger, cfgNow) {
      if (diagBusy || !window.DeckArmDiag) return;
      diagBusy = true;
      diagBtn.disabled = true;
      diagBtn.textContent = 'Diagnosing…';
      diagOut.hidden = false;
      diagOut.textContent = 'probing Vault from this page (about ' + Math.ceil(DeckArmDiag.RUNG_MS / 1000) + ' s per step at worst)…';
      try {
        const rep = await DeckArmDiag.run({ cfg: cfgNow, R, trigger });
        diagOut.textContent = DeckArmDiag.format(rep, 'sending to the server log…');
        let sent;
        try { await api('POST', '/api/rc/arm-diag', rep); sent = '✓ sent to the server log (tower reads GET /api/rc/arm-diag)'; }
        catch (e) { sent = '✗ could not send to the server: ' + (e.message || e); }
        diagOut.textContent = DeckArmDiag.format(rep, sent);
      } catch (e) {
        diagOut.textContent = 'diagnose failed: ' + (e.message || e);
      } finally {
        diagBusy = false;
        diagBtn.disabled = false;
        diagBtn.textContent = 'Diagnose';
      }
    }
    btns.append(cancel, diagBtn, go);
    sh.append(facts, steps, note, diagOut, btns);
    document.body.append(back);
    let top;
    let chk;
    try {
      top = await api('GET', '/api/rc/tower/run/verify?ask=' + encodeURIComponent(askId));
      chk = await R.armCheck(top, askId);
    } catch (e) { facts.textContent = 'check failed: ' + (e.message || e); return; }
    const cfg = top.arm || {};
    if (!chk.ok) { facts.textContent = ''; note.textContent = 'Cannot arm: ' + chk.why; return; }
    let fields = chk.fields;
    if (resume) {
      // The string signed is the one the first sheet showed (its exp); everything else must still be the runner's now.
      const was = resume.p.fields || {};
      if (ARM_SAME.some((k) => was[k] !== chk.fields[k])) { facts.textContent = ''; note.textContent = 'The sequence changed while you signed in (revision ' + chk.fields.seq_rev + '): close and arm again.'; return; }
      if (!Number.isSafeInteger(was.exp) || was.exp <= Date.now() / 1000 + 60) { facts.textContent = ''; note.textContent = 'The arm this sign-in was for has expired: arm again.'; return; }
      fields = Object.assign({}, chk.fields, { exp: was.exp });
    }
    const text = R.armString(fields);
    const sha = await R.sha256Hex(text);
    facts.innerHTML = '';
    const fact = (k, v) => {
      const d = el('div', 'rbfact');
      d.setAttribute('data-rb', 'fact-' + k);
      d.append(el('span', 'rbk', k), el('span', 'rbv', v));
      facts.append(d);
    };
    fact('ask', askId);
    fact('revision', fields.seq_rev + ' · ' + fields.n + ' steps, ' + chk.prog.length + ' prog');
    fact('expires', new Date(fields.exp * 1000).toISOString().replace('.000Z', 'Z') + ' (4 h, the runner\'s clock)');
    fact('device', fields.device);
    fact('payload', 'sha256 ' + sha.slice(0, 8) + ' (the TUI shows the same 8 hex)');
    const last = armLast(askId);
    const diff = R.armDiff(chk.prog, last);
    if (last) steps.append(el('div', 'rbnote', 'Compared with the revision this phone armed ' + R.age(Math.round(last.at / 1000)) + ' (' + last.rev + ').'));
    let invisible = false;
    diff.rows.forEach((row) => {
      const head = el('div', 'rbfact');
      head.setAttribute('data-rb', 'step-' + row.index);
      head.append(el('span', 'rbk', 'step ' + row.index), el('span', 'rbv', (row.title || '') + ' · ' + (row.state === 'unchanged' ? 'unchanged' : row.state === 'changed' ? 'CHANGED' : 'NEW')));
      steps.append(head);
      const pre = el('pre', 'rbline');
      R.visibleParts(row.line).forEach((p) => pre.append(p.esc ? el('span', 'rbesc', p.s) : document.createTextNode(p.s)));
      if (R.hasInvisible(row.line)) invisible = true;
      if (row.state === 'unchanged') {
        const det = el('details', '');
        det.append(el('summary', 'rbnote', 'same bytes as the armed revision: show'), pre);
        steps.append(det);
      } else steps.append(pre);
    });
    if (diff.removed.length) steps.append(el('div', 'rbnote', 'Gone since the last arm: ' + diff.removed.join(', ')));
    if (invisible) { note.textContent = 'A prog step holds invisible or direction-changing characters (⟨U+…⟩): arm it on the laptop, not here.'; return; }
    if (!cfg.enabled) { note.textContent = cfg.why || 'arming from the phone is off on this server'; return; }
    if (window.DeckArmDiag) {
      diagBtn.hidden = false;
      diagBtn.addEventListener('click', () => runDiag('button', cfg));
    }
    if (!cfg.can) { note.textContent = cfg.can_why || 'this phone cannot arm'; return; }
    note.textContent = resume
      ? 'Vault signs exactly this string with your login; the token stays in this tab for one call and is dropped.'
      : 'Arming lets this phone run these prog steps (one Face ID each) until the expiry. Next: Forgejo sign-in (hardware key), then back here to sign.';
    go.hidden = false;
    go.addEventListener('click', async () => {
      go.disabled = true;
      go.textContent = resume ? 'Signing…' : 'Opening the sign-in…';
      try {
        if (!resume) {
          const n = R.nonce();
          const a = await R.vaultAuthURL(cfg, n, window.fetch.bind(window));
          sessionStorage.setItem(ARM_PENDING, JSON.stringify({ ask: askId, fields, nonce: n, state: a.state, at: Date.now() }));
          location.assign(a.url);
          return;
        }
        let token = await R.vaultLogin(cfg, resume.cb, resume.p.nonce, window.fetch.bind(window));
        let sig;
        try { sig = await R.vaultSign(cfg, token, R.b64(R.utf8(text)), window.fetch.bind(window)); } finally { token = null; }
        const res = await api('POST', '/api/rc/tower/run/arm', { ask: askId, seq_rev: fields.seq_rev, exp: fields.exp, sig });
        armRemember(askId, chk);
        go.hidden = true;
        cancel.textContent = 'Close';
        note.textContent = '✓ armed (' + res.id + ') until ' + new Date(res.exp * 1000).toISOString().replace('.000Z', 'Z') + '. Run each prog step with Face ID.';
        reloadTower();
      } catch (e) {
        try { sessionStorage.removeItem(ARM_PENDING); } catch (_) { /* gone */ }
        note.textContent = (e.unsure ? 'Not confirmed: ' : 'Refused: ') + (e.message || e) + (e.data && e.data.hint ? '\n↳ ' + e.data.hint : '') +
          (e.unsure ? '\nIt may be armed: close this and look at the ask before arming again.' : resume ? '\nThe sign-in is spent: close and arm again.' : '');
        go.textContent = e.unsure ? 'Not confirmed' : 'Failed';
        if (e.unsure) reloadTower();
        if (e && e.network) runDiag('fail:' + (e.phase || 'vault'), cfg); // phase name only: the error text stays out of the report
      }
    });
  }

  // One passkey assertion for one line or one heavy answer. challenge() asks the server for it, which
  // binds it to exactly that (line: ask, item, sha, signature; answer: ask, revision, text, card) and to
  // this device token; Face ID happens in credentials.get. A failure in here happened before anything
  // was sent (.local).
  async function passkeyAssert(challenge) {
    const local = (text) => Object.assign(new Error(text), { local: true });
    if (!(window.PublicKeyCredential && navigator.credentials)) throw local('no passkeys here (needs the https tailnet URL)');
    const ch = await challenge();
    let cred;
    try { cred = await navigator.credentials.get({ publicKey: DeckRunBang.requestOptions(ch.options) }); } catch (e) {
      throw local(e && e.name === 'NotAllowedError' ? 'Face ID was cancelled, or this phone does not have the passkey any more' : 'Face ID failed: ' + ((e && e.message) || e));
    }
    if (!cred) throw local('Face ID was cancelled');
    return DeckRunBang.credentialJSON(cred);
  }

  // What another device brought and waits for his face (handin.js).
  const handin = window.DeckHandin && $('#towerHandin') ? window.DeckHandin.mount({
    doc: document, host: $('#towerHandin'), api, face: passkeyAssert, toast,
    when: (at) => { const d = new Date(at * 1000); return isNaN(d) ? '?' : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); },
    question: (c) => {
      const box = el('div', 'handin-q');
      box.append(el('b', '', c.title || c.ask), towerDetail(el('div', 'tbody'), [c.text, c.detail].filter(Boolean).join('\n')));
      if (c.hold) box.append(el('div', 'thint', 'On HOLD: ' + c.hold));
      return box;
    },
  }) : null;

  // Runner mode v1 (runner.js): the sheet, gates and banner; the server re-checks everything.
  const runnerUI = window.DeckRunner ? DeckRunner.mount({
    // runner start and a step's run/retry ask once more on HOLD
    api: window.DeckChoices ? window.DeckChoices.heldApi(api, (q) => window.confirm(q)) : api,
    el, toast, authHeaders, openArmSheet, loadTower: reloadTower, R: DeckRunBang, canArm: () => tower.runProg && tower.profPower, canProg: () => tower.runProg,
  }) : null;

  const RUN_OK_CLOSE_MS = 700;
  async function streamRun(sh, askId, rb, id, out, status, onOk) {
    const ctl = new AbortController();
    sh._abort = ctl;
    const key = askId + ':' + rb.index + ':' + rb.sha256;
    const q = '?ask=' + encodeURIComponent(askId) + '&item=' + rb.index + '&id=' + encodeURIComponent(id);
    let buf = '';
    try {
      const res = await fetch('/api/rc/tower/run/stream' + q, { headers: authHeaders(), signal: ctl.signal });
      if (!res.ok) throw new Error('stream: HTTP ' + res.status);
      const rd = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await rd.read();
        if (done) break;
        const p = DeckRunBang.parseSSE(buf + dec.decode(value, { stream: true }));
        buf = p.rest;
        for (const ev of p.events) {
          if (ev.event === 'line') out.textContent += ev.data + '\n';
          else if (ev.event === 'capped') out.textContent += '[' + ev.data.note + ']\n';
          else if (ev.event === 'gone') status.textContent = ev.data.note;
          else if (ev.event === 'done') {
            const rs = DeckRunBang.runState(ev.data, tower.host);
            status.textContent = rs ? rs.glyph + ' ' + rs.text : 'finished';
            status.className = 'rbstatus trb-' + (rs ? rs.tone : 'dim');
            tower.runLocal.set(key, ev.data);
            reloadTower();
            if (onOk && DeckRunBang.runOk(ev.data)) onOk();
          }
        }
        out.scrollTop = out.scrollHeight;
      }
    } catch (e) {
      if (e.name !== 'AbortError') status.textContent = 'stream lost (' + (e.message || e) + '): the run goes on; its result lands under the line';
    }
  }

  // --- Tower tab, model-driven (mirrors scripts/tower_tui.py via /api/rc/tower/model) ---
  // force: the operator's own tap (fold / expand): never deferred. Background refreshes (loadTower)
  // are, while the draft guard holds; whatever does render restores focus and caret of a reply box.
  function renderTower(force) {
    if (!force && (tower.replyInFlight || fingerDown() || window.DeckDrafts.shouldDefer(document.activeElement))) { tower.renderPending = true; return; }
    tower.renderPending = false;
    const snap = window.DeckDrafts.capture(document.activeElement);
    DeckTaps.keepPlace($('#screenTower'), () => $$('#towerList [data-key]'), () => {
      if (!tower.model) renderTowerLegacy();
      else { renderTowerModel(tower.model); renderTowerBadge(); }
    });
    paintTaps();
    window.DeckDrafts.restore($('#towerList'), snap);
    paintTowerView();
  }

  // One ask at a time (thumbcard.js), or the list. A phone that may not answer has only the list.
  const thumb = window.DeckThumb && choiceStore && $('#towerThumb') ? window.DeckThumb.mount({
    doc: document, host: $('#towerThumb'), api, store: choiceStore, choices: window.DeckChoices, answer: postAnswer, word: () => waitWord('send', true), typed: typedEarlier,
    openPage: (p, from, card) => { const f = p.share && (card.share || [])[p.share - 1]; if (f) openShare(card.ask, p.share - 1, f, from); else openDoc(p.path, 0, '', p.sha256, from); },
    share: (ask, list, live) => (window.DeckShare ? DeckShare.box(document, ask, list, shareBox(live)) : null),
    copy: (text, btn) => towerCopy(text, btn),
    ran: (a) => towerRan(a),
    changed: paintChoiceBoxes,
    toList: askInList, painted: () => { if (state.wide) paintMarks(); },
  }) : null;
  function askInList(id) {
    tower.view = 'list'; // for now: the next visit opens as it was set
    tower.localFold.set('section:waiting', false);
    tower.localFold.set('ask:' + id, false);
    renderTower(true);
    const card = $$('#towerList .tcard').find((c) => { const t = $('.tid', c); return t && t.textContent === id; });
    if (card) card.scrollIntoView({ block: 'start' });
  }
  // On a tablet: all that waits, beside the card that is open.
  let waitDrawn = '';
  function paintWait(asks, on) {
    const box = $('#towerWait');
    if (!box) return; // the page of before an update, from the cache, with this script
    box.hidden = !on;
    if (!on) return;
    const rows = asks.map((it) => {
      const out = !it.hold && it.choices_rev ? choiceStore.outcome(it.id, it.choices_rev) : '';
      return { id: it.id, urgent: it.status === 'urgent', title: DeckMarkdown.unmarked(it.summary || it.text || it.head || it.id),
        meta: [it.id, it.status === 'urgent' ? 'urgent' : '', it.hold ? 'on hold' : out === 'answered' ? 'answered' : out === 'unsure' ? 'not confirmed' : ''].filter(Boolean).join(' · ') };
    });
    const now = JSON.stringify(rows);
    if (now !== waitDrawn) { // else a tap could lose its row while the finger is down
      waitDrawn = now;
      box.replaceChildren(...(rows.length ? rows : [null]).map((r) => {
        if (!r) return el('div', 'thint', 'Nothing waits for you.');
        const b = el('button', 'wait-row' + (r.urgent ? ' urgent' : ''));
        b.type = 'button'; b.dataset.ask = r.id;
        b.append(el('span', 'wait-title', r.title), el('span', 'wait-meta', r.meta));
        b.addEventListener('click', () => pickAsk(r.id));
        return b;
      }));
    }
    paintMarks();
  }
  function paintTowerView() {
    const can = !!(thumb && tower.model && tower.act && choiceStore.supported);
    const asks = can ? ((tower.model.sections || []).find((s) => s.id === 'waiting') || { items: [] }).items.filter((it) => it.kind === 'ask') : [];
    // once marks were seen it stays: answering the last marked ask must not swap the screen
    if (window.DeckThumb && window.DeckThumb.defaultView(asks) === 'one') tower.viewDefault = 'one';
    const view = tower.view || (can && state.wide ? 'one' : tower.viewDefault), one = can && view === 'one';
    const bar = $('#towerView');
    bar.hidden = !can;
    $$('.seg-opt', bar).forEach((b) => b.classList.toggle('on', b.dataset.v === view));
    $('#screenTower').classList.toggle('thumbing', one);
    $('#towerList').hidden = one;
    $('#towerThumb').hidden = !one;
    if (one) thumb.update(asks);
    paintWait(asks, one && state.wide);
  }
  $('#towerView').addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('.seg-opt');
    if (!b) return;
    tower.view = b.dataset.v === 'list' ? 'list' : 'one';
    try { localStorage.setItem('dr-tower-view', tower.view); } catch (_) { /* this visit only */ }
    paintTowerView();
  });

  const TOWER_URL = /https?:\/\/[^\s)\]>"']+/g;
  // The text of an ask: **bold** and `code` drawn (markdown.js marks), http(s) URLs and documents as
  // links; everything else stays a text node. Command rows and Copy have the raw text.
  function towerRich(parent, text) {
    let into = null; // one <b> for a bold run with code in it
    window.DeckMarkdown.marks(text).forEach((r) => {
      if (r.b && !into) parent.append(into = el('b', ''));
      if (!r.b) into = null;
      const box = into || parent;
      if (r.c) box.append(towerLinks(el('code', ''), r.t));
      else towerLinks(box, r.t);
    });
    return parent;
  }
  // A whole detail with its line breaks, for the list before the model is there. Indented, fenced and
  // `! ` lines are commands: to the letter.
  function towerDetail(parent, text) {
    const pieces = [];
    let fence = false;
    String(text || '').split('\n').forEach((raw) => {
      if (/^\s*```/.test(raw)) { fence = !fence; return; }
      pieces.push({ k: fence || /^(?: {4}|\t)(?!\s*[-*] )|^! /.test(raw) ? 'line' : 'p', t: raw });
    });
    window.DeckMarkdown.boldPerPiece(pieces).forEach((b, i) => {
      if (i) parent.append(document.createTextNode('\n'));
      if (b.k === 'line') towerLinks(parent, b.t); else towerRich(parent, b.t);
    });
    return parent;
  }
  function towerLinks(parent, text) {
    let pos = 0;
    String(text || '').replace(TOWER_URL, (u, i) => {
      let end = u.length;
      while (end > 0 && '.,;:)'.includes(u[end - 1])) end--;
      if (i > pos) linkifyDocs(parent, text.slice(pos, i));
      const a = document.createElement('a');
      a.href = u.slice(0, end); a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = u.slice(0, end);
      a.className = 'tlink';
      parent.append(a);
      pos = i + end;
      return u;
    });
    if (pos < text.length) linkifyDocs(parent, text.slice(pos));
    return parent;
  }

  function towerStyle(node, name) {
    const p = tower.model && tower.model.palette && tower.model.palette[name];
    if (!p) return node;
    if (p.fg) node.style.color = p.fg;
    if (p.bold) node.style.fontWeight = '600';
    if (p.dim) node.style.opacity = '0.75';
    return node;
  }

  function towerGlyph(it) {
    const g = el('span', 'tglyph', (it.glyph || '○') + ' ');
    return towerStyle(g, it.style || 'dim');
  }

  const TOWER_LEAD = /^(?:\(\d{1,2}\)|\([a-z]\)|\d{1,2}[.)]|NEED \d+|Q\d{1,3})\s/;
  // split_detail blocks -> DOM: p / item / bullet lines, gaps, and one Copy row per `! ` command.
  function towerBlocks(blocks, askId, runnerAsk) {
    const box = el('div', 'tblocks');
    const lead = (t) => (TOWER_LEAD.exec(t + ' ') || [''])[0].length;
    window.DeckMarkdown.boldPerPiece(blocks || [], lead).forEach((b) => {
      if (b.k === 'gap') { box.append(el('div', 'tgap')); return; }
      // a runner ask (feed seq.source): no per-line Run, the steps go through Runner mode
      if (b.k === 'cmd') { box.append(towerCmdRow(b.t, runnerAsk && b.rb ? Object.assign({}, b.rb, { runner: true }) : b.rb, askId)); return; }
      const line = el('div', 'tpara tk-' + b.k);
      let t = b.t;
      if (b.k === 'line') { box.append(towerLinks(line, t)); return; }
      if (b.k === 'bullet') line.append(towerStyle(el('span', 'tmark', '• '), 'accent'));
      else if (b.k === 'item') {
        const m = TOWER_LEAD.exec(t + ' ');
        if (m) { line.append(towerStyle(el('span', 'tmark', m[0]), 'accent')); t = t.slice(m[0].length); }
      }
      towerRich(line, t);
      box.append(line);
    });
    return box;
  }

  // An action on the list. Several taps are kept in line, none is dropped: the button says so. Its state
  // is kept by key (taps.js), because the list is drawn again while a request runs.
  function towerAct(body, btn, okTitle, onOk) {
    return tower.work.run(btn.dataset.work, async () => {
      let r;
      try { r = await api('POST', '/api/rc/tower/act', body); } catch (e) {
        const text = (e.message || String(e)) + (e.unsure ? ' — it may have been done: look at the refreshed list first.' : '');
        toast(e.unsure ? 'Not confirmed' : 'Refused', text);
        if (e.unsure) reloadTower();
        throw new Error((e.unsure ? 'Not confirmed: ' : 'Refused: ') + text);
      }
      if (onOk) onOk(r);
      toast(okTitle || 'Done', (r && r.msg) || '');
      tower.localFold.clear();
      reloadTower(); // not waited for: the next one in line may go
      return okTitle || 'Done';
    });
  }
  function towerActBtn(label, cls, key, fn) {
    const b = towerBtn(label, cls, fn);
    b.dataset.work = key;
    b.dataset.label = label;
    paintWork(b);
    return b;
  }
  // One line under what was tapped: what it waits for, or why it did not work.
  function tapNote(parent, node, text, kind, again) {
    let n = node.tapNote;
    if (!text) { if (n) n.hidden = true; return; }
    if (!n) { n = node.tapNote = el('div', 'tap-note'); n.setAttribute('role', 'status'); parent.append(n); }
    n.hidden = false;
    n.className = 'tap-note' + (kind ? ' ' + kind : '');
    if (n.said === text) return;
    n.said = n.textContent = text;
    if (again) n.append(' ', towerBtn('Try again', '', again));
  }
  function paintWork(b) {
    const w = tower.work.get(b.dataset.work), label = b.dataset.label;
    b.disabled = tower.work.busy(b.dataset.work);
    b.classList.toggle('working', !!w && (w.state === 'send' || w.state === 'line'));
    b.textContent = !w || w.state === 'failed' ? label : w.state === 'line' ? label + ': in line' : w.state === 'send' ? label + '…' : '✓ ' + label;
    const row = b.parentNode;
    if (!row || !row.append) return;
    const slow = w && Date.now() - w.at >= DeckTaps.SLOW_MS;
    tapNote(row, b, !w ? '' : w.state === 'failed' ? w.text : slow && w.state !== 'done' ? label + ': ' + waitWord(w.state) : '', w && w.state === 'failed' ? 'err' : '');
  }
  function foldNote(key) {
    const f = tower.folds.get(key), why = tower.folds.note(key);
    if (why) return [why, 'err'];
    if (!f || f.state === 'sent') return ['', ''];
    if (f.state === 'again') return ['No connection, trying again. Tower does not know this yet.', ''];
    return [Date.now() - f.at >= DeckTaps.SLOW_MS ? waitWord('send', true) : '', ''];
  }
  function paintFold(node) {
    const key = node.dataset.key, [text, kind] = foldNote(key);
    tapNote(node, node, text, kind, kind === 'err' ? () => tower.folds.retry(key) : null);
  }
  let tapsTimer = null;
  function paintTaps() {
    $$('#towerList [data-work]').forEach(paintWork);
    $$('#towerList [data-key]').forEach(paintFold);
    clearTimeout(tapsTimer);
    tapsTimer = tower.work.running() || tower.folds.running() ? setTimeout(paintTaps, 500) : null;
  }

  // Folding has no consequence: it is drawn at once and told to tower behind it. A phone that may not
  // act folds for itself only.
  function towerFold(key, want) {
    tower.localFold.delete(key);
    if (texts.get(key) !== 'loading') texts.delete(key);
    if (tower.act) tower.folds.set(key, want);
    else { tower.localFold.set(key, want); redrawFold(key); }
  }
  function redrawFold(key) {
    const old = $$('#towerList [data-key]').find((n) => n.dataset.key === key);
    const it = foldItem(key);
    if (!old || !old.replaceWith || !it || it.kind === 'suggest' || key.startsWith('section:')) { renderTower(true); return; }
    const card = towerItemCard(it), snap = window.DeckDrafts.capture(document.activeElement);
    old.replaceWith(card);
    window.DeckDrafts.restore(card, snap); // the text can come while he types in this very card
    // folded from the button at its end: what is left of it stays in sight
    if (towerFoldedNow(it) && card.getBoundingClientRect().top < $('#screenTower').getBoundingClientRect().top) card.scrollIntoView({ block: 'center' });
    paintTaps();
  }

  function towerBtn(label, cls, fn) {
    const b = el('button', 'tbtn' + (cls ? ' ' + cls : ''), label);
    b.addEventListener('click', (e) => { e.stopPropagation(); fn(b); });
    return b;
  }

  const foldedNow = (key, says) => tower.folds.folded(key, tower.localFold.has(key) ? tower.localFold.get(key) : says);
  function towerFoldedNow(it) { return foldedNow(it.key, it.folded); }

  function towerItemActions(it, card) {
    const row = el('div', 'tactions');
    if (it.kind === 'suggest') {
      if (tower.act) {
        row.append(towerActBtn('Queue with tower', 'tprimary', 'pick:' + it.id, (b) => {
          if (!confirm('Queue "' + (it.title || it.id) + '" with tower?')) return;
          towerAct({ op: 'pick', id: it.id }, b, 'Queued with tower');
        }));
        row.append(towerActBtn('Dismiss', '', 'dismiss:' + it.id, (b) => {
          if (!confirm('Dismiss suggestion ' + it.id + '?')) return;
          towerAct({ op: 'dismiss', id: it.id }, b, 'Dismissed');
        }));
        // same fold record as an ask's Fold, keyed by the suggestion id
        const folded = towerFoldedNow(it);
        row.append(towerBtn(folded ? 'Unfold' : 'Fold', '', () => towerFold(it.key, !folded)));
      }
      row.append(towerBtn('Copy prompt', '', (b) => towerCopy(it.prompt || it.id, b)));
    } else {
      // A sequence ask (the feed's seq block) may be a runner: the sheet's verify decides. A feed that
      // names the source and says null (not compiled from a runner file) gets no offer.
      if (it.kind === 'ask' && runnerUI && it.seq && it.seq.rev && it.seq.source !== null && tower.runMut) {
        row.append(towerBtn('Runner mode…', 'tprimary', () => runnerUI.open(it.id)));
      }
      if ((it.bangs || []).length) row.append(towerBtn('Copy ! lines', '', (b) => towerCopy(it.bangs.join('\n'), b)));
      if (it.copy_text) row.append(towerBtn('Copy text', '', (b) => towerCopy(it.copy_text, b)));
      if (tower.act && it.confirm_ok) {
        const verb = it.kind === 'request' ? 'Confirm done' : 'Close';
        row.append(towerActBtn(verb, 'tprimary', 'close:' + it.key, (b) => {
          if (!confirm(verb + ' ' + it.kind + ' ' + it.id + '?')) return;
          towerAct({ op: 'close', kind: it.kind, id: it.id }, b, 'Closed ' + it.id);
        }));
      }
      if (tower.act && it.fold_ok) {
        row.append(towerBtn('Fold', '', () => towerFold(it.key, true)));
      }
    }
    return row;
  }

  // Why an ask stands where it stands ("Fri 03:15", "2 wait", "harm", "HOLD"), in front of its title.
  function towerReason(reason, hold) {
    const name = hold ? 'st_hold' : reason === 'harm' || reason === 'urgent' ? 'st_urgent' : 'warn';
    return towerStyle(el('span', 'treason' + (hold ? ' thold' : ''), reason + ' · '), name);
  }
  // the same words as the TUI: at most five titles of the work that stands still
  function towerWaits(waits) {
    const cut = (t) => (t.length > 60 ? t.slice(0, 59) + '…' : t);
    return 'Waits for your answer: ' + waits.slice(0, 5).map((t) => cut(String(t))).join('; ') + (waits.length > 5 ? '; +' + (waits.length - 5) + ' more' : '');
  }

  function towerItemCard(it) {
    const folded = it.fold_ok && towerFoldedNow(it);
    const urgent = it.status === 'urgent';
    const card = towerCard(urgent ? 'urgent' : (it.status === 'done' ? 'done' : ''), '');
    card.innerHTML = '';
    card.dataset.key = it.key;
    const head = el('div', 'thead');
    head.append(towerGlyph(it));
    if (folded) {
      head.classList.add('tfoldhead');
      const at = String((it.folded && it.folded.since) || '').slice(11, 16);
      const since = at ? ' (folded ' + at + 'Z)' : '';
      const label = DeckMarkdown.unmarked(it.summary || it.text || it.head);
      if (it.hold) {
        head.classList.add('tholdhead');
        head.append(towerStyle(el('span', 'thold', '▸ ' + (it.reason || 'HOLD') + ' · ' + it.id + ' — ' + DeckMarkdown.unmarked(it.hold) + ' · ' + label + since), 'st_hold'));
      } else {
        head.append(towerStyle(el('span', 'tid', '▸ '), 'dim'));
        if (it.folded && it.folded.why === 'new') head.append(towerStyle(el('span', 'treason', 'NEW · '), 'st_urgent'));
        if (it.reason) head.append(towerReason(it.reason));
        head.append(towerStyle(el('span', 'tid', it.id), 'dim'), el('span', 'tmeta', ' — ' + label + since));
      }
      head.addEventListener('click', () => towerFold(it.key, false));
      card.append(head);
      return card;
    }
    card.classList.add('topen');
    if (it.kind === 'ask') {
      // the TUI's order: reason, tag, id. harm and urgent have their mark in the tag already
      if (it.reason && it.reason !== 'harm' && it.reason !== 'urgent') head.append(towerReason(it.reason, it.hold));
      if (it.tag) head.append(towerStyle(el('b', '', it.tag), it.hold ? 'st_hold' : 'st_urgent'));
      head.append(el('span', 'tid', it.id), el('span', 'tmeta', ' ' + (it.meta || '')));
      card.append(head);
      if (it.hold) card.append(towerStyle(el('div', 'thold tholdline', (it.reason || 'HOLD') + ': ' + DeckMarkdown.unmarked(it.hold)), 'st_hold'));
      if ((it.waits || []).length) card.append(towerStyle(el('div', 'twaits', towerWaits(it.waits)), 'warn'));
      card.append(towerBlocks(it.blocks, it.id, !!(it.seq && it.seq.source)));
      const noText = textNote(it.key); // the list had only the head
      if (noText) card.append(noText);
      const ran = towerRan(it);
      if (ran) card.append(el('div', 'trbrun trb-ok tran', ran));
      const pass = tower.act && askShare(it.id);
      if (pass) card.append(pass);
      const choices = towerChoiceBox(it.id, it);
      if (choices) card.append(choices);
      if (tower.act) card.append(towerReplyBox(it.id));
    } else if (it.kind === 'request') {
      head.append(towerStyle(el('b', '', it.lead + ' '), it.style), el('span', 'tid', '[' + it.id + ']'));
      card.append(head);
      const expanded = tower.open.has(it.key);
      head.dataset.tap = '';
      if (expanded) {
        card.append(towerBlocks(it.blocks));
        if ((it.tail_blocks || []).length) { const t = towerBlocks(it.tail_blocks); t.classList.add('ttail'); card.append(t); }
      } else {
        card.append(towerRich(el('div', 'tbody'), it.text || ''));
        if (it.tail) card.append(towerStyle(el('div', 'tline ttail', '↳ ' + it.tail), 'dim'));
      }
      head.addEventListener('click', () => { if (expanded) tower.open.delete(it.key); else tower.open.add(it.key); renderTower(true); });
    } else if (it.kind === 'suggest') {
      head.append(el('span', 'tid', it.id), el('span', 'tmeta', ' ' + (it.meta ? '[' + it.meta + ']' : '')));
      card.append(head, towerRich(el('div', 'tbody ttitle'), it.title || ''));
      [['why', it.why_blocks], ['action', it.action_blocks]].forEach(([label, bl]) => {
        if (!bl || !bl.length) return;
        const w = el('div', 'twhy'); w.append(towerStyle(el('span', 'tlabel', label), 'accent'), towerBlocks(bl)); card.append(w);
      });
    } else {
      const st = it.status === 'done' ? 'dim' : (urgent ? 'st_urgent' : '');
      head.append(towerStyle(el('span', 'thtext', it.head || it.id), st));
      card.append(head);
      (it.body || []).forEach((bl) => { const b = towerBlocks(bl); b.classList.add('tsub'); card.append(b); });
    }
    const acts = towerItemActions(it, card);
    if (acts.children.length) card.append(acts);
    return card;
  }

  function renderTowerModel(m) {
    const list = $('#towerList');
    list.innerHTML = '';
    const gen = m.generated_at || '';
    const ageMin = Math.round((Date.now() - Date.parse(gen)) / 60000);
    const asOf = $('#towerAsOf');
    if (asOf) { asOf.textContent = towerStamp(gen); asOf.classList.toggle('stale', ageMin > 30); }
    list.append(el('div', 'thint', m.header + (ageMin > 30 ? ' · STALE data' : '')));
    if (!tower.act) list.append(el('div', 'thint', 'Read-only here' + (tower.actReason ? ': ' + tower.actReason : '') + '. Queue / close / fold need an act-capable device token.'));
    towerDraftBox(list);
    m.sections.forEach((sec, n) => {
      if (sec.id === 'backlog' && towerBacklogData(m)) return; // drawn below, with its actions
      if (sec.id === 'gatodo') return; // the TUI's full-view section never belongs on the phone; GA TODO is drawn below
      const key = 'section:' + sec.id;
      const folded = foldedNow(key, sec.folded);
      const hdr = el('div', 'tsechead');
      hdr.append(el('span', 'tnum', n < 9 ? (n + 1) + '· ' : ''), el('span', 'tarrow', folded ? '▸ ' : '▾ '), towerStyle(el('span', 'tsectitle', sec.title), 'sec'), el('span', 'tcount', ' (' + sec.count + ')'));
      if (folded && sec.urgent) hdr.append(towerStyle(el('span', 'tcount', '  !' + sec.urgent + ' urgent'), 'urgent'));
      hdr.dataset.key = key;
      hdr.addEventListener('click', () => towerFold(key, !folded));
      list.append(hdr);
      if (folded) return;
      // folded suggestions (suggested[].folded) hide behind an "N folded" toggle
      const sugFolded = sec.items.filter((it) => it.kind === 'suggest' && towerFoldedNow(it));
      const shown = sec.items.filter((it) => !(it.kind === 'suggest' && towerFoldedNow(it)));
      const nSugFolded = sugFolded.length || (sec.id === 'suggested' && m.counts && Number(m.counts.suggested_folded)) || 0;
      if (!shown.length && !nSugFolded) { list.append(textNote(key) || el('div', 'thint', '(nothing)')); return; }
      let grp = null;
      shown.forEach((it) => {
        if (it.group && it.group !== grp) { grp = it.group; list.append(towerStyle(el('div', 'tgroup', '── ' + grp + ' ──'), 'dim')); }
        list.append(towerItemCard(it));
      });
      if (nSugFolded) {
        const det = document.createElement('details');
        det.className = 'tfolded tsugfolded';
        const sum = document.createElement('summary');
        sum.textContent = nSugFolded + ' folded';
        det.append(sum);
        sugFolded.forEach((it) => det.append(towerItemCard(it)));
        list.append(det);
      }
    });
    renderTowerBacklog(list, m, true);
    renderTowerGatodo(list, m);
    const lg = document.createElement('details');
    lg.className = 'tlegend';
    const sm = document.createElement('summary'); sm.textContent = 'Legend'; lg.append(sm);
    (m.legend || []).forEach((l) => {
      const row = el('div', 'tline');
      row.append(towerStyle(el('span', '', l.glyph + ' '), l.style), document.createTextNode(l.label));
      lg.append(row);
    });
    list.append(lg);
  }

  // --- BACKLOG (tower overview-backlog; helpers in backlog.js) ---
  function towerBacklogData(m) { return window.DeckBacklog ? window.DeckBacklog.section(m) : null; }

  // withActions: the model view (the server validates actions against the model); the legacy
  // overview-only view lists the rows read-only.
  function renderTowerBacklog(list, m, withActions) {
    const B = window.DeckBacklog;
    const sec = towerBacklogData(m);
    if (!sec) return; // older tower: no backlog key, no section
    const hdr = el('div', 'tsechead tbacklog');
    hdr.dataset.key = 'section:backlog';
    hdr.append(el('span', 'tnum', ''), el('span', 'tarrow', tower.backlogOpen ? '▾ ' : '▸ '), towerStyle(el('span', 'tsectitle', sec.title), 'sec'), el('span', 'tcount', ' (' + sec.count + ')'));
    hdr.addEventListener('click', () => { tower.backlogOpen = !tower.backlogOpen; renderTower(true); });
    list.append(hdr);
    if (!tower.backlogOpen) return;
    if (!sec.rows.length) { list.append(el('div', 'thint', '(nothing)')); return; }
    const open = B.openRequestIds(m);
    sec.rows.forEach((row) => list.append(towerBacklogRow(row, B.rowView(row), B.isQueued(row.id, open, tower.backlogQueued), withActions)));
  }

  function towerBacklogRow(row, v, queued, withActions) {
    const B = window.DeckBacklog;
    const card = el('div', 'tcard tbrow' + (queued ? ' done' : ''));
    const head = el('div', 'thead');
    head.append(el('span', 'tmeta tage', v.age + ' '), el('span', 'tid', v.id));
    if (v.goal) head.append(el('span', 'tmeta', ' · ' + v.goal));
    card.append(head, towerRich(el('div', 'tbody ttitle'), v.title));
    if (v.waits) card.append(towerStyle(el('div', 'thint tbwaits', v.waits), 'dim'));
    if (v.notBefore) card.append(towerStyle(el('div', 'thint tbnotbefore', v.notBefore), 'dim'));
    if (queued) { card.append(towerStyle(el('div', 'thint tqueued', 'queued with tower'), 'accent')); return card; }
    if (!withActions || !tower.act) return card;
    const post = (action, b, date) => {
      let body;
      try { body = B.actBody(action, row.id, date); } catch (e) { toast('Defer', e.message || String(e)); return; }
      towerAct(body, b, 'Queued with tower', () => { tower.backlogQueued.add(B.requestId(action, row.id)); tower.backlogDefer = null; tower.backlogDeferDate = ''; });
    };
    if (tower.backlogDefer === row.id) {
      const pr = el('div', 'tactions tbdefer');
      const inp = document.createElement('input');
      inp.type = 'date'; inp.className = 'tdate'; inp.value = tower.backlogDeferDate || B.tomorrow(); inp.min = B.tomorrow(Date.now() - 86400000);
      inp.addEventListener('input', () => { tower.backlogDeferDate = inp.value; });
      pr.append(inp,
        towerActBtn('Defer', 'tprimary', 'defer:' + row.id, (b) => {
          if (!confirm('Defer ' + row.id + ' until ' + inp.value + ' (08:00 UTC)?')) return;
          post('defer', b, inp.value);
        }),
        towerBtn('Cancel', '', () => { tower.backlogDefer = null; tower.backlogDeferDate = ''; renderTower(true); }));
      card.append(pr);
      return card;
    }
    const acts = el('div', 'tactions');
    acts.append(
      towerActBtn('Start', 'tprimary', 'start:' + row.id, (b) => { if (confirm('Start ' + row.id + ' now?')) post('start', b); }),
      towerBtn('Defer…', '', () => { tower.backlogDefer = row.id; tower.backlogDeferDate = ''; renderTower(true); }),
      towerActBtn('Drop', '', 'drop:' + row.id, (b) => { if (confirm('Drop ' + row.id + ' from the backlog?')) post('drop', b); }));
    card.append(acts);
    return card;
  }

  // --- GA TODO (S6; helpers in gatodo.js): the bounded feed block (schema 1 or 2), never the full view ---
  function renderTowerGatodo(list, m) {
    const G = window.DeckGatodo;
    const sec = G ? G.section(m) : null;
    if (!sec) return; // older tower: no ga_todo block, no section
    const hdr = el('div', 'tsechead tgatodo');
    hdr.dataset.key = 'section:gatodo';
    hdr.append(el('span', 'tnum', ''), el('span', 'tarrow', tower.gatodoOpen ? '▾ ' : '▸ '), towerStyle(el('span', 'tsectitle', 'GA TODO'), 'sec'),
      el('span', 'tcount', ' (' + sec.rows.length + (sec.more ? ' + ' + sec.more + ' more' : '') + ')'));
    if (sec.unsupported) hdr.append(el('span', 'tcount stale', '  UNSUPPORTED'));
    else if (sec.stale) hdr.append(el('span', 'tcount stale', '  STALE'));
    if (sec.producerOver) hdr.append(el('span', 'tcount stale', '  over size budget' + (sec.budget.items != null ? ' (' + G.kb(sec.budget.items) + ')' : '')));
    hdr.addEventListener('click', () => { tower.gatodoOpen = !tower.gatodoOpen; renderTower(true); });
    list.append(hdr);
    if (!tower.gatodoOpen) return;
    const b = sec.block;
    if (sec.unsupported) { // refused visibly: no rows, no filter, no actions, nothing of the block is drawn
      list.append(el('div', 'thint stale', 'GA TODO unsupported: ' + G.redact(sec.unsupported) + '. Nothing is shown and actions are off; update the phone app or the feed.'));
      return;
    }
    if (sec.stale) list.append(el('div', 'thint stale', 'GA TODO refused / stale: ' + sec.stale + '. Actions are off until GA refreshes the feed.'));
    list.append(el('div', 'thint', 'Bounded feed: all P0–P2 + up to ' + G.OTHERS_MAX + ' others' + (sec.more ? ' · ' + sec.more + ' more on the laptop TUI' : '') +
      ' · snapshot ' + String(b.source_sha || '?').slice(0, 9) + ' · ' + (b.built_at || '?')));
    if (sec.overBudget) list.append(el('div', 'thint', 'Wire payload ' + G.kib(b.payload_bytes) + ' (target ' + G.kib(b.payload_budget) + ')'));
    if (sec.budget && (sec.budget.shed || sec.producerOver)) {
      // GA's own budget (compact items bytes), a different measure from the wire estimate above
      list.append(el('div', 'thint' + (sec.producerOver ? ' stale' : ''), 'Feed size budget: ' + (sec.budget.shed ? G.shedText(sec.budget.shed) : 'no rows trimmed') +
        (sec.budget.items != null && sec.budget.target != null ? ' · items ' + G.kb(sec.budget.items) + ' of ' + G.kb(sec.budget.target) : '') +
        (sec.producerOver ? ' · OVER even with every detail trimmed' : '')));
    }
    const pend = G.pendingView(b);
    if (pend.length) {
      const det = document.createElement('details');
      det.className = 'tfolded tgapending';
      const sum = document.createElement('summary');
      sum.textContent = 'Pending with tower (' + pend.length + ', applied in this order)';
      det.append(sum);
      pend.forEach((p, i) => det.append(el('div', 'tline', (i + 1) + '. ' + (p.kind === 'start' ? 'start ' : 'priority ') + p.text)));
      list.append(det);
    }
    // Filtering redraws only the rows box, so the focused input (and the iOS keyboard) survives.
    const f = document.createElement('input');
    f.type = 'search'; f.className = 'tdate tgafilter'; f.placeholder = 'Filter GA TODO'; f.value = tower.gatodoFilter;
    const box = el('div', 'tgarows');
    // keys started from this tab count as queued for 15 min (the server's double-tap window),
    // after which the overview's own pending list is the only source
    const now = Date.now();
    tower.gatodoQueued.forEach((at, k) => { if (now - at >= 15 * 60 * 1000) tower.gatodoQueued.delete(k); });
    const queued = G.queuedKeys(b, [...tower.gatodoQueued.keys()]);
    const fill = () => {
      box.innerHTML = '';
      const rows = G.filter(sec.rows, tower.gatodoFilter);
      if (!rows.length) { box.append(el('div', 'thint', '(nothing)')); return; }
      rows.forEach((row) => box.append(towerGatodoRow(row, G.rowView(row, queued), sec, !sec.stale)));
    };
    f.addEventListener('input', () => { tower.gatodoFilter = f.value; fill(); });
    list.append(f, box);
    fill();
  }

  function towerGatodoRow(row, v, sec, fresh) {
    const G = window.DeckGatodo;
    const b = sec.block;
    const open = tower.gatodoExpanded.has(row.key);
    const card = el('div', 'tcard tgarow' + (v.queued ? ' done' : ''));
    const head = el('div', 'thead');
    head.append(el('span', 'tmeta tgaband' + (v.pending ? ' tgapend' : ''), '[' + v.band + (v.pending ? ' pending' : '') + '] '), el('span', 'tid', v.key));
    head.dataset.tap = '';
    head.addEventListener('click', () => { if (open) tower.gatodoExpanded.delete(row.key); else tower.gatodoExpanded.add(row.key); renderTower(true); });
    card.append(head, el('div', 'tbody ttitle', v.title));
    if (v.summary) card.append(el('div', 'thint tgasummary', v.summary));
    card.append(towerStyle(el('div', 'thint', v.state + ' · ' + v.section + ' · ' + v.where), 'dim'));
    if (v.queued) card.append(towerStyle(el('div', 'thint tqueued', 'queued with tower'), 'accent'));
    if (!open) return card;
    if (v.parent || v.wkey) card.append(towerStyle(el('div', 'thint', (v.parent ? 'parent ' + v.parent : '') + (v.wkey ? (v.parent ? ' · ' : '') + v.wkey : '')), 'dim'));
    if (v.chips.length || v.derived || v.metaStale) {
      card.append(towerStyle(el('div', 'thint tgachips', v.chips.join(' · ') + (v.derived ? (v.chips.length ? ' · ' : '') + 'title/summary derived from the text' : '') +
        (v.metaStale ? ((v.chips.length || v.derived) ? ' · ' : '') + 'summary may be stale' : '')), 'dim'));
    }
    if (v.hasSummary && !v.summary) card.append(towerStyle(el('div', 'thint tgasummary', '(no summary)'), 'dim'));
    if (v.bodyHead) card.append(el('pre', 'tgahead', v.bodyHead));
    else card.append(towerStyle(el('div', 'thint tgashed', v.shed ? 'Detail trimmed to fit the feed size budget; the full text is at the source link.' : '(no detail in the feed)'), 'dim'));
    if (v.bodyUrl) {
      const a = el('a', 'tlink', (v.bodyHead ? 'Source at ' : 'Full text at ') + String(b.source_sha || '').slice(0, 9));
      a.href = v.bodyUrl; a.target = '_blank'; a.rel = 'noopener noreferrer';
      card.append(a);
    }
    if (!tower.act || !fresh) return card;
    const go = (body, btn, title, onOk) => towerAct(body, btn, title, onOk);
    if (v.startable && !v.queued) {
      const acts = el('div', 'tactions');
      Object.keys(G.MODES).forEach((mode) => acts.append(towerActBtn(G.MODES[mode], mode === 'implement' ? 'tprimary' : '', 'ga:' + row.key + ':' + mode, (btn) => {
        if (!confirm(G.MODES[mode] + ' ' + row.key + '?\n' + v.title)) return;
        go(G.startBody(row, mode, b), btn, 'Queued with tower', () => tower.gatodoQueued.set(row.key, Date.now()));
      })));
      card.append(acts);
    }
    const pr = el('div', 'tactions tgaprio');
    G.BANDS.forEach((p) => pr.append(towerActBtn(p, v.band === p ? 'tprimary' : '', 'ga:' + row.key + ':' + p, (btn) => {
      if (!confirm('Set ' + row.key + ' to ' + p + ' (end of band)?')) return;
      go(G.prioBody(row, p, b), btn, 'Priority queued with tower');
    })));
    if (v.band !== '—') {
      pr.append(towerActBtn('Clear', '', 'ga:' + row.key + ':clear', (btn) => { if (confirm('Clear the priority of ' + row.key + '?')) go(G.prioBody(row, null, b), btn, 'Priority queued with tower'); }));
      [['↑', -1], ['↓', 1]].forEach(([label, dir]) => {
        const body = G.moveBody(row, dir, sec.rows, b);
        if (body) pr.append(towerActBtn(label, '', 'ga:' + row.key + ':' + dir, (btn) => { if (confirm('Move ' + row.key + (dir < 0 ? ' up' : ' down') + ' in ' + v.band + '?')) go(body, btn, 'Priority queued with tower'); }));
      });
    }
    card.append(pr);
    return card;
  }

  function renderTowerLegacy() {
    const o = tower.data;
    const list = $('#towerList');
    if (!o) return;
    list.innerHTML = '';
    const gen = o.generated_at || '';
    const ageMin = Math.round((Date.now() - Date.parse(gen)) / 60000);
    const asOf = $('#towerAsOf');
    if (asOf) { asOf.textContent = towerStamp(gen); asOf.classList.toggle('stale', ageMin > 30); }
    const c = o.counts || {};
    const head = el('div', 'thint', 'waiting ' + (c.waiting || 0) + (c.waiting_folded ? ' [' + c.waiting_folded + ' folded]' : '') + ' (urgent ' + (c.urgent || 0) + ') · requests open ' + (c.requests_open || 0) + ' · in flight ' + (c.in_flight || 0) + (ageMin > 30 ? ' · STALE data' : ''));
    list.append(head);
    towerDraftBox(list);

    list.append(el('div', 'tsec', '1 · Waiting on you'));
    const waiting = o.waiting || [];
    const seen = new Set(waiting.map((w) => w.id));
    const folded = (o.waiting_folded || []).filter((w) => !seen.has(w.id));
    const nFolded = c.waiting_folded != null ? c.waiting_folded : folded.length;
    const askCard = (w) => {
      const card = towerCard(w.urgent ? 'urgent' : '',
        '<span class="tid">' + esc(w.id) + '</span><span class="tmeta">' + (w.reason && w.reason !== 'urgent' ? esc(w.reason) + ' · ' : '') + (w.urgent ? 'URGENT · ' : '') + esc(w.goal || '-') + ' · open ' + esc(towerAgo(w.opened)) + (w.blocks && w.blocks.length ? ' · blocks ' + esc(w.blocks.join(', ')) : '') + '</span>');
      if (w.hold) card.append(el('div', 'thold tholdline', 'HOLD: ' + DeckMarkdown.unmarked(w.hold) + (w.hold_label ? ' (' + w.hold_label + ')' : '')));
      const body = towerDetail(el('div', 'tbody'), w.detail || w.text || '');
      card.append(body);
      const bodyRow = el('div', 'tcmd');
      const cb = el('button', 'tcopy', 'Copy'); cb.addEventListener('click', () => towerCopy(w.detail || w.text || '', cb));
      bodyRow.append(cb); card.append(bodyRow);
      (w.items || []).forEach((it) => card.append(towerCmdRow(it)));
      const choices = towerChoiceBox(w.id, w);
      if (choices) card.append(choices);
      if (tower.act) card.append(towerReplyBox(w.id));
      return card;
    };
    // Never say "nothing" while the overview counts open asks: folded ones live in waiting_folded.
    if (!waiting.length && !folded.length && !(c.waiting > 0) && !(o.notes || []).length) list.append(el('div', 'thint', 'nothing'));
    waiting.forEach((w) => list.append(askCard(w)));
    if (folded.length || (!waiting.length && c.waiting > 0)) {
      const total = folded.length ? folded.length : c.waiting;
      const det = document.createElement('details');
      det.className = 'tfolded';
      const sum = document.createElement('summary');
      sum.textContent = total + ' waiting (' + (nFolded || total) + ' folded on laptop)';
      det.append(sum);
      folded.forEach((w) => {
        const row = document.createElement('details');
        row.className = 'tfrow';
        const rs = document.createElement('summary');
        rs.innerHTML = (w.reason && w.reason !== 'urgent' ? '<span class="treason' + (w.hold ? ' thold' : '') + '">' + esc(w.reason) + ' · </span>' : '') + '<span class="tid">' + esc(w.id) + '</span> <span class="tmeta">' + (w.urgent ? 'URGENT · ' : '') + esc(oneLine(DeckMarkdown.unmarked(w.text || ''), 90)) + '</span>';
        row.append(rs, askCard(w));
        det.append(row);
      });
      list.append(det);
    }
    if (!tower.act && (waiting.length || folded.length)) list.append(el('div', 'thint', 'Reply from here needs an act-capable device token on this phone' + (tower.actReason ? ' (' + tower.actReason + ')' : '') + '. Copy works for everyone.'));
    (o.notes || []).forEach((n) => list.append(el('div', 'tline', n)));

    list.append(el('div', 'tsec', '2 · What you asked for'));
    const reqs = (o.requests || []);
    if (!reqs.length) list.append(el('div', 'thint', 'no request records yet'));
    reqs.forEach((r) => {
      const line = el('div', 'tline');
      line.innerHTML = '<b>' + esc(r.derived || r.status) + '</b> ' + esc(r.text) + (r.where ? ' <span class="tmeta">↳ ' + esc(r.where) + '</span>' : '') + (r.result ? ' <span class="tmeta">→ ' + esc(r.result) + '</span>' : '');
      list.append(line);
    });

    list.append(el('div', 'tsec', '3 · In flight'));
    const fl = o.in_flight || [];
    if (!fl.length) list.append(el('div', 'thint', 'nothing dispatched'));
    fl.forEach((t) => {
      const runMin = Math.round((Date.now() - Date.parse(t.dispatched_at)) / 60000);
      const card = towerCard(t.overdue ? 'overdue' : '',
        '<span class="tid">' + esc(t.id) + '</span><span class="tmeta">' + esc(t.owner || '?') + ' · ' + (isNaN(runMin) ? '?' : runMin) + ' m' + (t.expected_min ? ' / ' + esc(t.expected_min) + ' m' : '') + (t.eta ? ' · eta ' + esc(t.eta) + (t.eta_step ? ' ' + esc(t.eta_step) : '') : '') + '</span>');
      card.append(towerRich(el('div', 'tbody'), t.title || ''));
      if (t.progress) card.append(el('div', 'thint', '↳ ' + t.progress + (t.progress_at ? ' (' + t.progress_at + ')' : '')));
      list.append(card);
    });

    list.append(el('div', 'tsec', '4 · Finished (last 12 h)'));
    (o.finished || []).slice(0, 12).forEach((f) => {
      const line = el('div', 'tline');
      line.innerHTML = '<span class="tmeta">' + esc(towerAgo(f.done_at)) + ' ago</span> <span class="tid">' + esc(f.id) + '</span> <span class="tmeta">' + esc(f.owner || '') + '</span><br>' + esc(f.evidence || '');
      list.append(line);
    });

    list.append(el('div', 'tsec', '5 · Life'));
    (o.deadlines || []).forEach((d) => {
      const left = d.due ? ((Date.parse(d.due) - Date.now()) / 86400000) : NaN;
      const line = el('div', 'tline');
      line.innerHTML = '<b>' + esc(d.due_text || '') + '</b> ' + (isNaN(left) ? '' : '<span class="tmeta' + (left < 2 ? ' stale' : '') + '">' + (left >= 0 ? 'in ' + left.toFixed(1) + ' d' : (-left).toFixed(1) + ' d ago') + '</span> ') + esc(d.item || '');
      list.append(line);
    });
    renderTowerBacklog(list, o, false);
    renderTowerBadge();
  }
  async function refreshButton(btn, title, work) {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.add('busy');
    btn.setAttribute('aria-busy', 'true');
    try { await work(); toast(title, 'Updated.'); }
    catch (e) { toast(title + ' failed', e.message || String(e)); }
    finally { btn.disabled = false; btn.classList.remove('busy'); btn.setAttribute('aria-busy', 'false'); }
  }
  $('#towerRefresh').addEventListener('click', () => refreshButton($('#towerRefresh'), 'Tower refresh', () => reloadTower(true)));
  $$('.tab').forEach((t) => t.addEventListener('click', () => pickTab(t.dataset.tab)));
  $('#goRefresh').addEventListener('click', () => refreshButton($('#goRefresh'), 'Deck refresh', () => loadSessions(false, true)));

  // ---------------------------------------------------------------------------
  // Inbox: every notification the server recorded, with its full text (the OS
  // notification is a truncated preview). A tapped notification lands on its
  // entry here. Read state is per device: the newest timestamp seen.
  // ---------------------------------------------------------------------------
  const INBOX_SEEN_KEY = 'dr-inbox-seen-at';
  // Kind → label and state hue (same hues as the deck's card rails).
  const INBOX_KIND = {
    approval: ['Approval', 'k-needs'], question: ['Question', 'k-needs'], stall: ['Stalled', 'k-stall'],
    reply: ['Reply', 'k-reply'], error: ['Error', 'k-err'], test: ['Test', ''],
    file: ['File', 'k-reply'], tower: ['Tower', 'k-err'], handin: ['Your face', 'k-needs'],
  };
  const NEEDS_KINDS = new Set(['approval', 'question', 'stall']);
  const inbox = { items: [], loaded: false, focusId: null, openIds: new Set(), openDetails: new Set(), filter: 'all' };

  function inboxSeenAt() { return Number(localStorage.getItem(INBOX_SEEN_KEY) || 0); }
  function inboxUnread(n, seen) { return n.at > seen && !cardResolved(n); }
  function renderInboxBadge() {
    const b = $('#inboxBadge');
    if (!b) return;
    const seen = inboxSeenAt();
    const n = inbox.items.filter((x) => inboxUnread(x, seen)).length;
    b.hidden = n === 0;
    b.textContent = n > 99 ? '99+' : String(n);
  }
  function markInboxSeen() {
    // Max over all entries, not items[0]: items are in arrival order, and a server
    // clock step backwards leaves older entries with a later `at` that items[0].at
    // would never cover (their unread dots would then survive "Mark all read").
    const newest = inbox.items.reduce((m, x) => Math.max(m, x.at || 0), 0);
    if (newest > inboxSeenAt()) localStorage.setItem(INBOX_SEEN_KEY, String(newest));
    renderInboxBadge();
  }
  function isInboxPrompt(n) { return n.kind === 'approval' || n.kind === 'question'; }
  // Cards have final, per-notification verdicts. The row is a separate,
  // ordered projection of the currently displayed prompt, not a verdict.
  const resolvedCards = new Set(), attentionMarks = new Map();
  function cardResolved(n) { return isInboxPrompt(n) && resolvedCards.has(n.id); }
  // Who closed a card, when the server could prove it. "open" is the server's own
  // recent sighting of that prompt and lapses here too, so a phone that was asleep
  // or offline never shows an old card as open.
  const closedBy = new Map(), CARD_FRESH_MS = 40000;
  const CLOSED_LABEL = { phone: 'Answered from the phone', gone: 'Session or pane ended' };
  function cardOpen(n) {
    if (cardResolved(n) || n.state !== 'open' || Math.abs(Date.now() - n.stateAt) >= CARD_FRESH_MS) return false;
    // A newer observation of the session that shows nothing, or another prompt, wins.
    const m = attentionMarks.get(n.sessionId);
    return !(m && m.attentionObs > (n.stateObs || 0) && (!m.needsAttention || m.promptId && m.promptId !== n.promptId));
  }
  function cardStateLabel(n) {
    if (!isInboxPrompt(n)) return '';
    if (cardResolved(n)) return CLOSED_LABEL[closedBy.get(n.id)] || 'No longer open';
    if (!cardOpen(n)) return 'Not confirmed as open';
    const h = n.hold;
    if (!h || h.end || Date.now() >= h.until) return 'Open';
    return h.grant ? 'Tower has this until ' + fmtWhen(h.until) : 'Open, no notification before ' + fmtWhen(h.until);
  }
  // Why a prompt never rang: its push waited, and it was over before that.
  function holdNote(n) {
    const h = n.hold;
    if (!h || !h.end || h.end === 'sent') return '';
    return 'No notification sent: it was over after ' + Math.round((h.after || 0) / 1000) + ' s.' + (h.grant ? ' Tower had it (' + h.grant + ').' : '');
  }
  // true: current; false: superseded; undefined: no usable observation.
  function noteAttention(id, r) {
    if (!id || r?.unavailable || typeof r?.pending !== 'boolean' || !Number.isSafeInteger(r.obs) || r.obs <= 0) return;
    const prev = attentionMarks.get(id);
    if (prev && prev.attentionObs >= r.obs) return prev.attentionObs === r.obs;
    const mark = {
      attentionObs: r.obs, needsAttention: r.pending, promptId: r.promptId || '',
      attentionState: r.pending ? 'pending' : 'none', attentionKind: r.kind || '',
      attentionN: r.n || r.questions?.length || 0,
    };
    attentionMarks.set(id, mark);
    for (const rows of [state.sessions, state.allSessions]) {
      if (rows.has(id)) Object.assign(rows.get(id), mark);
    }
    return true;
  }
  function putRow(rows, fresh) {
    const id = fresh.id;
    const row = DeckThread.mergeSessionRow(rows.get(id), fresh);
    // Old servers have no ordering contract. Display those rows as delivered.
    if (fresh.attentionState) {
      // An unknown row still carries the last definitive value and its obs.
      // Without one there is nothing to compare; preserve any existing mark.
      noteAttention(id, {
        obs: fresh.attentionObs, pending: !!fresh.needsAttention, kind: fresh.attentionKind,
        n: fresh.attentionN, promptId: fresh.promptId,
      });
      Object.assign(row, attentionMarks.get(id));
    }
    rows.set(id, row);
  }
  // Not in the list of this phone: that only says something when the list is newer than the entry, and complete.
  function listed(n) {
    return !n.sessionId || !state.sessions.size || !!lookupSession(n.sessionId) || n.at > listFreshness.at ||
      !!(state.view && state.view.hidden > 0) && !state.showAll && !state.allSessions.size;
  }
  function updateInbox(changed = false) {
    // Don't rebuild the list on every poll while someone is reading it.
    for (const n of inbox.items) {
      const known = listed(n);
      if (n.listed !== known) { n.listed = known; changed = true; }
      const shown = cardStateLabel(n);
      if (n.shown !== shown) { n.shown = shown; changed = true; }
    }
    if (!changed) return;
    renderInboxBadge();
    if (!$('#screenInbox').hidden) renderInbox();
  }
  let inboxRead = 0, appliedInboxRead = 0;
  async function loadInbox(userInitiated = false) {
    const read = ++inboxRead, before = new Set(inbox.items.map(n => n.id)), asked = Date.now();
    updateInbox(); // let an "Open" that is too old lapse now, not after the reply
    try {
      const r = await api('GET', '/api/rc/notifications?limit=200');
      const items = r.notifications;
      for (const n of items) {
        if (n.resolvedObs) resolvedCards.add(n.id);
        if (n.resolvedBy) closedBy.set(n.id, n.resolvedBy);
        n.stateAt = asked - (n.stateAge || 0);
      }
      const render = userInitiated || !inbox.loaded || !!inbox.focusId;
      if (read > appliedInboxRead) {
        appliedInboxRead = read;
        // SSE can deliver a new card while this older body is in flight.
        const ids = new Set(items.map(n => n.id));
        const arrived = inbox.items.filter(n => !before.has(n.id) && !ids.has(n.id));
        // What is on screen now, not when this list was asked for: that decides a redraw.
        const drawn = new Map(inbox.items.map(n => [n.id, n]));
        for (const n of items) ({ listed: n.listed, shown: n.shown } = drawn.get(n.id) || {});
        inbox.items = arrived.concat(items).slice(0, 200);
        inbox.loaded = true;
      }
      updateInbox(render);
    } catch (e) { if (userInitiated) throw e; }
  }
  async function refreshInbox() {
    const [notes, list] = await Promise.allSettled([loadInbox(true), loadSessions(false, true)]);
    const ids = new Set();
    for (const n of inbox.items) {
      if (isInboxPrompt(n) && !cardResolved(n) && n.sessionId && (!list.value || lookupSession(n.sessionId))) ids.add(n.sessionId);
    }
    let error = notes.reason || list.reason;
    if (list.value === false) error ||= new Error('Could not load hidden sessions.');
    const queue = ids.values();
    async function worker() {
      for (const id of queue) {
        try {
          const r = await api('GET', '/api/rc/attention?id=' + encodeURIComponent(id));
          if (noteAttention(id, r) === undefined) throw new Error('Could not verify a pending prompt.');
        } catch (e) { error ||= e; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, ids.size) }, worker));
    renderDeck();
    await loadInbox(true); // collect verdicts even when SSE was lost
    if (error) throw error;
  }
  function addInboxItem(n) {
    if (!n?.id) return;
    if (n.resolvedObs) resolvedCards.add(n.id);
    n.stateAt = Date.now() - (n.stateAge || 0);
    const have = inbox.items.find(x => x.id === n.id);
    if (have) {
      if (n.hold) Object.assign(have, { hold: n.hold, state: n.state, stateObs: n.stateObs, stateAt: n.stateAt });
    } else {
      inbox.items.unshift(n);
      if (inbox.items.length > 200) inbox.items.length = 200;
    }
    updateInbox(true);
  }
  function fmtWhen(ms) {
    const d = new Date(ms);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString()
      ? time
      : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time;
  }
  function dayLabel(ms) {
    const d = new Date(ms);
    const today = new Date();
    const yest = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return 'Today';
    if (d.toDateString() === yest.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  }
  // A session by id from the full list: the filtered view's rows first, then
  // the unfiltered copy (sessions the synced agent-deck filter hides).
  function lookupSession(id) {
    return state.sessions.get(id) || state.allSessions.get(id);
  }
  function inboxBody(n) {
    // Keep the kind and the actual question in history, but a closed card calls to nothing.
    // Not confirmed as open can still be open: that one keeps the call.
    const body = n.body || '';
    return isInboxPrompt(n) && cardResolved(n) ? body.replace(/^(Permission .*) — tap to review$|^(Question waiting) — tap to answer$/, '$1$2') : body;
  }
  // An 'ask' notification is titled "ask: <id>" (tower's ask_notify.py): its buttons come from the ask
  // as it is open now, not from the notification.
  function inboxAsk(n) {
    if (n.kind !== 'ask' || !String(n.title || '').startsWith('ask: ') || !tower.data) return null;
    const id = n.title.slice(5);
    return (tower.data.waiting || []).concat(tower.data.waiting_folded || []).find((w) => w.id === id) || null;
  }
  function inboxChoiceKey() {
    return JSON.stringify(inbox.items.filter((n) => n.kind === 'ask').map((n) => {
      const ask = inboxAsk(n);
      return [n.id, (ask && ask.choices_rev) || '', (ask && ask.detail) || '', !!(choiceStore && choiceStore.supported), tower.act];
    }));
  }
  function inboxChoices(n) {
    const ask = inboxAsk(n);
    const box = ask && towerChoiceBox(ask.id, ask);
    // the question as it stands, when the notification's text is not it
    if (box && ask.text && ask.text.slice(0, 300).trim() !== String(n.body || '').trim()) box.prepend(towerRich(el('div', 'tchoice-ask'), ask.text));
    return box;
  }
  // All of the question, folded: an answer needs more than its first line, and the card is not the Tower tab.
  function inboxDetail(n) {
    const ask = inboxAsk(n);
    if (!ask || !String(ask.detail || '').trim()) return null;
    const box = el('details', 'notif-detail');
    box.open = inbox.openDetails.has(ask.id);
    const head = el('summary', '', 'The whole question');
    box.append(head, towerDetail(el('div', 'notif-detail-text'), ask.detail.trim()));
    box.addEventListener('toggle', () => { if (box.open) inbox.openDetails.add(ask.id); else inbox.openDetails.delete(ask.id); });
    return box;
  }
  async function refreshTowerData(changed = false) {
    if (!tower.enabled) return;
    if (!towerKnown || towerFlight) return changed ? reloadTower() : loadTower();
    if (changed && overviewFlight) await afterTowerRead();
    if (!tower.enabled) return;
    try { await readTowerOverview(); } catch (_) {}
  }

  function renderInbox() { drawInbox(); if (state.wide) paintMarks(); }
  function drawInbox() {
    const list = $('#inboxList');
    if (!list) return;
    const bar = $('#inboxFilter');
    if (bar) $$('.seg-opt', bar).forEach((b) => b.classList.toggle('on', b.dataset.v === inbox.filter));
    inbox.choiceKey = inboxChoiceKey();
    const items = inbox.filter === 'needs' ? inbox.items.filter((n) => NEEDS_KINDS.has(n.kind) && !cardResolved(n)) : inbox.items;
    if (!items.length) {
      list.innerHTML = '<div class="inbox-empty">' + (!inbox.loaded ? 'Loading…'
        : inbox.filter === 'needs' ? 'Nothing waiting on you.' : 'No notifications yet.') + '</div>';
      return;
    }
    const seen = inboxSeenAt();
    const focus = inbox.focusId;
    if (focus) inbox.openIds.add(focus);
    list.innerHTML = '';
    let focusCard = null;
    let day = '';
    for (const n of items) {
      const d = dayLabel(n.at);
      if (d !== day) { day = d; list.appendChild(el('div', 'inbox-day', d)); }
      const handled = cardResolved(n);
      const unread = inboxUnread(n, seen);
      const kind = INBOX_KIND[n.kind] || [n.kind || '', ''];
      const cls = 'card notif' + (unread ? ' unread' : '') + (handled ? ' handled' : '') +
        (inbox.openIds.has(n.id) ? ' open' : '') + (focus === n.id ? ' flash' : '');
      const card = el('div', cls);
      card.dataset.id = n.id;
      if (n.sessionId) card.dataset.session = n.sessionId;
      const known = listed(n);
      card.innerHTML =
        '<div class="card-top">' + (unread ? '<span class="unread-dot" title="Unread"></span>' : '') +
          '<div class="card-title">' + esc(n.title || 'deck-remote') + '</div>' +
          '<div class="card-meta">' + esc(fmtWhen(n.at)) + '</div></div>' +
        '<div class="notif-kind"><span class="kind-chip ' + (isInboxPrompt(n) && handled ? 'k-done' : kind[1]) + '">' + esc(kind[0]) + '</span>' +
          (isInboxPrompt(n) ? '<span class="kind-chip card-state ' + (handled ? 'k-done' : cardOpen(n) ? 'k-needs' : 'k-stall') + '">' + esc(cardStateLabel(n)) + '</span>' : '') + '</div>' +
        (n.file ? '<div class="notif-file"></div>' : '<div class="notif-body">' + renderMarkdown(inboxBody(n)) + '</div>') +
        (holdNote(n) ? '<div class="notif-hold card-meta">' + esc(holdNote(n)) + '</div>' : '') +
        (n.sessionId
          ? '<div class="notif-actions"><button class="notif-open" data-open="' + esc(n.sessionId) + '"' + (known ? '' : ' disabled') + '>' +
            (known ? 'Open session ›' : 'Session no longer listed') + '</button></div>'
          : '');
      if (n.file) $('.notif-file', card).appendChild(DeckSentFile.cardEl(document, n.file, n.sessionId || '', null));
      const detail = inboxDetail(n), choices = inboxChoices(n);
      if (detail) card.append(detail);
      if (choices) card.append(choices);
      card.addEventListener('click', (e) => {
        if (e.target.closest('[data-sf-card]')) return; // the file's own Open (delegated)
        const btn = e.target.closest('[data-open]');
        if (btn) { e.stopPropagation(); during(btn, () => openSession(btn.dataset.open), { say: 'Opening…' }); return; }
        if (e.target.closest('[data-act]')) return; // code-block toolbar
        if (e.target.closest('.notif-detail')) return; // a fold and links of its own
        if (inbox.openIds.has(n.id)) inbox.openIds.delete(n.id); else inbox.openIds.add(n.id);
        card.classList.toggle('open');
      });
      if (focus === n.id) focusCard = card;
      list.appendChild(card);
    }
    if (focusCard) {
      focusCard.scrollIntoView({ block: 'center' });
      inbox.focusId = null;
    } else if (focus && inbox.loaded) {
      inbox.focusId = null; // not in the recorded window (older than the last 200)
    }
  }
  // Read state moves only on an explicit "Mark all read" (or opening an
  // entry's session), not merely by looking at the tab, so unread dots mean
  // something.
  function markAllRead() { markInboxSeen(); renderInbox(); }

  // A tapped notification. Kinds that need an answer (approval/question/stall) go to the
  // session, where the card with the buttons lives; the rest show their inbox entry. Either way
  // an open sheet is closed or replaced first: the sheet overlays every tab, so switching tabs
  // alone left the operator on whichever session they already had open (the tower's), not the
  // one that rang.
  async function openNotification(id, sessionId, kind) {
    if (kind === 'handin') { // what waits for his face stands on top of the Tower tab
      if ($('#sheet')) closeSheet();
      showTab('tower');
      if (handin) handin.show();
      return;
    }
    if (sessionId && NEEDS_KINDS.has(kind)) {
      if (await openSession(sessionId, id)) return;
    }
    if ($('#sheet')) closeSheet();
    inbox.focusId = id || null;
    showTab('inbox');
  }
  // Open a session's sheet. A session that this phone does not have in its list (a cold start, a new
  // session, one that the agent-deck filter hides, another profile) is asked for by its id: a list
  // that is old or did not come says nothing about it. note: the notification that was tapped.
  // false: it is not open, and a card on the screen says why.
  async function openSession(id, note) {
    if (!id) return false;
    dropSeek();
    const row = lookupSession(id);
    if (!row) return seekSession(seek = { id, note, tries: 0, el: null, timer: null, go: null });
    if (!state.sessions.has(id)) putRow(state.sessions, row);
    return showSession(id, note);
  }
  function showSession(id, note) {
    if (!state.wide) showTab('deck'); // on a tablet it lies beside the sessions, over the page he came from
    if (state.openSheetId !== id || !$('#sheet')) openSheet(id);
    if (note) sayClosed(note);
    return true;
  }
  let seek = null; // the session that is being looked for; its card is on the screen
  function dropSeek() {
    if (!seek) return;
    clearTimeout(seek.timer);
    connectionBack.delete(seek.go);
    if (seek.el) seek.el.remove();
    seek = null;
  }
  async function seekSession(f, quiet) {
    const n = ++f.tries;
    clearTimeout(f.timer);
    if (!quiet) paintSeek(f, { busy: true, title: 'Opening the session…', text: 'Asking ' + hostName() + ' for it.' });
    let row = null, profile = '', err = null;
    try {
      const r = await api('GET', '/api/rc/status?id=' + encodeURIComponent(f.id));
      row = r && r.session; profile = (r && r.profile) || '';
      if (!row) err = new Error('no answer about this session'); // an older server
    } catch (e) { err = e; }
    if (seek === f && err && err.status !== 401 && (err.status || !connection.offline) && !(err.data && err.data.gone)) {
      try { // the last list that the server made may have it
        const r = await api('GET', '/api/rc/sessions?all=1');
        row = ((r && r.sessions) || []).find((x) => x.id === f.id) || null;
      } catch (_) {}
    }
    if (seek !== f) return true; // he went on to something else, or another try found it
    if (row) {
      dropSeek();
      if (profile && CURRENT_PROFILE && profile !== CURRENT_PROFILE) {
        onProfileChange(profile);
        renderProfileSelector();
        toast('Profile: ' + profile, 'This session belongs to it.');
      }
      putRow(state.sessions, row);
      return showSession(f.id, f.note);
    }
    if (n !== f.tries) return false; // a newer try is under way
    const s = DeckRecovery.seekState(err, connectionNow(), listFreshness, tower.host);
    paintSeek(f, s);
    if (s.gone && f.note) sayClosed(f.note);
    if (s.again) {
      connectionBack.delete(f.go);
      f.go = () => { if (seek === f) seekSession(f, true); };
      connectionBack.add(f.go);
      f.timer = setTimeout(f.go, 5000);
    }
    return false;
  }
  function paintSeek(f, s) {
    if (!f.el) {
      f.el = el('div', 'seek');
      f.el.setAttribute('role', 'status');
      const x = el('button', 'seek-x', '×');
      x.type = 'button'; x.setAttribute('aria-label', 'Close');
      x.addEventListener('click', dropSeek);
      const acts = connActs(() => seekSession(f, true));
      f.el.append(x, el('div', 'pt-title'), el('div', 'pt-body'), acts);
      document.body.appendChild(f.el);
    }
    $('.pt-title', f.el).textContent = s.title;
    $('.pt-body', f.el).textContent = s.text;
    $('.conn-acts', f.el).hidden = !s.again;
    $('.conn-ts', f.el).hidden = !s.away || !onIOS;
  }
  // A question that was tapped after it was closed: say so, over whatever is open now.
  async function sayClosed(note) {
    const entry = () => inbox.items.find((n) => n.id === note && isInboxPrompt(n));
    if (!entry() || !cardResolved(entry())) await loadInbox();
    const n = entry();
    if (!n || !cardResolved(n)) return;
    const by = closedBy.get(n.id);
    toast(by === 'phone' ? 'Already answered from the phone' : 'This question is no longer open',
      (n.title ? n.title + ': ' : '') + (by === 'phone' ? 'nothing left to do.' : by === 'gone' ? 'its session or pane ended.' : 'it was answered somewhere else, or it went away by itself.'));
  }
  $('#inboxRefresh').addEventListener('click', () => refreshButton($('#inboxRefresh'), 'Inbox refresh', refreshInbox));
  $('#inboxMarkRead').addEventListener('click', () => markAllRead());
  $$('#inboxFilter .seg-opt').forEach((b) => b.addEventListener('click', () => { inbox.filter = b.dataset.v; renderInbox(); }));
  $('#inboxList').addEventListener('click', onCodeAction);

  // ---------------------------------------------------------------------------
  // Toast (foreground notify + errors)
  // ---------------------------------------------------------------------------
  let toastTimer = null;
  function toast(title, body, onTap) {
    const old = $('.toast');
    if (old) old.remove();
    const t = el('div', 'toast');
    t.innerHTML =
      '<div class="pt-head"><span class="pt-ico">d</span> DECK-REMOTE · now</div>' +
      '<div class="pt-title">' + esc(title) + '</div>' +
      (body ? '<div class="pt-body">' + esc(body) + '</div>' : '');
    if (onTap) { t.dataset.tap = ''; t.addEventListener('click', () => { t.remove(); onTap(); }); }
    document.body.appendChild(t);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.remove(), 5000);
  }

  // ---------------------------------------------------------------------------
  // Dashboard render
  // ---------------------------------------------------------------------------
  function groupKey(s) {
    // Prefer explicit group; fall back to the leading path segment as a tree.
    if (s.group) return s.group;
    if (s.path) {
      const parts = s.path.replace(/^~\/?/, '').split('/').filter(Boolean);
      if (parts.length >= 2) return parts.slice(0, -1).join(' / ');
      if (parts.length === 1) return parts[0];
    }
    return 'ungrouped';
  }

  function replyLine(s) {
    // Hero detail = the session's real last reply (one-line preview).
    // Prefer a fresher reply we've already seen this session, else the
    // backend-provided lastReply. May be empty for non-Claude / unavailable.
    const pend = state.pending.get(s.id);
    if (pend) return pend.ctx ? 'working… ' + pend.ctx : 'working…';
    const conv = state.convos.get(s.id);
    if (conv && conv.length) {
      for (let i = conv.length - 1; i >= 0; i--) {
        if (conv[i].role === 'reply' && conv[i].content) return oneLine(conv[i].content, 200);
      }
    }
    return oneLine(s.lastReply || '', 200);
  }

  function oneLine(s, max) {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    const m = max || 64;
    return t.length > m ? t.slice(0, m - 1) + '…' : t;
  }

  // Defensive client guard: the server sanitizes reply content (cleanReplyContent),
  // but if a raw/structured payload (a serialized tool_use block or a literal JSON
  // array of content blocks) ever slips through, never render it verbatim. Only an
  // Anthropic content-block payload (typed blocks) is reduced to its text (or ''
  // when text-less); plain text, malformed JSON, and genuine JSON the model itself
  // produced ([1,2,3], {"foo":"bar"}) are returned unchanged so a real answer is
  // never blanked.
  function looksLikeContentBlocks(v) {
    if (Array.isArray(v)) {
      return v.length > 0 && v.every((el) => el && typeof el === 'object' && !Array.isArray(el) && 'type' in el);
    }
    return !!v && typeof v === 'object' && 'type' in v;
  }
  function cleanReplyContent(s) {
    const str = String(s || '');
    const t = str.trim();
    if (!t || (t[0] !== '{' && t[0] !== '[')) return str;
    let v;
    try { v = JSON.parse(t); } catch (e) { return str; } // malformed: leave as-is
    if (!looksLikeContentBlocks(v)) return str; // genuine JSON answer — keep verbatim
    const blocks = Array.isArray(v) ? v : [v];
    const out = [];
    for (const b of blocks) {
      if (b && typeof b === 'object' && b.type === 'text' && b.text) out.push(b.text);
    }
    return out.join('\n').trim();
  }

  const STALE_S = 86400; // 24h — older groups default to collapsed.

  // Relative-age label from a unix-seconds timestamp. "now" when working,
  // "—" when never (0/absent), else compact "5m" / "3h" / "7d ago".
  function relAge(lastActivity, working) {
    if (working) return 'now';
    const t = Number(lastActivity) || 0;
    if (!t) return '—';
    const ageS = Date.now() / 1000 - t;
    if (ageS < 60) return 'now';
    if (ageS < 3600) return Math.floor(ageS / 60) + 'm';
    if (ageS < 86400) return Math.floor(ageS / 3600) + 'h';
    return Math.floor(ageS / 86400) + 'd ago';
  }

  // Needs-attention sessions outrank working sessions, then recency.
  function groupRecency(list) {
    let anyWorking = false;
    let needsAttention = false;
    let max = 0;
    for (const s of list) {
      if (s.working) anyWorking = true;
      if (s.needsAttention) needsAttention = true;
      const t = Number(s.lastActivity) || 0;
      if (t > max) max = t;
    }
    return { working: anyWorking, needsAttention, recency: needsAttention ? Infinity : (anyWorking ? Number.MAX_VALUE : max), last: max };
  }

  // Effective collapsed state: a working group is never collapsed; a manual
  // override wins; otherwise default-collapse only when stale (>24h).
  function isGroupCollapsed(name, info) {
    if (info.working || info.needsAttention) return false;
    if (Object.prototype.hasOwnProperty.call(collapseOverrides, name)) {
      return !!collapseOverrides[name];
    }
    return info.last > 0 ? (Date.now() / 1000 - info.last) > STALE_S : true;
  }

  // A currentTool starting with "Task(" means a subagent — relabel it for humans.
  function toolLabel(tool) {
    const t = String(tool || '').trim();
    if (!t) return '';
    if (/^Task\(/.test(t)) return 'subagent: ' + t.replace(/^Task\(\s*/, '').replace(/\)\s*$/, '');
    return t;
  }

  // The deck leads with state, not the tree: Needs you → Working → Recent
  // (active in the last RECENT_S) → the rest in their folded tree groups.
  const RECENT_S = 86400;

  function deckSection(deck, title, list, cls) {
    if (!list.length) return;
    const sec = el('section', 'deck-section' + (cls ? ' ' + cls : ''));
    const head = el('div', 'section-head');
    head.innerHTML = '<span class="section-title">' + esc(title) + '</span><span class="count">' + list.length + '</span>';
    sec.appendChild(head);
    list.forEach((s) => sec.appendChild(cardEl(s)));
    deck.appendChild(sec);
  }

  // The list mirrors the agent-deck TUI's filter (% open, * today, …); the
  // chip names it and lets this visit show everything instead.
  function viewChip(deck) {
    const v = state.view || {};
    if (!v.label) return;
    const chip = el('div', 'view-chip');
    const txt = state.showAll
      ? 'Showing all · agent-deck view is ' + esc(v.label)
      : esc(v.label) + ' · from agent-deck' + (v.hidden ? ' · ' + v.hidden + ' hidden' : '');
    chip.innerHTML = '<span>' + txt + '</span><button type="button" class="view-chip-btn">' + (state.showAll ? 'Use filter' : 'Show all') + '</button>';
    $('button', chip).addEventListener('click', (e) => { state.showAll = !state.showAll; during(e.currentTarget, () => loadSessions(false), { say: 'Loading…' }); });
    deck.appendChild(chip);
  }

  function renderDeck() { drawDeck(); if (state.wide) paintMarks(); }
  function drawDeck() {
    const deck = $('#deck');
    const all = Array.from(state.sessions.values());

    if (!all.length && state.view && state.view.hidden) {
      deck.innerHTML = '';
      viewChip(deck);
      const ph = el('div', 'placeholder');
      ph.textContent = 'No sessions match the agent-deck filter.';
      deck.appendChild(ph);
      return;
    }

    if (!all.length) {
      deck.innerHTML = '';
      const ph = el('div', 'placeholder');
      ph.innerHTML = '<div class="big">🌙</div>No sessions yet.<br>Start one in agent-deck and it shows up here.';
      deck.appendChild(ph);
      return;
    }

    deck.innerHTML = '';
    viewChip(deck);
    const byTitle = (a, b) => (a.title || a.id).localeCompare(b.title || b.id);
    const byRecent = (a, b) => (Number(b.lastActivity) || 0) - (Number(a.lastActivity) || 0) || byTitle(a, b);
    const cut = Date.now() / 1000 - RECENT_S;
    const needs = all.filter((s) => s.needsAttention).sort(byRecent);
    const working = all.filter((s) => !s.needsAttention && s.working).sort(byTitle);
    const recent = all.filter((s) => !s.needsAttention && !s.working && (Number(s.lastActivity) || 0) > cut).sort(byRecent);
    const placed = new Set(needs.concat(working, recent).map((s) => s.id));
    const older = all.filter((s) => !placed.has(s.id));

    deckSection(deck, 'Needs you', needs, 'sec-needs');
    deckSection(deck, 'Working', working, 'sec-work');
    deckSection(deck, 'Recent', recent);
    if (!older.length) return;
    if (placed.size) {
      const head = el('div', 'section-head older-head');
      head.innerHTML = '<span class="section-title">Older</span><span class="count">' + older.length + '</span>';
      deck.appendChild(head);
    }

    // Older: by tree/group, folded by default (stale), as before.
    const groups = new Map();
    older.forEach((s) => {
      const k = groupKey(s);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(s);
    });

    // Precompute per-group recency so we can sort and label headers.
    const meta = new Map(); // name -> {info, list}
    groups.forEach((list, k) => {
      const sorted = list.slice().sort(byTitle);
      meta.set(k, { info: groupRecency(sorted), list: sorted });
    });

    // Ordering: by activity (most-recent first, "never" last) when the pref is
    // ON; else alphabetical. Ties break alphabetically.
    let keys = Array.from(groups.keys());
    if (prefs.sortGroupsByActivity) {
      keys.sort((a, b) => {
        const rb = meta.get(b).info.recency, ra = meta.get(a).info.recency;
        if (rb !== ra) return rb - ra;
        return a.localeCompare(b);
      });
    } else {
      keys.sort((a, b) => a.localeCompare(b));
    }

    keys.forEach((k) => {
      const { info, list } = meta.get(k);
      const collapsed = isGroupCollapsed(k, info);

      const grp = el('div', 'group' + (collapsed ? ' collapsed' : ''));
      const head = el('div', 'group-head');
      head.setAttribute('role', 'button');
      head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      const age = relAge(info.last, info.working);
      head.innerHTML =
        '<span class="chev">' + (collapsed ? '▸' : '▾') + '</span>' +
        '<span class="tree">' + esc(k) + '</span>' +
        '<span class="age">' + esc(age) + '</span><span class="count">' + list.length + '</span>';
      head.addEventListener('click', () => toggleGroup(k, info));
      grp.appendChild(head);
      if (!collapsed) list.forEach((s) => grp.appendChild(cardEl(s)));
      deck.appendChild(grp);
    });
  }

  // Tap a header to expand/collapse. Records a manual override (overriding the
  // stale default). A working group can't be collapsed.
  function toggleGroup(name, info) {
    const nowCollapsed = isGroupCollapsed(name, info);
    if (!nowCollapsed && (info.working || info.needsAttention)) return;
    collapseOverrides[name] = !nowCollapsed;
    saveCollapse(collapseOverrides);
    renderDeck();
  }

  // Per-session "last looked at" (unix s), for the new-reply dot. A session
  // seen for the first time counts as read up to its current activity.
  const SEEN_KEY = 'deckRemote.lastSeen';
  const lastSeen = (() => { try { return JSON.parse(localStorage.getItem(SEEN_KEY)) || {}; } catch (_) { return {}; } })();
  function saveSeen() { try { localStorage.setItem(SEEN_KEY, JSON.stringify(lastSeen)); } catch (_) {} }
  function markSeen(id) { lastSeen[id] = Date.now() / 1000; saveSeen(); }
  function hasNewReply(s) {
    const t = Number(s.lastActivity) || 0;
    if (!t || s.working) return false;
    if (!(s.id in lastSeen)) { lastSeen[s.id] = t; saveSeen(); return false; }
    return t > lastSeen[s.id];
  }

  // One state per card, one hue per state (left rail): needs you (orange),
  // stalled (yellow), working (blue), new reply (green dot). Idle: no colour.
  function cardState(s) {
    if (s.needsAttention) return 'st-needs';
    if (s.working && s.stalled) return 'st-stall';
    if (s.working) return 'st-work';
    return '';
  }

  function cardEl(s) {
    const st = cardState(s);
    const card = el('div', 'card' + (st ? ' ' + st : ''));
    card.dataset.id = s.id;

    // Title row: title + state (needs-you chip or new-reply dot).
    const top = el('div', 'card-top');
    top.appendChild(el('div', 'card-title', s.title || s.id));
    if (s.needsAttention) top.appendChild(el('span', 'attention-chip', DeckThread.attentionChipLabel(s)));
    else if (hasNewReply(s)) {
      const dot = el('span', 'new-dot');
      dot.title = 'New reply';
      top.appendChild(dot);
    }
    card.appendChild(top);

    // One meta line: harness · group · age.
    const meta = el('div', 'card-meta');
    const age = relAge(s.lastActivity, s.working);
    meta.appendChild(el('span', 'card-meta-text', [s.tool || 'agent', groupKey(s), age === '—' ? '' : age].filter(Boolean).join(' · ')));
    const ctxHTML = DeckPulse.ctxMini(s.ctx);
    if (ctxHTML) meta.insertAdjacentHTML('beforeend', ctxHTML);
    card.appendChild(meta);

	if (s.subagents) {
	  const badge = el('div', 'card-subagents', DeckSubagents.badge(s.subagents));
	  badge.hidden = !badge.textContent;
	  card.appendChild(badge);
	}

    // Live activity takes over the hero detail while the agent is working;
    // otherwise we fall back to the dim one-line last-reply preview.
    if (s.working) {
      const act = el('div', 'card-activity' + (s.stalled ? ' stalled' : ''));
      // Stalled: the spinner is frozen (no progress across polls). Keep showing
      // it's "working" but mark it so a frozen agent doesn't read as live.
      const spin = s.stalled ? '<span class="stall-dot">⚠</span>' : '<span class="spin"></span>';
      const label = s.stalled ? (esc(s.activity || 'Working…') + ' <span class="stall-tag">stalled</span>')
                              : esc(s.activity || 'Working…');
      act.innerHTML = spin + '<span class="act-text">' + label + '</span>';
      card.appendChild(act);
      const toolText = toolLabel(s.currentTool);
      if (toolText) card.appendChild(el('div', 'card-tool', oneLine(toolText, 72)));
    } else {
      const reply = replyLine(s);
      const r = el('div', 'card-reply' + (reply ? '' : ' empty'), reply || 'No reply yet');
      card.appendChild(r);
    }

    card.addEventListener('click', () => pickSession(s.id));
    return card;
  }

  // ---------------------------------------------------------------------------
  // Action sheet (detail / approve)
  // ---------------------------------------------------------------------------
  function closeSheet() {
    stopActivityPoll(); // stop the live-activity poll so it doesn't leak
    if (state.openSheetId) markSeen(state.openSheetId); // replies read while open
    // Detach the convo scroll listener and clear any in-flight paging flag so a
    // fetch settling after close doesn't touch a stale DOM.
    const convoEl = $('#convo');
    if (convoEl && state.convoScrollHandler) convoEl.removeEventListener('scroll', state.convoScrollHandler);
    state.convoScrollHandler = null;
    // Detach the swipe-dismiss listeners so they can't fire on a stale sheet.
    if (state.swipeTeardown) { state.swipeTeardown(); state.swipeTeardown = null; }
    const hs = state.openSheetId && state.history.get(state.openSheetId);
    if (hs) hs.loading = false;
    // Drop live-sync bookkeeping for the closing sheet so a reconcile settling
    // after close can't touch a stale thread, and the next open starts clean.
    if (state.openSheetId) {
      state.lastWorking.delete(state.openSheetId);
      state.reconciling.delete(state.openSheetId);
    }
    const scrim = $('#scrim');
    const sheet = $('#sheet');
    if (scrim) scrim.remove();
    const field = state.wide && $('#composerInput');
    if (field && field.value && $('.send-btn', sheet).getAttribute('aria-busy') !== 'true') unsent.set(state.openSheetId, field.value); // not one that is on its way
    if (sheet) sheet.remove();
    state.openSheetId = null;
    layers();
    applyViewport(); // release modal keyboard layout even if iOS omits its final resize
    // remove session deep-link param
    const url = new URL(location.href);
    if (url.searchParams.has('session')) {
      url.searchParams.delete('session');
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
  }

  // Detail-first: the sheet ALWAYS opens in detail mode. The Approve panel is
  // an embedded section, shown only when /api/rc/permission reports a real
  // pending dialog — never inferred from status.
  // iOS doesn't shrink the layout viewport for the on-screen keyboard: the
  // full-height sheet stayed put and the page scrolled the composer into
  // view, pushing the header off screen. Size the open sheet to the visual
  // viewport instead, so the header stays and the composer sits on the
  // keyboard.
  //
  // In the home-screen app innerHeight shrinks with the keyboard (device overlay
  // 13:36Z: innerH 447, clientH 793, vv 449), so the old vv < innerHeight - 120
  // test never fired, the 100lvh pin stayed on and the 852pt sheet ran 59pt past
  // the visible area. Detection is in viewport.js. vv.height already stops at the
  // keyboard (vv bottom 449 = accessory-bar backing), so the sheet takes it
  // VERBATIM: the old localStorage "kb pad" allowance (default 0, adjustable
  // from the debug chip, clamped 0..120) was itself what reopened a ~150px dead
  // band under the composer with the tab bar showing through into the keys
  // (phone screenshot 2026-10-24). No hand-tuned offsets anymore.
  function applyViewport() {
    const vv = window.visualViewport;
    const sheet = $('#sheet');
    // This is the modal composer's layout, not a global keyboard lock. Tower's
    // inline reply must never hide navigation, even when iOS leaves stale viewport
    // metrics after dismissal. Closing the sheet also releases this state.
    // Focus can move to Send / a photo control before iOS closes its keyboard.
    // Clearing kb on blur moves the hit target between pointer-down and click.
    // The visual viewport (including the native accessory bar) owns geometry;
    // wait for its resize to restore the full-height sheet.
    const kb = !!(sheet && vv) && DeckViewport.keyboardUp(vv, window.innerHeight, document.documentElement.clientHeight);
    const was = document.documentElement.classList.contains('kb');
    document.documentElement.classList.toggle('kb', kb);
    if (!sheet) return;
    // Keyboard-up .sheet is document-positioned, not a separately panned
    // fixed layer. Seed it at pageTop; subsequent pans start from the actual
    // position rather than moving the focused field away and back every time.
    if (!kb) sheet.style.top = '';
    else if (!sheet.style.top) sheet.style.top = Math.max(0, vv.pageTop ?? vv.offsetTop) + 'px';
    sheet.style.height = kb ? Math.max(0, vv.height) + 'px' : '';
    sheet.style.bottom = kb ? 'auto' : '';
    // The inline top above is only right while iOS's pan and the last
    // visualViewport event agree; when they do not the whole sheet is painted
    // too high or low (clock over the title, list under the composer, caret
    // one line below its text). Measure where it is actually painted against
    // the painted top of the visible area (same frame: see visibleTop) and
    // correct once. Skipped while a swipe/slide transform is on the sheet.
    if (kb && getComputedStyle(sheet).transform === 'none') {
      const want = DeckViewport.sheetTop(parseFloat(sheet.style.top) || 0, sheet.getBoundingClientRect().top,
        DeckViewport.visibleTop(vv, document.documentElement.getBoundingClientRect().top));
      if (want !== (parseFloat(sheet.style.top) || 0)) sheet.style.top = want + 'px';
    }
    const composer = $('.composer', sheet);
    if (composer && composer.refit && !(vv && vv.scale > 1.01)) composer.refit(); // a pinch is no keyboard
    // Snap to the tail only when the keyboard appears (the thread shrinks); on
    // dismiss the thread just grows, and snapping would throw away the scroll
    // position that dragging the thread (which blurs the composer) was after.
    if (kb && !was) {
      const convo = $('#convo');
      if (convo) convo.scrollTop = convo.scrollHeight;
    }
  }
  // iOS pans/resizes in stages and does not always fire a final visualViewport
  // event once the keyboard has settled, so re-derive the geometry a few times
  // after every trigger. Leave the native selection (including its direction
  // and any active IME composition) alone while adjusting the sheet.
  let settleTimers = [];
  function settleViewport() {
    applyViewport();
    settleTimers.forEach(clearTimeout);
    settleTimers = [100, 300, 600].map(ms => setTimeout(applyViewport, ms));
  }
  document.addEventListener('focusout', () => setTimeout(applyViewport, 0));
  document.addEventListener('focusin', settleViewport);
  window.addEventListener('scroll', applyViewport, { passive: true });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', settleViewport);
    window.visualViewport.addEventListener('scroll', applyViewport);
  }

  // Temporary layout readout for the band under the composer that only shows
  // on the phone (home-screen app): viewport sizes, resolved safe-area insets
  // and the bottom edge of every box between the composer and the screen
  // bottom. On with ?debug=layout or Settings ▸ Layout debug overlay.
  let layoutDebugTimer = 0;
  function layoutDebugText() {
    const r = (n) => Math.round(n * 10) / 10;
    const probe = document.querySelector('.dbg-probe') || document.body.appendChild(el('div', 'dbg-probe'));
    const ps = getComputedStyle(probe);
    const vv = window.visualViewport;
    const lvh = document.querySelector('.dbg-lvh') || document.body.appendChild(el('div', 'dbg-lvh'));
    const lines = [
      'screen ' + screen.width + 'x' + screen.height + ' dpr ' + devicePixelRatio,
      '100lvh ' + r(lvh.getBoundingClientRect().height) + ' (want = screen ' + screen.height + ')',
      'innerH ' + innerHeight + ' docClientH ' + document.documentElement.clientHeight +
        ' vv ' + (vv ? r(vv.height) + ' off ' + r(vv.offsetTop) + ' pageTop ' + r(vv.pageTop) : 'none') +
        ' scrollY ' + r(scrollY),
      'safe top ' + ps.paddingTop + ' bottom ' + ps.paddingBottom,
      'standalone ' + matchMedia('(display-mode: standalone)').matches + ' navStandalone ' + !!navigator.standalone,
      'kb ' + document.documentElement.classList.contains('kb') + ' (standalone ' + isStandalone() + ')' +
        (vv ? ' vv bottom ' + r(vv.offsetTop + vv.height) : ''),
      'html.class "' + document.documentElement.className + '"',
      '#sheet style "' + (($('#sheet') && $('#sheet').getAttribute('style')) || '') + '"',
    ];
    for (const s of ['html', 'body', '#app', '#sheet', '.composer-wrap', '.composer', '#composerInput']) {
      const e = document.querySelector(s);
      if (!e) { lines.push(s + ' -'); continue; }
      const b = e.getBoundingClientRect(), cs = getComputedStyle(e);
      lines.push(s + ' top ' + r(b.top) + ' bottom ' + r(b.bottom) + ' h ' + r(b.height) + ' padB ' + cs.paddingBottom);
    }
    lines.push(navigator.userAgent.replace(/^.*?\(([^)]*)\).*$/, '$1'));
    lines.push(new Date().toISOString().slice(11, 19) + 'Z');
    return lines.join('\n');
  }
  // A small chip on the right edge, collapsed by default; tapping the chip
  // expands the readout, the x closes it AND turns the setting off. Only the
  // chip bar takes taps (the readout itself is pointer-events:none), so it can
  // never block the tab bar, top bar or composer.
  function layoutDebug(on) {
    let box = document.querySelector('.dbg-layout');
    clearInterval(layoutDebugTimer);
    if (!on) { if (box) box.remove(); return; }
    if (!box) {
      box = el('div', 'dbg-layout');
      const bar = el('div', 'dbg-bar');
      const chip = el('button', 'dbg-chip', '📐 layout');
      chip.type = 'button';
      chip.addEventListener('click', () => {
        const open = box.classList.toggle('open');
        chip.textContent = open ? '📐 hide' : '📐 layout';
        if (open) box.querySelector('.dbg-text').textContent = layoutDebugText();
      });
      const x = el('button', 'dbg-x', '×');
      x.type = 'button';
      x.setAttribute('aria-label', 'Close layout debug');
      x.addEventListener('click', () => {
        prefs.debugLayout = false;
        savePrefs(prefs);
        const tg = document.querySelector('.toggle[data-pref="debugLayout"]');
        if (tg) tg.classList.remove('on');
        layoutDebug(false);
      });
      bar.append(chip, x);
      box.append(bar, el('pre', 'dbg-text'));
      document.body.appendChild(box);
    }
    const tick = () => { if (box.classList.contains('open')) box.querySelector('.dbg-text').textContent = layoutDebugText(); };
    layoutDebugTimer = setInterval(tick, 1000);
  }
  if (new URLSearchParams(location.search).get('debug') === 'layout') { prefs.debugLayout = true; savePrefs(prefs); }
  layoutDebug(!!prefs.debugLayout);

  function openSheet(id) {
    const s = state.sessions.get(id);
    if (!s) return;

    dropSeek(); // he opened something himself
    if ($('#sheet')) closeSheet();
    state.openSheetId = id;
    startLook(id);
    markSeen(id);

    const scrim = el('div', 'scrim');
    scrim.id = 'scrim';
    scrim.addEventListener('click', closeSheet);
    document.body.appendChild(scrim);

    const sheet = el('div', 'sheet');
    sheet.id = 'sheet';
    document.body.appendChild(sheet);
    // The deck remains behind the modal sheet during viewport pans. It must
    // neither receive stray touches nor participate in keyboard focus traversal.
    layers();

    sheet.innerHTML = sheetHeadHTML(s);
    buildDetailSheet(sheet, s);
    if (unsent.has(id)) { $('#composerInput').value = unsent.get(id); unsent.delete(id); $('.composer', sheet).updateSend(); }
    applyViewport();
  }

  // Context bar + the quota of the session's account, under the sheet title.
  function sheetPulseHTML(s) {
    return DeckPulse.ctxFull(s.ctx) + DeckPulse.quotaInline(DeckPulse.quotaFor(state.quota));
  }

  // The 20 s list refresh keeps an open sheet's meters current.
  function refreshSheetPulse() {
    const box = $('#sheetPulse');
    const s = box && state.openSheetId && state.sessions.get(state.openSheetId);
    if (s) box.innerHTML = sheetPulseHTML(s);
  }

  // Account quota (week + 5h), pinned under the deck title; hidden without data.
  function renderQuota() {
    const box = $('#quotaStrip');
    if (!box) return;
    const html = DeckPulse.quotaStrip(state.quota, Date.now());
    box.innerHTML = html;
    box.hidden = !html;
  }

  function sheetHeadHTML(s) {
    // Open the embedded xterm.js terminal page in the same window: an installed
    // iOS PWA opens target=_blank in a separate browser context whose storage
    // lacks the token. Same-origin, so terminal.html reads the token from
    // localStorage; it is deliberately not put in the URL.
    const termURL = '/terminal.html?id=' + encodeURIComponent(s.id);
    // The terminal is reverse-proxied to ONE agent-deck web bound to PROXY_PROFILE,
    // so it can't follow the profile selector. Disable + annotate it honestly when
    // the selected profile differs (rather than opening a terminal for a session
    // the proxy can't see).
    const termOff = CURRENT_PROFILE && PROXY_PROFILE && CURRENT_PROFILE !== PROXY_PROFILE;
    const termLink = termOff
      ? '<a class="sheet-term disabled" title="Terminal only available for the \'' + esc(PROXY_PROFILE) + '\' profile" aria-disabled="true"><svg class="ico" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 10l3 2-3 2M12 15h5"/></svg></a>'
      : '<a class="sheet-term" title="Open full web terminal" aria-label="Terminal" href="' + termURL + '"><svg class="ico" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 10l3 2-3 2M12 15h5"/></svg></a>';
    // grabber + header are wrapped in .sheet-handle: this whole region (which
    // sits ABOVE the scrolling convo and never scrolls) is the swipe-down
    // dismiss target, keeping it cleanly separate from the convo's scroll-up
    // history paging.
    return (
      '<div class="sheet-handle" id="sheetHandle">' +
      '<div class="grabber" id="sheetGrab" title="Back to sessions"></div>' +
      '<div class="sheet-head"><div class="sheet-title-row">' +
        '<button class="icon-btn sheet-back" id="sheetBack" title="Back to sessions"><span class="gi">‹</span></button>' +
        '<div style="flex:1;min-width:0">' +
          '<div class="sheet-title">' + esc(s.title || s.id) + '</div>' +
          '<div class="sheet-sub"><span class="harness"><span class="gi">✦</span>' + esc(s.tool || 'agent') + '</span>' +
            '<span>' + esc(groupKey(s)) + '</span></div>' +
        '</div>' +
        '<button class="icon-btn sheet-check" id="sheetCheckPerm" title="Check for a pending request" aria-label="Check for a pending request"><svg class="ico" viewBox="0 0 24 24"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/></svg></button>' +
        termLink +
      '</div>' +
      '<div class="sheet-pulse" id="sheetPulse">' + sheetPulseHTML(s) + '</div></div>' +
      '</div>'
    );
  }

  // A hint belongs to one sheet and one live pane observation, never to the draft.
  function wirePromptSuggestion(wrap, tool, ta, canSuggest) {
    if (tool !== 'claude') return null;
    const chip = el('button', 'prompt-suggestion');
    chip.type = 'button';
    chip.title = 'Insert suggested prompt for editing';
    chip.hidden = true;
    // Like Send: a tap must not blur an already-focused composer (keyboard bounce).
    chip.addEventListener('mousedown', (e) => { if (e.button === 0 && document.activeElement === ta) e.preventDefault(); });
    wrap.appendChild(chip);
    let candidate = '', dismissed = '', revision = 0, expires = 0;
    function refresh() {
      if (Date.now() >= expires) candidate = '';
      if (ta.value && candidate) dismissed = candidate;
      const text = !ta.value && canSuggest() && candidate !== dismissed ? candidate : '';
      chip.hidden = !text;
      if (chip.textContent !== text) chip.textContent = text;
    }
    function dismiss() {
      revision++;
      if (candidate) dismissed = candidate;
      candidate = '';
      refresh();
    }
    ta.addEventListener('input', dismiss);
    chip.addEventListener('click', () => {
      refresh(); // Recheck the draft, menu and age at activation, including after device sleep.
      if (chip.hidden) return;
      ta.value = candidate;
      ta.dispatchEvent(new Event('input'));
      ta.focus();
    });
    function beginPoll() {
      refresh();
      const before = revision, deadline = Date.now() + 2 * ACTIVITY_MS;
      return (activity) => {
        if (revision !== before) return; // typed or sent while this request was in flight
        expires = deadline;
        const raw = activity?.promptSuggestion;
        candidate = typeof raw === 'string' && raw.trim() ? raw : '';
        if (activity && Date.now() < deadline && candidate !== dismissed) dismissed = ''; // fresh change or disappearance
        if (activity?.attentionId || activity?.working) candidate = '';
        refresh();
      };
    }
    return { refresh, dismiss, beginPoll };
  }

  // ----- detail sheet (ask + last reply + async pending + gated approve) -----
  function buildDetailSheet(sheet, s) {
    // DOM order top→bottom: handle (already in sheet.innerHTML) → convo (flex:1)
    // → approval dock → status strip (live activity + Stop) →
    // composer-wrap (slash popup + composer, pinned to the very bottom).
    const connectionNote = el('div', 'conn bad');
    connectionNote.id = 'sheetConnection';
    connectionNote.setAttribute('role', 'status');
    connectionNote.append(el('span', 'conn-text'), connActs(connAgain));
    sheet.appendChild(connectionNote);
    renderConnection();
    const convo = el('div', 'convo');
    convo.id = 'convo';
    sheet.appendChild(convo);

    // Scroll-up paging: when the user nears the top and older history exists,
    // fetch the next older window and prepend it (preserving scroll position).
    const onScroll = () => {
      if (convo.scrollTop <= SCROLL_TOP_THRESHOLD) loadOlderHistory(s.id);
    };
    state.convoScrollHandler = onScroll;
    convo.addEventListener('scroll', onScroll, { passive: true });
    convo.addEventListener('click', onCodeAction);

    // "↓ N new": shown when messages arrive while scrolled up to read.
    const newPill = el('button', 'new-pill');
    newPill.id = 'newPill';
    newPill.type = 'button';
    newPill.hidden = true;
    newPill.addEventListener('click', () => { convo.scrollTop = convo.scrollHeight; hideNewPill(); });
    sheet.appendChild(newPill);
    const lookPill = el('button', 'new-pill look-pill', '↑ New replies');
    lookPill.id = 'lookPill';
    lookPill.type = 'button';
    lookPill.hidden = true;
    lookPill.addEventListener('click', () => goToLook(s.id));
    sheet.appendChild(lookPill);
    convo.addEventListener('scroll', () => {
      if (convo.scrollHeight - convo.scrollTop - convo.clientHeight < 80) hideNewPill();
      if (state.look) noteLook(s.id);
    }, { passive: true });
    // Dragging the thread dismisses the on-screen keyboard (touch only, so
    // desktop typing is untouched; the keyboard no longer hides the transcript
    // while you scroll). Only the composer is blurred, never other inputs.
    convo.addEventListener('touchmove', () => {
      const a = document.activeElement;
      if (a && a.id === 'composerInput') a.blur();
    }, { passive: true });

    // Approval / question dock: between the thread and the composer, so a
    // pending request is on screen when the sheet opens (the thread opens
    // scrolled to the bottom). Populated only when a real pending dialog is
    // detected; scrolls internally up to 62% of the sheet.
    const approveMount = el('div', 'approve-dock');
    approveMount.id = 'approveMount';
    sheet.appendChild(approveMount);
    // While he types, a card comes up where his text was: a tap that was on its way to the text must
    // not answer it, and not close the keyboard either.
    if (window.MutationObserver) {
      let cardAt = 0;
      new MutationObserver(() => { cardAt = Date.now(); }).observe(approveMount, { childList: true });
      ['touchstart', 'mousedown', 'click'].forEach((ev) => approveMount.addEventListener(ev, (e) => {
        if (!document.documentElement.classList.contains('kb') || Date.now() - cardAt >= 600) return;
        e.preventDefault(); e.stopPropagation();
      }, { capture: true, passive: false }));
    }
	if (s.capabilities?.subagents?.summary) sheet.appendChild(DeckSubagents.mount(document));

    // Back affordances (standalone PWA has no back gesture, and the full-screen
    // sheet covers the scrim — so an explicit control is required).
    const backBtn = $('#sheetBack', sheet);
    if (backBtn) backBtn.addEventListener('click', closeSheet);
    const grab = $('#sheetGrab', sheet);
    if (grab) grab.addEventListener('click', closeSheet);

    // Wire the header "Check for approval" affordance.
    const checkBtn = $('#sheetCheckPerm', sheet);
    if (checkBtn) checkBtn.addEventListener('click', () => checkAttention(s, true));

    // One status strip directly above the composer (Claude Code style):
    // spinner (or ⚠ when stalled), activity, tool line, and Hold-to-stop when
    // the harness supports interruption. Only .la-main is re-rendered, so a
    // hold in progress on Stop isn't torn out of the DOM by the 3s refresh.
    // Hidden while idle.
    const live = el('div', 'live-activity idle');
    live.id = 'liveActivity';
    live.appendChild(el('div', 'la-main'));
    if (s.capabilities && s.capabilities.interrupt) {
      const stop = el('button', 'hold-stop', 'Stop');
      stop.title = 'Hold to stop the current turn';
      wireHoldToInterrupt(stop, s);
      live.appendChild(stop);
    }
    sheet.appendChild(live);

    // Composer + its slash-suggestion popup (relative anchor for the popup).
    const composerWrap = el('div', 'composer-wrap');

    // Queue/Steer: only meaningful while a turn runs, so the row is shown by
    // renderLiveActivity while working and resets to Queue when hidden.
    let delivery = 'auto';
    if (s.capabilities && s.capabilities.steer) {
      const deliveryRow = el('div', 'delivery-row');
      deliveryRow.id = 'deliveryRow';
      deliveryRow.hidden = true;
      deliveryRow.innerHTML = '<span class="dl-label">While busy</span>' +
        '<div class="seg" role="radiogroup">' +
          '<button type="button" class="seg-opt on" data-v="auto" role="radio" aria-checked="true">Queue</button>' +
          '<button type="button" class="seg-opt" data-v="steer" role="radio" aria-checked="false">Steer</button>' +
        '</div>';
      const pick = (v) => {
        delivery = v;
        $$('.seg-opt', deliveryRow).forEach((b) => {
          const on = b.dataset.v === v;
          b.classList.toggle('on', on);
          b.setAttribute('aria-checked', on ? 'true' : 'false');
        });
      };
      $$('.seg-opt', deliveryRow).forEach((b) => b.addEventListener('click', () => pick(b.dataset.v)));
      deliveryRow.resetDelivery = () => pick('auto');
      composerWrap.appendChild(deliveryRow);
    }

    // Dynamic slash popup: hidden unless the input value starts with '/'.
    const slashPop = el('div', 'slash-pop');
    slashPop.id = 'slashPop';
    slashPop.hidden = true;
    composerWrap.appendChild(slashPop);

    const composer = el('div', 'composer');
    const ta = el('textarea');
    ta.id = 'composerInput';
    ta.rows = 1;
    ta.placeholder = 'Message…';
    const structuredAsk = !s.capabilities || !!s.capabilities.ask;
    const photoCapable = !!(s.capabilities && s.capabilities.images);
    if (!structuredAsk && !photoCapable) {
      ta.disabled = true;
      ta.placeholder = s.degradedReason || 'Structured controls unavailable — open terminal';
    }
    if (!structuredAsk && photoCapable) ta.placeholder = 'Add photos and an optional caption…';
    const photos = { items: [], preparing: false };
    let sending = false;
    const suggestion = wirePromptSuggestion(composerWrap, s.tool, ta, () => structuredAsk && !ta.disabled &&
      !photos.items.length && !photos.preparing && !sending && !approveMount.querySelector('.approve-card'));
    const photoButtons = [];
    const preview = el('div', 'photo-previews');
    preview.hidden = true;
    function updateComposer() {
      suggestion?.refresh();
      const busy = photos.preparing || sending;
      // Drafting is safe during a dialog. Sending text/photos into its pane isn't.
      const inMenu = !!approveMount.querySelector('.approve-card');
      slashBtn.disabled = ta.disabled || inMenu || busy || !structuredAsk || photos.items.length > 0;
      send.disabled = ta.disabled || inMenu || busy || (!photos.items.length && (!structuredAsk || !ta.value.trim()));
      photoButtons.forEach(b => { b.disabled = ta.disabled || busy; });
      preview.querySelectorAll('button').forEach(b => { b.disabled = ta.disabled || busy; });
      send.classList.toggle('busy', sending);
      send.setAttribute('aria-busy', String(sending));
    }
    composer.updateSend = updateComposer;
    // One line by default, growing to ~40% of the visible viewport while
    // typing, then scrolling internally; back to one line when it loses focus
    // or is sent. The cap comes from visualViewport — the part not covered by
    // the keyboard — because dvh does not shrink with the keyboard in a
    // standalone PWA.
    const composerCap = () =>
      Math.max(110, Math.round((window.visualViewport ? window.visualViewport.height : window.innerHeight) * 0.4));
    let cap = 0, atEnd = false;
    const noteEnd = () => { atEnd = ta.scrollTop + ta.clientHeight >= ta.scrollHeight - 2; };
    const toEnd = () => { ta.scrollTop = ta.scrollHeight; };
    const autosize = () => {
      cap = composerCap();
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight, cap) + 'px';
      noteEnd();
    };
    // The box opens on focus, BEFORE the keyboard is there, so its height was 40% of the whole
    // screen. Nothing measured again when the keyboard came: the box ran on below the sheet, and
    // the end of a long text and the send button were out of reach (phone 2026-12-30). applyViewport
    // calls this after every change of the visible area.
    composer.refit = () => {
      if (!ta.style.height || composerCap() === cap) return; // '' = one line, not in use
      autosize();
      if (document.activeElement === ta && ta.selectionStart === ta.value.length) toEnd();
    };
    // Who was at the end stays there when the box gets smaller, for whatever reason.
    ta.addEventListener('scroll', noteEnd, { passive: true });
    if (window.ResizeObserver) new ResizeObserver(() => { if (atEnd) toEnd(); }).observe(ta);
    ta.addEventListener('input', () => {
      autosize();
      updateComposer();
      if (structuredAsk && !photos.items.length && !sending) updateSlashPop(s.id, ta, cmd => submit(cmd, 'auto')); else hideSlashPop();
    });
    ta.addEventListener('focus', () => { if (ta.value) autosize(); });
    ta.addEventListener('blur', () => {
      ta.style.height = '';
      // iOS can leave the keyboard-up sheet geometry (inline height/top, html.kb)
      // behind; re-derive it once the viewport has settled.
      setTimeout(() => { applyViewport(); window.scrollTo(0, 0); }, 150);
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send.click(); }
    });
    // Hide the popup on blur (deferred so a tap on a suggestion still fires).
    ta.addEventListener('blur', () => setTimeout(() => hideSlashPop(), 120));
    const send = el('button', 'send-btn', '↑');
    send.type = 'button';
    send.disabled = true;
    // Keep the textarea and keyboard steady until the normal click handler.
    // Do not send on pointerdown: a cancelled tap/drag must not submit.
    send.addEventListener('mousedown', (e) => {
      if (e.button === 0 && document.activeElement === ta) e.preventDefault();
    });
    send.addEventListener('click', () => submit(ta.value.trim(), delivery));
    async function submit(text, mode) {
      if (send.disabled) return;
      const draft = ta.value;
      const withPhotos = photos.items.length > 0;
      if (withPhotos && text.startsWith('/')) { toast('Photos not sent', 'Use a message, not a slash command, with photos.'); return; }
      suggestion?.dismiss(); // a poll in flight must not re-offer the hint for this turn
      sending = true; updateComposer(); hideSlashPop();
      try {
        const accepted = withPhotos ? await sendPhotos(s.id, text, photos.items) : await doSend(s.id, text, text[0] === '/', mode);
        if (!accepted) return;
        if (withPhotos) { photos.items = []; renderPhotos(); }
        // A slow receipt must not erase a newer draft or interrupt its author.
        if (ta.value === draft) {
          ta.value = ''; ta.style.height = ''; ta.blur();
        }
      } finally { sending = false; updateComposer(); }
    }
    // Visible entry to the slash commands (the list used to be discoverable
    // only by typing '/').
    const slashBtn = el('button', 'slash-btn', '/');
    slashBtn.type = 'button';
    slashBtn.title = 'Commands';
    slashBtn.disabled = ta.disabled || !structuredAsk;
    slashBtn.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus
    slashBtn.addEventListener('click', () => {
      if (ta.disabled) return;
      if (ta.value[0] !== '/') ta.value = '/' + ta.value;
      ta.focus();
      updateComposer();
      if (structuredAsk && !photos.items.length && !sending) updateSlashPop(s.id, ta, cmd => submit(cmd, 'auto')); else hideSlashPop();
    });
    // In-card control row (Claude-remote style): / commands on the left, send
    // at the right end. The dismiss-keyboard pill (visible only while the
    // keyboard is up, html.kb) sits beside the commands; it blurs the input,
    // which is what dismisses the keyboard.
    const kbHide = el('button', 'kb-hide', '⌄ hide');
    kbHide.type = 'button';
    kbHide.title = 'Hide keyboard';
    kbHide.setAttribute('aria-label', 'Hide keyboard');
    kbHide.addEventListener('click', () => ta.blur());
    const row = el('div', 'composer-row');
    row.appendChild(slashBtn);
    function renderPhotos() {
      preview.innerHTML = ''; preview.hidden = !photos.items.length;
      photos.items.forEach((photo, index) => {
        const item = el('div', 'photo-preview');
        const img = el('img'); img.src = photo.preview; img.alt = photo.name;
        const remove = el('button', '', '×'); remove.type = 'button';
        remove.setAttribute('aria-label', 'Remove photo ' + (index + 1));
        remove.addEventListener('click', () => { photos.items.splice(index, 1); renderPhotos(); updateComposer(); });
        item.append(img, remove); preview.append(item);
      });
    }
    if (photoCapable) {
      for (const camera of [true, false]) {
        const input = el('input'); input.type = 'file'; input.accept = 'image/*'; input.hidden = true;
        input.id = camera ? 'photoCamera' : 'photoLibrary';
        if (camera) input.setAttribute('capture', 'environment'); else input.multiple = true;
        const button = el('button', 'photo-btn', camera ? 'Camera' : 'Photos'); button.type = 'button';
        button.setAttribute('aria-label', camera ? 'Take a photo' : 'Attach photos');
        button.addEventListener('click', () => input.click()); photoButtons.push(button);
        input.addEventListener('change', async () => {
          const selected = Array.from(input.files || []); input.value = '';
          if (!selected.length || photos.preparing || sending) return;
          if (photos.items.length + selected.length > DeckPhotos.MAX_COUNT) { toast('Too many photos', 'Attach up to four photos.'); return; }
          photos.preparing = true; button.classList.add('busy'); updateComposer();
          try {
            const prepared = [];
            for (const file of selected) prepared.push(await DeckPhotos.prepare(file));
            photos.items.push(...prepared); hideSlashPop(); renderPhotos();
          } catch (e) { toast('Photo unavailable', e.message); }
          finally { photos.preparing = false; button.classList.remove('busy'); updateComposer(); }
        });
        row.append(input, button);
      }
    }
    row.appendChild(kbHide);
    row.appendChild(send);
    composer.appendChild(ta);
    composer.appendChild(preview);
    composer.appendChild(row);
    updateComposer();
    composerWrap.appendChild(composer);
    sheet.appendChild(composerWrap);

    // Swipe-to-dismiss gestures (swipe-down on the handle, edge-swipe-right).
    state.swipeTeardown = DeckGestures.wireSwipeDismiss(sheet, closeSheet);

    // Seed the live area from the list snapshot, then poll for fresh state.
    renderLiveActivity(s.id, { working: s.working, activity: s.activity, currentTool: s.currentTool, stalled: s.stalled });
    startActivityPoll(s.id, suggestion);

    renderConvo(s.id);
    loadHistory(s.id);
    checkAttention(s, false); // questions and approvals are live, guarded forms

    // If the agent is already idle on open, reconcile the transcript tail once
    // shortly after history lands — covers a reply that finished just BEFORE we
    // opened (after this card's last list refresh) so it never produced an SSE
    // event we'd see. Usually a no-op (dedup against the freshly-loaded history).
    if (!s.working) {
      setTimeout(() => {
        if (state.openSheetId === s.id) reconcileTranscriptTail(s.id);
      }, 600);
    }
  }

  // ----- dynamic slash-command popup -----
  // The known slash commands (label + short hint). Tapping or sending one
  // routes through the existing /api/rc/slash path.
  const FALLBACK_SLASH_COMMANDS = [
    { cmd: '/compact', desc: 'condense the conversation' },
    { cmd: '/context', desc: 'show context usage' },
    { cmd: '/clear', desc: 'clear the conversation' },
    { cmd: '/diff', desc: 'show working-tree diff' },
  ];

  function hideSlashPop() {
    const pop = $('#slashPop');
    if (pop) { pop.hidden = true; pop.innerHTML = ''; }
  }

  // Show a suggestion popup when the input starts with '/', filtered by the
  // typed prefix. Tapping a suggestion sends it; hides otherwise.
  function updateSlashPop(id, ta, select) {
    const pop = $('#slashPop');
    if (!pop) return;
    const v = ta.value;
    // Only a single leading-slash token (no space yet) triggers suggestions.
    if (v[0] !== '/' || /\s/.test(v) || $('#approveMount .approve-card')) { hideSlashPop(); return; }
    const q = v.toLowerCase();
    const session = state.sessions.get(id);
    const advertised = session && session.capabilities && session.capabilities.slashCommands;
    const commands = Array.isArray(advertised) && advertised.length
      ? advertised.map((c) => ({ cmd: c.command, desc: c.description }))
      : FALLBACK_SLASH_COMMANDS;
    const matches = commands.filter((c) => c.cmd.toLowerCase().indexOf(q) === 0);
    if (!matches.length) { hideSlashPop(); return; }
    pop.innerHTML = '';
    matches.forEach((c) => {
      const opt = el('div', 'slash-opt');
      opt.innerHTML = '<span class="cmd">' + esc(c.cmd) + '</span><span class="desc">' + esc(c.desc) + '</span>';
      // mousedown (not click) fires before the textarea's blur, so the tap
      // isn't lost to the deferred blur-hide.
      opt.addEventListener('mousedown', (e) => {
        e.preventDefault();
        select(c.cmd);
      });
      pop.appendChild(opt);
    });
    pop.hidden = false;
  }

  // ----- live activity (detail sheet) -----
  // Render the prominent "what it's doing now" block. When working, show the
  // thinking/processing line + currentTool (Task(…) → subagent). When idle,
  // show a subtle waiting note; the full last reply still renders in the convo.
  function renderLiveActivity(id, a) {
    if (state.openSheetId !== id) return;
    const live = $('#liveActivity');
    if (!live) return;
    const main = $('.la-main', live);
    const working = !!(a && a.working);
    const dr = $('#deliveryRow');
    if (dr) {
      if (dr.hidden === working && !working && dr.resetDelivery) dr.resetDelivery();
      dr.hidden = !working;
    }
    if (!working) {
      live.className = 'live-activity idle';
      // Re-arm Stop for the next turn (it stays disabled after firing).
      const stop = $('.hold-stop', live);
      if (stop) { stop.disabled = false; stop.classList.remove('armed'); stop.textContent = 'Stop'; }
      return;
    }
    const stalled = !!a.stalled;
    live.className = 'live-activity working' + (stalled ? ' stalled' : '');
    const toolText = toolLabel(a.currentTool);
    // Stalled: spinner frozen across polls. Still "working", but flagged so a
    // hung agent doesn't masquerade as live.
    const lead = stalled ? '<span class="stall-dot">⚠</span>' : '<span class="spin"></span>';
    const tag = stalled ? ' <span class="stall-tag">stalled</span>' : '';
    main.innerHTML =
      '<div class="la-row">' + lead +
        '<span class="la-text">' + esc(a.activity || 'Working…') + tag + '</span></div>' +
      (toolText ? '<div class="la-tool">' + esc(oneLine(toolText, 90)) + '</div>' : '');
  }

  function wireHoldToInterrupt(button, s) {
    const HOLD_MS = 900;
    let timer = null, fired = false;
    const begin = (e) => {
      e.preventDefault(); fired = false; button.classList.add('armed'); button.textContent = 'Hold…';
      timer = setTimeout(async () => {
        fired = true; button.disabled = true; button.textContent = 'Stopping…';
        try {
          const r = await api('POST', '/api/rc/interrupt', { sessionId: s.id, profile: CURRENT_PROFILE });
          button.textContent = r && r.stopped ? 'Stopped' : 'Stop sent';
        } catch (err) {
          button.disabled = false; button.classList.remove('armed'); button.textContent = 'Stop';
          toast(s.title || 'Session', 'Interrupt failed: ' + err.message);
        }
      }, HOLD_MS);
    };
    const cancel = () => {
      if (fired) return;
      clearTimeout(timer); button.classList.remove('armed'); button.textContent = 'Stop';
    };
    button.addEventListener('mousedown', begin);
    button.addEventListener('touchstart', begin, { passive: false });
    ['mouseup', 'mouseleave', 'touchend', 'touchcancel'].forEach((ev) => button.addEventListener(ev, cancel));
  }

  function startActivityPoll(id, suggestion) {
    stopActivityPoll();
    let issued = 0, applied = 0;
    function current(seq) {
      return timer === state.activityTimer && state.openSheetId === id &&
        CURRENT_PROFILE === childProfile && seq >= applied;
    }
    state.lastWorking.set(id, undefined); // unknown until the first probe lands
	let childBusy = false, childData = null;
	const childProfile = CURRENT_PROFILE;
	async function probeChildren() {
	  const panel = $('#subagentPanel');
	  if (typeof DeckSubagents === 'undefined' || !panel || childBusy || document.visibilityState !== 'visible') return;
	  childBusy = true;
	  try {
	    const data = await api('GET', '/api/rc/subagents?id=' + encodeURIComponent(id));
	    if (state.openSheetId !== id || CURRENT_PROFILE !== childProfile || panel !== $('#subagentPanel')) return;
	    childData = data;
	    DeckSubagents.render(panel, data);
	  } catch (_) {
	    if (panel === $('#subagentPanel')) {
	      DeckSubagents.render(panel, childData && { ...childData, availability: 'unavailable', complete: false,
	        children: childData.children.map(child => ({ ...child, freshness: 'stale' })) });
	      panel.querySelector('.subagent-note').textContent = 'Refresh failed · status stale';
	    }
	  } finally { childBusy = false; }
	}
    async function probe() {
      if (timer !== state.activityTimer) return;
      if (state.openSheetId !== id) { stopActivityPoll(); return; }
      probeChildren();
      const seq = ++issued, receiveHint = suggestion?.beginPoll();
      try {
        const a = await api('GET', '/api/rc/activity?id=' + encodeURIComponent(id));
        if (!current(seq)) return;
        applied = seq;
        receiveHint?.(a);
        renderLiveActivity(id, a || { working: false });
        // Keep the list snapshot in sync so the card reflects the same state.
        const s = state.sessions.get(id);
        if (s) {
          s.working = !!(a && a.working);
          s.activity = (a && a.activity) || '';
          s.currentTool = (a && a.currentTool) || '';
          s.stalled = !!(a && a.stalled);
		  if (a?.subagents) s.subagents = a.subagents;
        }
        // Live thread sync (catch-all for turns NOT originated by this PWA — e.g.
        // prompts entered in the agent-deck TUI, or back-to-back turns where the
        // working flag never visibly toggles between two 3s polls). Reconcile on
        // EVERY probe: reconcileTranscriptTail coalesces overlapping calls and
        // dedups by content, so it's a cheap no-op when nothing new landed, and the
        // thread stays within one poll (~3s) of the transcript. (A transition-only
        // trigger missed turns that completed during a continuous "working" run.)
        state.lastWorking.set(id, !!(a && a.working));
        syncAttentionFromProbe(s, a);
        reconcileTranscriptTail(id);
      } catch (_) {
        // Graceful: on error just fall back to idle, don't spam.
        if (!current(seq)) return;
        applied = seq;
        receiveHint?.(null);
        renderLiveActivity(id, { working: false });
      }
    }
    const timer = setInterval(probe, ACTIVITY_MS);
    state.activityTimer = timer;
    probe();
  }

  // The probe carries the id of the pending request (from the sweep's cache): when it is not the one
  // docked, fetch the card. Each id is tried at most every 15 s, so an id the card endpoint cannot
  // confirm does not turn the probe into a poll of the pane.
  const attnTried = { id: '', at: 0 };
  function syncAttentionFromProbe(s, a) {
    if (!s || state.openSheetId !== s.id || attnSend.key) return;
    const want = (a && a.attentionId) || '';
    const docked = $('#approveMount .approve-card');
    const have = docked ? docked.dataset.attnId || '' : '';
    if (want === have) return;
    const key = want + '|' + have;
    if (attnTried.id === key && Date.now() - attnTried.at < 15000) return;
    attnTried.id = key; attnTried.at = Date.now();
    checkAttention(s, false);
  }

  function stopActivityPoll() {
    if (state.activityTimer) { clearInterval(state.activityTimer); state.activityTimer = null; }
  }

  function ensureConvo(id) {
    if (!state.convos.has(id)) {
      let pending = [];
      try { pending = DeckThread.pendingRedeliveries(localStorage, CURRENT_PROFILE, id); } catch (_) {}
      state.convos.set(id, pending);
    }
    return state.convos.get(id);
  }

  async function loadReply(id) {
    try {
      const r = await api('GET', '/api/rc/reply?id=' + encodeURIComponent(id));
      const content = r ? cleanReplyContent(r.content) : '';
      if (content) {
        const conv = ensureConvo(id);
        // Only seed if we don't already have this as the latest reply.
        const hasReply = conv.some((e) => e.role === 'reply' && e.content === content);
        if (!hasReply) {
          conv.push({ role: 'reply', content, ts: r.timestamp });
          renderConvo(id);
        }
      }
    } catch (e) {
      // Non-fatal: show a soft note in the convo.
      if (state.openSheetId === id) {
        const conv = ensureConvo(id);
        if (!conv.length) {
          conv.push({ role: 'note', content: 'No reply yet (' + e.message + ').' });
          renderConvo(id);
        }
      }
    }
  }

  // Map a history entry (role "user"|"reply"|"commentary", unix-seconds ts)
  // onto a convo turn. Commentary is reply-shaped but remains a distinct row.
  function historyToTurn(m) { return Object.assign(historyTurn(m), m.id && { id: m.id }, m.sendId && { sendId: m.sendId, requestId: m.requestId }); }
  function historyTurn(m) {
    if (m.role === 'bash') {
      return { role: 'bash', content: m.content || '', stdout: m.stdout || '', stderr: m.stderr || '', ts: m.ts, hist: true };
    }
    if (m.role === 'peer' || m.role === 'slash') {
      // Collapsed one-liners (decision D4); expand on tap. Not 'me': those are
      // phone-sent bubbles in the delivery logic.
      return { role: m.role, content: m.content || '', origin: m.origin || '', sender: m.sender || '', queued: false, ts: m.ts, hist: true };
    }
    if (m.role === 'boundary') {
      return { role: 'boundary', content: m.content || 'Conversation cleared', ts: m.ts, hist: true };
    }
    if (m.role === 'file') {
      // SendUserFile card (sentfile.go). Never a reply bubble, even without a card body.
      return { role: 'file', file: m.file || { id: '', files: [] }, content: m.content || '', id: m.id, ts: m.ts, hist: true };
    }
    const role = m.role === 'user' ? 'me' : 'reply';
    const content = role === 'reply' ? cleanReplyContent(m.content) : (m.content || '');
    const images = m.images || (role === 'me' ? DeckThread.photoCount(content) : 0);
    // A phone send the target filed as a peer message (server: claimEchoes):
    // the transcript holding it is the proof it landed.
    if (m.origin === 'phone') return { role, content, id: m.id, ts: m.ts, kind: '', hist: true, images, origin: 'phone', status: 'seen' };
    // hist: from the transcript, so a fresh history page may replace it.
    return { role, content, id: m.id, ts: m.ts, kind: m.role === 'commentary' ? 'commentary' : '', hist: true, images };
  }

  // Open-load: fetch the most recent history window and seed the convo with it.
  // Falls back to the legacy last-reply behavior when there's no transcript
  // (non-Claude sessions return {messages:[], hasMore:false}).
  async function loadHistory(id) {
    state.history.set(id, { loaded: 0, hasMore: false, loading: true });
    renderConvo(id);
    const asked = Date.now();
    let r;
    try {
      r = await api('GET', '/api/rc/history?id=' + encodeURIComponent(id) +
        '&limit=' + HISTORY_PAGE + '&offset=0');
    } catch (e) {
      // Keep any existing thread, but make a failed first load visible immediately.
      const hs = state.history.get(id);
      if (hs) hs.loading = false;
      if (state.openSheetId === id) {
        ensureConvo(id).push({ role: 'note', content: 'Transcript unavailable: ' + e.message + '. Use refresh or reconnect to retry.' });
        renderConvo(id);
      }
      return;
    }
    if (state.openSheetId !== id) return; // sheet closed while in flight
    const msgs = (r && r.messages) || [];
    if (msgs.length) {
      // Seed the convo from history (oldest-first), preserving any in-flight
      // pending turn (that's tracked separately in state.pending, so we only
      // need to avoid clobbering it — which we don't, convos != pending).
      // Replace the rows that came from history and keep live ones (queued
      // 'me' rows, SSE replies, errors) the transcript hasn't caught up with.
      // Re-appending the whole old thread duplicated it on every reopen.
      const conv = ensureConvo(id);
      setConvo(conv, DeckThread.weave(conv, msgs.map(historyToTurn), 'all', !!(r && r.hasMore)));
      newSinceLook(id, asked);
      state.history.set(id, { loaded: msgs.length, hasMore: !!(r && r.hasMore), loading: false });
      renderConvo(id);
      renderDeck();
    } else {
      // No transcript (non-Claude or empty): legacy fallback + subtle note.
      state.history.set(id, { loaded: 0, hasMore: false, loading: false });
      const s = state.sessions.get(id);
      if (s && s.tool && s.tool !== 'claude') {
        const conv = ensureConvo(id);
        if (!conv.some((e) => e.role === 'note' && e.kind === 'no-history')) {
          conv.unshift({ role: 'note', kind: 'no-history', content: 'Full history: open terminal.' });
        }
      }
      renderConvo(id); // drop the loading state; shows the empty-thread note
      loadReply(id);
    }
  }

  // Scroll-up paging: fetch the next older window and prepend it, preserving the
  // visual scroll position. Guarded against concurrent/duplicate fetches.
  async function loadOlderHistory(id) {
    const hs = state.history.get(id);
    if (!hs || !hs.hasMore || hs.loading) return;
    hs.loading = true;
    const convo = $('#convo');
    const beforeH = convo ? convo.scrollHeight : 0;
    const beforeT = convo ? convo.scrollTop : 0;
    renderConvo(id); // surface the "Loading…" affordance at the top (keeps the offset)

    let r;
    try {
      r = await api('GET', '/api/rc/history?id=' + encodeURIComponent(id) +
        '&limit=' + HISTORY_PAGE + '&offset=' + hs.loaded);
    } catch (e) {
      const cur = state.history.get(id);
      if (cur) { cur.loading = false; renderConvo(id); }
      return;
    }
    if (state.openSheetId !== id) return; // sheet closed while in flight
    const msgs = (r && r.messages) || [];
    const conv = ensureConvo(id);
    // The offset counts back from the newest message, so turns appended since
    // the last page make this one overlap the thread's head: weave knows them.
    setConvo(conv, DeckThread.weave(conv, msgs.map(historyToTurn), 'older', !!(r && r.hasMore)));
    state.history.set(id, {
      loaded: hs.loaded + msgs.length,
      hasMore: !!(r && r.hasMore),
      loading: false,
    });
    renderConvo(id, { keepScroll: true });

    // Preserve scroll position: the view should stay anchored on the same
    // content, so add the height that was inserted above the viewport.
    if (convo) {
      const afterH = convo.scrollHeight;
      convo.scrollTop = beforeT + (afterH - beforeH);
    }
  }

  // Live thread sync: pull the recent transcript tail and append any messages
  // that aren't already in the open thread. This is the catch-all for turns that
  // weren't originated by this PWA (e.g. a prompt typed in the agent-deck TUI),
  // which never produce an SSE `reply` event here. The SSE fast-path is kept;
  // dedup-by-content below prevents collisions when both fire.
  //
  // Which row is known already, and where each one stands: thread.js weave.
  async function reconcileTranscriptTail(id) {
    if (state.openSheetId !== id) return;
    if (state.reconciling.has(id)) return; // coalesce overlapping reconciles
    state.reconciling.add(id);

    // Decide auto-scroll BEFORE we mutate/render: only stick to the bottom if the
    // user is already near it. If they've scrolled up to read, don't yank them.
    const convo = $('#convo');
    const nearBottom = convo
      ? (convo.scrollHeight - convo.scrollTop - convo.clientHeight) < 80
      : true;

    const asked = Date.now(), conv = ensureConvo(id), was = conv.map(rowState).join();
    const held = () => conv.filter((e) => e.hist).length;
    let msgs, tail, whole, woven = null;
    try {
      // A longer one, with all that is loaded, when the short one cannot tell where it belongs.
      for (const limit of [RECONCILE_TAIL, Math.min(200, held() + 2 * RECONCILE_TAIL)]) {
        const r = await api('GET', '/api/rc/history?id=' + encodeURIComponent(id) + '&limit=' + limit + '&offset=0').catch(() => null);
        if (!r || state.openSheetId !== id) return; // a poll that fails is a no-op; sheet closed while in flight
        msgs = r.messages || []; // oldest-first
        if (!msgs.length) return;
        tail = msgs.map(historyToTurn); whole = !r.hasMore;
        woven = DeckThread.weave(conv, tail, 'tail', !whole);
        if (woven) break;
      }
    } finally {
      state.reconciling.delete(id);
    }
    if (!woven) { loadHistory(id); return; } // more came than that (the phone slept long): no silent gap
    const appended = DeckThread.missing(conv, tail).length;
    setConvo(conv, woven);
    const hsNow = state.history.get(id);
    // Keep the scroll-back offset aligned with what the thread holds.
    if (hsNow && whole) Object.assign(hsNow, { loaded: msgs.length, hasMore: false });
    else if (hsNow) hsNow.loaded = held();
    const line = newSinceLook(id, asked);

    if (!appended) { // common case: nothing new — cheap no-op
      if (line || was !== conv.map(rowState).join()) {
        const keepT = convo ? convo.scrollTop : 0;
        renderConvo(id, { keepScroll: true });
        if (convo) convo.scrollTop = keepT;
      }
      return;
    }

    if (nearBottom) {
      // User is at the live edge: render normally so it sticks to the bottom.
      renderConvo(id);
    } else {
      // User scrolled up to read: append without yanking the view. renderConvo
      // rebuilds the DOM (resetting scrollTop), so restore their position — the
      // new messages are below the fold and don't shift content above it.
      const beforeT = convo ? convo.scrollTop : 0;
      renderConvo(id, { keepScroll: true });
      if (convo) convo.scrollTop = beforeT;
      showNewPill(appended);
    }
    renderDeck(); // refresh the card's last-reply preview
  }

  const rowState = (e) => [e.id || e.requestId || e.ts, e.status || '', e.ts].join(' ');
  function setConvo(conv, rows) { conv.length = 0; rows.forEach((e) => conv.push(e)); }

  // ----- what came since he last looked -----
  // Per session the newest row that he had before him (at the end of the thread, with the app in front).
  // When he comes back and the agent said more since, a line stands above the first new reply, and a button
  // brings him there. Both stay until he has seen the line.
  const LOOK_KEY = 'dr-looked';
  const looked = (() => { try { return JSON.parse(localStorage.getItem(LOOK_KEY)) || {}; } catch (_) { return {}; } })();
  // state.look = {id, at: when he came, mark: what he had seen, line: the mark the line stands at, seen}
  function startLook(id) {
    if (state.look && state.look.id === id && state.look.line && !state.look.seen) return; // the line from before still waits for him
    state.look = { id, at: Date.now(), mark: looked[id] || null, fresh: true, line: null, seen: false };
  }
  // The first transcript read after he came decides; what comes while he watches is not "since". true: a new line.
  function newSinceLook(id, asked) {
    if (!state.look || state.look.id !== id || !state.look.fresh || asked < state.look.at) return false;
    state.look.fresh = false;
    if (DeckThread.sinceLook(ensureConvo(id), state.look.mark)) state.look.line = state.look.mark;
    return !!state.look.line;
  }
  function noteLook(id) {
    const convo = $('#convo'), line = state.look && state.look.line && $('#lookLine'), pill = $('#lookPill');
    if (!convo || !pill || !state.look || state.look.id !== id || state.openSheetId !== id) return;
    const front = document.visibilityState === 'visible';
    if (line && front && !state.look.seen) {
      const l = line.getBoundingClientRect(), c = convo.getBoundingClientRect();
      if (l.bottom > c.top && l.top < c.bottom) state.look.seen = true;
    }
    pill.hidden = !line || state.look.seen;
    if (!pill.hidden) pill.style.top = convo.offsetTop + 10 + 'px';
    if (!front || state.look.fresh || (state.look.line && !state.look.seen)) return;
    if (!DeckThread.nearBottom(convo.scrollHeight, convo.scrollTop, convo.clientHeight)) return;
    const mark = DeckThread.lookMark(ensureConvo(id));
    if (!mark || (looked[id] && looked[id].id === mark.id && looked[id].ts === mark.ts)) return;
    looked[id] = mark;
    const keep = Object.entries(looked).sort((a, b) => b[1].ts - a[1].ts).slice(0, 200);
    try { localStorage.setItem(LOOK_KEY, JSON.stringify(Object.fromEntries(keep))); } catch (_) { /* this visit only */ }
  }
  async function goToLook(id) {
    for (let n = 0; n < 10; n++) { // he was away long: the line belongs on an older page
      const since = state.look && DeckThread.sinceLook(ensureConvo(id), state.look.line), hs = state.history.get(id);
      if (!since || !since.before || !hs || !hs.hasMore || state.openSheetId !== id) break;
      const had = hs.loaded;
      await loadOlderHistory(id);
      if ((state.history.get(id) || {}).loaded === had) break; // it did not come
    }
    const line = $('#lookLine');
    if (line && state.look && state.look.id === id) { line.scrollIntoView({ block: 'start' }); state.look.seen = true; noteLook(id); }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state.openSheetId) startLook(state.openSheetId); }, true);

  function showNewPill(n) {
    const pill = $('#newPill');
    if (!pill) return;
    pill.dataset.count = String((Number(pill.dataset.count) || 0) + n);
    pill.textContent = '↓ ' + pill.dataset.count + ' new';
    pill.hidden = false;
  }
  function hideNewPill() {
    const pill = $('#newPill');
    if (pill) { pill.hidden = true; pill.dataset.count = '0'; }
  }

  // A timestamp closes a run of turns: shown when the next row is from the
  // other side, more than 5 minutes later, or there is no next row.
  function closesRun(e, next) {
    if (!next) return true;
    const side = (r) => (r === 'me' || r === 'bash' || r === 'slash' ? 'me' : 'agent');
    if (side(e.role) !== side(next.role)) return true;
    return !!(e.ts && next.ts && next.ts - e.ts > 300);
  }

  function renderConvo(id, opts) {
    if (state.openSheetId !== id) return;
    const convo = $('#convo');
    if (!convo) return;
    const conv = DeckThread.settle(ensureConvo(id));
    const since = state.look && state.look.id === id && state.look.line ? DeckThread.sinceLook(conv, state.look.line) : null;
    const lineAt = since ? since.index : -1;

    // Measure before the rebuild clears the list: a reader scrolled back in time keeps
    // their place unless the caller says otherwise (opts.stick) or they were at the tail.
    const before = { top: convo.scrollTop, wasNear: DeckThread.nearBottom(convo.scrollHeight, convo.scrollTop, convo.clientHeight) };
    convo.innerHTML = '';

    // Scroll-back affordance at the very top: a "Loading…" spinner while a page
    // is in flight, hidden entirely once there's no older history.
    const hs = state.history.get(id);
    if (hs && (hs.hasMore || hs.loading)) {
      const more = el('div', 'history-more' + (hs.loading ? ' loading' : ''));
      more.textContent = hs.loading ? (conv.length ? 'Loading older…' : 'Loading transcript…') : 'Scroll up for older messages';
      convo.appendChild(more);
    }

    conv.forEach((e, i) => {
      if (i === lineAt) { const l = el('div', 'look-line', 'New since you last looked'); l.id = 'lookLine'; convo.appendChild(l); }
      if (e.role === 'me') {
        // Full-width user row: dim '›' marker, plain text body.
        if (!e.receiptOnly) {
          const row = el('div', 'msg me' + (e.queued ? ' queued' : ''));
          row.appendChild(el('span', 'gutter', '›'));
          const body = el('div', 'body');
          linkifyDocs(body, e.content);
          if (e.images) body.appendChild(el('span', 'img-chip', DeckThread.imagesLabel(e.images)));
          row.appendChild(body);
          convo.appendChild(row);
        }
        if (e.queued || e.status || closesRun(e, conv[i + 1])) {
          const label = DeckThread.sendStatusLabel(e);
          const at = e.statusTs || e.ts;
          const ts = el('div', 'ts' + (e.receiptOnly ? ' delivery-check' : '') + (e.status === 'failed' || e.status === 'lost' ? ' failed' : ''), (e.receiptOnly ? 'Previous delivery check · ' : '') + fmtTime(at) + (label ? ' · ' + label : ''));
          if (at) ts.title = new Date(at * 1000).toISOString();
          if (DeckThread.canRetry(e)) {
            const retry = el('button', 'retry', DeckThread.retryLabel(e));
            retry.type = 'button';
            retry.title = 'Check the original send and retry only if agent-deck can do so safely';
            retry.addEventListener('click', () => retrySend(id, e));
            ts.appendChild(retry);
            if (e.redeliveryOperationId) {
              const fresh = el('button', 'retry', 'Start a new check');
              fresh.type = 'button';
              fresh.title = 'Abandon the previous check receipt and ask agent-deck to check the same original send again';
              fresh.addEventListener('click', () => retrySend(id, e, true));
              ts.appendChild(fresh);
            }
          }
          convo.appendChild(ts);
          const details = [...new Set([e.reason, e.targetStatus ? 'target: ' + e.targetStatus : '', e.attempts ? 'attempts: ' + e.attempts : '', e.redelivering ? 'Checking re-delivery…' : e.redeliveryReason].filter(Boolean))];
          if (details.length) convo.appendChild(el('div', 'ts delivery-reason', details.join(' · ')));
        }
      } else if (e.role === 'peer' || e.role === 'slash') {
        // Collapsed to one line; tap to expand. Peer: sender + first line.
        // Slash: the command + args.
        const d = el('details', 'msg-fold ' + e.role);
        const nameOf = (pid) => { const ss = state.sessions.get(pid); return ss && ss.title || ''; };
        d.appendChild(el('summary', null, DeckThread.foldSummary(e, nameOf)));
        const body = el('div', 'fold-body');
        linkifyDocs(body, e.content);
        d.appendChild(body);
        convo.appendChild(d);
      } else if (e.role === 'boundary') {
        convo.appendChild(el('div', 'boundary', e.content));
      } else if (e.role === 'file') {
        convo.appendChild(DeckSentFile.cardEl(document, e.file, id, fmtTime));
      } else if (e.role === 'bash') {
        // Operator's `!` shell line: compact `$ cmd` + output block (escaped).
        const html = DeckThread.bashBlockHTML(e);
        if (!html) return;
        const row = el('div', 'msg bash');
        row.appendChild(el('span', 'gutter', '$'));
        const body = el('div', 'body');
        body.innerHTML = html;
        row.appendChild(body);
        convo.appendChild(row);
        if (closesRun(e, conv[i + 1])) convo.appendChild(el('div', 'ts', fmtTime(e.ts)));
      } else if (e.role === 'reply') {
        // Merge consecutive 'reply' entries (one Claude turn can yield several
        // assistant text entries) into a single row. Codex commentary remains
        // discrete so intermediary progress is durably readable message by
        // message instead of being folded into the eventual final answer.
        if (!e.kind && i > 0 && i !== lineAt && conv[i - 1].role === 'reply' && !conv[i - 1].kind) return;
        let content = e.content;
        let last = e;
        let lastIdx = i;
        for (let j = i + 1; !e.kind && j !== lineAt && j < conv.length && conv[j].role === 'reply' && !conv[j].kind; j++) {
          content += '\n\n' + conv[j].content;
          last = conv[j];
          lastIdx = j;
        }
        // Full-width assistant row: accent left border + '‹' marker.
        const row = el('div', 'msg reply');
        row.appendChild(el('span', 'gutter', '‹'));
        const body = el('div', 'body');
        body.innerHTML = renderMarkdown(content);
        row.appendChild(body);
        convo.appendChild(row);
        if (closesRun(last, conv[lastIdx + 1])) convo.appendChild(el('div', 'ts', fmtTime(last.ts)));
      } else if (e.role === 'error') {
        const row = el('div', 'msg err');
        row.appendChild(el('span', 'gutter', '⛔'));
        const body = el('div', 'body');
        body.textContent = e.content;
        row.appendChild(body);
        convo.appendChild(row);
        convo.appendChild(el('div', 'ts', fmtTime(e.ts)));
      } else if (e.role === 'approved') {
        const b = el('div', 'approved-strip' + (e.bad ? ' bad' : ''));
        b.innerHTML = e.html;
        convo.appendChild(b);
      } else if (e.role === 'note') {
        const b = el('div', 'pending');
        b.innerHTML = '<span>' + esc(e.content) + '</span>';
        convo.appendChild(b);
      } else if (e.role === 'slash-out') {
        // Collapsible captured output for a printing slash command. Open by
        // default so the freshly-requested output is visible without a tap.
        const d = el('details', 'slash-out');
        d.open = true;
        const sum = el('summary', null, '✓ ' + (e.command || 'command') + ' output');
        d.appendChild(sum);
        const pre = el('pre', 'slash-out-text');
        pre.textContent = e.content;
        d.appendChild(pre);
        convo.appendChild(d);
        convo.appendChild(el('div', 'ts', fmtTime(e.ts)));
      }
    });

    const pend = state.pending.get(id);
    if (!conv.length && !pend && hs && !hs.loading) {
      convo.appendChild(el('div', 'thread-empty', 'No messages yet. Send one below.'));
    }

    // Active pending row.
    if (pend) {
      const p = el('div', 'pending');
      const session = state.sessions.get(id);
      const agent = ({ codex: 'Codex', pi: 'Pi', omp: 'omp', opencode: 'OpenCode' })[session && session.tool] || 'Claude';
      p.innerHTML = '<span class="tdots"><i></i><i></i><i></i></span>' +
        '<span>' + agent + ' is working… <span class="ctx">' + esc(pend.ctx || 'thinking') + '</span></span>';
      convo.appendChild(p);
    }

    // Older-paging re-renders restore scroll position themselves (the caller
    // anchors on inserted height); otherwise stick to the bottom only when the
    // reader was already at the tail (or asked to), else keep their offset.
    const target = DeckThread.scrollAfterRender(before, opts, convo.scrollHeight);
    if (target !== null) {
      convo.scrollTop = target;
      if (before.wasNear || (opts && opts.stick)) hideNewPill();
    }
    if (state.look) noteLook(id);
  }

  // Escape-first markdown (web/markdown.js).
  function renderMarkdown(src) { return DeckMarkdown.render(src); }

  // Code-block toolbar (Wrap / Copy / Show all), delegated from the thread.
  function onCodeAction(e) {
    const btn = e.target.closest && e.target.closest('[data-act]');
    const block = btn && btn.closest('.code');
    if (!block) return;
    const act = btn.dataset.act;
    if (act === 'wrap') {
      // The label says what a tap does: wrapped blocks offer Unwrap.
      block.classList.toggle('wrap');
      btn.textContent = block.classList.contains('wrap') ? 'Unwrap' : 'Wrap';
    } else if (act === 'more') {
      block.classList.remove('collapsed');
      btn.remove();
    } else if (act === 'copy') {
      const code = $('code', block);
      const done = (ok) => { btn.textContent = ok ? 'Copied' : 'Copy failed'; setTimeout(() => { btn.textContent = 'Copy'; }, 1500); };
      if (navigator.clipboard && code) navigator.clipboard.writeText(code.textContent).then(() => done(true), () => done(false));
      else done(false);
    }
  }

  // ----- ask / slash -----
  async function doSend(id, text, slash, delivery) {
    const conv = ensureConvo(id);
    // The same text again after a send without an answer keeps its bubble and request id: the
    // server then says what became of it and sends nothing twice.
    let bubble = conv.lastSent; // by itself, not by its place: its row can stand higher, or not be loaded
    const again = !!bubble && !!bubble.unanswered && bubble.content === text;
    if (again) {
      Object.assign(bubble, { queued: true, status: 'sent', error: '' });
      if (!conv.includes(bubble)) conv.push(Object.assign(bubble, { hist: false }));
    } else {
      bubble = { role: 'me', content: text, ts: Date.now() / 1000, queued: true, status: slash ? '' : 'sent', requestId: 'req-' + DeckDrafts.randomId() };
      conv.push(bubble);
    }
    conv.lastSent = bubble;
    bubble.unanswered = false;
    bubble.handover = true; // until the server says more than "accepted"
    bubble.sending = true;
    const requestId = bubble.requestId;
    // Non-blocking pending state shown immediately.
    const pending = { ctx: slash ? text : 'thinking', requestId };
    state.pending.set(id, pending);
    renderConvo(id, { stick: true }); // own send: show it
    renderDeck();

    try {
      const path = slash ? '/api/rc/slash' : '/api/rc/ask';
      const r = await api('POST', path, { sessionId: id, text, profile: CURRENT_PROFILE, delivery: delivery || 'auto', requestId });
      bubble.sending = false;
      if (r && r.repeat) {
        state.pending.delete(id);
        DeckThread.applyAskState(conv, r);
        renderConvo(id);
        renderDeck();
        return r.state !== 'failed' && r.state !== 'unconfirmed';
      }
      return true;
    } catch (e) {
      state.pending.delete(id);
      bubble.sending = bubble.handover = false;
      if (e.unsure) {
        // An event may have settled this bubble while the request hung.
        if (bubble.status && bubble.status !== 'sent') { renderConvo(id); renderDeck(); return bubble.status !== 'failed' && bubble.status !== 'unconfirmed'; }
        bubble.queued = false; bubble.status = 'unconfirmed'; bubble.error = '';
        bubble.unanswered = !(e.data && e.data.unknown); // nobody told us yet: the same text asks again
        toast('Not confirmed', bubble.unanswered ? 'It may have arrived. Send the same text again to check: it is not sent twice.' : e.message + ' — look at the session before sending again.');
        renderConvo(id);
        renderDeck();
        return false;
      }
      // 403 = the typed-input gate (typed.go): this token cannot type into sessions.
      if (e.status === 403) toast('Not sent', e.message);
      bubble.queued = false; bubble.status = 'failed'; bubble.error = 'Send failed: ' + e.message; bubble.retryable = e.status !== 403;
      renderConvo(id);
      renderDeck();
      return false;
    }
  }

  // The first news of a send that got no answer. When it arrived after all, its text leaves the
  // message box, or the next tap would send it a second time.
  function settleUnanswered(id, ev) {
    const bubble = ensureConvo(id).find((e) => e.unanswered && e.requestId === ev.requestId);
    if (!bubble) return;
    bubble.unanswered = false;
    const ta = $('#composerInput');
    if (ev.state === 'failed' || ev.state === 'unconfirmed' || state.openSheetId !== id || !ta || ta.value.trim() !== bubble.content) return;
    ta.value = '';
    ta.style.height = '';
    ta.dispatchEvent(new Event('input'));
  }

  async function sendPhotos(id, caption, photos) {
    const text = caption || 'Please look at the attached photos.';
    const bubble = { role: 'me', content: text, images: photos.length, ts: Date.now() / 1000, queued: true, status: 'sent', retryable: false };
    const conv = ensureConvo(id);
    conv.push(bubble); conv.lastSent = bubble; renderConvo(id, { stick: true });
    const form = new FormData();
    form.append('sessionId', id); form.append('profile', CURRENT_PROFILE); form.append('text', text);
    photos.forEach((photo, i) => form.append('photos', photo.blob, 'photo-' + (i + 1) + '.jpg'));
    try {
      const r = await api('POST', '/api/rc/ask', form);
      if (!r || !r.requestId || !r.sendId) throw new Error('No queue receipt returned');
      bubble.requestId = r.requestId;
      if (bubble.status === 'sent') { bubble.status = r.status || 'queued'; bubble.queued = true; }
      toast('Photos queued', 'Delivery status appears below the message.');
      renderConvo(id); return true;
    } catch (e) {
      const uncertain = e.unsure || !e.status; // no status here also means: no queue receipt
      bubble.queued = false; bubble.status = uncertain ? 'unconfirmed' : 'failed';
      bubble.error = uncertain ? 'Delivery unconfirmed. Check the session before sending again.' : e.message;
      toast(uncertain ? 'Photo delivery unconfirmed' : 'Photos not sent', bubble.error);
      renderConvo(id); return false;
    }
  }

  // Keep the same bubble and send ID. Never re-submit its text through /ask:
  // an absent transcript match can be a false negative, not a lost message.
  async function retrySend(id, entry, newCheck = false) {
    if (!DeckThread.canRetry(entry)) return;
    entry.redelivering = true;
    renderConvo(id);
    const profile = CURRENT_PROFILE;
    let operationId = '';
    try {
      operationId = DeckThread.beginRedelivery(localStorage, profile, id, entry, () => crypto.randomUUID(), newCheck);
      entry.redeliveryOperationId = operationId;
      const event = await api('POST', '/api/rc/ask/redeliver', {
        sessionId: id, requestId: entry.requestId, sendId: entry.sendId, profile, operationId,
      }, false, 195000);
      if (!event || event.operationId !== operationId || !event.redeliveryOutcome) throw new Error('No matching check receipt');
      DeckThread.finishRedelivery(localStorage, profile, id, entry, operationId);
      delete entry.redeliveryOperationId;
      if (CURRENT_PROFILE === profile) DeckThread.applyAskState(ensureConvo(id), event);
    } catch (err) {
      // SSE may have acknowledged the operation while its HTTP response was lost.
      if (!operationId || entry.redeliveryOperationId === operationId) entry.redeliveryReason = 'Re-delivery not confirmed: ' + err.message;
    } finally {
      entry.redelivering = false;
      renderConvo(id);
    }
  }

  // A phone may miss the final SSE while asleep. Re-read retained queue receipts
  // on reconnect; never release them as a side effect of refreshing the UI.
  function refreshDeliveryStates(id) {
    ensureConvo(id).forEach(async entry => {
      // Read-only recovery, including failed sends reopened by another client.
      const noReceipt = DeckThread.awaitsOutcome(entry);
      if (!(noReceipt || DeckThread.canRetry(entry)) || entry.checkingDelivery ||
          (entry.checkedAt && Date.now() - entry.checkedAt < 30000)) return;
      entry.checkingDelivery = true;
      entry.checkedAt = Date.now();
      try {
        const query = new URLSearchParams(noReceipt ? { sessionId: id, requestId: entry.requestId } : { sessionId: id, requestId: entry.requestId, sendId: entry.sendId });
        const event = await api('GET', '/api/rc/ask/status?' + query);
        settleUnanswered(id, event);
        DeckThread.applyAskState(ensureConvo(id), event);
        const pend = state.pending.get(id);
        if (pend && pend.requestId === entry.requestId && event.state !== 'sent') { state.pending.delete(id); renderDeck(); }
        if (event.handover) setTimeout(() => refreshDeliveryStates(id), 31000);
      } catch (err) {
        if (noReceipt && err.status === 404) {
          // Its request is long over (12 s): the server never took this message.
          entry.unanswered = entry.handover = entry.queued = false;
          entry.status = 'failed';
          entry.error = 'the server has no record of it. Send it again.';
          const pend = state.pending.get(id);
          if (pend && pend.requestId === entry.requestId) { state.pending.delete(id); renderDeck(); }
        } else if (!noReceipt) entry.redeliveryReason = 'Delivery status unavailable: ' + err.message;
      } finally {
        entry.checkingDelivery = false;
        renderConvo(id);
      }
    });
  }

  // ----- attention: guarded approvals + request_user_input forms -----
  // refreshSnapshot (after a refused send) re-reads a kept question card's menu snapshot; returns
  // true when it did.
  async function checkAttention(s, userInitiated, refreshSnapshot) {
    const mount = $('#approveMount');
    if (!mount || state.openSheetId !== s.id) return;

    const btn = $('#sheetCheckPerm');
    if (btn?.disabled && !refreshSnapshot) return;
    // A post-send refresh supersedes a poll that started before the response.
    const read = mount.attnRead = (mount.attnRead || 0) + 1;
    const current = () => $('#approveMount') === mount && state.openSheetId === s.id && mount.attnRead === read;
    if (btn) { btn.classList.add('busy'); btn.disabled = true; }
    try {
      const r = await api('GET', '/api/rc/attention?id=' + encodeURIComponent(s.id));
      if (!current()) return;
      const currentRead = noteAttention(s.id, r);
      if (currentRead === false) return; // superseded by a newer mark
      if (currentRead && r.pending) {
        // The same request is already docked: keep the form (a half-filled answer, a send in progress).
        // An explicit check or a refused send takes the pane's current menu snapshot, so a stale-card
        // refusal is answered by sending again, not by closing and reopening the sheet.
        const docked = mount.querySelector('.approve-card');
        // A request can keep its ID while switching from questions to review,
        // or from pane-only fallback to an answerable form. Don't keep an obsolete UI.
        if (docked?.classList.contains('sending') && !refreshSnapshot) return;
        if (docked && docked.dataset.attnId === r.id &&
            (r.kind !== 'question' || docked.dataset.view === questionView(r))) {
          const fresh = (userInitiated || refreshSnapshot) && docked.attnInfo;
          if (fresh) docked.attnInfo.menuState = r.menuState;
          renderDeck(); return !!fresh;
        }
        if (r.kind === 'question') renderQuestionPanel(s, r);
        else renderApprovePanel(s, r);
      } else if (!currentRead) {
        // A transient pane error must not wipe a docked card (a half-filled answer); only a read that
        // says nothing is pending removes it.
        if (!mount.querySelector('.approve-card')) mount.innerHTML = '';
        if (userInitiated) mount.appendChild(approveNote('Couldn\'t verify this session\'s live attention state.'));
      } else {
        mount.innerHTML = '';
        if (userInitiated) mount.appendChild(approveNote('No pending approval or question.'));
      }
      renderDeck();
    } catch (e) {
      if (!current()) return;
      if (!mount.querySelector('.approve-card')) mount.innerHTML = '';
      // no answer to a look that he did not ask for: the next one comes by itself, and the line above
      // the list says it when it lasts
      if (e.status || userInitiated) mount.appendChild(approveNote('Couldn\'t check attention: ' + e.message));
      if (userInitiated) toast('Attention refresh failed', e.message);
    } finally {
      if (btn && mount.attnRead === read) { btn.classList.remove('busy'); btn.disabled = false; }
      syncComposerLock();
    }
  }

  function approveNote(text) {
    const n = el('div', 'approve-note');
    n.textContent = text;
    return n;
  }

  // Never disable editing for a menu. Keep the draft and existing capabilities;
  // updateSend gates delivery until a fresh attention read clears the dialog.
  function syncComposerLock() {
    const ta = $('#composerInput');
    if ($('#approveMount .approve-card')) hideSlashPop();
    ta?.parentElement?.updateSend?.();
  }

  // "Bash command" / "git push origin main": the dialog's first two lines, as
  // a one-glance summary above the verbatim text.
  function permissionSummary(text) {
    const lines = String(text || '').split('\n')
      .map((l) => l.replace(/^[\s│╭╮╰╯─]+|[\s│╭╮╰╯─]+$/g, ''))
      .filter(Boolean);
    return { kind: lines[0] || 'Permission request', what: lines[1] || '' };
  }

  // Claude blocks an unattended request itself when its timer (info.expiresAt, unix seconds)
  // runs out; the card shows the time left, counted down locally.
  function approveDeadline(expiresAt, nowMs) {
    const left = Math.round(expiresAt - nowMs / 1000);
    if (left <= 0) return { expired: true, text: 'Claude’s timer ran out; it has most likely blocked this request.' };
    return { expired: false, text: 'Claude auto-blocks this request in ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') + '.' };
  }

  // Render the Approve dock with the ACTUAL permission text the server read.
  function renderApprovePanel(s, info) {
    const mount = $('#approveMount');
    if (!mount) return;
    const sum = permissionSummary(info.text);
    const wrap = el('div', 'approve-card');
    wrap.dataset.attnId = info.id || '';
    wrap.innerHTML =
      '<div class="approve-head"><span class="dot"></span><div class="approve-sum">' +
        '<div class="approve-kind">' + esc(sum.kind) + '</div>' +
        (sum.what ? '<div class="approve-cmd">' + esc(sum.what) + '</div>' : '') +
      '</div></div>' +
      '<div class="approve-body"><pre class="perm-text" id="permText"></pre></div>' +
      (info.expiresAt ? '<div class="approve-deadline" id="approveDeadline"></div>' : '') +
      (info.readOnlyReason ? '<div class="approve-deadline" id="approvePartial">' + esc(info.readOnlyReason) + '</div>' : '') +
      '<div class="approval-actions" id="approvalActions"></div>' +
      '<div class="approve-foot" id="approveFoot">' + (info.readOnly ? 'This request cannot be approved from here.' : 'The live dialog is re-checked before any key is sent.') + '</div>';
    mount.innerHTML = '';
    mount.appendChild(wrap);
    // Set the real text as textContent so line breaks/monospace are preserved
    // verbatim and nothing is interpreted as HTML.
    $('#permText', wrap).textContent = info.text || '(no request text returned)';
    const dl = info.expiresAt ? $('#approveDeadline', wrap) : null;
    if (dl) {
      const paint = () => {
        const d = approveDeadline(info.expiresAt, Date.now());
        dl.textContent = d.text;
        dl.classList.toggle('expired', d.expired);
        return d.expired;
      };
      if (!paint()) {
        const t = setInterval(() => { if (!wrap.isConnected || paint()) clearInterval(t); }, 1000);
      }
    }
    const actions = $('#approvalActions', wrap);
    const labels = { 'approve-once': 'Hold to approve', 'approve-prefix': 'Hold: approve and don\'t ask again', decline: 'Decline' };
    const button = (action) => {
      const b = el('button', 'attention-action ' + (action === 'decline' ? 'decline' : 'approve'));
      b.textContent = labels[action] || action;
      if (action === 'decline') b.addEventListener('click', () => respondAttention(s, info, action, []));
      else wireHoldAction(b, () => respondAttention(s, info, action, []));
      return b;
    };
    // Main row: Decline left, Hold-to-approve right. Anything else (approve
    // prefix) sits behind "More options" so it can't be hit by accident.
    const acts = info.actions || [];
    const main = el('div', 'approval-main');
    ['decline', 'approve-once'].forEach((a) => { if (acts.includes(a)) main.appendChild(button(a)); });
    if (main.children.length) actions.appendChild(main);
    const rest = acts.filter((a) => a !== 'decline' && a !== 'approve-once');
    if (rest.length) {
      const more = el('details', 'approval-more');
      more.appendChild(el('summary', null, 'More options'));
      rest.forEach((a) => more.appendChild(button(a)));
      actions.appendChild(more);
    }
    if (!acts.includes('decline')) actions.appendChild(terminalAnswerLink());
    syncComposerLock();
  }

  function terminalAnswerLink() {
    // Reuse the header's session- and profile-checked, same-window destination.
    const href = $('.sheet-term')?.getAttribute('href');
    if (!href) return approveNote('Answer in this session’s host terminal (phone terminal unavailable for this profile).');
    const link = el('a', 'menu-terminal', 'Answer in terminal');
    link.href = href;
    return link;
  }

  function questionView(info) {
    const review = info.actions?.includes('submit');
    return JSON.stringify([!!info.readOnly, info.readOnlyReason, info.questions, info.actions, review && info.text, review && info.menuState]);
  }

  function renderQuestionPanel(s, info) {
    const mount = $('#approveMount');
    if (!mount) return;
    const wrap = el('div', 'approve-card question-card');
    wrap.dataset.attnId = info.id || '';
    wrap.dataset.view = questionView(info);
    wrap.attnInfo = info; // refresh the snapshot only while keeping exactly this form
    const actions = info.actions || [];
    const review = actions.includes('submit');
    const direct = s.tool === 'claude' && info.questions?.length === 1 && !info.questions[0].multiSelect;
    const title = review ? 'Review your answers' : info.readOnly ? 'Waiting for your choice' :
      (s.tool === 'codex' ? 'Codex' : s.tool === 'claude' ? 'Claude' : 'Agent') + ' needs input' + (info.questions?.length > 1 ? ' · ' + info.questions.length + ' questions' : '');
    wrap.innerHTML = '<div class="approve-head"><span class="dot"></span>' + esc(title) + '</div>' +
      '<div class="approve-body"><form id="questionForm"></form><div class="approve-foot" id="approveFoot"></div></div><div class="menu-actions"></div>';
    mount.innerHTML = '';
    mount.appendChild(wrap);
    syncComposerLock();
    const form = $('#questionForm', wrap);
    const bar = $('.menu-actions', wrap);
    const foot = $('#approveFoot', wrap);
    if (actions.includes('dismiss')) {
      const dismiss = el('button', 'attention-action', 'Dismiss (Esc)');
      dismiss.type = 'button';
      dismiss.addEventListener('click', () => respondAttention(s, info, 'dismiss', []));
      bar.appendChild(dismiss);
    } else bar.appendChild(terminalAnswerLink());
    if (review || info.readOnly) {
      if (review) {
        form.appendChild(el('pre', 'perm-text', info.text));
        const submit = el('button', 'question-submit', 'Submit answers');
        submit.type = 'button';
        submit.addEventListener('click', () => respondAttention(s, info, 'submit', []));
        bar.appendChild(submit);
        foot.textContent = 'Check the answers above before submitting.';
      } else {
        renderQuestionReadOnly(info, form);
        foot.textContent = info.readOnlyReason || 'These choices could not be verified. Answer in the terminal or draft a message below.';
        if (actions.includes('dismiss')) bar.appendChild(terminalAnswerLink());
      }
      return;
    }
    foot.textContent = direct ? 'Tap a choice to send it, or enter your own answer.' : 'Answers are sent only while this exact request is still live.';
    const fields = [];
    (info.questions || []).forEach((q) => {
      const field = el('fieldset', 'question-field');
      const legend = el('legend', null, q.header || 'Question');
      field.appendChild(legend);
      field.appendChild(el('div', 'question-text', q.question || ''));
      if (q.multiSelect) field.appendChild(el('div', 'approve-foot', 'Select one or more choices.'));
      const inputs = [];
      (q.options || []).forEach((opt, i) => {
        const label = el(direct ? 'button' : 'label', 'question-option' + (/\((rec\.?|recommended)\)/i.test(opt.label) ? ' rec' : ''));
        if (direct) {
          label.type = 'button';
          label.addEventListener('click', () => respondAttention(s, info, 'answer', [{ id: q.id, answer: opt.label }]));
        } else {
          const input = document.createElement('input');
          input.type = q.multiSelect ? 'checkbox' : 'radio'; input.name = q.id; input.value = opt.label; input.required = !q.multiSelect;
          inputs.push(input);
          label.appendChild(input);
        }
        const copy = el('span');
        copy.innerHTML = '<b>' + esc(opt.label) + '</b>' + (opt.description ? '<small>' + esc(opt.description) + '</small>' : '');
        label.appendChild(copy); field.appendChild(label);
      });
      let radio, text;
      const clearValidity = () => { if (inputs[0]) inputs[0].setCustomValidity(''); if (text) text.setCustomValidity(''); };
      inputs.forEach((input) => input.addEventListener('input', clearValidity));
      if (s.tool !== 'opencode' || q.allowCustom === true) {
        const custom = el('label', 'question-option');
        radio = document.createElement('input');
        radio.type = q.multiSelect ? 'checkbox' : 'radio'; radio.name = q.id; radio.value = '__other__'; radio.required = !q.multiSelect;
        text = document.createElement('input');
        text.type = 'text'; text.className = 'question-freeform'; text.placeholder = 'Other answer';
        text.addEventListener('focus', () => { radio.checked = true; });
        [radio, text].forEach((input) => input.addEventListener('input', clearValidity));
        text.addEventListener('focus', clearValidity);
        custom.appendChild(radio); custom.appendChild(text); field.appendChild(custom);
      }
      form.appendChild(field);
      fields.push({ q, inputs, radio, text });
    });
    // Native form association preserves validation/keyboard submit; keep the
    // button outside the scrollable choices so it is reachable on the phone.
    const submit = el('button', 'question-submit', direct ? 'Send other answer' : 'Submit answers');
    submit.type = 'submit'; submit.setAttribute('form', form.id); bar.appendChild(submit);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const answers = [];
      for (const { q, inputs, radio, text } of fields) {
        if (q.multiSelect) {
          const options = inputs.flatMap((input, i) => input.checked ? [i + 1] : []);
          const answer = radio?.checked ? text.value.trim() : '';
          if (radio?.checked && !answer) {
            text.setCustomValidity('Enter your other answer.'); text.reportValidity(); return;
          }
          if (!options.length && !answer) {
            if (inputs[0]) { inputs[0].setCustomValidity('Select at least one choice.'); inputs[0].reportValidity(); }
            return;
          }
          answers.push({ id: q.id, options, answer });
          continue;
        }
        const checked = form.querySelector('input[type=radio][name="' + CSS.escape(q.id) + '"]:checked');
        if (!checked) return;
        let answer = checked.value;
        if (answer === '__other__') {
          answer = checked.parentElement.querySelector('.question-freeform').value.trim();
          if (!answer) return;
        }
        answers.push({ id: q.id, answer });
      }
      respondAttention(s, info, 'answer', answers);
    });
  }

  // Unsupported pane: present a list, not inert cards that look tappable.
  function renderQuestionReadOnly(info, box) {
    (info.questions || []).forEach((q) => {
      const field = el('fieldset', 'question-field');
      field.appendChild(el('legend', null, q.header || 'Question'));
      field.appendChild(el('div', 'question-text', q.question || ''));
      const list = el('ol');
      (q.options || []).forEach((opt) => list.appendChild(el('li', '', opt.label + (opt.description ? ' — ' + opt.description : ''))));
      field.appendChild(list);
      box.appendChild(field);
    });
  }

  function wireHoldAction(button, action) {
    const HOLD_MS = 800;
    let timer = null, fired = false;
    const begin = (e) => {
      e.preventDefault(); fired = false; button.classList.add('armed');
      timer = setTimeout(() => { fired = true; button.disabled = true; action(); }, HOLD_MS);
    };
    const cancel = () => { if (!fired) { clearTimeout(timer); button.classList.remove('armed'); } };
    button.addEventListener('mousedown', begin);
    button.addEventListener('touchstart', begin, { passive: false });
    ['mouseup', 'mouseleave', 'touchend', 'touchcancel'].forEach((ev) => button.addEventListener(ev, cancel));
  }

  // An answer walk takes seconds (a key per question, each verified against the live pane), so the
  // docked card says what it is doing: server progress when it arrives ("Answering 2/4…"), the
  // elapsed time, and on failure the reason, on the card and as a note in the thread.
  const attnSend = { key: '', t0: 0, timer: null, label: '' };

  function attnFoot(text, bad) {
    const foot = $('#approveFoot');
    if (!foot) return;
    foot.textContent = text;
    foot.style.color = bad ? 'var(--red)' : '';
  }

  function attnSendTick() {
    const card = $('#approveMount .approve-card');
    if (!card || attnSend.key !== state.openSheetId + '|' + card.dataset.attnId) return;
    const sec = Math.floor((Date.now() - attnSend.t0) / 1000);
    attnFoot(attnSend.label + (sec >= 2 ? ' ' + sec + ' s' : ''));
  }

  function attnLock(on) {
    const card = $('#approveMount .approve-card');
    if (!card) return;
    card.classList.toggle('sending', on);
    card.querySelectorAll('button,input').forEach((b) => { b.disabled = on; });
  }

  async function respondAttention(s, info, action, answers) {
    const card = $('#approveMount .approve-card');
    const current = () => state.openSheetId === s.id && $('#approveMount .approve-card') === card;
    if (attnSend.key) { toast('Please wait', 'Another menu response is still being checked.'); return; }
    attnSend.key = s.id + '|' + info.id;
    attnSend.t0 = Date.now();
    attnSend.label = action === 'answer' ? 'Sending your answers…' : 'Sending…';
    attnLock(true);
    clearInterval(attnSend.timer);
    attnSend.timer = setInterval(attnSendTick, 500);
    attnSendTick();
    try {
      const r = await api('POST', '/api/rc/attention/respond', {
        sessionId: s.id, profile: CURRENT_PROFILE, attentionId: info.id, menuState: info.menuState, action, answers: answers || [],
      }, false, action === 'answer' ? DeckNetwork.answerBudget((info.questions || []).length) : undefined);
      if (r && r.responded) {
        noteAttention(s.id, r);
        if (current()) {
          attnLock(false);
          await checkAttention(s, false, true);
        }
        const secs = ((Date.now() - attnSend.t0) / 1000).toFixed(1);
        const label = !r.cleared ? r.reason || 'Response sent; menu closure not confirmed' : action === 'dismiss' ? '✓ menu dismissed' :
          ['answer', 'submit'].includes(action) ? '✓ answers submitted' : '✓ response sent';
        ensureConvo(s.id).push({ role: 'note', content: label + ' · ' + secs + ' s', ts: Date.now() / 1000 });
        renderConvo(s.id); renderDeck();
      }
    } catch (e) {
      const msg = e.status === 403 ? e.message : DeckThread.answerFailureLabel(e);
      if (current()) { attnLock(false); attnFoot(msg, true); }
      if (e.status === 403) toast('Not sent', e.message);
      else {
        ensureConvo(s.id).push({ role: 'error', content: /^Not sent/.test(msg) ? 'Answer ' + msg.charAt(0).toLowerCase() + msg.slice(1) : msg, ts: Date.now() / 1000 });
        renderConvo(s.id);
      }
      const refreshed = await checkAttention(s, false, true);
      if (state.openSheetId === s.id && $('#approveMount .approve-card')) {
        attnFoot(msg + (refreshed && info.menuState ? ' The menu was re-read; check your choices and send again.' : ''), true);
      }
    } finally {
      clearInterval(attnSend.timer);
      attnSend.timer = null;
      attnSend.key = '';
    }
  }

  // ---------------------------------------------------------------------------
  // SSE streams
  // ---------------------------------------------------------------------------
  let evRC = null;
  let reconnectTimer = null, connectDeadline = null;
  // offline: no connection, as far as this page knows    lost: the event stream broke, so events were missed
  // watchFrom: since when somebody looks, for hostState (recovery.js)
  const connection = { offline: true, lost: true, failures: 0, lastContact: 0, watchFrom: Date.now() };
  // Any answer of the server, also a refusal.
  function heard() {
    connection.lastContact = Date.now();
    if (!connection.offline) return;
    connection.offline = false;
    connectionIsBack();
    renderConnection();
  }

  function teardownStreams() {
    clearTimeout(reconnectTimer); reconnectTimer = null;
    clearTimeout(connectDeadline); connectDeadline = null;
    if (evRC) { evRC.close(); evRC = null; }
  }

  function setConn(text, cls, away) {
    const led = $('#titleLed');
    if (led) { led.className = 'title-led' + (cls ? ' ' + cls : ''); led.title = text; }
    const strip = $('#connStrip');
    if (strip) { strip.className = 'conn ' + cls; strip.hidden = cls === 'live'; $('#connText').textContent = text; }
    const sheet = $('#sheetConnection');
    if (sheet) { sheet.className = 'conn ' + cls; sheet.hidden = cls === 'live'; $('.conn-text', sheet).textContent = text; }
    for (const n of [strip, sheet]) if (n) $('.conn-acts', n).hidden = !away;
  }
  // "Try again", and on an iPhone a way to the Tailscale app. A link cannot switch it on
  // (tailscale/tailscale#14679). That this one opens the app on iOS is what Tailscale's support told others
  // (delize/tailscale-chrome-helper#1); not tried on an iPhone here.
  const onIOS = /iPhone|iPad|iPod/.test(navigator.userAgent || '') || navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  function connActs(again) {
    const box = el('span', 'conn-acts'), go = el('button', 'conn-again', 'Try again'), ts = el('a', 'conn-ts', 'Open Tailscale');
    go.type = 'button';
    go.addEventListener('click', (e) => { e.stopPropagation(); during(go, again, { say: 'Trying…' }); });
    ts.href = 'tailscale://navigate/main/devices';
    ts.hidden = !onIOS;
    box.hidden = true;
    box.append(go, ts);
    return box;
  }
  // Without a new start of the clock in hostState: the line stays until something came.
  function connAgain() { connection.failures = 0; startStreams(); return resyncAll(); }
  if ($('#connStrip')) $('#connStrip').append(connActs(connAgain));
  const connectionNow = () => Object.assign({ noNetwork: navigator.onLine === false }, connection);
  const listFreshness = { at: 0, cached: false, serverStale: false, loading: false, error: '', denied: false };
  function renderConnection() {
    if (document.visibilityState !== 'visible') return; // the timers stand still: an old list means nothing
    const now = DeckRecovery.hostState(connectionNow(), listFreshness, tower.host);
    setConn(now.text, now.kind, now.away);
    const stamp = $('#towerAsOf');
    const gen = (tower.model || tower.data || {}).generated_at;
    if (stamp && gen) {
      stamp.textContent = towerStamp(gen);
      stamp.classList.toggle('stale', connection.offline || Date.now() - Date.parse(gen) > 1800000);
    }
  }

  // A navigation cancels this page's in-flight fetches; api() reacts to that failure by
  // reopening the event stream, i.e. constructing an EventSource inside a document that is
  // already stopping its loads. WebKit reports that load as an unresolved "access control
  // checks" error. Do not (re)open the stream while the page is being left. Only
  // beforeunload sets this, and it fires before the fetches are cancelled; pagehide also
  // fires when iOS merely suspends the app, and a resume must still reconnect. beforeunload
  // can be followed by staying (a download), so the flag expires; it must lapse before the
  // first reconnect timer (DeckNetwork.retryDelay >= 2 s) so a cancelled stream still
  // reopens. pageshow clears it.
  let leaving = false, leavingTimer = null;
  window.addEventListener('beforeunload', () => {
    leaving = true; clearTimeout(leavingTimer);
    leavingTimer = setTimeout(() => { leaving = false; }, 1500);
  });
  window.addEventListener('pageshow', () => { leaving = false; clearTimeout(leavingTimer); });

  function startStreams() {
    if (leaving) return;
    teardownStreams();
    if (!TOKEN) return;
    const es = new EventSource(tokenURL('/api/rc/events'));
    evRC = es;
    const failed = () => {
      if (evRC !== es) return;
      teardownStreams();
      connection.lost = true;
      connection.failures++;
      if (Date.now() - connection.lastContact > 12000) connection.offline = true; // else other answers do come
      const delay = DeckNetwork.retryDelay(connection.failures);
      renderConnection();
      reconnectTimer = setTimeout(startStreams, delay);
    };
    connectDeadline = setTimeout(failed, 12000);
    es.onopen = () => {
      if (evRC !== es) return;
      clearTimeout(connectDeadline); connectDeadline = null;
      const recovering = connection.lost || connection.offline;
      connection.lost = false; connection.failures = 0;
      heard();
      renderConnection();
      if (recovering) { connectionIsBack(); resyncAll(); }
    };
    es.onerror = failed;
    es.onmessage = (m) => {
      if (evRC !== es) return;
      heard();
      let ev; try { ev = JSON.parse(m.data); } catch (_) { return; }
      handleRCEvent(ev);
    };
  }

  // Everything a backgrounded or disconnected app can have missed.
  function resyncAll() {
    const list = loadSessions(false);
    if (towerKnown) reloadTower(); else loadTower(); // a read from before he left may hang, and is old
    loadInbox(); // pushes that arrived while backgrounded (no SSE then)
    if (state.openSheetId) {
      refreshDeliveryStates(state.openSheetId);
      reconcileTranscriptTail(state.openSheetId);
      const open = state.sessions.get(state.openSheetId);
      if (open) checkAttention(open, false);
    }
    state.convos.forEach((conv, id) => {
      if (id !== state.openSheetId && conv.some(DeckThread.awaitsOutcome)) refreshDeliveryStates(id);
    });
    return list;
  }

  function handleRCEvent(ev) {
    if (!ev || !ev.type) return;
    if (ev.type === 'notification') {
      addInboxItem(ev.notification);
      const n = ev.notification || {};
      if ((n.kind === 'question' || n.kind === 'approval') && n.sessionId && n.sessionId === state.openSheetId) {
        const open = state.sessions.get(n.sessionId);
        if (open) checkAttention(open, false);
      }
      return;
    }
    if (ev.type === 'tower-overview') {
      if (!$('#screenTower').hidden) reloadTower();
      else {
        tower.unseen = true; renderTowerBadge();
        if (!$('#screenInbox').hidden) refreshTowerData(true);
      }
      return;
    }
    if (ev.type === 'handin') { if (handin) handin.refresh(); return; }
    if (ev.type === 'tower-reply-waiting') {
      if (ev.choice) { if (choiceStore) { choiceStore.sync({ [ev.ask]: ev.choice }); paintChoices(); } }
      else { tower.sends.waiting(ev.ask, ev.requestId, ev.at, ev.why); paintTyped(); }
      return;
    }
    if (ev.type === 'tower-reply-result') {
      if (ev.choice && choiceStore) { choiceStore.verdict(ev.ask, ev.choice); paintChoices(); }
      const st = ev.state || (ev.error ? 'unknown' : 'sent');
      if (!ev.choice) { tower.sends.verdict(ev.ask, ev.requestId, st, ev.error); paintTyped(); }
      if (st === 'sent') toast('Delivered to tower', 'ask ' + (ev.ask || '') + ' answered');
      else if (st === 'unknown') toast('Not confirmed', 'Tower may or may not have your answer to ' + (ev.ask || '') + ': ' + (ev.error || ''));
      else toast('Not delivered to tower', ev.error || '');
      return;
    }
    const id = ev.sessionId;
    if (ev.operationId && ev.profile !== undefined && ev.profile !== CURRENT_PROFILE) return;
    if (ev.type === 'ask-state' && ((ev.state === 'sent' && !ev.sendId) || ev.state === 'steered')) {
      // already reflected locally on send; ensure pending exists
      settleUnanswered(id, ev);
      if (ev.state === 'sent') DeckThread.applyAskState(ensureConvo(id), ev);
      if (id && !state.pending.has(id)) state.pending.set(id, { ctx: 'thinking', requestId: ev.requestId });
      renderConvo(id);
      if (ev.state === 'steered' && id && state.openSheetId === id) toast('Steered', 'Injected into the current Codex turn.');
    } else if (ev.type === 'ask-state' && ['sent', 'queued', 'delivering', 'delivered', 'unconfirmed', 'lost', 'failed', 'blocked_unknown', 'unsupported', 'pending', 'refused'].includes(ev.state)) {
      // Delivery progress of a queued send (agent-deck's durable queue). The
      // reply arrives through the transcript reconcile / reply push, never as
      // a per-request "reply" event, so drop the per-message "thinking"
      // spinner; the bubble itself carries the status (queued (n) / delivered
      // / failed + Retry).
      settleUnanswered(id, ev);
      const bubble = DeckThread.applyAskState(ensureConvo(id), ev);
      if (bubble && ev.operationId && ev.redeliveryOutcome && ev.profile === CURRENT_PROFILE) {
        try {
          DeckThread.finishRedelivery(localStorage, CURRENT_PROFILE, id, bubble, ev.operationId);
          if (bubble.redeliveryOperationId === ev.operationId) delete bubble.redeliveryOperationId;
        } catch (_) { /* Retain the key if storage is unavailable; replay is safe. */ }
      }
      state.pending.delete(id);
      renderConvo(id);
      renderDeck();
      if (ev.state === 'failed') notifyForeground(id, 'error', 'Message not delivered', ev.error || '');
      else if (ev.state === 'queued' && !ev.position && !ev.redeliveryReason && state.openSheetId === id && bubble) toast('Queued', 'The agent will run it after the current turn.');
    } else if (ev.type === 'ask-state' && ev.state === 'stopping') {
      if (id && state.openSheetId === id) toast('Stopping', 'Interrupt sent; waiting for rollout confirmation.');
    } else if (ev.type === 'reply') {
      const conv = ensureConvo(id);
      const pend = state.pending.get(id);
      state.pending.delete(id);
      // mark prior queued user bubble as no longer queued
      conv.forEach((e) => { if (e.role === 'me') e.queued = false; });
      if (ev.error) {
        conv.push({ role: 'error', content: ev.error, ts: ev.ts });
        notifyForeground(id, 'error', 'Turn failed', ev.error);
      } else {
        const content = cleanReplyContent(ev.content);
        conv.push({ role: 'reply', content, ts: ev.ts });
        notifyForeground(id, 'finished', titleFor(id) + ' replied', oneLine(content, 90));
      }
      renderConvo(id);
      renderDeck();
    } else if (ev.type === 'slash-result') {
      // Slash commands produce no reply — show a subtle confirmation, not a bubble.
      const conv = ensureConvo(id);
      state.pending.delete(id);
      conv.forEach((e) => { if (e.role === 'me') { e.queued = false; if (e.requestId === ev.requestId) e.handover = e.unanswered = false; } });
      if (ev.error) {
        conv.push({ role: 'error', content: (ev.command || 'command') + ' failed: ' + ev.error, ts: ev.ts });
      } else if (ev.output) {
        // Printing slash (/context, /cost, …): show the captured pane output in
        // a collapsible block alongside the sent confirmation.
        conv.push({ role: 'slash-out', command: ev.command || 'command', content: ev.output, ts: ev.ts });
      } else {
        conv.push({ role: 'note', content: '✓ ' + (ev.command || 'command') + ' sent', ts: ev.ts });
      }
      renderConvo(id);
      renderDeck();
    } else if (ev.type === 'approve-result') {
      if (id && state.openSheetId === id) {
        const s = state.sessions.get(id); if (s) checkAttention(s, false);
      }
    } else if (ev.type === 'attention-progress') {
      if (attnSend.key === ev.sessionId + '|' + ev.attentionId) {
        attnSend.label = DeckThread.answerProgressLabel(ev) || attnSend.label;
        attnSendTick();
      }
    } else if (ev.type === 'attention') {
      // Even an old event can carry a final verdict for a different card.
      for (const key of Array.isArray(ev.resolved) ? ev.resolved : []) {
        resolvedCards.add(key);
        if (ev.resolvedBy?.[key]) closedBy.set(key, ev.resolvedBy[key]);
      }
      const s = lookupSession(id), current = noteAttention(id, ev);
      updateInbox();
      if (current) renderDeck();
      if (s && state.openSheetId === id) checkAttention(s, false);
    } else if (ev.type === 'attention-result') {
      // A walk that failed after the phone stopped waiting (the host kept going): say how far it got.
      if (id && state.openSheetId === id && ev.error && !attnSend.key) {
        const s = state.sessions.get(id);
        if (s) {
          checkAttention(s, false, true);
          attnFoot(DeckThread.answerFailureLabel({ message: ev.error, status: 409, data: { done: ev.done, total: ev.total } }), true);
        }
      }
      if (id && state.openSheetId === id && ev.responded) {
        const s = state.sessions.get(id);
        if (s) {
          checkAttention(s, false);
        }
      }
    }
  }

  function titleFor(id) {
    const s = lookupSession(id);
    return (s && s.title) || 'Session';
  }

  // Foreground notify: when the app is visible we show an in-app toast instead of
  // a (suppressed) system push. Honors the per-type prefs.
  function notifyForeground(id, kind, title, body) {
    if (!prefs[kind]) return;
    if (document.visibilityState !== 'visible') return; // system push handles backgrounded
    toast(title, body, () => openSession(id));
  }

  // ---------------------------------------------------------------------------
  // Presence (CRITICAL: server suppresses push when focus is unknown)
  // ---------------------------------------------------------------------------
  async function postPresence(focused) {
    try {
      await fetch('/api/rc/push/presence', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ focused, endpoint: state.pushEndpoint || '' }), // only this device is held back
        keepalive: true, // allow delivery during page-hide
      });
    } catch (_) { /* best-effort */ }
  }

  function wirePresence() {
    document.addEventListener('visibilitychange', () => {
      postPresence(document.visibilityState === 'visible');
    });
    window.addEventListener('blur', () => postPresence(false));
    window.addEventListener('focus', () => postPresence(true));
    // Post focused:false right before backgrounding so push works.
    window.addEventListener('pagehide', () => postPresence(false));
    // Initial state.
    postPresence(document.visibilityState === 'visible');
  }

  // ---------------------------------------------------------------------------
  // Push opt-in / settings
  // ---------------------------------------------------------------------------
  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const arr = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
    return arr;
  }

  function isStandalone() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }
  function pushSupported() {
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  }

  async function registerSW() {
    if (!('serviceWorker' in navigator)) return null;
    try {
      return await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    } catch (e) {
      return null;
    }
  }

  async function refreshPushUI() {
    // setup checklist
    mark($('#reqInstall'), isStandalone());
    mark($('#reqSupport'), pushSupported());
    mark($('#reqPerm'), 'Notification' in window && Notification.permission === 'granted');

    // Pre-opt-in warning: the two preconditions that silently break push.
    const warn = $('#pushWarn');
    if (warn) {
      const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
      if (isIOS && !isStandalone()) {
        warn.hidden = false;
        warn.textContent = "Open deck-remote from its Home-Screen icon — Safari/Brave tabs can't receive notifications.";
      } else if ('Notification' in window && Notification.permission === 'denied') {
        warn.hidden = false;
        warn.textContent = 'Notifications are blocked for this app. Enable them in iOS Settings ▸ deck-remote ▸ Notifications.';
      } else {
        warn.hidden = true;
      }
    }

    loadServerPrefs();

    // fetch config (graceful enabled:false)
    if (!state.pushConfig) {
      try { state.pushConfig = await api('GET', '/api/rc/push/config'); }
      catch (e) { state.pushConfig = { enabled: false, _err: e.message }; }
    }
    const cfg = state.pushConfig;
    const btn = $('#btnEnablePush');
    const sub = $('#subState');
    const subText = $('#subStateText');

    let existing = null;
    if (pushSupported()) {
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) existing = await reg.pushManager.getSubscription();
      } catch (_) {}
    }

    // The server has to hold this device's subscription, under this device: post it again at
    // every start. Only its yes counts as "enabled".
    let held = false, heldErr = '';
    if (existing && cfg && cfg.enabled) {
      try { await api('POST', '/api/rc/push/subscribe', existing.toJSON()); held = true; }
      catch (e) { heldErr = e.message; }
    }
    const endpoint = held ? existing.toJSON().endpoint : '';
    if (endpoint !== (state.pushEndpoint || '')) { // the first presence went out before this was known
      state.pushEndpoint = endpoint;
      postPresence(document.visibilityState === 'visible');
    }

    // iOS exposes PushManager ONLY in an installed (home-screen) PWA, so on iOS
    // a Safari/Brave TAB always fails pushSupported(). Check install state FIRST
    // and guide to Add-to-Home-Screen rather than a misleading "not supported".
    if (/iphone|ipad|ipod/i.test(navigator.userAgent) && !isStandalone()) {
      btn.disabled = true; btn.textContent = 'Add to Home Screen first';
      setSub(sub, subText, '', 'iOS only allows notifications from the installed app: tap <b>Share → Add to Home Screen</b>, open deck-remote from the new icon, then return here.');
    } else if (!pushSupported()) {
      btn.disabled = true; btn.textContent = 'Push not supported here';
      setSub(sub, subText, 'off', 'Push <b>unavailable</b> on this browser. Use a recent iOS/Android browser, installed to the Home Screen.');
    } else if (!cfg || !cfg.enabled) {
      btn.disabled = true; btn.textContent = 'Push disabled on server';
      setSub(sub, subText, 'off', 'The server is running <b>without --push</b>. Restart deck-remote with push to enable.');
    } else if (existing && !held) {
      btn.disabled = false; btn.textContent = 'Enable notifications';
      setSub(sub, subText, 'off', 'The server did <b>not confirm</b> this device: you may get no notifications. ' + esc(heldErr));
    } else if (existing) {
      btn.disabled = false; btn.textContent = 'Notifications enabled ✓';
      setSub(sub, subText, 'ok', 'Push <b>enabled</b> on this device.');
    } else {
      btn.disabled = false; btn.textContent = 'Enable notifications';
      setSub(sub, subText, '', 'Push <b>not yet enabled</b> on this device.');
    }
  }

  function mark(reqEl, done) {
    if (!reqEl) return;
    reqEl.className = 'req ' + (done ? 'done' : 'todo');
    const rm = $('.rmark', reqEl);
    if (rm) rm.textContent = done ? '✓' : '';
  }
  function setSub(sub, subText, cls, html) {
    sub.className = 'sub-state' + (cls ? ' ' + cls : '');
    subText.innerHTML = html;
  }

  // These settings live on the server, one set for all devices. This page shows them and changes
  // one when its switch is tapped; it never writes its own copy over them.
  const SERVER_PREFS = ['approve', 'finished', 'stall', 'files', 'quietOn'];
  const minutes = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
  const clock = (n) => String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');

  function showServerPrefs(p) {
    if (!p) return;
    SERVER_PREFS.forEach((k) => { if (typeof p[k] === 'boolean') prefs[k] = p[k]; });
    ['quietStart', 'quietEnd'].forEach((k) => { if (p[k] >= 0 && p[k] < 1440) prefs[k] = clock(p[k]); });
    savePrefs(prefs);
    paintPrefs();
  }
  function paintPrefs() {
    $$('.toggle[data-pref]').forEach((tg) => tg.classList.toggle('on', !!prefs[tg.dataset.pref]));
    const qr = $('#quietRow');
    if (qr) qr.hidden = !prefs.quietOn;
    const qs = $('#quietStart'), qe = $('#quietEnd');
    if (qs && prefs.quietStart) qs.value = prefs.quietStart;
    if (qe && prefs.quietEnd) qe.value = prefs.quietEnd;
  }
  let prefsRead = 0; // a read that was under way when a switch was tapped is old news
  async function loadServerPrefs() {
    paintPrefs();
    if (prefsRun) return; // its answer has them all
    const mine = ++prefsRead;
    try {
      const p = await api('GET', '/api/rc/push/prefs');
      if (mine === prefsRead) showServerPrefs(p);
    } catch (_) { /* the last known settings stay on screen */ }
  }
  // change: only what was tapped. Quiet hours go with their times, which the server may not have yet.
  // One request at a time; what is tapped meanwhile goes together in the next one. So the last tap
  // decides, on the server too. before: what the switch showed, to put it back.
  let prefsNext = null, prefsRun = null;
  const prefsWas = {}; // what the server has, as far as we know, of what is on its way
  function changeServerPrefs(change, before, from) {
    prefsRead++;
    Object.keys(before).forEach((k) => { if (!(k in prefsWas)) prefsWas[k] = before[k]; });
    prefsNext = Object.assign(prefsNext || {}, change);
    prefsRun = prefsRun || sendPrefs().then((bad) => {
      prefsRun = null;
      if (Object.keys(bad).length) loadServerPrefs();
      return bad;
    });
    during(from, async () => {
      const bad = await prefsRun, k = Object.keys(before).find((x) => bad[x]);
      if (k) throw bad[k];
    }, { after: from && from.closest('.set-row') }).catch(() => {}); // told in sendPrefs
  }
  async function sendPrefs() {
    const bad = {}; // key -> why it was put back
    while (prefsNext) {
      const body = prefsNext, keys = Object.keys(body);
      prefsNext = null;
      const newer = (k) => !!prefsNext && k in prefsNext;
      try {
        const p = await api('POST', '/api/rc/push/prefs', body);
        keys.forEach((k) => {
          delete bad[k];
          if (newer(k)) prefsWas[k] = typeof body[k] === 'number' ? clock(body[k]) : body[k]; else delete prefsWas[k];
        });
        if (!prefsNext) showServerPrefs(p);
      } catch (e) {
        const lost = keys.filter((k) => !newer(k)); // of the others the newer tap decides
        if (lost.length) toast(e.unsure ? 'Setting not confirmed' : 'Setting not changed', e.message);
        lost.forEach((k) => {
          bad[k] = e;
          if (k in prefsWas) prefs[k] = prefsWas[k];
          delete prefsWas[k];
        });
        savePrefs(prefs);
        paintPrefs();
      }
    }
    return bad;
  }
  const quietTimes = () => ({ quietStart: minutes(prefs.quietStart || '22:00'), quietEnd: minutes(prefs.quietEnd || '07:00') });

  async function enablePush() {
    if (!pushSupported()) return;
    const cfg = state.pushConfig;
    if (!cfg || !cfg.enabled || !(cfg.vapidPublicKey || cfg.publicKey)) {
      toast('Push unavailable', 'The server is not running with push enabled.');
      return;
    }
    const btn = $('#btnEnablePush');
    btn.disabled = true; btn.textContent = 'Requesting…';
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        toast('Permission denied', 'Enable notifications for this app in OS settings.');
        await refreshPushUI();
        return;
      }
      const reg = (await navigator.serviceWorker.getRegistration()) || (await registerSW());
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array((cfg.vapidPublicKey || cfg.publicKey)),
      });
      await api('POST', '/api/rc/push/subscribe', sub.toJSON());
      toast('Notifications on', 'You\'ll get pushed when a session needs you.');
    } catch (e) {
      toast('Could not enable push', e.message);
    } finally {
      await refreshPushUI();
    }
  }

  // settings toggles
  $$('.toggle[data-pref]').forEach((tg) => {
    tg.classList.toggle('on', !!prefs[tg.dataset.pref]);
    // The whole row is the tap target, not just the 46px knob.
    const row = tg.closest('.set-row');
    if (row) {
      row.classList.add('tappable');
      row.addEventListener('click', (e) => { if (!tg.contains(e.target)) tg.click(); });
    }
    tg.addEventListener('click', () => {
      const key = tg.dataset.pref;
      const before = { [key]: !!prefs[key] };
      prefs[key] = !prefs[key];
      tg.classList.toggle('on', prefs[key]);
      savePrefs(prefs);
      if (key === 'quietOn') { const qr = $('#quietRow'); if (qr) qr.hidden = !prefs.quietOn; }
      if (key === 'debugLayout') layoutDebug(prefs.debugLayout);
      if (SERVER_PREFS.includes(key)) changeServerPrefs(Object.assign({ [key]: prefs[key] }, key === 'quietOn' ? quietTimes() : {}), before, tg);
    });
  });
  // Quiet-hours time inputs.
  ['#quietStart', '#quietEnd'].forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener('change', () => {
      if (!el.value) { paintPrefs(); return; }
      const before = { quietStart: prefs.quietStart, quietEnd: prefs.quietEnd };
      if (sel === '#quietStart') prefs.quietStart = el.value;
      else prefs.quietEnd = el.value;
      savePrefs(prefs);
      changeServerPrefs(quietTimes(), before, el);
    });
  });
  $('#btnEnablePush').addEventListener('click', enablePush);
  $('#btnTestPush').addEventListener('click', async () => {
    const b = $('#btnTestPush');
    b.disabled = true;
    const old = b.textContent;
    b.textContent = 'Sending…';
    try {
      const r = await api('POST', '/api/rc/push/test');
      const n = (r && r.sent) || 0;
      const results = (r && r.results) || [];
      const oks = results.filter((x) => x.status >= 200 && x.status < 300).length;
      const fails = results.filter((x) => !(x.status >= 200 && x.status < 300));
      if (n === 0) toast('No subscriptions', 'Enable notifications on this device first.');
      else if (fails.length === 0) toast('Test push sent', oks + '/' + n + ' delivered. Check your lock screen.');
      else toast('Push had errors', fails.map((f) => (f.status || 'ERR') + (f.error ? (' ' + f.error) : '')).join(' · '));
    } catch (e) {
      toast('Test push failed', e.message);
    } finally {
      b.disabled = false;
      b.textContent = old;
    }
  });
  $('#forgetToken').addEventListener('click', () => {
    if (confirm('Forget the token on this device?')) forgetToken('Token cleared.');
  });

  // ---------------------------------------------------------------------------
  // Per-device tokens (additive). whoami identifies the active token; the admin
  // (shared-token) UI mints/lists/revokes device tokens. Device tokens never see
  // the admin section (the endpoints 403 anyway — UI just hides it).
  // ---------------------------------------------------------------------------
  let DEVICE_ADMIN = false;
  async function refreshDevicesUI() {
    const hint = $('#whoamiHint');
    let actDevice = false;
    try {
      const who = await api('GET', '/api/rc/devices/whoami');
      DEVICE_ADMIN = !!(who && who.admin);
      actDevice = !!(who && who.kind === 'device' && who.act);
      if (hint) {
        hint.textContent = who && who.kind === 'device'
          ? ('Device token: ' + (who.name || who.id))
          : 'Shared (admin) token';
      }
    } catch (_) {
      DEVICE_ADMIN = false;
      if (hint) hint.textContent = '';
    }
    const admin = $('#devicesAdmin');
    if (admin) admin.hidden = !DEVICE_ADMIN;
    if (DEVICE_ADMIN) loadDeviceList();
    // Only an act-cap device token may hold a passkey; others never hit the act-chain route (its
    // refusals would be action-log noise on every Settings open).
    if (actDevice) refreshPasskeyUI();
    else if ($('#passkeySection')) $('#passkeySection').hidden = true;
  }

  // Settings → Passkey (run-bang phase 2 #7). The enrol code comes from a 0600 file on the laptop
  // (never over the network); here it is typed, then Face ID creates a platform passkey bound to
  // this device token. Every call is the act chain (header bearer, operator identity via serve).
  async function refreshPasskeyUI() {
    const sec = $('#passkeySection');
    const list = $('#passkeyList');
    if (!sec || !list) return;
    let r;
    try { r = await api('GET', '/api/rc/passkey/list'); }
    catch (_) { sec.hidden = true; return; } // not an act-cap device token through serve
    sec.hidden = false;
    list.innerHTML = '';
    const keys = (r && r.passkeys) || [];
    if (r && !r.enabled) {
      const row = el('div', 'set-row');
      row.append(el('span', 'gi', '⚠'), el('span', 'lbl', 'Passkeys are off on the server: ' + (r.why || '')));
      list.append(row);
    }
    if (!keys.length) {
      const row = el('div', 'set-row');
      row.append(el('span', 'gi', '—'), el('span', 'lbl', 'No passkey on this phone yet'));
      list.append(row);
    }
    keys.forEach((k) => {
      const row = el('div', 'set-row');
      row.setAttribute('data-passkey', k.cred);
      const when = k.created ? new Date(k.created * 1000).toLocaleDateString() : '';
      row.append(el('span', 'gi', '🔑'), el('span', 'lbl', 'Passkey ' + k.cred + (when ? ' · added ' + when : '')));
      list.append(row);
    });
  }

  async function enrolPasskey() {
    const msg = $('#passkeyMsg');
    const btn = $('#passkeyEnrol');
    const code = ($('#passkeyCode').value || '').replace(/\D/g, '');
    // Empty uses the pairing grant (5 min after scanning a pairing QR); the server says if there is none.
    if (code.length !== 6 && code.length !== 0) { msg.textContent = 'Type the 6-digit code from the laptop.'; return; }
    if (!(window.PublicKeyCredential && navigator.credentials)) { msg.textContent = 'No passkeys here: open the app from the https tailnet URL.'; return; }
    btn.disabled = true;
    msg.textContent = 'Starting…';
    try {
      const opts = await api('POST', '/api/rc/passkey/register/begin', { code });
      msg.textContent = 'Confirm with Face ID…';
      const cred = await navigator.credentials.create({ publicKey: DeckRunBang.creationOptions(opts) });
      if (!cred) throw new Error('cancelled');
      const done = await api('POST', '/api/rc/passkey/register/finish', { code, credential: DeckRunBang.credentialJSON(cred) });
      msg.textContent = '✓ Passkey ' + done.cred + ' enrolled.';
      $('#passkeyCode').value = '';
      refreshPasskeyUI();
    } catch (e) {
      msg.textContent = 'Not enrolled: ' + (e.message || e);
    } finally { btn.disabled = false; }
  }
  if ($('#passkeyEnrol')) $('#passkeyEnrol').addEventListener('click', enrolPasskey);

  async function loadDeviceList() {
    const list = $('#deviceList');
    if (!list) return;
    list.innerHTML = '';
    let devices = [];
    try { const r = await api('GET', '/api/rc/devices'); devices = (r && r.devices) || []; }
    catch (_) { return; }
    if (!devices.length) {
      const row = el('div', 'set-row');
      row.innerHTML = '<span class="gi">—</span><span class="lbl" style="color:var(--muted)">No device tokens yet</span>';
      list.appendChild(row);
      return;
    }
    devices.forEach((d) => {
      const row = el('div', 'set-row');
      const when = d.created ? new Date(d.created * 1000).toLocaleDateString() : '';
      row.innerHTML = '<span class="gi">📲</span><span class="lbl">' + esc(d.name || d.id) +
        '<div class="rhint" style="font-size:12px;color:var(--muted);margin-top:2px">added ' + esc(when) +
        ((d.caps || []).length ? ' · ' + esc(d.caps.join(', ')) : ' · read-only') + '</div></span>';
      const revoke = el('span', 'lbl', 'Revoke');
      revoke.style.color = 'var(--red)';
      revoke.style.flex = '0 0 auto';
      revoke.style.cursor = 'pointer';
      revoke.dataset.tap = '';
      revoke.addEventListener('click', async () => {
        if (DeckTaps.underWay(revoke)) return; // it says "Revoking…"
        if (!confirm('Revoke "' + (d.name || d.id) + '"? That device must re-enroll.')) return;
        try { await during(revoke, () => api('POST', '/api/rc/devices/revoke', { id: d.id }), { say: 'Revoking…', text: revoke }); toast('Revoked', d.name || d.id); loadDeviceList(); }
        catch (e) { toast('Revoke failed', e.message); }
      });
      row.appendChild(revoke);
      list.appendChild(row);
    });
  }

  const mintBtn = $('#mintDevice');
  if (mintBtn) mintBtn.addEventListener('click', async () => {
    if (DeckTaps.underWay(mintBtn)) return; // it says "Adding…"
    const name = (prompt('Name for the new device (e.g. ruben-iphone):') || '').trim();
    if (!name) return;
    // Caps (tokens.go knownCaps): act = tower actions, doc = document viewer, run:ro = run signed
    // read-only `! ` lines (needs act); run:mut also holds run:ro. run:* caps can only be minted from
    // the laptop itself (a loopback request that did not come through tailscale serve).
    const capsIn = prompt('Capabilities, comma-separated (empty = read-only).\nact, doc; run:ro, run:mut (needs act; run:mut includes run:ro) and run:secret can only be minted from the laptop, not through tailscale serve:', '');
    if (capsIn === null) return;
    const caps = capsIn.split(',').map((c) => c.trim().toLowerCase()).filter(Boolean);
    try {
      const r = await during(mintBtn, () => api('POST', '/api/rc/devices/mint', { name, caps }), { say: 'Adding…', text: $('.lbl', mintBtn) });
      const out = $('#mintResult');
      if (out) {
        out.hidden = false;
        out.innerHTML = 'Token for <b>' + esc(r.name) + '</b>' + ((r.caps || []).length ? ' [' + esc(r.caps.join(', ')) + ']' : ' (read-only)') + ' (shown once):<br>' +
          '<code>' + esc(r.token) + '</code><br>' +
          'Open this on the device:<br><code>' + esc(r.phoneUrl) + '</code>';
      }
      loadDeviceList();
    } catch (e) { toast('Mint failed', e.message); }
  });

  // Escape hatch → embedded xterm.js terminal page. We deep-link to the open
  // session if any, else the most recent session; with no sessions at all we
  // fall back to the app root. terminal.html reads the token from localStorage
  // (same origin), so it stays out of the URL.
  $('#escapeTerm').addEventListener('click', (e) => {
    e.preventDefault();
    // The terminal is bound to PROXY_PROFILE (single proxied agent-deck web), so
    // it can't open a session that lives in a different selected profile.
    if (CURRENT_PROFILE && PROXY_PROFILE && CURRENT_PROFILE !== PROXY_PROFILE) {
      toast('Terminal', 'Only available for the \'' + PROXY_PROFILE + '\' profile.');
      return;
    }
    const id = state.openSheetId || (Array.from(state.sessions.keys())[0]);
    const url = id ? '/terminal.html?id=' + encodeURIComponent(id) : '/';
    location.href = url; // same window: see sheetHeadHTML
  });

  // ---------------------------------------------------------------------------
  // SW message: deep-link from a tapped notification
  // ---------------------------------------------------------------------------
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'open-notification' && e.data.id) {
        openNotification(e.data.id, e.data.sessionId, e.data.kind);
      } else if (e.data && e.data.type === 'open-session' && e.data.sessionId) {
        openSession(e.data.sessionId);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  let retryTimer = null;
  let listGeneration = 0;
  // 3 s, 6 s, 12 s, 24 s, then 30 s: a persistently failing or server-stale list must
  // not be hammered every 3 s forever. Reset by a fresh list, a resume or a profile change.
  let listRetryAttempt = 0;
  function retryListSoon() {
    if (retryTimer) return;
    const delay = Math.min(30000, 3000 * 2 ** Math.min(listRetryAttempt++, 4));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (document.visibilityState === 'visible') loadSessions(false);
    }, delay);
  }
  // While a synced view filter hides rows, also fetch the unfiltered list so
  // inbox/toast/sheet lookups still see the hidden sessions. Skipped when
  // nothing is filtered (the main list is already complete).
  async function loadAllSessions() {
    if (state.showAll || !(state.view && state.view.hidden > 0)) { state.allSessions.clear(); return true; }
    const generation = listGeneration, profile = CURRENT_PROFILE;
    try {
      const r = await api('GET', '/api/rc/sessions?all=1');
      if (generation !== listGeneration || profile !== CURRENT_PROFILE) return false;
      const next = new Map();
      r.sessions.forEach(s => putRow(next, s));
      state.allSessions = next;
      updateInbox();
      renderDeck();
      return true;
    } catch (_) { return false; } // keep the previous copy; the filtered list still loaded
  }
  async function loadSessions(initial, userInitiated = false) {
    let hiddenRows;
    const generation = ++listGeneration, profile = CURRENT_PROFILE, showAll = state.showAll;
    const current = () => generation === listGeneration && profile === CURRENT_PROFILE && showAll === state.showAll;
    listFreshness.loading = true;
    renderConnection();
    try {
      let freshness;
      const r = await api('GET', '/api/rc/sessions' + (showAll ? '?all=1' : ''), undefined, false, undefined,
        res => { freshness = DeckRecovery.listResponse(res.headers); });
      if (!current()) return;
      if (!r || !Array.isArray(r.sessions)) throw new Error('Invalid session-list response');
      const list = r.sessions;
      state.view = (r && r.view) || {};
      state.quota = (r && r.quota) || [];
      // Merge: keep ids stable so an open sheet isn't disrupted; replace fields
      // (incl. refreshed lastReply) and drop sessions no longer present.
      const seen = new Set();
      list.forEach((s) => {
        seen.add(s.id);
        putRow(state.sessions, s);
      });
      Array.from(state.sessions.keys()).forEach((id) => { if (!seen.has(id) && id !== state.openSheetId) state.sessions.delete(id); });
      Object.assign(listFreshness, freshness, { loading: false, denied: false, error: freshness.serverStale ? listFreshness.error : '' });
      clearTimeout(retryTimer); retryTimer = null;
      if (freshness.serverStale) retryListSoon(); else listRetryAttempt = 0;
      if (!showAll) saveDeckCache(list);
      // The auxiliary hidden-row lookup must not delay painting the successful list.
      hiddenRows = loadAllSessions();
      updateInbox();
      renderConnection();
      renderQuota();
      refreshSheetPulse();
    } catch (e) {
      if (!current()) return;
      listFreshness.loading = false;
      listFreshness.error = e.message || 'Network request failed';
      listFreshness.denied = e.status === 401;
      renderConnection();
      // Retry manual failures too. Only a successful *list* fetch clears its error.
      // A rejected token will not fix itself: leave that to the 20 s poll / a resume.
      if (e.status !== 401) retryListSoon();
      if (userInitiated) throw e;
    }
    renderDeck();
    if (initial) deepLinkFromURL();
    if (userInitiated) return hiddenRows; // only a complete list can rule out a missing session
  }

  function deepLinkFromURL() {
    const id = new URL(location.href).searchParams.get('session');
    if (id && state.sessions.has(id) && state.openSheetId !== id) openSheet(id);
  }

  // Periodically refresh the list so last-reply previews stay current, and also
  // refresh when the tab regains focus. (No status — "live" = fresh previews.)
  const REFRESH_MS = 20000;
  let refreshTimer = null;
  function startRefresh() {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      loadSessions(false);
      if (!$('#screenInbox').hidden) loadInbox(); // "Open" has to be confirmed again
    }, REFRESH_MS);
  }

  // ---------------------------------------------------------------------------
  // Multi-profile selector
  // ---------------------------------------------------------------------------
  // loadProfiles fetches the available profiles, the daemon default, and the
  // proxy-bound profile, then renders the header selector (hidden when <=1).
  async function loadProfiles() {
    try {
      const r = await api('GET', '/api/rc/profiles');
      PROFILES = (r && r.profiles) || [];
      PROXY_PROFILE = (r && r.proxyProfile) || '';
      // Default the selection to the daemon's current profile on first run, and
      // reset if a stored profile no longer exists.
      const names = PROFILES.map((p) => p.name);
      if (!CURRENT_PROFILE || !names.includes(CURRENT_PROFILE)) {
        CURRENT_PROFILE = (r && r.current) || '';
        localStorage.setItem(PROFILE_KEY, CURRENT_PROFILE);
      }
    } catch (_) {
      PROFILES = []; // endpoint unavailable: behave as single-profile
    }
    renderProfileSelector();
  }

  function renderProfileSelector() {
    const sel = $('#profileSel');
    if (!sel) return;
    if (PROFILES.length <= 1) { sel.hidden = true; sel.innerHTML = ''; return; }
    sel.hidden = false;
    sel.innerHTML = PROFILES.map((p) =>
      '<option value="' + esc(p.name) + '"' + (p.name === CURRENT_PROFILE ? ' selected' : '') + '>' +
      esc(p.name) + (p.isDefault ? ' (default)' : '') + '</option>'
    ).join('');
  }

  function onProfileChange(name) {
    if (name === CURRENT_PROFILE) return;
    CURRENT_PROFILE = name;
    Object.assign(listFreshness, { at: 0, cached: false, serverStale: false, loading: false, error: '' });
    clearTimeout(retryTimer); retryTimer = null; listRetryAttempt = 0;
    localStorage.setItem(PROFILE_KEY, name);
    if ($('#sheet')) closeSheet(); // the open session belongs to the old profile
    attentionMarks.clear();
    state.sessions.clear();
    state.allSessions.clear();
    state.convos.clear();
    state.pending.clear();
    state.history.clear();
    renderDeck();
    loadSessions(false);
  }

  (function wireProfileSelector() {
    const sel = $('#profileSel');
    if (sel) sel.addEventListener('change', (e) => onProfileChange(e.target.value));
  })();

  // Last-known deck, so the first paint after a (re)launch does not wait on the
  // seconds-long /api/rc/sessions round trip. Replaced as soon as the fresh list lands.
  const DECK_CACHE_KEY = 'dr-deck-cache';
  function saveDeckCache(list) {
    try { localStorage.setItem(DECK_CACHE_KEY, JSON.stringify({ at: listFreshness.at, profile: CURRENT_PROFILE, view: state.view, sessions: list })); } catch (_) {}
  }
  function paintCachedDeck() {
    try {
      const c = JSON.parse(localStorage.getItem(DECK_CACHE_KEY) || 'null');
      if (!c || !Array.isArray(c.sessions) || (c.profile || '') !== (CURRENT_PROFILE || '')) return false;
      c.sessions.forEach(({ attentionAt, ...row }) => putRow(state.sessions, row));
      state.view = c.view || {};
      listFreshness.at = Number.isFinite(c.at) && c.at > 0 && c.at <= Date.now() ? c.at : 0;
      listFreshness.cached = true;
      renderConnection();
      renderDeck();
      return true;
    } catch (_) { return false; }
  }

  // Server/web drift: the binary only changes on rebuild while web/ is served live
  // from a checkout, so compare the two revisions (GET /api/rc/version).
  const VERSION_RECHECK_MS = 5 * 60 * 1000;
  const VERSION_DISMISS_KEY = 'dr-version-dismissed';
  let versionBannerKey = '';
  async function checkVersion() {
    let v;
    try { v = await api('GET', '/api/rc/version'); } catch (_) { return; } // older server: no endpoint, nothing to compare
    const b = window.DeckVersion && DeckVersion.banner(v);
    const box = $('#versionBanner');
    if (!box) return;
    if (!b || localStorage.getItem(VERSION_DISMISS_KEY) === b.key) { box.hidden = true; versionBannerKey = ''; return; }
    versionBannerKey = b.key;
    box.className = 'vbanner ' + b.level;
    $('#versionText').textContent = b.text;
    box.hidden = false;
  }
  $('#versionClose').addEventListener('click', () => {
    if (versionBannerKey) localStorage.setItem(VERSION_DISMISS_KEY, versionBannerKey);
    $('#versionBanner').hidden = true;
  });

  // Recreate even a nominally OPEN SSE: iOS can resume with a zombie connection.
  // Re-arm timers rather than depending on callbacks frozen while backgrounded.
  function recoverConnection() {
    clearTimeout(retryTimer); retryTimer = null; listRetryAttempt = 0;
    connection.failures = 0; connection.watchFrom = Date.now();
    startStreams();
    startRefresh();
    return resyncAll();
  }
  let recoveryWired = false;
  function wireRecovery() {
    if (recoveryWired) return;
    recoveryWired = true;
    let lastResume = 0;
    function onResume(e) {
      // The pageshow of the initial load (persisted === false) is not a resume: boot is
      // already fetching. Only a bfcache restore (persisted === true) needs recovery.
      if (e && e.type === 'pageshow' && e.persisted === false) return;
      if (document.visibilityState !== 'visible') { lastResume = 0; return; }
      if (!TOKEN) return;
      applyViewport();
      setTimeout(applyViewport, 300);
      // pageshow/visibility/focus commonly arrive together; reconnect once per burst.
      if (Date.now() - lastResume < 250) return;
      lastResume = Date.now();
      recoverConnection();
      checkVersion();
    }
    document.addEventListener('visibilitychange', onResume);
    ['pageshow', 'focus', 'online'].forEach(name => window.addEventListener(name, onResume));
    window.addEventListener('pagehide', () => { lastResume = 0; });
  }

  const loadedAppURL = new URL($('script[src*="/app.js"]').src, location.href).href;
  let appUpdatePending = false;
  async function checkAppUpdate() {
    const before = navigator.serviceWorker && navigator.serviceWorker.controller;
    const workerCheck = (async () => {
      if (!('serviceWorker' in navigator)) return false;
      const reg = await navigator.serviceWorker.getRegistration();
      return DeckRecovery.updateWorker(reg);
    })();
    const shellCheck = DeckNetwork.request(fetch, '/index.html', { cache: 'no-store' }, async res => {
      if (!res.ok) throw new Error('App update check: HTTP ' + res.status);
      const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
      const script = doc.querySelector('script[src*="/app.js"]');
      if (!script) throw new Error('App update check: invalid app shell');
      return new URL(script.getAttribute('src'), location.href).href !== loadedAppURL;
    });
    const [workerChanged, shellChanged] = await Promise.all([workerCheck, shellCheck]);
    appUpdatePending = appUpdatePending || workerChanged || shellChanged || !!before && before !== navigator.serviceWorker.controller;
    return appUpdatePending;
  }

  $('#btnResync').addEventListener('click', async () => {
    const button = $('#btnResync'), status = $('#resyncStatus');
    button.disabled = true;
    status.textContent = 'Resyncing list and connection; checking app updates…';
    try {
      // Allowlist derived list data only. Never clear all storage, unregister the
      // worker (push pairing), or discard conversations, pending sends or drafts.
      localStorage.removeItem(DECK_CACHE_KEY);
      state.allSessions.clear();
      state.lastWorking.clear();
      state.quota = [];
      renderQuota();
      // Retain visible offline rows with their original age until replacement succeeds.
      listFreshness.cached = true;
      const results = await Promise.allSettled([recoverConnection(), checkAppUpdate()]);
      if (results[0].status === 'rejected') throw results[0].reason;
      const update = results[1];
      if (update.status === 'rejected') throw update.reason;
      if (update.value) {
        // Session composers/photos and other open forms can be memory-only. A
        // reload must not silently throw them away; persisted Tower drafts also stay.
        const editing = $('#sheet') || unsent.size || $$('textarea').some(ta => ta.value) ||
          $$('input').some(input => input.value !==
            (['quietStart', 'quietEnd'].includes(input.id) ? prefs[input.id] : input.defaultValue));
        if (editing) {
          status.textContent = 'Update ready. Finish or save your open draft/form, then Resync again.';
          return;
        }
        location.reload();
        return;
      }
      status.textContent = listFreshness.error || listFreshness.loading || listFreshness.cached ? DeckRecovery.listFeedback(listFreshness) : 'Resynced. App is up to date.';
    } catch (e) {
      status.textContent = 'Resync incomplete: ' + e.message + (listFreshness.error ? ' · ' + DeckRecovery.listFeedback(listFreshness) : '');
    } finally { button.disabled = false; }
  });

  async function boot() {
    showTab('deck');
    registerSW();
    wirePresence();
    paintCachedDeck();
    wireRecovery(); // register before any boot fetch can stall
    startRefresh();
    startStreams();
    setInterval(() => {
      renderConnection();
      if (document.visibilityState !== 'visible') return;
      document.querySelectorAll('.card-subagents').forEach(badge => {
        const session = state.sessions.get(badge.closest('.card').dataset.id);
        badge.textContent = DeckSubagents.badge(session?.subagents);
        badge.hidden = !badge.textContent;
      });
    }, 1000);
    // Everything below runs concurrently: the slow session list no longer gates
    // the profile list, the inbox or the tower tab.
    const profile0 = CURRENT_PROFILE;
    loadInbox();
    checkVersion();
    setInterval(checkVersion, VERSION_RECHECK_MS);
    const towerStart = initTower();
    // Deep links from a tapped notification on a cold start (the service worker opens /?notif=<id>, or
    // /?session=<id> for pushes from older servers). Not after the lists: without a connection those take
    // their full time, and what he tapped is known by its id.
    const params = new URL(location.href).searchParams;
    if (params.has('notif')) {
      const u = new URL(location.href);
      ['notif', 'session', 'kind'].forEach((k) => u.searchParams.delete(k));
      history.replaceState(null, '', u.pathname + u.search + u.hash);
      openNotification(params.get('notif'), params.get('session'), params.get('kind'));
    } else if (params.has('session')) {
      openSession(params.get('session'));
    } else if (params.has('tab')) { // a shortcut on the app's icon (manifest.webmanifest)
      const u = new URL(location.href), tab = params.get('tab');
      u.searchParams.delete('tab');
      history.replaceState(null, '', u.pathname + u.search + u.hash);
      if (tab === 'inbox') showTab('inbox');
      if (tab === 'tower') { if (tower.enabled) showTab('tower'); else towerStart.then(() => { if (tower.enabled && !$('#screenDeck').hidden && !$('#sheet')) showTab('tower'); }, () => {}); }
    }
    await Promise.all([loadProfiles(), loadSessions(true)]);
    if (CURRENT_PROFILE !== profile0) await loadSessions(true); // profile defaulted/reset by loadProfiles
    refreshPushUI();
  }

  // Entry point. A #pair= link (the QR opened outside the app) pairs right away in the home-screen
  // app; in a browser tab it asks first, since the code is single use and a browser tab's storage is
  // not the installed app's.
  const pairCode = DeckPair.fromHash(location.hash);
  const armBack = location.hash === '#arm-callback'; // back from Vault's sign-in (vault-callback.js)
  if (armBack) history.replaceState(null, '', location.pathname + location.search);
  if (pairCode) {
    history.replaceState(null, '', location.pathname + location.search);
    showTokenScreen();
    const standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone;
    if (standalone || confirm('Pair this browser tab? The code works once; to pair the home-screen app, cancel and scan from inside it.')) redeemPair(pairCode);
    else if (TOKEN) { tokenScreen.hidden = true; appEl.hidden = false; boot(); }
  } else if (!TOKEN) {
    showTokenScreen();
  } else {
    appEl.hidden = false;
    boot();
    if (armBack) resumeArm();
  }
})();
