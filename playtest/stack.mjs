// Isolated deck-remote + fake agent-deck for the playtest. Never touches the live instance:
// temp HOME / state dir / CLAUDE_CONFIG_DIR, free loopback ports, fake CLI and tmux shims, no
// --tower-overview (so nothing can reach tower's journal), agent-deck web pointed at a dead port.
//
// A loopback proxy in front stamps Tailscale-User-Login, standing in for `tailscale serve`, so
// the typed-input gate (typed.go) sees the operator exactly as in production.
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repo = path.dirname(here);
export const OPERATOR = 'operator@playtest.invalid';

export async function freePort() {
  const s = net.createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening');
  const p = s.address().port; await new Promise(r => s.close(r)); return p;
}

async function waitHttp(url, ms = 120000) {
  const end = Date.now() + ms; let last = '';
  while (Date.now() < end) {
    try { const r = await fetch(url); await r.text(); if (r.ok) return; last = 'HTTP ' + r.status; } catch (e) { last = e.message; }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`${url} not up: ${last}`);
}

// Build deck-remote from `ref` (a git ref, or 'WORKTREE' for the checkout as is) into dir.
// Returns { bin, web }. A ref is exported with git archive so the old shell is byte-exact.
export function buildAt(ref, dir) {
  // outside the repo: a web dir inside the worktree would report the worktree's git SHA
  const src = ref === 'WORKTREE' ? repo : fs.mkdtempSync(path.join(os.tmpdir(), 'dr-playtest-src-' + ref.replace(/\W/g, '_') + '-'));
  if (ref !== 'WORKTREE') {
    execFileSync('sh', ['-c', `git -C "${repo}" archive "${ref}" | tar -x -C "${src}"`]);
  }
  const bin = path.join(dir, 'deck-remote-' + ref.replace(/\W/g, '_'));
  const sha = ref === 'WORKTREE' ? execFileSync('git', ['-C', repo, 'rev-parse', '--short=7', 'HEAD']).toString().trim()
    : execFileSync('git', ['-C', repo, 'rev-parse', '--short=7', ref]).toString().trim();
  execFileSync('go', ['build', '-ldflags', `-X main.buildSHA=${sha} -X main.buildAt=${new Date().toISOString()}`, '-o', bin, '.'], { cwd: src, stdio: 'inherit' });
  return { bin, web: path.join(src, 'web'), sha };
}

