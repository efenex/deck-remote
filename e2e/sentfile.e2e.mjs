// End-to-end: a file a Claude session sent with SendUserFile (sentfile.go) in a real browser.
// Run: make e2e   (needs Google Chrome; downloads no browser)
//
// Boots a freshly built deck-remote on a free loopback port with a temp HOME, CLAUDE_CONFIG_DIR
// and doc root, and a fake agent-deck CLI that lists one Claude session. Its transcript sent two
// files: an HTML sheet inside the doc root (delivered) and one in /tmp (not delivered, outside
// the roots). The sheet mimics the DrawPal blind sheet: its first script line reads
// localStorage, and Export JSON downloads a blob. The page is reached as `tailscale serve`
// relays it (loopback peer plus the operator's Tailscale-User-Login).
import test from 'node:test';
import assert from 'node:assert';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, waitHttp, launchBrowser, withDefaults, openApp } from './harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const OPERATOR = 'op@example.com';
const SHARED = 'shared-e2e-token';

// A minimal one-page PDF.
const PDF = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj ' +
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n';

const SHEET = `<!doctype html><html><head><title>sheet</title></head><body>
<input id="score" data-f="score"><button id="export">Export JSON</button><pre id="probe"></pre>
<script>
const K = "dp-e2e", S = JSON.parse(localStorage.getItem(K) || "{}");
const inp = document.getElementById("score");
inp.value = S.score || "";
inp.onchange = () => { S.score = inp.value; localStorage.setItem(K, JSON.stringify(S)); };
document.getElementById("export").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(S)], { type: "application/json" }));
  a.download = "scores-e2e.json"; a.click();
};
const probe = {};
try { probe.parentDoc = !!window.parent.document.body; } catch (e) { probe.parentDoc = "blocked"; }
try { probe.cookie = document.cookie; } catch (e) { probe.cookie = "blocked"; }
fetch("/api/rc/sessions").then(() => { probe.fetch = "reached"; done(); }, () => { probe.fetch = "blocked"; done(); });
function done() { document.getElementById("probe").textContent = JSON.stringify(probe); }
</script></body></html>`;

