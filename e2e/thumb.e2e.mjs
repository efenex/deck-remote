// End-to-end: one ask at a time (web/thumbcard.js, tower_card.go) on a phone-size screen, against a
// freshly built server with a made-up tower checkout and a fake agent-deck that records what would
// reach tower. Nothing here touches a real tower, session or state directory.
// Run: make e2e
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, waitHttp, launchBrowser, withDefaults, openApp, queueDeck } from './harness.mjs';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OPERATOR = 'op@example.com', SHARED = 'shared-e2e-token';
const light = (reply, label, more) => ({ reply, label, heavy: false, ...more });
const ASKS = {
  first: { title: 'Which two?', text: '[choice] Reply', detail: '**Now: choose.** One minute.\n`two` is enough.\nRead reports/page.md first.\n**Never press Revert: it deletes everything.**\n\n    bash /Users/me/run.sh\n\n' + 'More words about it. '.repeat(60),
    choices: [light('two', 'Only two', { advice: true }), light('all', 'All'), { reply: 'drop it', label: 'Drop it', heavy: true }] },
  second: { title: 'Paint it?', detail: 'Blue or red.', choices: [light('blue', 'Blue'), light('red', 'Red')] },
  unmarked: { title: 'Not marked?', detail: 'Tower said nothing about weight.', choices: [{ reply: 'yes', label: 'Yes' }] },
  typed: { title: 'Say how many', detail: 'A number, please.' },
  held: { title: 'Wait', detail: 'Later.', hold: 'the key is not back', choices: [light('go', 'Go')] },
};