export async function startStack({ dir, ref = 'WORKTREE', log = () => {} }) {
  fs.mkdirSync(dir, { recursive: true });
  const procs = [];
  const home = path.join(dir, 'home'); const state = path.join(home, '.agent-deck');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });

  // fake agent-deck/tmux backend
  const fport = await freePort();
  const fake = `http://127.0.0.1:${fport}`;
  // Compile the test binary and exec it directly: killing `go test` would orphan its child.
  const fdBin = path.join(dir, 'fakedeck.test');
  execFileSync('go', ['test', '-c', '-tags', 'playtest', '-o', fdBin, '.'], { cwd: repo, stdio: 'inherit' });
  const fd = spawn(fdBin, ['-test.run', '^TestPlaytestFakeDeck$', '-test.timeout', '0', '-test.v'], {
    cwd: repo, env: { ...process.env, FAKEDECK_ADDR: `127.0.0.1:${fport}`, FAKEDECK_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
  const fdLog = fs.createWriteStream(path.join(dir, 'fakedeck.log')); fd.stdout.pipe(fdLog); fd.stderr.pipe(fdLog);
  procs.push(fd);
  const shim = path.join(here, 'fake', 'shim.py');
  const wrap = (name, mode) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, `#!/bin/sh\nexec python3 -I "${shim}" ${mode} "${fake}" "$@"\n`, { mode: 0o755 });
    return p;
  };
  const adeck = wrap('agent-deck', 'cli'); const tmux = wrap('tmux', 'tmux');

  // act-capable device token, minted straight into the scratch store
  const raw = 'pt-' + crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(state, 'deck-remote-tokens.json'), JSON.stringify([{
    id: 'playtest', name: 'playtest-sim', hash: crypto.createHash('sha256').update(raw).digest('hex'),
    created: Math.floor(Date.now() / 1000), caps: ['act'] }]), { mode: 0o600 });
  const shared = 'pt-shared-' + crypto.randomBytes(8).toString('hex');

  const sport = await freePort(); const pport = await freePort();
  const origin = `http://localhost:${pport}`;
  const built = buildAt(ref, dir);
  const startServer = (b) => {
    const srv = spawn(b.bin, ['--listen', `127.0.0.1:${sport}`, '--agentdeck-url', 'http://127.0.0.1:1', '--bin', adeck,
      '--tmux-bin', tmux, '--web', b.web, '--token', shared, '--profile', 'default', '--tower-operator', OPERATOR,
      '--public-url', origin], {
      env: { PATH: process.env.PATH, HOME: home, DECK_REMOTE_STATE_DIR: state, CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), TMPDIR: os.tmpdir() },
      stdio: ['ignore', 'pipe', 'pipe'] });
    const l = fs.createWriteStream(path.join(dir, `server-${b.sha}.log`), { flags: 'a' }); srv.stdout.pipe(l); srv.stderr.pipe(l);
    return srv;
  };
  let srv = startServer(built); procs.push(srv);

  // tailscale-serve stand-in
  const upstream = `127.0.0.1:${sport}`;
  const proxy = http.createServer((req, res) => {
    const headers = { ...req.headers, 'tailscale-user-login': OPERATOR, 'x-forwarded-proto': 'http' };
    const up = http.request({ host: '127.0.0.1', port: sport, path: req.url, method: req.method, headers }, r => {
      res.writeHead(r.statusCode, r.headers); r.pipe(res);
    });
    up.on('error', e => { if (!res.headersSent) res.writeHead(502); res.end(String(e)); });
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  proxy.on('upgrade', (req, sock, head) => {
    const up = net.connect(sport, '127.0.0.1', () => {
      const hdrs = Object.entries({ ...req.headers, 'tailscale-user-login': OPERATOR }).map(([k, v]) => `${k}: ${v}`).join('\r\n');
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${hdrs}\r\n\r\n`); up.write(head); up.pipe(sock); sock.pipe(up);
    });
    up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy());
  });
  proxy.listen(pport, '127.0.0.1'); await once(proxy, 'listening');

  await waitHttp(fake + '/state');
  await waitHttp(`http://${upstream}/healthz`);
  log(`stack up: ${origin} (server ${upstream}, fakedeck ${fake}, build ${built.sha})`);
  const api = async (p) => (await fetch(fake + p)).json();
  return {
    origin, token: raw, shared, fake, dir, sha: built.sha,
    phoneURL: `${origin}/?token=${raw}`,
    state: () => api('/state'),
    reset: async () => { await fetch(fake + '/reset', { method: 'POST' }); },
    // swap the server binary + web dir in place (same port, same state): the "new build" for SW tests
    swap: async (b) => {
      srv.kill(); await once(srv, 'exit').catch(() => {});
      srv = startServer(b); procs.push(srv);
      await waitHttp(`http://${upstream}/healthz`);
      log(`swapped server to ${b.sha}`);
    },
    buildAt: (ref) => buildAt(ref, dir),
    stop: async () => { proxy.closeAllConnections?.(); proxy.close(); for (const p of procs) { try { p.kill(); } catch {} } },
  };
}

// CLI: node stack.mjs [dir] — start and keep serving (manual poking).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'dr-playtest-'));
  const st = await startStack({ dir, log: console.log });
  console.log(JSON.stringify({ phoneURL: st.phoneURL, fake: st.fake, dir }));
  process.on('SIGINT', async () => { await st.stop(); process.exit(0); });
  process.on('SIGTERM', async () => { await st.stop(); process.exit(0); });
}
