// End-to-end: what an ask gives to pass on (web/askshare.js, tower_share.go) on a phone-size screen,
// against a freshly built server with a made-up tower checkout. The share sheet and the clipboard are
// stand-ins that take notes. Run: make e2e
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, waitHttp, launchBrowser, withDefaults, openApp, queueDeck } from './harness.mjs';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OPERATOR = 'op@example.com', SHARED = 'shared-e2e-token';
const shot = (page, name) => (process.env.E2E_SHOTS ? page.screenshot({ path: process.env.E2E_SHOTS + '/' + name + '.png' }) : null);
const MAIL = 'Hello,\n\nhere are the three files.\n\nRegards';

test('an ask gives its files and texts to the share sheet and the clipboard', { timeout: 120e3 }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-remote-e2e-')));
  const root = path.join(dir, 'tower'), home = path.join(dir, 'home'), state = path.join(home, '.agent-deck'), out = path.join(home, 'out');
  for (const d of [path.join(root, 'state/overview'), out, state]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const overview = path.join(root, 'state/overview/overview.json');
  let stamp = Date.now() / 1000;
  const file = (name, text, label) => { const p = path.join(out, name); fs.writeFileSync(p, text); return { file: p, size: Buffer.byteLength(text), sha256: crypto.createHash('sha256').update(text).digest('hex'), ...(label ? { label } : {}) }; };
  const page = file('owner-page.md', '# For the owner\n\nRead **this** first.\n'), pdf = file('letter.pdf', '%PDF-1.4 letter', 'The letter'), deb = file('app_1.2.deb', '!<arch>\nbytes');
  const tower = (share) => {
    fs.writeFileSync(path.join(root, 'state/asks.json'), JSON.stringify({ give: { title: 'Send three things to the owner', status: 'open' } }));
    fs.writeFileSync(overview, JSON.stringify({ generated_at: new Date().toISOString(), counts: { waiting: 1 }, waiting: [{ id: 'give', text: '[send] to the owner', detail: '**Send them today.** The page is ' + page.file + '.', items: [], share,
      choices: [{ reply: 'sent', label: 'Sent', heavy: false }], choices_rev: 'r1', go_page: [{ title: 'seat-1', word: 'go try', label: 'a try', url: 'https://laptop.example/#seat-1/go%20try' }] }], requests: [], in_flight: [], finished: [], deadlines: [] }));
    fs.utimesSync(overview, ++stamp, stamp);
  };
  tower([{ text: MAIL, label: 'Mail to the owner' }, pdf, deb, page]);
  const model = path.join(dir, 'tower_model.py');
  fs.writeFileSync(model, `import json, importlib.util
spec = importlib.util.spec_from_file_location("real", ${JSON.stringify(path.join(repo, 'scripts/tower_model.py'))})
real = importlib.util.module_from_spec(spec)
spec.loader.exec_module(real)
o = json.load(open(${JSON.stringify(overview)}))
items = [{"kind": "ask", "id": w["id"], "key": "ask:" + w["id"], "status": "waiting", "fold_ok": True, "summary": w["text"], "blocks": real.blocks(w["detail"]), "choices": w["choices"], "choices_rev": w["choices_rev"]} for w in o["waiting"]]
print(json.dumps({"header": "fixture", "generated_at": o["generated_at"], "sections": [{"id": "waiting", "title": "WAITING", "count": len(items), "items": items}]}))
`);
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'scripts/go_look.py'), 'print(\'{"go": [{"state": "ready", "since": "2027-01-01T10:00:00Z"}]}\')\n');
  const deck = path.join(dir, 'agent-deck'), bin = path.join(dir, 'deck-remote');
  fs.writeFileSync(deck, queueDeck(dir, path.join(dir, 'argv.log')), { mode: 0o755 });
  execFileSync('go', ['build', '-o', bin, '.'], { cwd: repo, stdio: 'inherit' });
  const port = await freePort(), base = 'http://127.0.0.1:' + port;
  const srv = spawn(bin, ['--listen', '127.0.0.1:' + port, '--agentdeck-url', 'http://127.0.0.1:1', '--bin', deck, '--web', path.join(repo, 'web'), '--token', SHARED, '--tower-overview', overview,
    '--tower-root', root, '--tower-model-script', model, '--tower-operator', OPERATOR, '--public-url', 'http://localhost:' + port, '--doc-roots', root, '--tower-go-page', 'https://laptop.example/'], { env: { PATH: process.env.PATH, HOME: home, DECK_REMOTE_STATE_DIR: state }, stdio: 'ignore' });
  t.after(() => { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitHttp(base + '/healthz');
  const made = await (await fetch(base + '/api/rc/devices/mint', { method: 'POST', headers: { Authorization: 'Bearer ' + SHARED, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'one', caps: ['act'] }) })).json();
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const ctx = withDefaults(await browser.newContext({ viewport: { width: 393, height: 760 }, hasTouch: true, extraHTTPHeaders: { 'Tailscale-User-Login': OPERATOR }, serviceWorkers: 'block' }));
  await ctx.addInitScript((tok) => {
    localStorage.setItem('deck_remote_token', tok);
    window.notes = [];
    window.slow = 0; // so many shares come too long after the tap
    Object.defineProperty(navigator, 'standalone', { value: true }); // the home-screen app
    navigator.canShare = () => true;
    navigator.share = async (d) => {
      if (window.slow-- > 0) throw new DOMException('must be a tap', 'NotAllowedError');
      const f = d.files && d.files[0];
      window.notes.push(f ? [f.name, await f.text()] : ['text', d.text]);
    };
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (x) => { window.notes.push(['copy', x]); } } });
  }, made.token);
  const pg = await ctx.newPage();
  pg.on('pageerror', (e) => console.error('page error', e.message));
  const notes = () => pg.evaluate(() => window.notes.splice(0));
  await openApp(pg, base + '/', '#tabTower', 'visible');
  await pg.locator('#tabTower').click();
  const thumb = pg.locator('#towerThumb'), row = (text) => thumb.locator('.pass-row', { hasText: text });
  await thumb.locator('.pass').first().waitFor();
  await pg.waitForTimeout(700);
  // a session elsewhere that waits for a go: how it stands, and a link to that machine's own page
  await thumb.locator('.go-state', { hasText: /^Ready since/ }).waitFor();
  const link = thumb.locator('a.go-link');
  assert.deepEqual([await link.innerText(), await link.getAttribute('href'), await link.getAttribute('target')], ['go try ›', 'https://laptop.example/#seat-1/go%20try', '_blank']);
  await shot(pg, 'askshare-card');
  for (const b of await thumb.locator('.pass-buttons button').all()) assert.ok((await b.boundingBox()).height >= 44);

  // the text
  await row('Mail to the owner').getByRole('button', { name: 'Copy' }).click();
  await row('Mail to the owner').getByRole('button', { name: 'Share' }).click();
  assert.deepEqual(await notes(), [['copy', MAIL], ['text', MAIL]]);

  // a file, with its own bytes; one that came too late for the phone goes on the second tap
  await row('The letter').getByRole('button', { name: 'Share' }).click();
  await pg.waitForFunction(() => window.notes.length === 1);
  assert.deepEqual(await notes(), [['letter.pdf', '%PDF-1.4 letter']]);
  await pg.evaluate(() => { window.slow = 1; });
  assert.equal(await row('app_1.2.deb').getByRole('button', { name: 'Open' }).count(), 0);
  await row('app_1.2.deb').getByRole('button', { name: 'Share' }).click();
  await row('app_1.2.deb').getByRole('button', { name: 'Share now' }).waitFor();
  await shot(pg, 'askshare-second-tap');
  await row('app_1.2.deb').getByRole('button', { name: 'Share now' }).click();
  await pg.waitForFunction(() => window.notes.length === 1);
  assert.deepEqual(await notes(), [['app_1.2.deb', '!<arch>\nbytes']]);

  // the page that the viewer may not read opens all the same, drawn as a page, and Back leads to the ask
  await thumb.locator('.thumb-page', { hasText: 'Read owner-page.md' }).click();
  await pg.locator('#docBody strong, #docBody b', { hasText: 'this' }).waitFor();
  await shot(pg, 'askshare-page');
  await pg.locator('#docBack').click();
  assert.equal(await pg.locator('#docView').isHidden(), true);
  await row('owner-page.md').getByRole('button', { name: 'Copy' }).click();
  await pg.waitForFunction(() => window.notes.length === 1);
  assert.deepEqual(await notes(), [['copy', '# For the owner\n\nRead **this** first.\n']]);

  // changed since: nothing goes out, and the card says why
  fs.writeFileSync(pdf.file, '%PDF-1.4 LETTER');
  await pg.reload();
  await pg.locator('#tabTower').click();
  await row('The letter').waitFor();
  await pg.waitForTimeout(700);
  await row('The letter').getByRole('button', { name: 'Share' }).click();
  await row('The letter').getByText('Nothing was passed on: the file changed since tower listed it').waitFor();
  assert.deepEqual(await notes(), []);
  await shot(pg, 'askshare-changed');

  // the list has the same, one tap further
  await pg.locator('#towerView .seg-opt[data-v="list"]').click();
  const list = pg.locator('#towerList');
  await list.getByRole('button', { name: '4 things to pass on' }).click();
  await list.locator('.pass-row', { hasText: 'app_1.2.deb' }).getByRole('button', { name: 'Share' }).click();
  await pg.waitForFunction(() => window.notes.length === 1);
  assert.deepEqual(await notes(), [['app_1.2.deb', '!<arch>\nbytes']]);
  await shot(pg, 'askshare-list');
  await list.locator('a.doclink', { hasText: 'owner-page.md' }).click();
  await pg.locator('#docBody strong, #docBody b', { hasText: 'this' }).waitFor();
});
