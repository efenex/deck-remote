// Sent files on a phone, against a freshly built server: a card from before a /clear still opens, a
// film and a sound play in the viewer, and no file takes the home-screen app's only window away.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, waitHttp, launchBrowser, withDefaults, openApp } from './harness.mjs';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OPERATOR = 'op@example.com';
const SHARED = 'shared-e2e-token';
const shot = (page, name) => (process.env.E2E_SHOTS ? page.screenshot({ path: process.env.E2E_SHOTS + '/' + name + '.png' }) : null);

// Two seconds of a tone: a sound that any browser can play.
function wav() {
  const rate = 8000, n = rate * 2, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(9000 * Math.sin(i / 4)), 44 + i * 2);
  return b;
}
const FILES = {
  'tone.wav': wav(),
  'film.mp4': Buffer.from('<!doctype html><script>top.pwned = 1</script>'), // no film at all
  'all.zip': Buffer.from('PK not really'),
  'drawing.svg': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>top.pwned = 1</script></svg>'),
  'gone.txt': Buffer.from('soon gone'),
};
const cardId = (name) => 'toolu_' + name.replace('.', '_');

async function start(t, { home = false, share = false, operator = OPERATOR } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-remote-e2e-')));
  const proj = path.join(dir, 'root', 'proj'), cfg = path.join(dir, 'claude'), state = path.join(dir, 'home', '.agent-deck');
  const tdir = path.join(cfg, 'projects', proj.replace(/[^a-zA-Z0-9]/g, '-'));
  for (const d of [proj, tdir]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const now = Date.now(), ts = (s) => new Date(now - s * 1000).toISOString();
  const jsonl = (id, lines) => fs.writeFileSync(path.join(tdir, id + '.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const reply = { type: 'assistant', timestamp: ts(5), message: { role: 'assistant', content: [{ type: 'text', text: 'A fresh start.' }] } };
  const sent = [], notif = [];
  for (const [name, bytes] of Object.entries(FILES)) {
    const p = path.join(proj, name), id = cardId(name);
    fs.writeFileSync(p, bytes);
    sent.push({ type: 'assistant', timestamp: ts(60), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'SendUserFile', input: { files: [p], caption: 'Here is ' + name } }] } },
      { type: 'user', timestamp: ts(59), message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: '1 file delivered to user.' }] },
        toolUseResult: { attachments: [{ path: p, size: bytes.length, pathValidated: true }] } });
    // as the inbox had it before: what the card was at the push, and no transcript
    notif.push({ id: 'n-' + name, at: now - 59e3, kind: 'file', sessionId: 's1', title: 'worker', body: name,
      file: { id, caption: 'Here is ' + name, ts: Math.floor(now / 1000) - 59, files: [{ name, path: p, size: bytes.length, delivered: true, kind: 'download', openable: true }] } });
  }
  // The files were sent two clears ago.
  jsonl('cid-1', [...sent, reply]);
  const from = (self, ids) => ({ type: 'derived-from', v: 1, sessionId: self, sessions: ids.map((id) => ({ type: 'claude_code_session', id, via: 'clear' })) });
  jsonl('cid-2', [from('cid-2', ['cid-1'])]);
  jsonl('cid-3', [from('cid-3', ['cid-2', 'cid-1']), reply]);
  fs.writeFileSync(path.join(state, 'deck-remote-notifications.json'), JSON.stringify(notif));
  const session = { id: 's1', title: 'worker', path: proj, group: 'g', tool: 'claude', status: 'idle', claude_session_id: 'cid-3' };
  const adeck = path.join(dir, 'agent-deck');
  fs.writeFileSync(adeck, `#!/bin/sh
case " $* " in
  *" profile list "*) echo '[]' ;;
  *" list "*) echo '${JSON.stringify([session])}' ;;
  *) echo 'unsupported' >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  const bin = path.join(dir, 'deck-remote');
  execFileSync('go', ['build', '-o', bin, '.'], { cwd: repo, stdio: 'inherit' });
  const port = await freePort(), origin = 'http://localhost:' + port, base = 'http://127.0.0.1:' + port;
  const srv = spawn(bin, ['--listen', '127.0.0.1:' + port, '--agentdeck-url', 'http://127.0.0.1:1', '--bin', adeck, '--web', path.join(repo, 'web'),
    '--token', SHARED, ...(operator ? ['--tower-operator', operator] : []), '--doc-roots', path.join(dir, 'root'), '--public-url', origin],
  { env: { PATH: process.env.PATH, HOME: path.join(dir, 'home'), DECK_REMOTE_STATE_DIR: state, CLAUDE_CONFIG_DIR: cfg }, stdio: 'ignore' });
  t.after(() => { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitHttp(base + '/healthz');
  const mint = await (await fetch(base + '/api/rc/devices/mint', { method: 'POST', headers: { Authorization: 'Bearer ' + SHARED, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'e2e-phone', caps: ['doc'] }) })).json();
  const browser = await launchBrowser(); t.after(() => browser.close());
  const ctx = withDefaults(await browser.newContext({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, serviceWorkers: 'block', acceptDownloads: true,
    extraHTTPHeaders: { 'Tailscale-User-Login': OPERATOR } }));
  await ctx.addInitScript(({ tok, home, share }) => {
    if (window.top !== window) return;
    localStorage.setItem('deck_remote_token', tok);
    window.skew = 0; const real = Date.now.bind(Date); Date.now = () => real() + window.skew;
    if (home) Object.defineProperty(navigator, 'standalone', { value: true });
    window.shared = [];
    // As iOS does it: the sheet opens only while a tap is fresh.
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: share ? (d) => d.files.length === 1 : undefined });
    Object.defineProperty(navigator, 'share', { configurable: true, value: share ? async (d) => {
      if (!navigator.userActivation.isActive) throw new DOMException('no tap', 'NotAllowedError');
      const f = d.files[0]; window.shared.push([f.name, f.type, f.size]);
    } : undefined });
  }, { tok: mint.token, home, share });
  const page = await ctx.newPage();
  page.problems = []; page.on('pageerror', (e) => page.problems.push(e.message));
  page.went = []; page.on('framenavigated', (f) => { if (f === page.mainFrame()) page.went.push(f.url()); });
  page.downloads = []; page.on('download', (d) => page.downloads.push(d.suggestedFilename()));
  page.pages = ctx.pages.bind(ctx);
  await openApp(page, origin + '/', '.card[data-id="s1"]');
  await page.click('.tab[data-tab="inbox"]');
  const card = (name) => page.locator(`.sentfile[data-card="${cardId(name)}"]`);
  await card('tone.wav').waitFor();
  return { page, card, proj };
}
const viewer = (page) => page.evaluate(() => {
  const vis = (s) => { const e = document.querySelector(s); return !!e && !e.hidden && e.getClientRects().length > 0; };
  return { open: vis('#sfView'), bar: vis('#sfBar'), save: vis('#sfSave'), share: vis('#sfShare'), tab: vis('#sfTab'), body: document.querySelector('#sfBody').childElementCount };
});

test('home-screen app: every file stays in the viewer, with Back and a share button', { timeout: 120e3 }, async (t) => {
  const { page, card, proj } = await start(t, { home: true, share: true });
  const before = page.went.length;
  for (const name of ['all.zip', 'drawing.svg']) {
    assert.equal(await card(name).locator('.sf-open').innerText(), 'Download');
    await card(name).locator('.sf-open').tap();
    await page.locator('#sfShare', { hasText: 'Share' }).waitFor();
    assert.match(await page.locator('#sfBody').innerText(), new RegExp(name.replace('.', '\\.') + '\\s+\\d+ B'));
    assert.deepEqual(await viewer(page), { open: true, bar: true, save: false, share: true, tab: false, body: 1 });
    assert.equal(await page.locator('#sfBody').locator('img, iframe, svg, object, embed').count(), 0, name + ' is never shown');
    await page.tap('#sfShare');
    await page.waitForFunction((n) => shared.some((s) => s[0] === n), name);
    if (name === 'all.zip') await shot(page, 'download-viewer');
    await page.tap('#sfBack');
    assert.deepEqual(await viewer(page), { open: false, bar: false, save: false, share: false, tab: false, body: 0 });
  }
  // A sound plays, and is shared as what it is.
  assert.equal(await card('tone.wav').locator('.sf-open').innerText(), 'Play');
  await card('tone.wav').locator('.sf-open').tap();
  await page.waitForFunction(() => { const a = document.querySelector('audio.sf-media'); return a && a.duration > 1.9; });
  await page.evaluate(() => document.querySelector('audio.sf-media').play());
  await page.waitForFunction(() => document.querySelector('audio.sf-media').currentTime > 0.2);
  await page.locator('#sfShare', { hasText: 'Share' }).tap();
  await page.waitForFunction(() => shared.length === 3);
  assert.deepEqual(await page.evaluate(() => shared.map((s) => s.slice(0, 2))), [['all.zip', 'application/octet-stream'], ['drawing.svg', 'application/octet-stream'], ['tone.wav', 'audio/wav']]);
  await shot(page, 'sound-viewer');
  // The link has run out and the player asks for more: a new link, the same place.
  const old = await page.evaluate(() => { const a = document.querySelector('audio.sf-media'); a.pause(); a.currentTime = 1; window.skew = 130e3; return a.src; });
  await page.evaluate(() => document.querySelector('audio.sf-media').dispatchEvent(new Event('error')));
  await page.waitForFunction((o) => { const a = document.querySelector('audio.sf-media'); return a.src !== o && a.currentTime === 1 && a.paused; }, old);
  await page.keyboard.press('Escape');
  assert.equal((await viewer(page)).open, false);

  // HTML that calls itself a film: it does not play, it does not run, and it can still be passed on.
  await card('film.mp4').locator('.sf-open').tap();
  await page.locator('#sfBody .sf-plain', { hasText: 'cannot play' }).waitFor();
  await page.locator('#sfShare', { hasText: 'Share' }).waitFor();
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  await shot(page, 'film-cannot-play');
  await page.tap('#sfBack');

  // A file that is gone since the list was drawn: the button goes, the reason stays.
  fs.rmSync(path.join(proj, 'gone.txt'));
  await card('gone.txt').locator('.sf-open').tap();
  await card('gone.txt').locator('.sf-where', { hasText: 'no longer there: it was moved or deleted' }).waitFor();
  assert.equal(await card('gone.txt').locator('.sf-open').count(), 0);
  await card('gone.txt').scrollIntoViewIfNeeded();
  await page.waitForTimeout(100);
  await shot(page, 'file-gone');

  assert.equal(page.went.length, before, 'the app never left its page: ' + page.went.join(' '));
  assert.deepEqual([page.downloads, page.pages().length, page.problems], [[], 1, []]);
});

test('Back and Escape during the fetch leave nothing behind; a fetch that fails can be tried again', { timeout: 120e3 }, async (t) => {
  const { page, card } = await start(t, { home: true, share: true });
  const held = [];
  let mode = 'hold';
  await page.route('**/api/rc/sentfile/raw/**', (r) => (mode === 'hold' ? held.push(r) : mode === 'fail' ? r.abort() : r.continue()));
  const failed = []; page.on('requestfailed', (r) => { if (r.url().includes('/sentfile/raw/')) failed.push(r.failure().errorText); });
  for (const [i, leave] of [() => page.tap('#sfBack'), () => page.keyboard.press('Escape')].entries()) {
    await card('all.zip').locator('.sf-open').tap();
    await page.locator('#sfShare', { hasText: 'Fetching…' }).waitFor();
    assert.equal(await page.locator('#sfShare').isDisabled(), true);
    await leave();
    await assert.doesNotReject(async () => { while (failed.length <= i) await page.waitForTimeout(20); });
    assert.match(failed[i], /ABORTED/);
    assert.deepEqual(await viewer(page), { open: false, bar: false, save: false, share: false, tab: false, body: 0 });
  }
  mode = 'fail';
  await card('all.zip').locator('.sf-open').tap();
  await page.locator('#sfShare', { hasText: 'Try again' }).waitFor();
  mode = 'pass';
  await page.tap('#sfShare');
  await page.locator('#sfShare', { hasText: /^Share$/ }).waitFor();
  await page.tap('#sfShare');
  await page.waitForFunction(() => shared.length === 1);
  assert.deepEqual(page.problems, []);
});

test('no connection: a film says so and can be tried again, and why one file failed is not said of the next', { timeout: 120e3 }, async (t) => {
  const { page, card } = await start(t, { home: true, share: true });
  let dead = true;
  await page.route('**/api/rc/sentfile/raw/**', (r) => (dead ? r.abort() : r.continue()));
  await card('tone.wav').locator('.sf-open').tap();
  const why = page.locator('#sfBody .sf-plain');
  await why.filter({ hasText: 'did not come: no connection' }).waitFor();
  assert.doesNotMatch(await why.innerText(), /cannot play/);
  await shot(page, 'sound-no-connection');
  dead = false;
  await why.locator('button', { hasText: 'Try again' }).tap();
  await page.waitForFunction(() => { const a = document.querySelector('audio.sf-media'); return a && a.duration > 1.9; });
  await page.tap('#sfBack');

  // "Try again" of one file fails at the server; the next file's bar starts clean.
  dead = true;
  await card('all.zip').locator('.sf-open').tap();
  await page.locator('#sfShare', { hasText: 'Try again' }).waitFor();
  await page.route('**/api/rc/sentfile/open*', (r) => r.fulfill({ status: 503, json: { error: 'the disk is away' } }));
  await page.tap('#sfShare');
  await page.locator('#sfBar .tap-note', { hasText: 'the disk is away' }).waitFor();
  await page.unroute('**/api/rc/sentfile/open*');
  await page.tap('#sfBack');
  dead = false;
  await card('drawing.svg').locator('.sf-open').tap();
  await page.locator('#sfShare', { hasText: /^Share$/ }).waitFor();
  assert.doesNotMatch(await page.locator('#sfBar').innerText(), /disk is away/);
  assert.deepEqual(page.problems, []);
});

test('a browser without a share sheet downloads as before, and saves a sound beside the player', { timeout: 120e3 }, async (t) => {
  // No operator check here: Chromium sends a test's extra headers with a page's requests, not with a download.
  const { page, card } = await start(t, { operator: '' });
  let [dl] = await Promise.all([page.waitForEvent('download'), card('all.zip').locator('.sf-open').tap()]);
  assert.equal(dl.suggestedFilename(), 'all.zip');
  assert.deepEqual(fs.readFileSync(await dl.path()), FILES['all.zip']);
  assert.equal((await viewer(page)).open, false);
  await card('tone.wav').locator('.sf-open').tap();
  await page.locator('#sfSave').waitFor();
  assert.equal((await viewer(page)).share, false);
  [dl] = await Promise.all([page.waitForEvent('download'), page.tap('#sfSave')]);
  assert.equal(dl.suggestedFilename(), 'tone.wav');
  assert.deepEqual(fs.readFileSync(await dl.path()), FILES['tone.wav']);
  assert.deepEqual(page.problems, []);
});
