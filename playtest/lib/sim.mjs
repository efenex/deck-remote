// iOS Simulator + Appium (XCUITest) helpers for the playtest. Everything here is user-space:
// simctl ships with Xcode; Appium and its XCUITest driver live in playtest/node_modules and
// playtest/.appium (APPIUM_HOME), so nothing is installed globally and nothing needs sudo.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remote } from 'webdriverio';
import { PNG } from 'pngjs';

const here = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DEVICE_NAME = process.env.PLAYTEST_DEVICE_NAME || 'deck-playtest';
export const DEVICE_TYPE = process.env.PLAYTEST_DEVICE_TYPE || 'com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const simctl = (...a) => execFileSync('xcrun', ['simctl', ...a], { encoding: 'utf8' });

// ---- simulator -------------------------------------------------------------------------------

export function runtimeId() {
  const rts = JSON.parse(simctl('list', 'runtimes', '-j')).runtimes.filter(r => r.platform === 'iOS' && r.isAvailable);
  if (!rts.length) throw new Error('no iOS simulator runtime: run `xcodebuild -downloadPlatform iOS` (see docs/PLAYTEST.md)');
  return rts.sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true })).at(-1);
}

// ---- load discipline: the simulator shares the laptop with the LIVE deck-remote -------------
// A fresh device's first boot (data migration, Spotlight/photo/dyld indexing) ran the laptop to a
// load of 250 on 12-01. So: a "golden" device settles ONCE at background priority; every run
// boots a throwaway APFS clone of it (no first-boot work, no old PWA/SW state), reniced, and the
// run refuses to start, or pauses, while the 1-minute load is above PLAYTEST_MAX_LOAD.
export const MAX_LOAD = Number(process.env.PLAYTEST_MAX_LOAD) || 20;
export const load1 = () => os.loadavg()[0];

export async function waitForLoad(log, what, ms = 10 * 60000) {
  const end = Date.now() + ms;
  while (load1() > MAX_LOAD) {
    if (Date.now() > end) throw new Error(`load ${load1().toFixed(0)} > ${MAX_LOAD} for ${ms / 60000} min before ${what}; refusing to continue`);
    log(`load ${load1().toFixed(0)} > ${MAX_LOAD}: waiting before ${what}`);
    await sleep(15000);
  }
}

// Watchdog while a device is booted: trip when the 1-min load stays > TRIP_LOAD for 2 minutes, or
// when the live server's root (PLAYTEST_LIVE_URL, read-only GET) takes > 1 s twice in a row.
// onTrip(reason) must shut the device down. Returns stop().
export const TRIP_LOAD = Number(process.env.PLAYTEST_TRIP_LOAD) || 40;
const LIVE_URL = process.env.PLAYTEST_LIVE_URL ?? 'https://127.0.0.1:8443/';
export function startWatchdog(log, onTrip) {
  let highSince = 0, slow = 0, tripped = false, peak = 0;
  const probe = () => new Promise((res) => {
    if (!LIVE_URL) return res(0);
    const p = spawn('curl', ['-sk', '-o', '/dev/null', '-m', '5', '-w', '%{time_total}', LIVE_URL], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = ''; p.stdout.on('data', d => out += d); p.on('exit', () => res(Number(out) || 5));
  });
  const iv = setInterval(async () => {
    if (tripped) return;
    const l = load1(); peak = Math.max(peak, l);
    highSince = l > TRIP_LOAD ? (highSince || Date.now()) : 0;
    const t = await probe();
    slow = t > 1 ? slow + 1 : 0;
    let why = '';
    if (highSince && Date.now() - highSince >= 120000) why = `1-min load > ${TRIP_LOAD} for 2 min (now ${l.toFixed(0)})`;
    if (slow >= 2) why = `live server root took ${t.toFixed(2)} s (> 1 s twice in a row)`;
    if (why) { tripped = true; log('WATCHDOG TRIPPED: ' + why); await onTrip(why); }
  }, 15000);
  return { stop: () => clearInterval(iv), peak: () => peak, tripped: () => tripped };
}

// Every process of the device: launchd_sim for this UDID and all its descendants (most daemons run
// from the runtime volume, so their command lines do not mention the device directory).
function simPids(udid) {
  let ps;
  try { ps = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64 << 20 }); } catch { return []; }
  const rows = ps.split('\n').map(l => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean);
  const roots = rows.filter(r => r[3].includes('launchd_sim') && r[3].includes(udid)).map(r => r[1]);
  const kids = new Map();
  for (const [, pid, ppid] of rows) { if (!kids.has(ppid)) kids.set(ppid, []); kids.get(ppid).push(pid); }
  const out = new Set(); const stack = [...roots];
  while (stack.length) { const p = stack.pop(); if (out.has(p)) continue; out.add(p); stack.push(...(kids.get(p) || [])); }
  return [...out];
}

