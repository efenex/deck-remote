// End-to-end: the sheet of a runner file (web/runner.js, tower_runner_file.go) in a real browser.
// Same rig as runbang.e2e.mjs: a freshly built deck-remote, a temp HOME, a fake tower root whose
// run_bang.py prints fixtures and records argv (nothing runs), a virtual authenticator for Face ID.
// SHOTS=<dir> also writes phone screenshots, light and dark. All data is made up.
import test from 'node:test';
import assert from 'node:assert';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, waitHttp, launchChrome, withDefaults, openApp } from './harness.mjs';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OPERATOR = 'op@example.com';
const SHARED = 'shared-e2e-token';
const REV = '50b7656d9999e475';
const sum = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const EVIL = '<img src=x onerror="window.pwned=1"><b>bold</b>';
const FILES = {
  'greet.py': 'import helper\n\n# ' + EVIL + '\nprint("hello\u202e", helper.NAME)\n',
  'helper.py': 'NAME = "world"\n',
};
const LINE = '/usr/bin/python3 -I /home/op/runs/greet.py --check';
const LIST = sum('run-bang-file/v2\ncopy locked\ninterpreter python3\narg --check\n' + Object.entries(FILES).map(([n, t]) => 'file ' + sum(t) + ' ' + Buffer.byteLength(t) + ' ' + n + '\n').join(''));

function verify() {
  return {
    ask: 'ask1', status: 'open', items: [{ index: 0, sha256: sum(LINE), class: 'prog', sig: 'ok', runnable: false, why: 'phone-runner-only', run: null }],
    seq: { title: 'Say hello', rev: REV, sig: 'ok', pointer: 0, state: 'ready', arm: { state: 'missing' }, steps: [{ index: 0, title: 'Say hello' }] },
    runner: {
      source: { kind: 'file', v: 2, copy: 'locked', host: 'testbox', path: '/home/op/runs/greet.py', sha256: LIST, interpreter: 'python3', args: ['--check'],
        files: Object.entries(FILES).map(([name, t]) => ({ name, sha256: sum(t), size: Buffer.byteLength(t) })), rerun: 'no',
        about: { goal: 'Print one greeting and stop.', eta: 'about 5 seconds', asks: 'nothing', reader: 'session b', report: { path: '/r/greet.md', sha256: 'd'.repeat(64) }, undo: 'Nothing to undo: it only prints.' } },
      kind: 'file', line: LINE, here: 'testbox', mode: 'faceid', policy: { ok: true }, file: 'ok', look_first: false, needs_arm: false, phone_steps: [0], laptop_steps: [], elevation: { state: 'none' },
    },
  };
}

