// Playtest scenarios: PR #30's operator checklist (REPORT.md at 628caf5) plus the service-worker
// update path. Each scenario drives the simulator with native touches and the software keyboard
// and asserts on three independent oracles: the page DOM (Web Inspector), the native UI tree
// (callouts, keyboard) and the fake agent-deck's key/send log (what actually reached the "TUI").
import { blinkBox, inside, overlaps } from './lib/sim.mjs';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---- shared steps -----------------------------------------------------------------------------

// Back to the deck with fresh fixtures: reset the fake, reload, wait for every card.
export async function toDeck(t) {
  await t.stack.reset();
  await t.d.web(() => { location.href = '/'; return 1; }).catch(() => {});
  await sleep(1500);
  await t.d.waitWeb(() => document.querySelectorAll('.card').length >= 7 ? document.querySelectorAll('.card').length : null, 'all fixture cards', 30000);
}

// Bring an element into the middle of the viewport (scrolling is not under test), then tap it natively.
async function reveal(t, js, arg) {
  await t.d.web(new Function('arg', `const e = (${js})(arg); if (e) e.scrollIntoView({ block: 'center' }); return !!e;`), arg);
  await sleep(600);
}
const byText = `(txt) => [...document.querySelectorAll('.card, .question-option, button, label')].find(e => e.textContent.trim().startsWith(txt))`;

async function openCard(t, title) {
  await reveal(t, `(txt) => [...document.querySelectorAll('.card')].find(c => c.textContent.includes(txt))`, title);
  await t.d.tap(title, { type: 'StaticText' });
  await t.d.waitWeb(() => document.querySelector('#composerInput')?.offsetParent ? 1 : null, 'session sheet', 15000);
  await sleep(900); // sheet animation
}

const cardGone = (t, ms = 12000) => t.d.waitWeb(() => document.querySelector('.question-card') ? null : 'gone', 'menu card to clear', ms);
const sess = async (t, id) => (await t.stack.state()).sessions[id];
const logFor = async (t, id, op) => (await t.stack.state()).log.filter(e => e.session === id && (!op || e.op === op));

async function composer(t) { return t.d.elQ('type == "XCUIElementTypeTextView"'); }
// Tap a text field and wait until the keyboard has finished coming up (keys typed during the
// animation are dropped: "Draft" -> "raft").
async function focusField(t, el) {
  await t.d.tapEl(el);
  await t.d.waitWeb(() => document.documentElement.classList.contains('kb') || /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '') ? 1 : null, 'keyboard', 8000).catch(() => {});
  await sleep(1200);
}
// Hide the keyboard the way a user does in deck-remote: its own "hide" chip, else the accessory ✓.
async function hideKb(t) {
  const chip = await t.d.elQ('type == "XCUIElementTypeButton" AND label CONTAINS[c] "hide"', 3000).catch(() => null);
  if (chip) await t.d.tapEl(chip); else await t.d.hideKeyboard();
  await sleep(1000);
}
// Tap Send by its accessibility element ("↑" or the spoken arrow name).
async function tapSend(t) {
  const e = await t.d.elQ('type == "XCUIElementTypeButton" AND (label == "↑" OR label CONTAINS[c] "arrow" OR label CONTAINS[c] "send")', 4000).catch(() => null);
  if (e) return t.d.tapEl(e);
  // Fallback: the round button right of the chips, located through the DOM relative to the native field.
  const field = await t.d.rect(await composer(t));
  const off = await t.d.web(() => { const f = document.querySelector('#composerInput').getBoundingClientRect(), b = document.querySelector('.send-btn').getBoundingClientRect();
    return { dx: b.x + b.width / 2 - f.x, dy: b.y + b.height / 2 - f.y }; });
  t.note('Send located via DOM offset from the native field (no accessibility label matched)');
  await t.d.tapAt(field.x + off.dx, field.y + off.dy);
}

// ---- scenarios --------------------------------------------------------------------------------