// Lower the device's processes (and, via launchd_sim, everything it spawns later).
function deprioritize(udid, background) {
  const pids = simPids(udid);
  if (!pids.length) return 0;
  try { execFileSync('renice', ['-n', '15', '-p', ...pids], { stdio: 'ignore' }); } catch {}
  if (background) for (const p of pids) { try { execFileSync('taskpolicy', ['-b', '-p', p], { stdio: 'ignore' }); } catch {} }
  return pids.length;
}
// Sum of %CPU of the device's processes.
function simCpu(udid) {
  const pids = new Set(simPids(udid));
  if (!pids.size) return 0;
  const ps = execFileSync('ps', ['-Ao', 'pid=,pcpu='], { encoding: 'utf8' });
  return ps.split('\n').map(l => l.trim().split(/\s+/)).filter(([p]) => pids.has(p)).reduce((s, [, c]) => s + Number(c), 0);
}

// ---- lean device: no crash-looping daemons ---------------------------------------------------
// On the iOS 27.2 simulator runtime, intelligencetasksd traps (EXC_BREAKPOINT) every 10-20 s and
// launchd respawns it; other Apple Intelligence / Siri / widget / analysis daemons crash or burn
// CPU too. Each crash writes ~/Library/Logs/DiagnosticReports/*.ips on the host and macOS shows the
// operator a crash notice. None of them matter to a web page, so the golden device disables them
// inside the simulator's own launchd. launchd_sim keeps `disable` in memory only, so this is
// applied on every boot, as early as the device's launchd answers (bootGently).
export const LEAN_DISABLE = [
  'com.apple.intelligencetasksd', 'com.apple.intelligenceplatformd', 'com.apple.intelligenceflowd',
  'com.apple.intelligencecontextd', 'com.apple.generativeexperiencesd', 'com.apple.callintelligenced',
  'com.apple.fitnessintelligenced', 'com.apple.siriactionsd', 'com.apple.siriknowledged', 'com.apple.siriinferenced',
  'com.apple.siri.context.service', 'com.apple.siri.acousticsignature', 'com.apple.sirittsd', 'com.apple.assistant_cdmd',
  'com.apple.remoteappintentsd', 'com.apple.UsageTrackingAgent', 'com.apple.chronod', 'com.apple.dmd',
  'com.apple.devicemanagementclient.mdmd', 'com.apple.calaccessd', 'com.apple.knowledgeconstructiond',
  'com.apple.spotlightknowledged', 'com.apple.photoanalysisd', 'com.apple.mediaanalysisd', 'com.apple.mediaanalysisd.service',
  'com.apple.Safari.SafeBrowsing.Service', 'com.apple.ScreenTimeAgent', 'com.apple.SettingsSearchReindexService',
];
export function leanDevice(udid, log) {
  let n = 0;
  try {
    const dis = execFileSync('xcrun', ['simctl', 'spawn', udid, 'launchctl', 'print-disabled', 'system'], { encoding: 'utf8' });
    const already = LEAN_DISABLE.filter(l => new RegExp(`"${l.replace(/\./g, '\\.')}" => (true|disabled)`).test(dis)).length;
    log(`lean device: ${already}/${LEAN_DISABLE.length} already disabled before (re)applying`);
  } catch {}
  for (const label of LEAN_DISABLE) {
    for (const domain of ['system', 'user/foreground']) {
      try { execFileSync('xcrun', ['simctl', 'spawn', udid, 'launchctl', 'disable', `${domain}/${label}`], { stdio: 'ignore' }); n++; } catch {}
    }
    try { execFileSync('xcrun', ['simctl', 'spawn', udid, 'launchctl', 'bootout', `system/${label}`], { stdio: 'ignore' }); } catch {}
  }
  log(`lean device: ${LEAN_DISABLE.length} daemons disabled (${n} launchctl disables)`);
}

