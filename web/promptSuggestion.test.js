'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the real composer, its click handlers and its overlapping activity polls.
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const between = (start, end) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start)));
const code = between('  function wirePromptSuggestion(', '  // ----- dynamic slash-command') +
  between('  function startActivityPoll(', '  // The probe carries');
function setup(tool = 'claude') {
  const requests = [], sent = [], nodes = [];
  let tick, now = 1000;
  class Element extends EventTarget {
    constructor(tag, cls, text = '') {
      super(); Object.assign(this, { tag, cls, textContent: text, style: {}, value: '', children: [] });
    }
    classList = { toggle() {}, add() {}, remove() {} };
    appendChild(n) { this.children.push(n); n.parentElement = this; }
    append(...ns) { ns.forEach(n => this.appendChild(n)); }
    setAttribute(k, v) { this[k] = v; }
    querySelector(s) { return this.children.find(n => '.' + n.cls === s); }
    querySelectorAll() { return []; }
    fire(type) { this.dispatchEvent(new Event(type)); }
    focus() { this.focused = true; this.fire('focus'); }
    blur() { this.focused = false; this.fire('blur'); }
  }
  const el = (...args) => { const n = new Element(...args); nodes.push(n); return n; };
  const get = selector => nodes.find(n => '#' + n.id === selector || '.' + n.cls === selector);
  const noop = () => {};
  const s = { id: 's1', tool, capabilities: { ask: true, images: true } };
  const state = { openSheetId: s.id, sessions: new Map([[s.id, s]]), lastWorking: new Map() };
  const ctx = { connActs: () => el('span'), connAgain: noop, el, $: get, Event, state, window: { innerHeight: 600 }, ACTIVITY_MS: 3000, CURRENT_PROFILE: 'default',
    Date: { now: () => now }, setTimeout: noop, setInterval(fn) { tick = fn; return fn; }, stopActivityPoll: noop,
    renderConnection: noop, renderLiveActivity: noop, renderConvo: noop, loadHistory: noop, checkAttention: noop,
    syncAttentionFromProbe: noop, reconcileTranscriptTail: noop, onCodeAction: noop, updateSlashPop: noop, hideSlashPop: noop,
    DeckGestures: { wireSwipeDismiss: noop }, closeSheet: noop, DeckPhotos: { MAX_COUNT: 4, prepare: async f => f },
    applyViewport: noop, toast: noop, sendPhotos: async () => true,
    doSend: async (...args) => { sent.push(args); return true; },
    api: () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
  };
  vm.runInNewContext(code, ctx);
  ctx.buildDetailSheet(el('div'), s);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return { chip: get('.prompt-suggestion'), ta: get('#composerInput'), get, el, state, requests, sent, flush,
    tick: () => tick(), advance: n => { now += n; },
    async poll(data) { tick(); requests.at(-1).resolve(data); await flush(); } };
}
const hint = { promptSuggestion: 'Review <changes>\nthen explain them' };

test('Claude chip inserts literal, editable text and focuses; only a separate Send submits', async () => {
  const e = setup();
  assert.equal(e.chip.hidden, true);
  await e.poll(hint);
  assert.equal(e.chip.hidden, false);
  assert.equal(e.chip.textContent, hint.promptSuggestion);
  e.chip.fire('click');
  assert.equal(e.ta.value, hint.promptSuggestion);
  assert.equal(e.ta.focused, true);
  assert.equal(e.chip.hidden, true);
  assert.equal(e.get('.send-btn').disabled, false);
  assert.deepEqual(e.sent, []);
  e.ta.value += '!'; e.ta.fire('input');
  e.get('.send-btn').fire('click'); await e.flush();
  assert.equal(e.sent[0][1], hint.promptSuggestion + '!');
  assert.equal(e.ta.value, '');
  assert.equal(e.ta.focused, false, 'accepted send dismisses the keyboard');
  await e.poll(hint);
  assert.equal(e.chip.hidden, true, 'unchanged hint stays dismissed after sending');
  await e.poll({}); await e.poll(hint);
  assert.equal(e.chip.hidden, false, 'a new occurrence is eligible');
});

test('typing (even whitespace), menus and photos guard the chip without replacing the draft', async () => {
  const e = setup();
  await e.poll(hint);
  e.ta.value = ' '; e.ta.fire('input');
  assert.equal(e.chip.hidden, true);
  e.chip.fire('click'); assert.equal(e.ta.value, ' ');
  e.ta.value = ''; e.ta.fire('input');
  await e.poll(hint); assert.equal(e.chip.hidden, true);
  await e.poll({ promptSuggestion: 'another hint', attentionId: 'live-menu' });
  assert.equal(e.chip.hidden, true);
  const dock = e.get('#approveMount'); dock.appendChild(e.el('div', 'approve-card'));
  await e.poll({ promptSuggestion: 'another hint' }); assert.equal(e.chip.hidden, true);
  dock.children = []; e.ta.parentElement.updateSend();
  assert.equal(e.chip.hidden, false);
  const picker = e.get('#photoLibrary'); picker.files = [{ name: 'photo' }]; picker.fire('change');
  assert.equal(e.chip.hidden, true, 'preparing a photo');
  await e.flush(); await e.poll(hint); assert.equal(e.chip.hidden, true, 'photo attached');
  e.chip.fire('click'); assert.equal(e.ta.value, '');
});

test('discard failed, missing, expired, reordered and pre-edit observations', async () => {
  const e = setup();
  await e.poll(hint);
  e.tick(); const older = e.requests.at(-1);
  await e.poll({}); assert.equal(e.chip.hidden, true);
  older.resolve(hint); await e.flush(); assert.equal(e.chip.hidden, true);
  e.tick(); e.ta.value = 'x'; e.ta.fire('input'); e.ta.value = ''; e.ta.fire('input');
  e.requests.at(-1).resolve(hint); await e.flush(); assert.equal(e.chip.hidden, true);
  await e.poll(hint); assert.equal(e.chip.hidden, false);
  e.tick(); e.requests.at(-1).reject(new Error('offline')); await e.flush(); assert.equal(e.chip.hidden, true);
  await e.poll(hint); e.advance(9000); e.chip.fire('click');
  assert.equal(e.ta.value, ''); assert.equal(e.chip.hidden, true);
  e.tick(); e.state.activityTimer = null; // closed/reopened, even if it is the same session id
  e.requests.at(-1).resolve(hint); await e.flush(); assert.equal(e.chip.hidden, true);
});

test('non-Claude tools never get a chip even when activity advertises a suggestion', async () => {
  for (const tool of ['clodex', 'codex', 'opencode', 'pi']) {
    const e = setup(tool); await e.poll(hint);
    assert.equal(e.get('.prompt-suggestion'), undefined, tool);
  }
});