export const scenarios = {
  // diagnostic: native accessibility labels of the composer's buttons
  async '_probe'(t) {
    await toDeck(t); await openCard(t, 'long draft');
    await focusField(t, await composer(t));
    await t.d.native();
    const src = await t.d.b.getPageSource();
    const btns = [...src.matchAll(/<XCUIElementTypeButton[^>]*/g)].map(m => (m[0].match(/label="([^"]*)"/) || [])[1]).filter(Boolean);
    t.note('buttons: ' + JSON.stringify(btns));
    await hideKb(t);
    t.check('probe ran', true);
  },
  // 1a. Tap the description of a non-first choice: accepted once, menu clears, no Copy/Look Up.
  async 'menu-single'(t) {
    await toDeck(t); await openCard(t, 'single question');
    await t.d.waitWeb(() => document.querySelector('.question-card button.question-option') ? 1 : null, 'answer buttons');
    await t.shot('card');
    let target;
    try { target = await t.d.el('Reads as success; may clash with the working badge.', { type: 'StaticText', ms: 3000 }); await t.d.tapEl(target); t.note('tapped the description text element of choice 2'); }
    catch { target = await t.d.el('Green', { prefix: true, ms: 5000 }); await t.d.tapEl(target, 0.5, 0.75); t.note('tapped the lower (description) part of the choice-2 button'); }
    await sleep(350);
    const early = await t.d.callout();
    const sel = await t.d.web(() => String(getSelection()));
    await t.shot('after-tap');
    await cardGone(t).then(() => t.check('menu card clears', true), e => t.check('menu card clears', false, e.message));
    await sleep(1500);
    const late = await t.d.callout();
    await t.shot('settled');
    const s = await sess(t, 'pt-single');
    t.check('choice accepted once (exactly one key: "2")', JSON.stringify(s.keys) === '["text:2"]', JSON.stringify(s.keys));
    t.check('TUI received "Green"', s.gone && s.answers[0] === 'Green', JSON.stringify(s.answers));
    t.check('no Copy/Look Up callout', !early.length && !late.length, JSON.stringify({ early, late }));
    t.check('no text selected by the tap', sel === '', JSON.stringify(sel));
  },

  // 1b. Other on a separate menu: type a free answer, send it once.
  async 'menu-other'(t) {
    await toDeck(t); await openCard(t, 'other answer');
    const field = await t.d.elQ('type == "XCUIElementTypeTextField" AND (placeholderValue == "Other answer" OR label == "Other answer")');
    await focusField(t, field);
    await t.d.type('Purple stripes');
    await t.shot('typed');
    await hideKb(t);
    await t.d.tap('Send other answer', { type: 'Button' });
    await cardGone(t).then(() => t.check('menu card clears', true), e => t.check('menu card clears', false, e.message));
    await sleep(800); await t.shot('settled');
    const s = await sess(t, 'pt-other');
    t.check('TUI received the typed Other answer', s.gone && /^purple stripes$/i.test(s.answers[0] || ''), JSON.stringify({ answers: s.answers, keys: s.keys }));
    t.check('no Copy/Look Up callout', !(await t.d.callout()).length);
  },

  // 2a. Two questions: Submit reachable without scrolling, review shown, Submit, follow-up replies.
  async 'review-two'(t) {
    await toDeck(t); await openCard(t, 'two-question review');
    await t.shot('form');
    for (const opt of ['Orange', 'Roomy']) { await reveal(t, byText, opt); await t.d.tapEl(await t.d.el(opt, { prefix: true })); }
    t.check('choosing options sent no keys (no accidental Dismiss)', !(await sess(t, 'pt-review')).keys?.length, JSON.stringify((await sess(t, 'pt-review')).keys));
    const submit = await t.d.el('Submit answers', { type: 'Button' });
    const r = await t.d.rect(submit);
    const vis = await t.d.web(() => { const b = [...document.querySelectorAll('button')].find(x => /Submit answers/.test(x.textContent)); const x = b.getBoundingClientRect();
      const top = document.elementFromPoint(x.x + x.width / 2, x.y + x.height / 2); return { inViewport: x.top >= 0 && x.bottom <= visualViewport.height, hit: top === b || b.contains(top) }; });
    await t.shot('answered');
    t.check('Submit visible without scrolling and hit-testable', vis.inViewport && vis.hit && r.y + r.height <= 874, JSON.stringify({ native: r, ...vis }));
    await t.d.tapEl(submit);
    // The server walks the tabs; it either submits straight through (card clears) or stops on the
    // terminal's review page, which the card shows with "Check the answers above before submitting."
    const outcome = await t.d.waitWeb(() => {
      const c = document.querySelector('.question-card');
      if (!c) return 'cleared';
      return /Check the answers above/.test(c.textContent) ? 'review:' + c.textContent.slice(0, 160) : null;
    }, 'menu to clear or show its review', 30000).catch(e => 'timeout: ' + e.message.slice(0, 120));
    await t.shot('after-submit');
    if (outcome.startsWith('review:')) {
      t.check('review shows the terminal answers', /Orange/.test(outcome) && /Roomy/.test(outcome), outcome);
      await t.d.tap('Submit answers', { type: 'Button' });
    } else t.note('walker submitted straight through, no separate review stop: ' + outcome);
    await cardGone(t, 20000).then(() => t.check('menu clears after Submit', true), e => t.check('menu clears after Submit', false, e.message));
    const s = await sess(t, 'pt-review');
    t.check('TUI received Orange + Roomy and closed', s.gone && s.answers.join('|') === 'Orange|Roomy', JSON.stringify(s));
    // follow-up
    await focusField(t, await composer(t));
    await t.d.type('Follow up please');
    await tapSend(t);
    const sent = await t.d.waitWeb(() => document.querySelector('#composerInput').value === '' ? 1 : null, 'composer to clear after send', 15000).catch(() => null);
    t.check('follow-up accepted (composer cleared)', !!sent);
    const reply = await t.d.waitWeb(() => /Playtest reply to: follow up please/i.test(document.querySelector('#convo')?.textContent || '') ? 1 : null, 'reply in thread', 40000).catch(e => null);
    const spin = await t.d.web(() => [...document.querySelectorAll('#convo *')].filter(e => /sending|in progress|delivering/i.test(e.textContent) && !e.children.length).map(e => e.textContent).slice(0, 3));
    await hideKb(t); await t.shot('follow-up');
    const sends = await logFor(t, 'pt-review', 'send');
    t.check('follow-up delivered exactly once', sends.length === 1 && /^follow up please$/i.test(sends[0].text), JSON.stringify(sends));
    t.check('follow-up gets a reply, not stuck in progress', !!reply && !spin.length, JSON.stringify(spin));
  },

  // 2b. A review resumed from the terminal: shows the actual answers, Submit sends only Submit.
  async 'review-resumed'(t) {
    await toDeck(t); await openCard(t, 'resumed review');
    const txt = await t.d.waitWeb(() => document.querySelector('.question-card')?.textContent || null, 'review card');
    await t.shot('review');
    t.check('resumed review displays Orange + Roomy', /Orange/.test(txt) && /Roomy/.test(txt), txt.slice(0, 200));
    const submit = await t.d.el('Submit answers', { type: 'Button' });
    t.check('Submit reachable without scrolling', (await t.d.rect(submit)).y < 800);
    const before = (await sess(t, 'pt-resumed')).keys.length;
    await t.d.tapEl(submit);
    await cardGone(t).then(() => t.check('menu clears', true), e => t.check('menu clears', false, e.message));
    const s = await sess(t, 'pt-resumed');
    t.check('only the review Submit key was sent', JSON.stringify(s.keys.slice(before)) === '["text:1"]' && s.gone, JSON.stringify(s.keys));
    await t.shot('settled');
  },

  // 3. A draft typed during a menu survives Esc and Answer-in-terminal; nothing auto-sends it.
  async 'draft-menu'(t) {
    const draft = 'Draft typed while the menu is open';
    await toDeck(t); await openCard(t, 'draft during menu');
    await focusField(t, await composer(t));
    await t.d.type(draft);
    const typed = await t.d.web(() => document.querySelector('#composerInput').value);
    t.check('draft typed into the Message field', typed.toLowerCase() === draft.toLowerCase(), JSON.stringify(typed));
    const blocked = await t.d.web(() => document.querySelector('.send-btn').disabled);
    t.check('Send waits while the menu is open', blocked === true);
    await hideKb(t); await t.shot('draft-with-menu');
    await t.d.tap('Dismiss (Esc)', { type: 'Button' });
    await cardGone(t).then(() => t.check('Esc clears the menu', true), e => t.check('Esc clears the menu', false, e.message));
    await sleep(1000);
    const after = await t.d.web(() => ({ v: document.querySelector('#composerInput').value, enabled: !document.querySelector('.send-btn').disabled }));
    await t.shot('after-esc');
    t.check('draft intact after Esc', after.v.toLowerCase() === draft.toLowerCase(), JSON.stringify(after.v));
    t.check('Send becomes available', after.enabled);
    t.check('TUI got only Escape; nothing sent', JSON.stringify((await sess(t, 'pt-dismiss')).keys) === '["key:Escape"]' && !(await logFor(t, 'pt-dismiss', 'send')).length,
      JSON.stringify(await logFor(t, 'pt-dismiss')));
    // unsupported format -> Answer in terminal
    await toDeck(t); await openCard(t, 'unsupported menu');
    const ro = await t.d.web(() => ({ buttons: document.querySelectorAll('.question-card button.question-option, .question-card input[type=radio]').length,
      href: [...document.querySelectorAll('.question-card a')].find(a => /terminal/i.test(a.textContent))?.getAttribute('href') }));
    t.check('unsupported menu is read-only with Answer in terminal', ro.buttons === 0 && /terminal\.html\?id=pt-unsupported/.test(ro.href || ''), JSON.stringify(ro));
    await focusField(t, await composer(t));
    await t.d.type(draft); await hideKb(t);
    await t.shot('unsupported-draft');
    await t.d.tap('Answer in terminal', { prefix: true });
    await sleep(2500);
    const where = await t.d.web(() => location.pathname + location.search);
    await t.shot('terminal');
    t.check('Answer in terminal opens the in-app terminal', /terminal\.html/.test(where), where);
    await t.d.web(() => { history.back(); return 1; }); await sleep(2500);
    await t.shot('back-from-terminal');
    t.check('nothing was sent to the unsupported session', !(await logFor(t, 'pt-unsupported', 'send')).length, JSON.stringify(await logFor(t, 'pt-unsupported')));
    const back = await t.d.web(() => document.querySelector('#composerInput')?.value ?? null).catch(() => null);
    t.note('composer after returning from the terminal: ' + JSON.stringify(back));
  },

  // 4. The keyboard caret follows the text, never the Camera chip (pixel check of the blink).
  async 'caret'(t) {
    await toDeck(t); await openCard(t, 'long draft');
    const stop = t.video('caret');
    try {
      const ta = await composer(t);
      await focusField(t, ta);
      const kb = await t.d.keyboardShown();
      if (!kb) t.inconclusive('software keyboard opens', 'not detected (html.kb / visualViewport); see screenshot');
      else t.check('software keyboard opens', true);
      await t.d.type('This is a deliberately long composer draft that has to wrap across several lines so the caret moves down with the text');
      await sleep(1200);
      const caretCheck = async (tag) => {
        const field = await t.d.rect(await composer(t));
        const cam = await t.d.rect(await t.d.el('Take a photo', { type: 'Button', ms: 4000 })).catch(() => null);
        const blink = await blinkBox(t.udid, t.dir, tag, { within: { x: 0, y: 60, width: 402, height: 814 } });
        const shot = await t.shot(tag);
        const what = `caret inside the Message field, not on the Camera chip (${tag})`;
        const detail = JSON.stringify({ caret: blink && !blink.none && { x: blink.x, y: blink.y, w: blink.width, h: blink.height }, field, camera: cam });
        // Only a thin blinking bar is a caret; no blink, or a wide change, cannot be judged from pixels.
        if (!blink || blink.none || blink.width > 6) { t.inconclusive(what, 'no caret-shaped blink found; ' + detail); return { blink: null, field }; }
        t.check(what, inside(blink, field, 4) && !overlaps(blink, cam), detail);
        return { blink, field };
      };
      const a = await caretCheck('typed-wrapped');
      // move the caret: tap near the start of the first line
      await t.d.tapAt(a.field.x + 24, a.field.y + 14); await sleep(1300);
      const moved = await caretCheck('caret-moved');
      if (moved.blink && a.blink) t.check('caret moved up to the first line', moved.blink.y < a.blink.y, JSON.stringify({ before: a.blink.y, after: moved.blink.y }));
      else t.inconclusive('caret moved up to the first line', 'caret not located in one of the frames');
      // backward selection (programmatic: native drag-select handles are not driveable reliably)
      const sel = await t.d.web(() => { const i = document.querySelector('#composerInput'); i.setSelectionRange(10, 40, 'backward'); return [i.selectionStart, i.selectionEnd, i.selectionDirection]; });
      await sleep(900);
      const kept = await t.d.web(() => { const i = document.querySelector('#composerInput'); return [i.selectionStart, i.selectionEnd, i.selectionDirection, document.activeElement === i]; });
      await t.shot('backward-selection');
      t.check('backward selection survives the viewport settle', JSON.stringify(kept.slice(0, 3)) === JSON.stringify(sel) && kept[3], JSON.stringify({ sel, kept }));
      // hide and reopen the keyboard
      await hideKb(t); await sleep(800);
      const hidden = !(await t.d.keyboardShown());
      await t.shot('keyboard-hidden');
      const layout = await t.d.web(() => ({ kb: document.documentElement.classList.contains('kb'), sheetH: document.querySelector('#sheet').style.height }));
      t.check('keyboard hides and the sheet returns to full height', hidden && !layout.kb && !layout.sheetH, JSON.stringify({ hidden, layout }));
      await t.d.tapEl(await composer(t)); await sleep(1300);
      await caretCheck('reopened');
      const v = await t.d.web(() => document.querySelector('#composerInput').value);
      t.check('draft unchanged through it all', /deliberately long composer draft/.test(v) && v.length > 100, v.length);
    } finally { await stop(); }
  },
};

async function swState(t, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const st = await t.d.webAsync((done) => {
      if (!navigator.serviceWorker || !navigator.serviceWorker.controller) return done(null);
      caches.keys().then(k => done({ keys: k.filter(x => x.startsWith('deck-remote-')), script: navigator.serviceWorker.controller.scriptURL }), e => done({ err: String(e) }));
    }).catch(() => null);
    if (st && st.keys) return st;
    await sleep(500);
  }
  throw new Error('page never came under service-worker control');
}