// Host crash reports written by simulator processes since `sinceMs`.
export function simCrashReports(sinceMs) {
  const dir = path.join(os.homedir(), 'Library/Logs/DiagnosticReports');
  const out = [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.ips'))) {
    const p = path.join(dir, f);
    const st = fs.statSync(p);
    if (st.mtimeMs < sinceMs) continue;
    const head = fs.readFileSync(p, "utf8").split("\n", 1)[0]; // ips header line
    if (/"platform":7\b|"is_simulated":1/.test(head)) out.push(p);
  }
  return out;
}

// Boot without a load spike: renice (and for the golden, background-QoS) the device's process tree
// every second while it boots, so every daemon launchd_sim starts is already low priority.
export async function bootGently(udid, log = () => {}) {
  const p = spawn('xcrun', ['simctl', 'boot', udid], { stdio: 'ignore' });
  await new Promise(r => p.once('exit', r));
  const st = spawn('xcrun', ['simctl', 'bootstatus', udid, '-b'], { stdio: 'ignore' });
  let done = false; st.once('exit', () => { done = true; });
  let leaned = false;
  while (!done) {
    // renice only until the lean set is in, then background QoS: throttling from the first second
    // stretched boots to 11-12 min (session timeouts); renice-first peaked at load ~86 for ~2 min.
    deprioritize(udid, leaned);
    // launchd_sim keeps `disable` in memory only (nothing persists into a clone), so cut the
    // crash-looping daemons as soon as the device's launchd answers, not after the boot.
    if (!leaned) { try { execFileSync('xcrun', ['simctl', 'spawn', udid, 'launchctl', 'version'], { stdio: 'ignore', timeout: 3000 }); leanDevice(udid, log); leaned = true; } catch {} }
    await sleep(leaned ? 1000 : 250);
  }
  if (!leaned) leanDevice(udid, log);
  deprioritize(udid, true);
}

function devices(rt) { return JSON.parse(simctl('list', 'devices', '-j')).devices[rt.identifier] || []; }

// One-time: create the golden device, boot it at background priority, wait until its first-boot
// work is done (device CPU < 25% for a minute, or 20 min), shut it down. Never used directly.
export async function prepareGolden(log, rt = runtimeId()) {
  const name = DEVICE_NAME + '-golden';
  let dev = devices(rt).find(d => d.name === name && d.isAvailable);
  if (dev && fs.existsSync(path.join(os.homedir(), 'Library/Developer/CoreSimulator/Devices', dev.udid, '.playtest-settled'))) return dev.udid;
  await waitForLoad(log, 'the one-time golden boot');
  if (!dev) dev = { udid: simctl('create', name, DEVICE_TYPE, rt.identifier).trim() };
  log(`golden ${dev.udid}: first boot at background priority (one time; can take ~10-20 min)`);
  try { simctl('shutdown', 'all'); } catch {}
  const t0 = Date.now();
  let trip = '';
  const wd = startWatchdog(log, async (why) => { trip = why; try { simctl('shutdown', dev.udid); } catch {} });
  await bootGently(dev.udid, log);
  const end = Date.now() + 20 * 60000; let calm = 0;
  while (Date.now() < end && calm < 4 && !trip) {
    deprioritize(dev.udid, true);
    await sleep(15000);
    const c = simCpu(dev.udid);
    calm = c < 25 ? calm + 1 : 0;
    log(`golden settling: device CPU ${c.toFixed(0)}%, load ${load1().toFixed(0)}`);
  }
  wd.stop();
  if (trip) throw new Error(`golden settle aborted by watchdog after ${((Date.now() - t0) / 60000).toFixed(1)} min: ${trip}; peak load ${wd.peak().toFixed(0)}`);
  leanDevice(dev.udid, log); // before the snapshot every clone inherits
  simctl('shutdown', dev.udid);
  log(`golden settle took ${((Date.now() - t0) / 60000).toFixed(1)} min; peak 1-min load ${wd.peak().toFixed(0)}`);
  fs.writeFileSync(path.join(os.homedir(), 'Library/Developer/CoreSimulator/Devices', dev.udid, '.playtest-settled'), new Date().toISOString());
  log('golden settled and shut down');
  return dev.udid;
}