function writeFixture(dir) {
  const root = path.join(dir, 'root');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const sheet = path.join(proj, 'sheet.html');
  fs.writeFileSync(sheet, SHEET);
  const pdf = path.join(proj, 'report.pdf');
  fs.writeFileSync(pdf, PDF);
  const cfg = path.join(dir, 'claude');
  const tdir = path.join(cfg, 'projects', proj.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(tdir, { recursive: true });
  const ts = (s) => new Date(Date.now() - s * 1000).toISOString();
  const use = (id, file, caption) => ({ type: 'assistant', timestamp: ts(60), message: { role: 'assistant', content: [
    { type: 'tool_use', id, name: 'SendUserFile', input: { files: [file], caption, status: 'normal', display: 'attach' } }] } });
  const res = (id, a, text) => ({ type: 'user', timestamp: ts(59), message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: text }] },
    toolUseResult: { display: 'attach', attachments: [a] } });
  const big = '/tmp/dr-e2e-not-there/big-sheet.html';
  const lines = [
    { type: 'assistant', timestamp: ts(120), message: { role: 'assistant', content: [{ type: 'text', text: 'Here is the sheet.' }] } },
    use('toolu_big', big, 'too big for upload'),
    res('toolu_big', { path: big, size: 32467575, pathValidated: true, upload_error: '31.0 MiB exceeds the 30 MiB upload limit', upload_error_code: 'file_too_large' }, '1 file could NOT be delivered'),
    use('toolu_sheet', sheet, 'Score the columns, then Export JSON'),
    res('toolu_sheet', { path: sheet, size: Buffer.byteLength(SHEET), pathValidated: true,
      content_sha256: createHash('sha256').update(SHEET).digest('hex') }, '1 file delivered to user.'),
    use('toolu_pdf', pdf, ''),
    res('toolu_pdf', { path: pdf, size: Buffer.byteLength(PDF), pathValidated: true, file_uuid: 'u2' }, '1 file delivered to user.'),
  ];
  fs.writeFileSync(path.join(tdir, 'cid-1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const session = { id: 's1', title: 'worker', path: proj, group: 'g', tool: 'claude', status: 'idle', claude_session_id: 'cid-1' };
  const adeck = path.join(dir, 'agent-deck');
  fs.writeFileSync(adeck, `#!/bin/sh
case " $* " in
  *" profile list "*) echo '[]' ;;
  *" list "*) echo '${JSON.stringify([session])}' ;;
  *" session output "*) echo '{"claude_session_id":"cid-1","content":"Here is the sheet.","role":"assistant"}' ;;
  *) echo 'unsupported' >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  // An inbox entry as the watcher records it (kind "file", the card attached).
  const host = os.hostname().split('.')[0];
  const notif = [{ id: 'n1', at: Date.now() - 30e3, kind: 'file', sessionId: 's1', title: 'worker', body: '📎 sheet.html',
    file: { id: 'toolu_sheet', caption: 'Score the columns, then Export JSON', host, ts: Math.floor(Date.now() / 1000) - 59,
      files: [{ name: 'sheet.html', path: sheet, size: Buffer.byteLength(SHEET), delivered: true, kind: 'html', openable: true }] } }];
  return { root, cfg, adeck, sheet, notif };
}

test('SendUserFile card, sandboxed HTML viewer, storage + export bridge', { timeout: 180e3 }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-remote-e2e-')));
  const home = path.join(dir, 'home');
  const state = path.join(home, '.agent-deck');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const { root, cfg, adeck, sheet, notif } = writeFixture(dir);
  fs.writeFileSync(path.join(state, 'deck-remote-notifications.json'), JSON.stringify(notif));
  const bin = path.join(dir, 'deck-remote');
  execFileSync('go', ['build', '-o', bin, '.'], { cwd: repo, stdio: 'inherit' });
  const port = await freePort();
  const origin = 'http://localhost:' + port;
  const base = 'http://127.0.0.1:' + port;
  const srv = spawn(bin, ['--listen', '127.0.0.1:' + port, '--agentdeck-url', 'http://127.0.0.1:1', '--bin', adeck,
    '--web', path.join(repo, 'web'), '--token', SHARED, '--tower-operator', OPERATOR, '--doc-roots', root, '--public-url', origin],
  { env: { PATH: process.env.PATH, HOME: home, DECK_REMOTE_STATE_DIR: state, CLAUDE_CONFIG_DIR: cfg }, stdio: ['ignore', 'ignore', 'pipe'] });
  let srvErr = '';
  srv.stderr.on('data', (d) => { srvErr += d; });
  t.after(() => { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitHttp(base + '/healthz');
  assert.doesNotMatch(srvErr, /sentfile\/raw\/[A-Za-z0-9_-]{20,}/, 'no ticket in the request log');

  const mint = await (await fetch(base + '/api/rc/devices/mint', { method: 'POST', headers: { Authorization: 'Bearer ' + SHARED, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'e2e-phone', caps: ['doc'] }) })).json();
  assert.ok(mint.token, 'mint: ' + JSON.stringify(mint));

  const browser = await launchBrowser();
  t.after(() => browser.close());
  const ctx = withDefaults(await browser.newContext({ extraHTTPHeaders: { 'Tailscale-User-Login': OPERATOR }, serviceWorkers: 'block', acceptDownloads: true }));
  // Init scripts run in every frame; the sandboxed file has no storage to seed (reading it throws).
  await ctx.addInitScript((tok) => { if (window.top === window) localStorage.setItem('deck_remote_token', tok); }, mint.token);
  const page = await ctx.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));

  await openApp(page, origin + '/', '.card[data-id="s1"]');
  await page.click('.card[data-id="s1"]');

  // Two cards in the thread: the not-delivered one says why and where; the sheet opens.
  const cards = page.locator('#convo .sentfile');
  await cards.nth(2).waitFor();
  // Interleaved by time after the text reply, each once, none rendered as a reply bubble; a few
  // reconcile polls later there are still exactly three (file rows carry content for newTailTurns).
  await page.waitForTimeout(1500);
  const rows = await page.evaluate(() => [...document.querySelectorAll('#convo > .msg, #convo > .sentfile')].map((n) => n.className + ':' + (n.dataset.card || '')));
  assert.deepStrictEqual(rows, ['msg reply:', 'sentfile:toolu_big', 'sentfile:toolu_sheet', 'sentfile:toolu_pdf']);
  const big = await cards.nth(0).innerText();
  assert.match(big, /big-sheet\.html/);
  assert.match(big, /31 MiB/);
  assert.match(big, /not delivered: 31\.0 MiB exceeds the 30 MiB upload limit/);
  assert.match(big, /on [^:]+: \/tmp\/dr-e2e-not-there\/big-sheet\.html — larger than the 30 MiB serve cap/);
  assert.match(big, /too big for upload/);
  assert.strictEqual(await cards.nth(0).locator('.sf-open').count(), 0);
  const good = await cards.nth(1).innerText();
  assert.match(good, /sheet\.html/);
  assert.equal(await cards.nth(1).locator('.sf-status').innerText(), 'delivered');
  assert.match(good, /Score the columns/);

  // Open: the HTML renders in a sandboxed frame; its storage works and is isolated.
  await cards.nth(1).locator('.sf-open').click();
  await page.locator('#sfView').waitFor({ state: 'visible' });
  const frameEl = page.locator('#sfBody iframe.sf-frame');
  assert.strictEqual(await frameEl.getAttribute('sandbox'), 'allow-scripts allow-downloads');
  // No "Open in tab" for HTML: top-level, the page could navigate anywhere with its own content.
  assert.ok(await page.locator('#sfTab').isHidden(), 'no Open in tab for HTML');
  const frame = page.frameLocator('#sfBody iframe.sf-frame');
  await frame.locator('#probe').filter({ hasText: 'fetch' }).waitFor();
  const probe = JSON.parse(await frame.locator('#probe').innerText());
  assert.deepStrictEqual(probe, { parentDoc: 'blocked', cookie: 'blocked', fetch: 'blocked' });
  await frame.locator('#score').fill('7');
  await frame.locator('#score').dispatchEvent('change');
  await page.waitForFunction((k) => (localStorage.getItem(k) || '').includes('7'), 'dr.sentfile.store:' + sheet);
  const kept = await page.evaluate((k) => JSON.parse(localStorage.getItem(k)), 'dr.sentfile.store:' + sheet);
  assert.deepStrictEqual(kept, { 'dp-e2e': '{"score":"7"}' });
  assert.ok(await page.evaluate(() => !!localStorage.getItem('deck_remote_token')), 'the app token is untouched');

  // Export JSON: the blob comes to the viewer, which offers Save on a tap of its own.
  await frame.locator('#export').click();
  await page.locator('#sfBar').waitFor({ state: 'visible' });
  assert.match(await page.locator('#sfDlName').innerText(), /scores-e2e\.json/);
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#sfSave')]);
  assert.strictEqual(dl.suggestedFilename(), 'scores-e2e.json');
  assert.strictEqual(fs.readFileSync(await dl.path(), 'utf8'), '{"score":"7"}');

  // Close and reopen: the stored score is handed back to the file.
  await page.click('#sfBack');
  await cards.nth(1).locator('.sf-open').click();
  await frame.locator('#score').waitFor();
  assert.strictEqual(await frame.locator('#score').inputValue(), '7');

  // PDF: an unsandboxed frame with its own strict CSP, served as application/pdf.
  await page.click('#sfBack');
  const [pdfResp] = await Promise.all([
    page.waitForResponse((r) => /\/api\/rc\/sentfile\/raw\/[^/]+\/report\.pdf$/.test(r.url())),
    cards.nth(2).locator('.sf-open').click(),
  ]);
  assert.strictEqual(pdfResp.status(), 200);
  assert.strictEqual(pdfResp.headers()['content-type'], 'application/pdf');
  // Chrome's PDF viewer reports a rewritten policy on the frame response; check what the server sends.
  const direct = await page.request.get(pdfResp.url());
  assert.strictEqual(direct.headers()['content-security-policy'], "default-src 'none'; frame-ancestors 'self'");
  assert.strictEqual(direct.headers()['x-content-type-options'], 'nosniff');
  assert.strictEqual(await page.locator('#sfBody iframe.sf-frame').getAttribute('sandbox'), null);
  assert.ok(await page.locator('#sfTab').isVisible(), 'Open in tab stays for PDF');
  await page.click('#sfBack');

  // History reload (close and reopen the session): the three cards stay distinct, not merged.
  await page.click('#sheetBack');
  await page.locator('.card[data-id="s1"]').click();
  await cards.nth(2).waitFor();
  assert.strictEqual(await cards.count(), 3);

  // The inbox shows the same card, and its Open works there too.
  await page.click('#sheetBack');
  await page.click('.tab[data-tab="inbox"]');
  const inboxCard = page.locator('.card.notif .sentfile');
  await inboxCard.waitFor();
  assert.match(await inboxCard.innerText(), /Score the columns[\s\S]*sheet\.html[\s\S]*delivered/);
  await inboxCard.locator('.sf-open').click();
  await page.locator('#sfView').waitFor({ state: 'visible' });
  await frame.locator('#score').waitFor();
  assert.strictEqual(await frame.locator('#score').inputValue(), '7');

  // The raw URL itself: sandbox CSP even when loaded top-level.
  const src = await frameEl.getAttribute('src');
  const top = await page.request.get(origin + src);
  assert.strictEqual(top.status(), 200);
  assert.match(top.headers()['content-security-policy'], /^sandbox allow-scripts allow-downloads; default-src 'none';/);
  assert.match(top.headers()['content-security-policy'], /connect-src 'none'/);
  // Without serve's operator login it is refused.
  const bare = await fetch(base + src, { headers: { 'Tailscale-User-Login': 'someone@else' } });
  assert.strictEqual(bare.status, 403);

  assert.deepStrictEqual(problems, []);
  assert.doesNotMatch(srvErr, /sentfile\/raw\/[A-Za-z0-9_-]{20,}/, 'no ticket in the request log');
});