// Service-worker update path: shell + cache from the old build, then the server is swapped to the
// new build under the same origin. `phase` is 'old' (before the swap) or 'new' (after).
export async function swCheck(t, phase, expectCache) {
  const st = await swState(t, 30000);
  t.check(`${phase}: page is controlled by the service worker`, !!st, JSON.stringify(st));
  if (phase === 'old') {
    t.check('old shell cache present (' + expectCache + ')', st.keys.includes(expectCache), JSON.stringify(st.keys));
    return st;
  }
  // New build: the user path is relaunch/reload. Allow a few reloads for the SW to update.
  let got = st;
  for (let i = 0; i < 6 && !(got.keys.length === 1 && got.keys[0] === expectCache); i++) {
    await t.d.web(() => { location.reload(); return 1; }).catch(() => {}); await sleep(4000);
    got = await swState(t, 20000).catch(() => got);
    t.note(`reload ${i + 1}: caches ${JSON.stringify(got.keys)}`);
  }
  t.check('new shell cache only (' + expectCache + '), old one deleted', got.keys.length === 1 && got.keys[0] === expectCache, JSON.stringify(got.keys));
  const ui = await t.d.waitWeb(() => document.querySelectorAll('.card').length >= 7 ? document.querySelectorAll('.card').length : null, 'cards after update', 30000).catch(() => 0);
  t.check('app renders the deck after the update (CSP + shell OK)', ui >= 7, ui);
  return got;
}