test('runner file: sheet, exact text, HTML stays text, Face ID, look first', { timeout: 120e3 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-remote-e2e-'));
  const state = path.join(dir, 'home', '.agent-deck');
  const root = path.join(dir, 'tower');
  const disk = path.join(root, 'disk');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(disk);
  for (const [n, s] of Object.entries(FILES)) fs.writeFileSync(path.join(disk, n), s);
  const put = (name, v) => fs.writeFileSync(path.join(root, name), JSON.stringify(v));
  const setVerify = (patch) => { const v = verify(); if (patch) patch(v.runner, v); put('verify.json', v); };
  setVerify();
  put('gate.json', { pending: true, step: 0, attempt: 1, kind: 'run', nonce: '0'.repeat(32), title: 'Say hello', class: 'prog', body: LINE, decisions: ['run', 'skip', 'quit'] });
  fs.writeFileSync(path.join(root, 'scripts', 'run_bang.py'), `import base64, json, os, sys
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
a = sys.argv[1:]
with open(os.path.join(root, "calls.jsonl"), "a") as f:
    f.write(json.dumps(a) + "\\n")
arg = lambda k: a[a.index(k) + 1]
if a[0] == "verify":
    print(open(os.path.join(root, "verify.json")).read())
elif a[:2] == ["runner", "show"]:
    print(json.dumps({"b64": base64.b64encode(open(os.path.join(root, "disk", arg("--name")), "rb").read()).decode()}))
elif a[:2] == ["runner", "start"]:
    v = json.load(open(os.path.join(root, "verify.json")))
    v["runner"]["elevation"] = {"state": "elevated", "id": "ask1:elev:50b7656d:x.1", "device": arg("--device"), "exp": 4102444800, "mode": arg("--expect-mode")}
    json.dump(v, open(os.path.join(root, "verify.json"), "w"))
    print(json.dumps({"id": "ask1:elev:50b7656d:x.1", "tmux": "t", "exp": 4102444800, "idle_exp": 4102444800}))
elif a[0] == "log":
    print("hello world\\nsecond line")
elif a[:2] == ["runner", "gate"] and "--pending" in a:
    print(open(os.path.join(root, "gate.json")).read())
else:
    print(json.dumps({"ok": True}))
`);
  fs.writeFileSync(path.join(root, 'journal.jsonl'), '');
  const model = { generated_at: new Date().toISOString(), header: 'e2e fixture', legend: [], sections: [{ id: 'waiting', title: 'Waiting on you', count: 1, items: [
    { kind: 'ask', id: 'ask1', key: 'ask:ask1', glyph: '?', meta: 'e2e', seq: { rev: REV, source: { kind: 'file' } }, blocks: [{ k: 'p', t: 'Say hello once.' }] }] }] };
  fs.writeFileSync(path.join(dir, 'model.json'), JSON.stringify(model));
  fs.writeFileSync(path.join(dir, 'tower_model.py'), `print(open(${JSON.stringify(path.join(dir, 'model.json'))}).read())\n`);
  fs.writeFileSync(path.join(dir, 'overview.json'), JSON.stringify({ generated_at: new Date().toISOString(), counts: { waiting: 1 }, waiting: [{ id: 'ask1', text: 'e2e', items: [] }], requests: [], in_flight: [], finished: [], deadlines: [] }));

  const bin = path.join(dir, 'deck-remote');
  execFileSync('go', ['build', '-o', bin, '.'], { cwd: repo, stdio: 'inherit' });
  const port = await freePort();
  const origin = 'http://localhost:' + port;
  const base = 'http://127.0.0.1:' + port;
  const srv = spawn(bin, ['--listen', '127.0.0.1:' + port, '--agentdeck-url', 'http://127.0.0.1:1', '--bin', '/nonexistent/agent-deck',
    '--web', path.join(repo, 'web'), '--token', SHARED, '--tower-overview', path.join(dir, 'overview.json'), '--tower-root', root,
    '--tower-model-script', path.join(dir, 'tower_model.py'), '--tower-operator', OPERATOR, '--public-url', origin],
  { env: { PATH: process.env.PATH, HOME: path.join(dir, 'home'), DECK_REMOTE_STATE_DIR: state }, stdio: 'ignore' });
  t.after(() => { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitHttp(base + '/healthz');
  const admin = { Authorization: 'Bearer ' + SHARED, 'Content-Type': 'application/json' };
  const mint = await (await fetch(base + '/api/rc/devices/mint', { method: 'POST', headers: admin, body: JSON.stringify({ name: 'e2e-phone', caps: ['act', 'run:mut'] }) })).json();

  const browser = await launchChrome();
  t.after(() => browser.close());
  const ctx = withDefaults(await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, extraHTTPHeaders: { 'Tailscale-User-Login': OPERATOR }, serviceWorkers: 'block' }));
  await ctx.addInitScript((tok) => { localStorage.setItem('deck_remote_token', tok); }, mint.token);
  const page = await ctx.newPage();
  const problems = [];
  page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(e.message));
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await openApp(page, origin + '/', '#tabTower', 'visible');
  await page.click('.tab[data-tab="settings"]');
  await page.locator('#passkeySection').waitFor({ state: 'visible' });
  await fetch(base + '/api/rc/passkey/enrol-code', { method: 'POST', headers: admin });
  await page.fill('#passkeyCode', fs.readFileSync(path.join(state, 'deck-remote-enrol-code'), 'utf8').trim());
  await page.click('#passkeyEnrol');
  await page.locator('#passkeyMsg', { hasText: 'enrolled' }).waitFor({ timeout: 15e3 });

  const sheet = page.locator('.rbsheet');
  const start = sheet.locator('[data-rm="start"]');
  const note = sheet.locator('[data-rm="note"]');
  const open = async () => {
    await page.click('#tabTower');
    await page.getByRole('button', { name: 'Runner mode…' }).click();
    await sheet.locator('[data-rm="fact-machine"]').waitFor();
  };
  const cancel = () => sheet.getByRole('button', { name: 'Cancel' }).click();
  const shot = async (name) => {
    if (!process.env.SHOTS) return;
    for (const theme of ['dark', 'light']) {
      await page.evaluate((x) => { document.documentElement.dataset.theme = x; }, theme);
      await page.screenshot({ path: path.join(process.env.SHOTS, name + '-' + theme + '.png') });
    }
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  };
  const clean = async () => {
    assert.strictEqual(await sheet.locator('img, b, script').count(), 0, 'HTML was drawn as HTML');
    assert.strictEqual(await page.evaluate(() => window.pwned), undefined);
  };

  await t.test('everything before Face ID', async () => {
    await open();
    const fact = (k) => sheet.locator('[data-rm="fact-' + k + '"] .rbv').textContent();
    assert.strictEqual(await sheet.locator('[data-rm="command"]').textContent(), LINE);
    const want = { machine: 'testbox', goal: 'Print one greeting and stop.', takes: 'about 5 seconds', 'asks you': 'nothing', 'read by': 'session b', report: '/r/greet.md',
      'run again': 'not known to be safe: after a failure you look first', 'way back': 'Nothing to undo: it only prints.', approval: 'Face ID', path: '/home/op/runs/greet.py', 'list sha256': LIST };
    for (const [k, v] of Object.entries(want)) assert.strictEqual(await fact(k), v, k);
    for (const [i, [n, s]] of Object.entries(FILES).entries()) {
      const box = await sheet.locator('[data-rm="file-' + i + '"]').textContent();
      assert.ok(box.includes(n) && box.includes(sum(s)) && box.includes(Buffer.byteLength(s) + ' bytes'), box);
    }
    assert.strictEqual(await sheet.locator('[data-rm="reach"] + [data-rm="file-0"]').count(), 1, 'the reach of the script stands right above the list of files');
    assert.ok(await sheet.locator('[data-rm="reach"]').isVisible());
    await start.waitFor(); // it comes after the check that this phone can show every file
    await shot('1-sheet');
    await start.scrollIntoViewIfNeeded();
    await shot('2-sheet-end');
  });

  await t.test('the exact text, as text', async () => {
    await sheet.locator('[data-rm="text-0"]').click();
    const pre = sheet.locator('[data-rm="file-0"] pre');
    await pre.waitFor();
    assert.strictEqual(await pre.textContent(), FILES['greet.py'].replace('\u202e', '⟨U+202E⟩'));
    await clean();
    const box = await pre.evaluate((e) => ({ lines: e.querySelectorAll('.rmln').length, tall: [...e.querySelectorAll('.rmln')].map((x) => Math.round(x.getBoundingClientRect().height)), wide: e.scrollWidth > e.clientWidth }));
    assert.strictEqual(box.lines, FILES['greet.py'].trimEnd().split('\n').length, 'one numbered block per line of the file');
    assert.ok(box.tall[2] >= 2 * box.tall[0] && box.tall[1] === box.tall[0] && !box.wide, 'the long line wraps inside its own block: ' + JSON.stringify(box));
    const long = Array.from({ length: 1005 }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n';
    await page.route('**/runner/text?*', (r) => r.fulfill({ json: { name: 'helper.py', sha256: sum(FILES['helper.py']), size: 1, text: long } }));
    await sheet.locator('[data-rm="text-1"]').click();
    const rows = sheet.locator('[data-rm="file-1"] .rmln');
    await rows.nth(1004).waitFor();
    const high = await rows.evaluateAll((l) => [...new Set(l.map((x) => Math.round(x.getBoundingClientRect().height)))]);
    assert.ok(high.every((h) => h < 1.5 * Math.min(...high)), 'a number of four digits stays on one row: ' + high);
    await page.unroute('**/runner/text?*');
    await sheet.locator('[data-rm="text-1"]').click();
    await pre.scrollIntoViewIfNeeded();
    await shot('3-text');
    fs.writeFileSync(path.join(disk, 'helper.py'), 'NAME = "other"\n');
    await page.route('**/runner/text?*', (r) => r.fulfill({ json: { name: 'greet.py', sha256: sum(FILES['greet.py']), size: 1, text: 'other' } }));
    await sheet.locator('[data-rm="text-1"]').click();
    await sheet.locator('[data-rm="file-1"]', { hasText: 'the answer is about another file' }).waitFor();
    await page.unroute('**/runner/text?*');
    await sheet.locator('[data-rm="text-1"]').click();
    await sheet.locator('[data-rm="file-1"]', { hasText: 'changed after it was signed' }).waitFor();
    assert.ok(await sheet.locator('[data-rm="file-1"] pre').isHidden());
    fs.writeFileSync(path.join(disk, 'helper.py'), FILES['helper.py']);
    await cancel();
  });

  await t.test('HTML in every sentence stays text', async () => {
    setVerify((r) => { for (const k of Object.keys(r.source.about)) r.source.about[k] = EVIL; r.source.about.report = { path: EVIL, sha256: 'd'.repeat(64) }; r.line = EVIL; r.source.host = r.here = EVIL; });
    await open();
    assert.strictEqual(await sheet.locator('[data-rm="fact-goal"] .rbv').textContent(), EVIL);
    await clean();
    await cancel();
  });

  await t.test('refusals: words, and no way to run', async () => {
    const cases = [['4-missing', (r) => { delete r.source.about.undo; }, /Missing: the way back/], ['5-off', (r) => { r.policy = { ok: false, code: 'runner-files-off' }; r.mode = 'off'; }, /switched off/],
      ['', (r) => { r.policy = { ok: false, code: 'runner-files-host' }; }, /another machine/], ['', (r) => { r.file = 'runner-file-changed'; }, /changed after it was signed/], ['6-look-first', (r) => { r.look_first = true; }, /Look first/],
      ['', (r, v) => { delete v.runner; v.seq.sig = 'expired'; }, /signature is not valid/]];
    for (const [name, patch, want] of cases) {
      setVerify(patch);
      await page.click('#tabTower');
      await page.getByRole('button', { name: 'Runner mode…' }).click();
      await page.waitForFunction(() => document.querySelector('[data-rm="note"]').textContent);
      assert.match(await note.textContent(), want);
      assert.strictEqual(await start.count(), 0);
      if (name) { await note.scrollIntoViewIfNeeded(); await shot(name); }
      await cancel();
    }
  });

  await t.test('a refusal when Face ID is asked for takes the button away', async () => {
    setVerify();
    await open();
    setVerify((r) => { r.look_first = true; });
    await start.click();
    await sheet.locator('[data-rm="note"]', { hasText: 'Look first' }).waitFor();
    assert.strictEqual(await start.count(), 0);
    await cancel();
  });

  await t.test('the setting changes between Face ID and the start', async () => {
    setVerify();
    await open();
    await page.route('**/runner/start', async (r) => { setVerify((x) => { x.mode = 'vault'; x.needs_arm = true; }); await r.continue(); });
    await start.click();
    await sheet.locator('[data-rm="note"]', { hasText: 'The setting for runner files changed after you opened this' }).waitFor();
    assert.strictEqual(await start.count(), 0);
    await page.unroute('**/runner/start');
    await cancel();
  });

  await t.test('Face ID, Run, then look first without Retry', async () => {
    setVerify();
    await open();
    await start.click();
    await sheet.locator('[data-rm="decide-run"]').waitFor({ timeout: 15e3 });
    await shot('7-run');
    put('gate.json', { pending: true, step: 0, attempt: 2, kind: 'look-first', nonce: '1'.repeat(32), title: 'Say hello', class: 'prog', body: LINE, decisions: ['quit'] });
    await sheet.locator('[data-rm="gate"]', { hasText: 'Look first' }).waitFor({ timeout: 15e3 });
    assert.deepStrictEqual(await sheet.locator('[data-rm="gate"] button').allTextContents(), ['Quit']);
    await shot('8-gate-look-first');
    setVerify((r) => { r.elevation = { state: 'ended', reason: 'setting-changed' }; });
    await sheet.locator('[data-rm="gate"]', { hasText: 'setting for runner files changed' }).waitFor({ timeout: 15e3 });
    assert.strictEqual(await sheet.locator('[data-rm="banner"]').textContent(), 'Say hello · over');
    await sheet.getByRole('button', { name: 'Close' }).click();
  });

  const RUN = 'ask1:0:' + sum(LINE).slice(0, 8) + ':r50b7656d';
  let rev = REV; // a new revision per start: deck-remote refuses a second start of the same one as a double tap
  const finished = (run) => setVerify((r, v) => { v.seq.rev = rev; r.elevation = { state: 'ended', reason: 'complete' }; v.items[0].run = Object.assign({ id: RUN, attempt: 1 }, run); });
  const begin = async (n) => {
    rev = n.repeat(16);
    setVerify((r, v) => { v.seq.rev = rev; });
    put('gate.json', { pending: true, step: 0, attempt: 1, kind: 'run', nonce: '2'.repeat(32), title: 'Say hello', class: 'prog', body: LINE, decisions: ['run', 'skip', 'quit'] });
    await open();
    await start.click();
    await sheet.locator('[data-rm="decide-run"]').waitFor({ timeout: 15e3 });
  };

  await t.test('a good run stays on screen with its output, until it is closed', async () => {
    await begin('a');
    finished({ state: 'done', rc: 0 });
    await sheet.locator('[data-rm="gate"]', { hasText: 'Done: the script ran to its end' }).waitFor({ timeout: 15e3 });
    await sheet.locator('[data-rm="out"]', { hasText: 'hello world' }).waitFor({ timeout: 15e3 });
    assert.strictEqual(await sheet.locator('[data-rm="out"]').textContent(), 'hello world\nsecond line\n');
    assert.strictEqual(await sheet.locator('[data-rm="banner"]').textContent(), 'Say hello · done');
    await shot('9-done');
    await page.waitForTimeout(2500);
    assert.ok(await sheet.isVisible());
    await sheet.getByRole('button', { name: 'Close' }).click();
    assert.strictEqual(await page.locator('.rbsheet, .rmpill').count(), 0);
  });

  await t.test('a good run behind the hidden view: the pill opens its output', async () => {
    await begin('b');
    await sheet.getByRole('button', { name: 'Hide' }).click();
    finished({ state: 'done', rc: 0 });
    const pill = page.locator('.rmpill', { hasText: '✓ Say hello · done' });
    await pill.waitFor({ timeout: 15e3 });
    await pill.click();
    await sheet.locator('[data-rm="out"]', { hasText: 'second line' }).waitFor({ timeout: 15e3 });
    await sheet.getByRole('button', { name: 'Close' }).click();
    assert.strictEqual(await page.locator('.rbsheet, .rmpill').count(), 0);
  });

  await t.test('skipped reads skipped, never done', async () => {
    await begin('c');
    finished({ state: 'skipped', rc: null });
    await sheet.locator('[data-rm="gate"]', { hasText: 'Skipped: the script did not run.' }).waitFor({ timeout: 15e3 });
    assert.strictEqual(await sheet.locator('[data-rm="banner"]').textContent(), 'Say hello · skipped');
    assert.doesNotMatch(await sheet.innerText(), /done/i);
    await sheet.getByRole('button', { name: 'Close' }).click();
  });

  const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(calls.filter((a) => a[0] === 'runner' && a[1] === 'start').length, 4, 'one start per Face ID');
  assert.ok(calls.some((a) => a[1] === 'start' && a[a.indexOf('--expect-mode') + 1] === 'faceid'));
  assert.strictEqual(calls.filter((a) => a[0] === 'run').length, 0);
  assert.deepStrictEqual(problems, []);
});
