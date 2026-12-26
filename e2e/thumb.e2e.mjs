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
import { freePort, waitHttp, launchBrowser, withDefaults, openApp } from './harness.mjs';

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
  fs.writeFileSync(model, `import json
o = json.load(open(${JSON.stringify(overview)}))
items = [{"kind": "ask", "id": w["id"], "key": "ask:" + w["id"], "status": "waiting", "fold_ok": True, "summary": w["text"], "hold": w.get("hold") or "",
          "blocks": [{"k": "p", "t": w["detail"]}], **{k: w[k] for k in ("choices", "choices_rev") if k in w}} for w in o["waiting"]]
print(json.dumps({"header": "fixture", "generated_at": o["generated_at"], "sections": [{"id": "waiting", "title": "WAITING", "count": len(items), "items": items}]}))
`);
  const deck = path.join(dir, 'agent-deck');
  fs.writeFileSync(deck, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${log}\ncase "$*" in *"session send"*) sed 's/^/stdin: /' >> ${log}; if [ -e ${dir}/lost ]; then echo '{"success":false,"delivery":"typed","error":"typed, not submitted"}'; exit 1; fi; echo '{"success":true,"delivery":"submitted","submitted":true}';; *) echo '[]';; esac\n`, { mode: 0o755 });
  const bin = path.join(dir, 'deck-remote');
  execFileSync('go', ['build', '-o', bin, '.'], { cwd: repo, stdio: 'inherit' });
  const port = await freePort(), base = 'http://127.0.0.1:' + port;
  const srv = spawn(bin, ['--listen', '127.0.0.1:' + port, '--agentdeck-url', 'http://127.0.0.1:1', '--bin', deck, '--web', path.join(repo, 'web'), '--token', SHARED, '--tower-overview', overview,
    '--tower-root', root, '--tower-model-script', model, '--tower-operator', OPERATOR, '--public-url', base, '--doc-roots', root], { env: { PATH: process.env.PATH, HOME: path.join(dir, 'home'), DECK_REMOTE_STATE_DIR: state }, stdio: 'ignore' });
  t.after(() => { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitHttp(base + '/healthz');
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const post = (tok, p, body) => fetch(base + p, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', ...(tok === SHARED ? {} : { 'Tailscale-User-Login': OPERATOR }) }, body: JSON.stringify(body) }); // the laptop mints without the serve header
  const phone = async (name) => {
    const made = await (await post(SHARED, '/api/rc/devices/mint', { name, caps: ['act'] })).json(), token = made.token;
    assert.ok(token, 'mint: ' + JSON.stringify(made));
    const ctx = withDefaults(await browser.newContext({ viewport: { width: 393, height: 760 }, hasTouch: true, extraHTTPHeaders: { 'Tailscale-User-Login': OPERATOR }, serviceWorkers: 'block' }));
    await ctx.addInitScript((tok) => localStorage.setItem('deck_remote_token', tok), token);
    const pg = await ctx.newPage();
    const v = { token, ctx, pg, thumb: pg.locator('#towerThumb'), q: pg.locator('.thumb-q'), foot: pg.locator('.thumb-foot'), dialogs: [] };
    pg.on('dialog', (d) => { v.dialogs.push(d.message()); d.dismiss(); });
    v.answer = (label) => v.foot.locator('.thumb-answers button', { hasText: label });
    v.at = async (title) => { await v.q.filter({ hasText: title }).waitFor(); await pg.waitForTimeout(700); }; // past the dead time
    v.open = async () => { await openApp(pg, base + '/', '#tabTower', 'visible'); await pg.locator('#tabTower').click(); await v.thumb.waitFor(); };
    return v;
  };
  const sends = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').split('\n').filter((l) => l.includes('session send')).length;
  const sent = async (n) => { for (let i = 0; i < 50 && sends() < n; i++) await new Promise((r) => setTimeout(r, 100)); assert.equal(sends(), n); };
  const lose = (on) => (on ? fs.writeFileSync(path.join(dir, 'lost'), '') : fs.rmSync(path.join(dir, 'lost'))); // agent-deck cannot say whether tower got it
  return { tower, phone, sends, sent, post, page, put, log, lose, base };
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

  // heavy: shown, not sent, by the page or by the server
  assert.equal(await a.answer('Drop it').isDisabled(), true);
  assert.match(await a.foot.innerText(), /grey answers wait for your choice about Face ID/);
  const card = await (await fetch(new URL('/api/rc/tower/card?ask=first', a.pg.url()), { headers: { Authorization: 'Bearer ' + a.token, 'Tailscale-User-Login': OPERATOR } })).json();
  const refused = await r.post(a.token, '/api/rc/tower/reply', { ask: 'first', text: 'drop it', choice_rev: card.choices_rev, card_rev: card.card_rev });
  assert.deepEqual([refused.status, (await refused.json()).code], [409, 'waits_for_choice']);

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
  assert.equal(await a.answer('Yes').isDisabled(), true);
  assert.match(await a.foot.innerText(), /These answers wait for your choice about Face ID \(tower has not marked them\)/);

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
  await a.pg.locator('.tchoices[data-ask="unmarked"] .tchoice').click();
  await r.sent(2);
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
  assert.deepEqual(await a.foot.locator('.thumb-answers button').evaluateAll((l) => l.map((b) => [b.firstChild.textContent, b.disabled])), [['Only two', false], ['All', false], ['Drop it', true]]);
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
  const a = await r.phone('one');
  const bare = (id, v) => ({ [id]: { ...ASKS[id], v, choices: ASKS[id].choices.map(({ heavy, ...c }) => c) } });
  const refresh = () => a.pg.locator('#towerRefresh').click();
  const view = (v) => a.pg.locator(`#towerView [data-v="${v}"]`);
  r.tower(bare('second'));
  await openApp(a.pg, r.base + '/', '#tabTower', 'visible');
  await a.pg.locator('#tabTower').click();
  await a.pg.locator('.tchoices[data-ask="second"] .tchoice').first().waitFor();
  assert.equal(await a.thumb.isHidden(), true, 'no marks: the list');
  assert.match(await view('list').getAttribute('class'), /\bon\b/);

  // answered in the list, and nobody can say whether tower has it
  r.lose(true);
  await a.pg.locator('.tchoices[data-ask="second"] .tchoice', { hasText: 'Blue' }).click();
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
  await a.pg.locator('.tchoices[data-ask="second"] .tchoice', { hasText: 'Red' }).click();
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