// Per run: delete the previous clone, clone the golden device, boot, deprioritize.
export async function freshDevice(log) {
  const rt = runtimeId();
  const golden = await prepareGolden(log, rt);
  try { simctl('shutdown', 'all'); } catch {} // ONE booted device at most
  for (const d of devices(rt).filter(d => d.name === DEVICE_NAME)) { try { simctl('delete', d.udid); } catch {} }
  await waitForLoad(log, 'booting the simulator');
  const udid = simctl('clone', golden, DEVICE_NAME).trim();
  await bootGently(udid, log); // background QoS while booting (no load spike)...
  // Processes started during boot keep background QoS; anything launched later (Safari, the web app,
  // WDA) is only reniced: iOS kills apps that launch too slowly under background QoS.
  const n = deprioritize(udid, false);
  log(`booted clone ${DEVICE_NAME} ${udid} on ${rt.name} (${rt.buildversion}); ${n} processes reniced (booted at background QoS)`);
  return { udid, runtime: `${rt.name} (${rt.buildversion})`, deprioritize: () => deprioritize(udid, false) };
}

export function shutdownAll() { try { simctl('shutdown', 'all'); } catch {} }

// simctl screenshots include the software keyboard and system menus (WDA's do not).
export function screenshot(udid, file) {
  execFileSync('xcrun', ['simctl', 'io', udid, 'screenshot', '--type=png', file], { stdio: 'ignore' });
  return file;
}

export function startVideo(udid, file) {
  const p = spawn('xcrun', ['simctl', 'io', udid, 'recordVideo', '--codec=h264', '--force', file], { stdio: 'ignore' });
  return async () => { p.kill('SIGINT'); await new Promise(r => p.once('exit', r)); return file; };
}

// ---- appium ----------------------------------------------------------------------------------