async function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-remote-e2e-'));
  const root = path.join(dir, 'tower'), state = path.join(dir, 'home', '.agent-deck'), log = path.join(dir, 'argv.log');
  for (const d of ['state/overview', 'reports']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const page = path.join(root, 'reports/page.md'), overview = path.join(root, 'state/overview/overview.json');
  fs.writeFileSync(page, '# The page\n\nas it was\n');
  let stamp = Date.now() / 1000;
  const put = (f, text) => { fs.writeFileSync(f + '.tmp', text); fs.utimesSync(f + '.tmp', ++stamp, stamp); fs.renameSync(f + '.tmp', f); };
  const tower = (asks) => { // what tower writes: the overview, and the titles beside it
    put(path.join(root, 'state/asks.json'), JSON.stringify(Object.fromEntries(Object.entries(asks).map(([id, a]) => [id, { title: a.title, status: 'open' }]))));
    put(overview, JSON.stringify({ generated_at: new Date().toISOString(), counts: { waiting: Object.keys(asks).length }, waiting: Object.entries(asks).map(([id, a]) => ({ id, text: a.text || '', detail: a.detail, items: [], hold: a.hold,
      ...(a.choices ? { choices: a.choices, choices_rev: 'r' + (a.v || 1) } : {}) })), requests: [], in_flight: [], finished: [], deadlines: [] }));
  };
  tower(ASKS);
  const model = path.join(dir, 'tower_model.py');
  fs.writeFileSync(model, `import json, importlib.util
spec = importlib.util.spec_from_file_location("real", ${JSON.stringify(path.join(repo, 'scripts/tower_model.py'))})
real = importlib.util.module_from_spec(spec)
spec.loader.exec_module(real)
o = json.load(open(${JSON.stringify(overview)}))
items = [{"kind": "ask", "id": w["id"], "key": "ask:" + w["id"], "status": "waiting", "fold_ok": True, "summary": w["text"], "hold": w.get("hold") or "",
          "blocks": real.blocks(w["detail"]), **{k: w[k] for k in ("choices", "choices_rev") if k in w}} for w in o["waiting"]]
print(json.dumps({"header": "fixture", "generated_at": o["generated_at"], "sections": [{"id": "waiting", "title": "WAITING", "count": len(items), "items": items}]}))
`);
  const deck = path.join(dir, 'agent-deck');
  fs.writeFileSync(deck, queueDeck(dir, log), { mode: 0o755 });
  const bin = path.join(dir, 'deck-remote');
  execFileSync('go', ['build', '-o', bin, '.'], { cwd: repo, stdio: 'inherit' });
  const port = await freePort(), base = 'http://127.0.0.1:' + port, origin = 'http://localhost:' + port; // passkeys: http only on localhost
  const srv = spawn(bin, ['--listen', '127.0.0.1:' + port, '--agentdeck-url', 'http://127.0.0.1:1', '--bin', deck, '--web', path.join(repo, 'web'), '--token', SHARED, '--tower-overview', overview,
    '--tower-root', root, '--tower-model-script', model, '--tower-operator', OPERATOR, '--public-url', origin, '--doc-roots', root], { env: { PATH: process.env.PATH, HOME: path.join(dir, 'home'), DECK_REMOTE_STATE_DIR: state }, stdio: 'ignore' });
  t.after(() => { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitHttp(base + '/healthz');
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const post = (tok, p, body) => fetch(base + p, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', ...(tok === SHARED ? {} : { 'Tailscale-User-Login': OPERATOR }) }, body: JSON.stringify(body) }); // the laptop mints without the serve header
  const phone = async (name, { faceID = false, view = '' } = {}) => {
    const made = await (await post(SHARED, '/api/rc/devices/mint', { name, caps: ['act'] })).json(), token = made.token;
    assert.ok(token, 'mint: ' + JSON.stringify(made));
    const ctx = withDefaults(await browser.newContext({ viewport: { width: 393, height: 760 }, hasTouch: true, extraHTTPHeaders: { 'Tailscale-User-Login': OPERATOR }, serviceWorkers: 'block' }));
    await ctx.addInitScript((tok) => localStorage.setItem('deck_remote_token', tok), token);
    if (view) await ctx.addInitScript((w) => localStorage.setItem('dr-tower-view', w), view);
    const pg = await ctx.newPage();
    const v = { token, ctx, pg, thumb: pg.locator('#towerThumb'), q: pg.locator('.thumb-q'), foot: pg.locator('.thumb-foot'), dialogs: [] };
    pg.on('dialog', (d) => { v.dialogs.push(d.message()); if (v.yes) d.accept(); else d.dismiss(); });
    v.answer = (label) => v.foot.locator('.thumb-answers button', { hasText: label });
    v.at = async (title) => { await v.q.filter({ hasText: title }).waitFor(); await pg.waitForTimeout(700); }; // past the dead time
    v.box = (id) => pg.locator(`.tchoices[data-ask="${id}"]`);
    v.typed = async (id, text) => { await pg.locator(`#towerList textarea[data-ask="${id}"]`).fill(text); await pg.locator('.treplywrap', { has: pg.locator(`textarea[data-ask="${id}"]`) }).getByRole('button', { name: 'Reply' }).click(); };
    v.line = (id) => pg.locator('.treplywrap', { has: pg.locator(`textarea[data-ask="${id}"]`) }).locator('.tchoice-status');
    if (faceID) { // the browser's own authenticator, enrolled with a code from the laptop
      const cdp = await ctx.newCDPSession(pg);
      await cdp.send('WebAuthn.enable');
      const made = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
      v.face = (ok) => cdp.send('WebAuthn.setUserVerified', { authenticatorId: made.authenticatorId, isUserVerified: ok });
      await openApp(pg, origin + '/', '#tabTower', 'visible');
      await pg.click('.tab[data-tab="settings"]');
      await fetch(base + '/api/rc/passkey/enrol-code', { method: 'POST', headers: { Authorization: 'Bearer ' + SHARED } });
      await pg.fill('#passkeyCode', fs.readFileSync(path.join(state, 'deck-remote-enrol-code'), 'utf8').trim());
      await pg.click('#passkeyEnrol');
      await pg.locator('#passkeyMsg', { hasText: 'enrolled' }).waitFor();
    }
    v.list = async () => { await openApp(pg, (faceID ? origin : base) + '/', '#tabTower', 'visible'); await pg.locator('#tabTower').click(); await pg.locator('#towerList .tcard').first().waitFor(); };
    v.open = async () => { await openApp(pg, (faceID ? origin : base) + '/', '#tabTower', 'visible'); await pg.locator('#tabTower').click(); await v.thumb.waitFor(); };
    return v;
  };
  const lines = (what) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').split('\n').filter((l) => l.includes(what)).length;
  const sends = () => lines('session send ');
  const sent = async (n) => { for (let i = 0; i < 200 && (sends() < n || lines('stdin: (answered by') < n); i++) await new Promise((r) => setTimeout(r, 100)); assert.equal(sends(), n); };
  const lose = (on) => (on ? fs.writeFileSync(path.join(dir, 'lost'), '') : fs.rmSync(path.join(dir, 'lost'))); // agent-deck cannot say whether tower got it
  const deckIs = (what, on) => (on ? fs.writeFileSync(path.join(dir, what), '') : fs.rmSync(path.join(dir, what)));
  return { tower, phone, sends, sent, post, page, put, log, lose, deckIs, base, state };
}

test('one ask at a time: what it shows, what a tap sends, and what it never sends', { timeout: 180e3 }, async (t) => {
  const r = await rig(t);
  const a = await r.phone('one'), b = await r.phone('two');
  await a.open(); await a.at('Which two?');

  // the question, the advice and the warning stand there unfolded; bold is bold; the answers need no scrolling
  assert.match(await a.pg.locator('.thumb-advice').innerText(), /Advice: Only two/);
  assert.equal(await a.pg.locator('.thumb-now b').innerText(), 'Now: choose.');
  assert.equal(await a.pg.locator('.thumb-careful').innerText(), 'Never press Revert: it deletes everything.');
  assert.doesNotMatch(await a.thumb.innerText(), /\*\*/);
  const tabs = await a.pg.locator('.tabbar').boundingBox();
  for (const label of ['Only two', 'All', 'Drop it']) {
    const box = await a.answer(label).boundingBox();
    assert.ok(box.height >= 44 && box.y + box.height <= tabs.y, label + ' is not at the thumb: ' + JSON.stringify(box));
  }
  await a.pg.locator('.thumb-more summary').click();
  assert.equal(await a.pg.locator('.thumb-where').innerText(), 'laptop');
  assert.equal(await a.pg.locator('.thumb-line .tcopy').count(), 1);

  // a page opens with the text the card was drawn with, and no other
  await a.pg.locator('.thumb-page').click();
  await a.pg.locator('#docBody', { hasText: 'as it was' }).waitFor();
  await a.pg.locator('#docBack').click();
  r.put(r.page, '# The page\n\nsomething else\n');
  await a.pg.locator('.thumb-page').click();
  await a.pg.locator('.toast', { hasText: 'This page changed' }).waitFor();
  assert.equal(await a.pg.locator('#docView').isHidden(), true);
  await a.at('Which two?');

  // heavy: this phone has no passkey, and says so; the server refuses it whatever the page does
  assert.match(await a.answer('Drop it').innerText(), /Face ID/);
  assert.doesNotMatch(await a.answer('All').innerText(), /Face ID/);
  await a.answer('Drop it').click(); await a.pg.waitForTimeout(700);
  await a.foot.getByRole('button', { name: 'Send with Face ID' }).click();
  await a.foot.getByText(/this phone has no passkey: nothing was sent\. Set it up under Settings, Passkey/).waitFor();
  await a.pg.waitForTimeout(700);
  const card = await (await fetch(new URL('/api/rc/tower/card?ask=first', a.pg.url()), { headers: { Authorization: 'Bearer ' + a.token, 'Tailscale-User-Login': OPERATOR } })).json();
  const refused = await r.post(a.token, '/api/rc/tower/reply', { ask: 'first', text: 'drop it', choice_rev: card.choices_rev, card_rev: card.card_rev });
  assert.deepEqual([refused.status, (await refused.json()).code], [403, 'needs_face_id']);

  // a double tap on an answer opens the question and no more; No goes back
  await a.answer('Only two').dblclick();
  assert.equal(await a.foot.locator('.thumb-sends').innerText(), 'Send “two”');
  assert.equal(await a.foot.locator('.thumb-for').innerText(), 'for “Which two?”');
  await a.pg.waitForTimeout(700);
  await a.foot.locator('.thumb-no').click();
  await a.pg.waitForTimeout(700);
  assert.equal(r.sends(), 0);

  // the second phone has the same card open
  await b.open(); await b.at('Which two?');
  await b.answer('All').click(); await b.pg.waitForTimeout(700);

  // Send, twice: one answer, the next card, and that takes no tap at once
  await a.answer('Only two').click(); await a.pg.waitForTimeout(700);
  await a.foot.locator('.thumb-send').dblclick();
  await a.q.filter({ hasText: 'Paint it?' }).waitFor();
  await a.answer('Blue').click({ delay: 0 });
  assert.equal(await a.foot.locator('.thumb-confirm').count(), 0, 'a tap in the first 0.6 s was taken');
  await r.sent(1);
  assert.match(fs.readFileSync(r.log, 'utf8'), /stdin: \[deck-remote reply\] ask first .*: two\n/);
  await a.pg.locator('.thumb-strip', { hasText: 'two' }).waitFor();

  // the second phone, with the other answer
  await b.foot.locator('.thumb-send').click();
  await b.foot.getByText(/two/).waitFor();
  assert.equal(await b.answer('All').count(), 0);
  assert.equal(r.sends(), 1);
  assert.deepEqual([a.dialogs, b.dialogs], [[], []]);

  // on a small screen the warning is below the fold: choosing an answer brings it into sight
  const c = await r.phone('small');
  await c.pg.setViewportSize({ width: 320, height: 430 });
  r.tower({ ...ASKS, first: { ...ASKS.first, v: 3 } });
  await c.open(); await c.at('Which two?');
  const inSight = () => c.pg.evaluate(() => { const w = document.querySelector('.thumb-careful').getBoundingClientRect(), f = document.querySelector('.thumb-foot').getBoundingClientRect(); return w.bottom <= f.top + 1; });
  assert.equal(await inSight(), false);
  await c.answer('All').click();
  assert.equal(await inSight(), true);
});

test('a changed ask, a closed ask, no network, later, and the answers that wait', { timeout: 180e3 }, async (t) => {
  const r = await rig(t);
  const a = await r.phone('one');
  await a.open(); await a.at('Which two?');

  // the title changes under an open Send: tower's own revision stands still, the card's does not
  await a.answer('All').click(); await a.pg.waitForTimeout(700);
  r.tower({ ...ASKS, first: { ...ASKS.first, title: 'Which three?' } });
  await a.foot.locator('.thumb-send').click();
  await a.foot.getByText('This ask changed while it was in front of you. Nothing was sent.').waitFor();
  await a.pg.waitForTimeout(700);
  await a.foot.getByRole('button', { name: 'Show the new card' }).click();
  await a.at('Which three?');

  // tower changes the text: a refresh alone takes the answers away
  const refresh = () => a.pg.locator('#towerRefresh').click(); // the server's own look at the overview takes longer
  r.tower({ ...ASKS, first: { ...ASKS.first, title: 'Which four?', v: 2 } });
  await refresh();
  await a.foot.getByRole('button', { name: 'Show the new card' }).waitFor();
  assert.equal(await a.answer('All').count(), 0);
  await a.pg.waitForTimeout(700);
  await a.foot.getByRole('button', { name: 'Show the new card' }).click();
  await a.at('Which four?');

  // closed: nothing to send, one way on
  const { first, ...rest } = ASKS;
  r.tower(rest);
  await refresh();
  await a.foot.getByText('This ask is closed. Nothing was sent.').waitFor();
  await a.pg.waitForTimeout(700);
  await a.foot.getByRole('button', { name: 'Next' }).click();
  await a.at('Paint it?');
  assert.equal(r.sends(), 0);

  // no network: the answer stays, nothing is claimed, and the same tap later sends once
  await a.answer('Red').click(); await a.pg.waitForTimeout(700);
  await a.ctx.setOffline(true);
  await a.foot.locator('.thumb-send').click();
  await a.foot.getByText(/Not confirmed/).waitFor();
  assert.equal(await a.q.innerText(), 'Paint it?');
  assert.equal(r.sends(), 0);
  await a.ctx.setOffline(false);
  await a.pg.waitForTimeout(700);
  await a.answer('Red').click(); await a.pg.waitForTimeout(700);
  await a.foot.locator('.thumb-send').click();
  await r.sent(1);

  // not marked at all: shown, and it says what it waits for
  await a.at('Not marked?');
  assert.match(await a.answer('Yes').innerText(), /Face ID/);
  assert.match(await a.foot.innerText(), /Tower did not mark these answers as light or heavy: Face ID then\./);

  // later, then the ask without buttons, then the end; the held one is only counted
  await a.pg.locator('.thumb-later').click();
  await a.at('Say how many');
  assert.match(await a.foot.innerText(), /no answer buttons/);
  await a.pg.locator('.thumb-later').click();
  await a.at('Nothing more to answer');
  assert.match(await a.thumb.innerText(), /2 for later · 1 answered, waiting for tower · 1 on hold/);
  await a.foot.getByRole('button', { name: 'Go through the later ones' }).click();
  await a.at('Not marked?');

  // the list is one tap away, at that ask, and works as before
  await a.foot.getByRole('button', { name: /Answer in the list/ }).click();
  await a.pg.locator('.tcard.topen .tid', { hasText: 'unmarked' }).waitFor();
  assert.equal(await a.thumb.isHidden(), true);
  assert.match(await a.box('unmarked').locator('.tchoice').innerText(), /Face ID/);
  await a.box('second').locator('.tchoice-status', { hasText: 'red' }).waitFor();
  assert.equal(r.sends(), 1);
  assert.deepEqual(a.dialogs, []);
});

test('only the card was out of date: the answers come back on the new card, and the list still answers', { timeout: 180e3 }, async (t) => {
  const r = await rig(t);
  const a = await r.phone('one');
  const outOfDate = async (label) => { // Send on a card whose title changed meanwhile; tower's revision stands still
    await a.answer(label).click(); await a.pg.waitForTimeout(700);
    r.tower({ ...ASKS, first: { ...ASKS.first, title: 'Which three?' }, second: { ...ASKS.second, title: label === 'Red' ? 'Paint what?' : ASKS.second.title } });
    await a.foot.locator('.thumb-send').click();
    await a.foot.getByText('This ask changed while it was in front of you. Nothing was sent.').waitFor();
    await a.pg.waitForTimeout(700);
  };
  await a.open(); await a.at('Which two?');
  await outOfDate('All');
  await a.foot.getByRole('button', { name: 'Show the new card' }).click();
  await a.at('Which three?');
  assert.deepEqual(await a.foot.locator('.thumb-answers button').evaluateAll((l) => l.map((b) => [b.firstChild.textContent, b.disabled])), [['Only two', false], ['All', false], ['Drop it', false]]);
  assert.equal(r.sends(), 0);
  await a.answer('All').click(); await a.pg.waitForTimeout(700);
  await a.foot.locator('.thumb-send').click();
  await r.sent(1);

  await a.at('Paint it?');
  await outOfDate('Red');
  await a.pg.locator('#towerView [data-v="list"]').click();
  await a.pg.locator('.tchoices[data-ask="second"] .tchoice', { hasText: 'Red' }).click();
  await r.sent(2);
  assert.match(fs.readFileSync(r.log, 'utf8'), /ask first .*: all\n[\s\S]*ask second .*: red\n/);
});

test('without marks the list is the start; an answer that is not confirmed is never called answered', { timeout: 180e3 }, async (t) => {
  const r = await rig(t);
  const a = await r.phone('one', { faceID: true });
  const heavyTap = async (id, label) => { await a.box(id).locator('.tchoice', { hasText: label }).click(); await a.pg.waitForTimeout(700); await a.box(id).locator('.tchoice', { hasText: 'Tap again' }).click(); };
  const bare = (id, v) => ({ [id]: { ...ASKS[id], v, choices: ASKS[id].choices.map(({ heavy, ...c }) => c) } });
  const refresh = () => a.pg.locator('#towerRefresh').click();
  const view = (v) => a.pg.locator(`#towerView [data-v="${v}"]`);
  r.tower(bare('second'));
  await a.list();
  await a.pg.locator('.tchoices[data-ask="second"] .tchoice').first().waitFor();
  assert.equal(await a.thumb.isHidden(), true, 'no marks: the list');
  assert.match(await view('list').getAttribute('class'), /\bon\b/);

  // answered in the list, and nobody can say whether tower has it
  r.lose(true);
  await heavyTap('second', 'Blue');
  await a.pg.locator('.tchoices[data-ask="second"] .tchoice-status', { hasText: 'not confirmed' }).waitFor();
  r.lose(false);
  await view('one').click();
  await a.at('Paint it?');
  await a.foot.getByText(/not confirmed: blue/).waitFor();
  await a.foot.getByRole('button', { name: 'Next' }).click();
  await a.at('Nothing more to answer');
  assert.match(await a.thumb.innerText(), /1 not confirmed/);
  assert.doesNotMatch(await a.thumb.innerText(), /That was all|answered, waiting/);
  await a.foot.getByRole('button', { name: 'Go through the later ones' }).click();
  await a.at('Paint it?');

  // tower asks again under the same id: answered in the list, then changed, and it is in front again
  r.tower(bare('second', 2));
  await refresh();
  await a.foot.getByRole('button', { name: 'Show the new card' }).waitFor();
  await a.pg.waitForTimeout(700);
  await a.foot.getByRole('button', { name: 'Show the new card' }).click();
  await a.at('Paint it?');
  await a.foot.getByRole('button', { name: /Answer in the list/ }).click();
  await heavyTap('second', 'Red');
  await r.sent(2);
  await view('one').click();
  await a.pg.waitForTimeout(700);
  await a.foot.getByRole('button', { name: 'Next' }).click();
  await a.at('Nothing more to answer');
  assert.match(await a.thumb.innerText(), /1 answered, waiting for tower/);
  r.tower(bare('second', 3));
  await refresh();
  await a.at('Paint it?');
  assert.equal(await a.answer('Red').count(), 1);

  // his choice stays; another phone, that chose nothing, gets the card as soon as marks exist
  const b = await r.phone('two');
  await openApp(b.pg, r.base + '/', '#tabTower', 'visible');
  await b.pg.locator('#tabTower').click();
  await b.pg.locator('.tchoices[data-ask="second"]').waitFor();
  assert.equal(await b.thumb.isHidden(), true);
  r.tower({ second: { ...ASKS.second, v: 4 } });
  await b.pg.locator('#towerRefresh').click();
  await b.at('Paint it?');
  assert.equal(await b.answer('Red').isDisabled(), false);
});

test('heavy answers: Face ID from the card, the list and the Inbox; the typed form is refused; Answer again', { timeout: 180e3 }, async (t) => {
  const r = await rig(t);
  const a = await r.phone('face', { faceID: true });
  await a.open(); await a.at('Which two?');

  // no face, no answer; then the card, once
  await a.face(false);
  await a.answer('Drop it').click(); await a.pg.waitForTimeout(700);
  await a.foot.locator('.thumb-send').click();
  await a.foot.getByText(/Not sent: Face ID was cancelled/).waitFor({ timeout: 70e3 });
  assert.equal(r.sends(), 0);
  await a.face(true);
  await a.pg.waitForTimeout(700);
  await a.foot.getByRole('button', { name: 'Send again: Drop it' }).click();
  await a.at('Paint it?');
  await r.sent(1);
  assert.match(fs.readFileSync(r.log, 'utf8'), /ask first .*: drop it\nstdin: \(answered by .*; confirmed with Face ID;/);

  // the list: the typed form goes nowhere and says what to do; the button takes two taps and a face
  await a.pg.locator('#towerView [data-v="list"]').click();
  a.yes = true;
  await a.typed('unmarked', 'Yes!');
  await a.line('unmarked').getByText(/“Yes!” needs Face ID, so it goes by its button only: nothing was sent/).waitFor();
  assert.equal(r.sends(), 1);
  await a.box('unmarked').locator('.tchoice').click();
  await a.pg.waitForTimeout(700);
  assert.equal(r.sends(), 1, 'one tap sent a heavy answer');
  await a.box('unmarked').locator('.tchoice', { hasText: 'Tap again to confirm: Yes' }).click();
  await r.sent(2);

  // tower has "later" already, and he changes his mind: the light buttons stay off, the heavy one comes back
  r.tower({ ...ASKS, first: { ...ASKS.first, v: 5 } });
  await a.pg.locator('#towerRefresh').click();
  const box = a.box('first');
  await box.locator('.tchoice', { hasText: 'All' }).click();
  await r.sent(3);
  await box.locator('.tchoice-status', { hasText: /^sent: all/ }).waitFor();
  await box.getByRole('button', { name: 'Answer again' }).click();
  assert.equal(await box.locator('.tchoice', { hasText: 'All' }).isDisabled(), true);
  await box.locator('.tchoice', { hasText: 'Drop it' }).click();
  await a.pg.waitForTimeout(700);
  await box.locator('.tchoice', { hasText: 'Tap again' }).click();
  await r.sent(4);
  await box.locator('.tchoice-status', { hasText: /^sent: drop it/ }).waitFor();
  assert.match(fs.readFileSync(r.log, 'utf8'), /replaces the earlier answer/);

  // the Inbox: the same button
  r.tower({ ...ASKS, first: { ...ASKS.first, v: 6, text: '**Which** of `these`?' } });
  const told = await fetch(r.base + '/api/rc/push/notify', { method: 'POST', headers: { Authorization: 'Bearer ' + SHARED, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'ask: first', body: 'An ask', kind: 'ask' }) });
  assert.ok(told.ok, 'notify: ' + told.status + ' ' + await told.text());
  await a.pg.click('.tab[data-tab="inbox"]');
  const inbox = a.pg.locator('#inboxList .tchoices[data-ask="first"]');
  await inbox.locator('.tchoice', { hasText: 'Drop it' }).waitFor();
  await a.pg.waitForTimeout(300);
  assert.equal(await inbox.locator('.tchoice-ask').innerText(), 'Which of these?');
  await inbox.locator('.tchoice', { hasText: 'Drop it' }).click();
  await a.pg.waitForTimeout(700);
  await inbox.locator('.tchoice', { hasText: 'Tap again' }).click();
  await r.sent(5);
});

test('no connection at the tap, back after 5 seconds: the answer goes out once by itself, and nothing says refused', { timeout: 180e3 }, async (t) => {
  const r = await rig(t);
  // what the VPN does when the app has just been opened: requests die, and no browser event says so
  const cut = async (v, ms) => { const dead = (route) => route.abort(); await v.pg.route('**/api/rc/**', dead); if (ms) setTimeout(() => v.pg.unroute('**/api/rc/**', dead), ms); return () => v.pg.unroute('**/api/rc/**', dead); };
  const quiet = async (v) => assert.doesNotMatch(await v.pg.locator('body').innerText(), /refused/i);

  const a = await r.phone('card');
  await a.open(); await a.at('Which two?');
  await a.answer('All').click(); await a.pg.waitForTimeout(700);
  await cut(a, 5000);
  await a.foot.locator('.thumb-send').click();
  await a.foot.getByText('No connection, sending again').waitFor();
  await quiet(a);
  await a.at('Paint it?');
  await r.sent(1);

  const b = await r.phone('list', { view: 'list' });
  await b.list();
  b.yes = true;
  await cut(b, 5000);
  await b.box('second').locator('.tchoice', { hasText: 'Red' }).click();
  await b.box('second').getByText('No connection, sending again: red').waitFor();
  await b.typed('typed', '12');
  await b.line('typed').getByText('No connection, sending again: “12”').waitFor();
  await quiet(b);
  await r.sent(3);
  await b.box('second').getByText(/^sent: red/).waitFor();
  await b.line('typed').getByText(/^Delivered to tower/).waitFor();

  // it stays away: after about 20 seconds it stops by itself, and one tap sends it
  const c = await r.phone('gone', { view: 'list' });
  r.tower({ ...ASKS, second: { ...ASKS.second, v: 2 } });
  await c.list();
  const back = await cut(c);
  await c.box('second').locator('.tchoice', { hasText: 'Blue' }).click();
  await c.box('second').getByText(/^Not confirmed: .*never sent twice/).waitFor({ timeout: 40e3 });
  await quiet(c);
  await back();
  await c.pg.waitForTimeout(1500);
  assert.equal(r.sends(), 3, 'sent by itself after it had stopped');
  await c.box('second').getByRole('button', { name: 'Send again: Blue' }).click();
  await r.sent(4);

  // the question changed while the answer waited: a typed answer does not go to the new question
  await cut(c, 4000);
  c.yes = true;
  await c.typed('typed', '13');
  await c.line('typed').getByText('No connection, sending again').waitFor();
  r.tower({ ...ASKS, second: { ...ASKS.second, v: 2 }, typed: { ...ASKS.typed, detail: 'A colour, please.' } });
  await c.line('typed').getByText(/the ask changed meanwhile, so it was not sent again/).waitFor({ timeout: 40e3 });
  assert.equal(r.sends(), 4);
  await c.pg.locator('#towerList', { hasText: 'A colour, please.' }).waitFor(); // and one tap asks first now
  c.yes = false;
  const asked = c.dialogs.length;
  await c.pg.locator('.treplywrap', { has: c.pg.locator('textarea[data-ask="typed"]') }).getByRole('button', { name: 'Send again' }).click();
  await c.pg.waitForTimeout(500);
  assert.deepEqual([c.dialogs.length, r.sends()], [asked + 1, 4]);
  assert.deepEqual(a.dialogs, []);

  // the request arrived and only its response got lost: the repeat finds it, one send, and it reads as sent
  const d = await r.phone('lost', { view: 'list' });
  r.tower({ ...ASKS, second: { ...ASKS.second, v: 7 } });
  await d.list();
  let swallowed = 0;
  await d.pg.route('**/api/rc/tower/reply', async (route) => { if (swallowed++) return route.continue(); await route.fetch(); return route.abort(); });
  await d.box('second').locator('.tchoice', { hasText: 'Red' }).click();
  await d.box('second').getByText(/^sent: red/).waitFor();
  for (let i = 0; i < 50 && swallowed < 2; i++) await d.pg.waitForTimeout(100); // the verdict can be here before the repeat
  assert.equal(swallowed, 2);
  await d.box('second').getByText(/^sent: red/).waitFor();
  assert.equal(r.sends(), 5);
  await quiet(d);
  assert.doesNotMatch(await d.pg.locator('body').innerText(), /Already answered/);
});

test('no connection for more than 20 seconds, a typed answer: not confirmed, and Send again brings it once', { timeout: 180e3 }, async (t) => {
  const r = await rig(t);
  const open = async (name) => {
    const v = await r.phone(name, { view: 'list' });
    v.ids = []; // of every request that leaves the page, also one that dies
    v.pg.on('request', (q) => { if (q.method() === 'POST' && q.url().includes('/tower/reply')) v.ids.push(q.postDataJSON().client_id); });
    v.cut = async () => { const dead = (route) => route.abort(); await v.pg.route('**/api/rc/**', dead); return () => v.pg.unroute('**/api/rc/**', dead); };
    v.again = v.pg.locator('.treplywrap', { has: v.pg.locator('textarea[data-ask="typed"]') }).getByRole('button', { name: 'Send again' });
    await v.list();
    v.yes = true;
    return v;
  };
  const a = await open('never left'), b = await open('response lost'), c = await open('question changed');
  const back = await Promise.all([a, b, c].map((v) => v.cut()));
  // b: the server has it, and the phone never hears so
  let first = true;
  await b.pg.route('**/api/rc/tower/reply', async (route) => { if (first) { first = false; await route.fetch(); } return route.abort(); });
  await a.typed('typed', '12'); await b.typed('typed', '13'); await c.typed('typed', '14');
  for (const v of [a, b, c]) {
    await v.line('typed').getByText(/^(Not confirmed|Not delivered)/).waitFor({ timeout: 60e3 });
    assert.match(await v.line('typed').innerText(), /^Not confirmed: .*never sent twice/);
    assert.doesNotMatch(await v.pg.locator('body').innerText(), /refused/i);
    v.yes = false; // from here on one tap is enough, without a question
    v.asked = v.dialogs.length;
  }
  await r.sent(1);
  await b.pg.unroute('**/api/rc/tower/reply');
  await back[0](); await back[1]();
  await a.pg.waitForTimeout(1500);
  assert.equal(r.sends(), 1, 'sent by itself after it had stopped');
  await a.again.click();
  await r.sent(2);
  await a.line('typed').getByText(/^Delivered to tower/).waitFor();
  if (await b.again.isVisible()) await b.again.click(); // or the list told the phone already
  await b.line('typed').getByText(/^Delivered to tower/).waitFor();
  await b.pg.waitForTimeout(1000);
  assert.equal(r.sends(), 2, 'an answer that had arrived was sent again');
  for (const v of [a, b]) {
    assert.equal(new Set(v.ids).size, 1, 'one answer, one client_id: ' + v.ids);
    assert.equal(v.dialogs.length, v.asked);
  }

  // the question changed while the phone was away: "Send again" does not answer the new one
  r.tower({ ...ASKS, typed: { ...ASKS.typed, detail: 'A colour, please.' } });
  await back[2]();
  await c.again.click();
  await c.pg.locator('#towerList', { hasText: 'A colour, please.' }).waitFor();
  await c.pg.waitForTimeout(1000);
  assert.equal(r.sends(), 2, 'the old answer went to a new question');

  // a no of the server is a no, at once and after a lost request
  a.yes = true;
  await a.typed('first', 'drop it');
  await a.line('first').getByText(/^Not delivered \(.*needs Face ID/).waitFor();
  assert.match(await a.pg.locator('body').innerText(), /Reply refused/);
  const up = await c.cut();
  c.yes = true;
  await c.typed('first', 'Drop it');
  await c.line('first').getByText('No connection, sending again').waitFor();
  await up();
  await c.line('first').getByText(/^Not delivered \(.*needs Face ID/).waitFor();
  assert.equal(await c.pg.locator('.treplywrap', { has: c.pg.locator('textarea[data-ask="first"]') }).getByRole('button', { name: 'Send again' }).isVisible(), false);
  assert.equal(r.sends(), 2);
});

test('the text of an ask is drawn: bold and code in the list, lines to the letter, nothing becomes HTML', { timeout: 120e3 }, async (t) => {
  const r = await rig(t);
  const a = await r.phone('one', { view: 'list' });
  r.tower({ md: { title: 'T', text: 'x', detail: '1. **`thumb go`** or `later`: see reports/page.md\n**One tap. Never\ntwo.** a/**/b stays, <img src=x onerror=alert(1)> too\n\n    echo `date` **/*.py' } });
  await a.list();
  const body = a.pg.locator('#towerList .tcard.topen .tblocks');
  await body.getByText('a/**/b stays').waitFor();
  assert.deepEqual(await body.locator('b').allInnerTexts(), ['thumb go', 'One tap. Never', 'two.']);
  assert.deepEqual(await body.locator('code').allInnerTexts(), ['thumb go', 'later']);
  assert.equal(await body.locator('.tk-line').innerText(), 'echo `date` **/*.py');
  assert.equal(await body.locator('a.doclink').innerText(), 'reports/page.md');
  assert.equal(await body.locator('img').count(), 0);
  assert.match(await body.innerText(), /<img src=x onerror=alert\(1\)> too/);
});

// 27 December 2026: "dr told me to resend it but i couldn't because it's still queued".
test('an answer waits as long as tower is busy, says so, and can be replaced until it is typed', { timeout: 120e3 }, async (t) => {
  const r = await rig(t), file = path.join(r.state, 'deck-remote-tower-outbox.json');
  const a = await r.phone('one', { view: 'list' });
  a.yes = true;
  await a.list();
  const shot = (name) => (process.env.E2E_SHOTS ? a.pg.screenshot({ path: path.join(process.env.E2E_SHOTS, name + '.png') }) : null);

  // typed, tower is busy: it is with tower, nothing to send again
  r.deckIs('busy', true);
  await a.typed('second', 'purple, please');
  await a.line('second').getByText(/^Waiting for tower since \d\d:\d\d, tower is busy: “purple, please”$/).waitFor();
  assert.match(fs.readFileSync(file, 'utf8'), /purple, please/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await shot('waiting-typed');
  r.deckIs('busy', false);
  await a.line('second').getByText(/^Delivered to tower/).waitFor();
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /purple/);

  // a button, tower does not run: the other button takes its place, and only that one arrives
  r.deckIs('stopped', true);
  const box = a.box('second'), status = box.locator('.tchoice-status');
  await box.locator('.tchoice').nth(0).tap(); // he typed another answer before: it asks once more
  await box.locator('.tchoice').nth(0).getByText(/you already typed: purple, please/).waitFor();
  await a.pg.waitForTimeout(700);
  await box.locator('.tchoice').nth(0).tap();
  await status.getByText(/^waiting for tower: .* \(since \d\d:\d\d, tower is not running\)\. Another button takes its place\.$/).waitFor();
  assert.deepEqual(await box.locator('.tchoice').evaluateAll((b) => b.map((x) => x.disabled)).then((d) => d.slice(0, 2)), [true, false]);
  await shot('waiting-button');
  const first = await box.locator('.tchoice').nth(0).innerText(), other = await box.locator('.tchoice').nth(1).innerText();
  await box.locator('.tchoice').nth(1).tap();
  await status.getByText(new RegExp('^waiting for tower: ' + other.split('\n')[0].toLowerCase())).waitFor();
  r.deckIs('stopped', false);
  await status.getByText(/^sent: /).waitFor({ timeout: 90e3 });
  assert.ok(!(await status.innerText()).includes(first.split('\n')[0].toLowerCase()));
});