export async function startAppium(port, logFile) {
  const env = { ...process.env, APPIUM_HOME: path.join(here, '.appium') };
  const bin = path.join(here, 'node_modules', '.bin', 'appium');
  if (!fs.existsSync(path.join(here, '.appium', 'node_modules', 'appium-xcuitest-driver')))
    execFileSync(bin, ['driver', 'install', 'xcuitest'], { env, stdio: 'inherit' });
  const p = spawn('nice', ['-n', '10', bin, '--address', '127.0.0.1', '--port', String(port), '--log', logFile, '--log-level', 'info', '--log-no-colors'], { env, stdio: 'ignore' }); // WDA's xcodebuild inherits the nice
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/status`); if (r.ok) return () => p.kill(); } catch {}
    await sleep(500);
  }
  p.kill(); throw new Error('appium did not start; see ' + logFile);
}

const baseCaps = (udid) => ({
  platformName: 'iOS', 'appium:automationName': 'XCUITest', 'appium:udid': udid,
  'appium:connectHardwareKeyboard': false, // the software keyboard is the thing under test
  'appium:newCommandTimeout': 1800, 'appium:wdaLaunchTimeout': 900000, 'appium:wdaConnectionTimeout': 900000,
  'appium:webviewConnectTimeout': 30000, 'appium:maxTypingFrequency': 12, // default 60 drops repeated chars
});

export async function session(port, udid, lane) {
  const caps = lane === 'safari'
    ? { ...baseCaps(udid), browserName: 'Safari', 'appium:safariInitialUrl': 'about:blank' }
    : { ...baseCaps(udid), 'appium:bundleId': 'com.apple.webapp', 'appium:noReset': true, 'appium:includeSafariInWebviews': true,
      'appium:additionalWebviewBundleIds': ['com.apple.webapp', '*'] };
  // On a throttled device the first session (WDA install + launch) can outlast Node's 5-min header
  // timeout; Appium keeps working on it, so a retry attaches to the WDA it finished.
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const b = await remote({ hostname: '127.0.0.1', port, logLevel: 'error', connectionRetryTimeout: 900000, connectionRetryCount: 1, capabilities: caps });
      return new Driver(b, udid, lane);
    } catch (e) { last = e; await sleep(5000); }
  }
  throw last;
}

// ---- driver ----------------------------------------------------------------------------------

export class Driver {
  constructor(b, udid, lane) { this.b = b; this.udid = udid; this.lane = lane; this.webCtx = null; }

  async native() { await this.b.switchContext('NATIVE_APP'); }

  // Run fn in the page (Safari Web Inspector protocol). Returns its JSON result.
  async web(fn, ...args) {
    for (let i = 0; i < 20; i++) {
      try {
        if (!this.webCtx) {
          const ctxs = await this.b.execute('mobile: getContexts', { waitForWebviewMs: 5000 });
          const w = ctxs.filter(c => c.id !== 'NATIVE_APP' && /^https?:\/\/localhost/.test(c.url || ''));
          if (!w.length) throw new Error('no page context yet: ' + JSON.stringify(ctxs.map(c => c.url)));
          this.webCtx = w.at(-1).id;
        }
        await this.b.switchContext(this.webCtx);
        const r = await this.b.execute(fn, ...args);
        await this.native();
        return r;
      } catch (e) {
        this.webCtx = null;
        await this.native().catch(() => {});
        if (i === 19) throw e;
        await sleep(500);
      }
    }
  }

  // Like web() for a function that reports through its last argument (a callback).
  async webAsync(fn, ...args) {
    if (!this.webCtx) await this.web(() => 1);
    await this.b.switchContext(this.webCtx);
    await this.b.setTimeout({ script: 15000 }).catch(() => {});
    try { return await this.b.executeAsync(fn, ...args); } finally { await this.native(); }
  }

  async waitWeb(fn, what, ms = 15000, ...args) {
    const end = Date.now() + ms; let last;
    while (Date.now() < end) { last = await this.web(fn, ...args).catch(e => ({ err: e.message })); if (last && !last.err) return last; await sleep(300); }
    throw new Error(`timed out waiting for ${what}: ${JSON.stringify(last)}`);
  }

  // Native element by accessibility label (exact, or prefix with {prefix:true}).
  async el(label, { type, prefix, ms = 10000 } = {}) {
    await this.native();
    const esc = label.replace(/"/g, '\\"');
    const cond = prefix ? `label BEGINSWITH "${esc}"` : `label == "${esc}"`;
    const sel = `-ios predicate string:${type ? `type == "XCUIElementType${type}" AND ` : ''}${cond}`;
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const els = await this.b.$$(sel);
      for (const e of els) if (await e.isDisplayed().catch(() => false)) return e;
      await sleep(300);
    }
    throw new Error('no visible native element ' + sel);
  }

  async rect(e) { return this.b.getElementRect(e.elementId); }

  // Native element by raw predicate (e.g. a text field's placeholderValue).
  async elQ(pred, ms = 10000) {
    await this.native();
    const end = Date.now() + ms;
    while (Date.now() < end) {
      for (const e of await this.b.$$('-ios predicate string:' + pred)) if (await e.isDisplayed().catch(() => false)) return e;
      await sleep(300);
    }
    throw new Error('no visible native element ' + pred);
  }

  // A real touch at the centre of an element (or at an offset inside it).
  async tapEl(e, fx = 0.5, fy = 0.5) {
    const r = await this.b.getElementRect(e.elementId);
    await this.tapAt(r.x + r.width * fx, r.y + r.height * fy);
    return r;
  }
  async tapAt(x, y) { await this.native(); await this.b.execute('mobile: tap', { x: Math.round(x), y: Math.round(y) }); }
  async tap(label, opts) { return this.tapEl(await this.el(label, opts)); }

  // Type through the software keyboard into whatever has focus. One key per call: batched keys
  // drop repeated characters ("ee" -> "e") on the simulator keyboard.
  async type(text) {
    // Do not gate on keyboard detection (it has missed a visible keyboard); callers assert on the
    // field's value instead.
    await this.native();
    for (const ch of text) { await this.b.execute('mobile: keys', { keys: [ch] }); }
    await sleep(300);
  }

  // The keyboard lives in another process; in the installed web app WDA cannot see it. The page can:
  // the visual viewport shrinks by the keyboard height.
  async keyboardShown() {
    // deck-remote marks <html class="kb"> while the keyboard is open; visualViewport alone is not
    // enough in standalone mode, where the layout viewport shrinks with the keyboard too.
    const vv = await this.web(() => ({ kb: document.documentElement.classList.contains('kb'), vv: visualViewport.height, sh: screen.height,
      editing: /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '') })).catch(() => null);
    if (vv && (vv.kb || (vv.editing && vv.sh - vv.vv > 250))) return true;
    await this.native(); return this.b.isKeyboardShown().catch(() => false);
  }
  async hideKeyboard() {
    await this.native();
    // the input accessory bar's ✓ (Done) is what a user taps in a PWA
    const done = await this.b.$('-ios predicate string:type == "XCUIElementTypeButton" AND (label == "Done" OR name == "Done")');
    if (await done.isExisting().catch(() => false)) await done.click();
    else await this.b.execute('mobile: hideKeyboard', {}).catch(() => {});
    await sleep(800);
  }

  // Native text-interaction UI visible now (callout bar items: Copy, Look Up, Translate, ...).
  async callout() {
    await this.native();
    const src = await this.b.getPageSource();
    const hits = [...src.matchAll(/<XCUIElementType(MenuItem|Button)[^>]*\slabel="(Copy|Look Up|Translate|Select All|Share…|Search Web|Speak)"[^>]*visible="true"/g)].map(m => m[2]);
    return [...new Set(hits)];
  }

  async shot(file) { return screenshot(this.udid, file); }
  async close() { try { await this.b.deleteSession(); } catch {} }
}

// ---- pixels ----------------------------------------------------------------------------------

export function readPng(file) { return PNG.sync.read(fs.readFileSync(file)); }

// The insertion caret blinks; nothing else on a still screen does. Take frames over ~1.6 s and
// return the bounding box (in points) of pixels that changed, restricted to `within` (points) if
// given. scale = screenshot px per point. Returns null when nothing blinked.
export async function blinkBox(udid, dir, tag, { scale = 3, within = null, frames = 6, gap = 260 } = {}) {
  const files = [];
  for (let i = 0; i < frames; i++) { files.push(screenshot(udid, path.join(dir, `${tag}-blink${i}.png`))); await sleep(gap); }
  const imgs = files.map(readPng);
  const { width: W, height: H } = imgs[0];
  let x0 = W, y0 = H, x1 = -1, y1 = -1, n = 0;
  const box = within ? { x0: Math.max(0, within.x * scale), y0: Math.max(0, within.y * scale), x1: Math.min(W, (within.x + within.width) * scale), y1: Math.min(H, (within.y + within.height) * scale) } : { x0: 0, y0: 0, x1: W, y1: H };
  const statusBar = 60 * scale; // the clock can tick
  for (let y = Math.max(box.y0, statusBar); y < box.y1; y++) for (let x = box.x0; x < box.x1; x++) {
    const i = (y * W + x) * 4;
    let changed = false;
    for (let k = 1; k < imgs.length && !changed; k++) {
      const a = imgs[0].data, b = imgs[k].data;
      if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 90) changed = true;
    }
    if (changed) { n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return { none: true, frames: files };
  for (const f of files.slice(1)) fs.rmSync(f, { force: true });
  return { x: x0 / scale, y: y0 / scale, width: (x1 - x0 + 1) / scale, height: (y1 - y0 + 1) / scale, pixels: n, frame: files[0] };
}

export const inside = (a, b, slack = 2) => a && b && a.x >= b.x - slack && a.y >= b.y - slack &&
  a.x + a.width <= b.x + b.width + slack && a.y + a.height <= b.y + b.height + slack;
export const overlaps = (a, b) => a && b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
