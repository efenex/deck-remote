// make playtest / scripts/playtest.sh: boot a fresh simulator, start an isolated deck-remote
// against the fake agent-deck, drive Mobile Safari and the installed PWA through the scenarios,
// and write artifacts/playtest/<ts>/ (screenshots, videos, logs, summary.md).
//
//   node playtest/run.mjs [scenario ...] [--lane both|safari|pwa] [--old-ref 5d480ba] [--no-sw]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startStack, freePort, repo } from './stack.mjs';
import { freshDevice, shutdownAll, startAppium, session, startVideo, load1, MAX_LOAD, waitForLoad, startWatchdog, prepareGolden, simCrashReports } from './lib/sim.mjs';
import { installPWA } from './lib/pwa.mjs';
import { scenarios, swCheck } from './scenarios.mjs';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); if (i < 0) return d; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const flag = (k) => { const i = argv.indexOf(k); if (i < 0) return false; argv.splice(i, 1); return true; };
const lane = opt('--lane', process.env.PLAYTEST_LANE || 'both');
const oldRef = opt('--old-ref', process.env.PLAYTEST_OLD_REF || '5d480ba');
const noSw = flag('--no-sw');
const newRef = opt('--new-ref', process.env.PLAYTEST_NEW_REF || 'WORKTREE');
const goldenOnly = flag('--golden-only');
const hold = flag('--hold');
const picked = argv.length ? argv : (hold ? [] : Object.keys(scenarios));
for (const n of picked) if (!scenarios[n]) { console.error(`unknown scenario ${n}; known: ${Object.keys(scenarios).join(', ')}`); process.exit(2); }
const lanes = lane === 'both' ? ['pwa', 'safari'] : [lane];
const doSw = !noSw;

if (load1() > MAX_LOAD && !process.env.PLAYTEST_IGNORE_LOAD) {
  console.error(`playtest: 1-min load ${load1().toFixed(0)} > ${MAX_LOAD} (PLAYTEST_MAX_LOAD); not booting a simulator next to the live server. Try later.`);
  process.exit(3);
}
const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const out = path.join(repo, 'artifacts', 'playtest', ts);
fs.mkdirSync(out, { recursive: true });
const logf = fs.createWriteStream(path.join(out, 'run.log'));
const log = (m) => { const l = `[${new Date().toISOString().slice(11, 19)}] ${m}`; console.log(l); logf.write(l + '\n'); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const disk = () => {
  const df = execFileSync('df', ['-g', '/System/Volumes/Data'], { encoding: 'utf8' }).trim().split('\n').at(-1).split(/\s+/)[3];
  let imp = '?';
  try { imp = execFileSync('swift', [path.join(path.dirname(new URL(import.meta.url).pathname), 'lib', 'capacity.swift')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
  return `df avail ${df} GiB; important-usage ${imp}`;
};

// A signal skips `finally`: shut the device down here too (an earlier pkill left one booted).
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { log(`${sig}: shutting the simulator down`); shutdownAll(); process.exit(130); });
const results = [];
// A scenario context: named screenshots, video, checks, notes.
function ctx(laneName, name, d, stack, udid) {
  const prior = results.filter(x => x.lane === laneName && x.name.split('#')[0] === name).length;
  if (prior) name = `${name}#${prior + 1}`;
  const dir = path.join(out, laneName, name); fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  const r = { lane: laneName, name, checks: [], notes: [], shots: [], videos: [], error: null };
  results.push(r);
  return {
    r, d, stack, udid, dir,
    shot: async (label) => { const f = path.join(dir, `${String(++n).padStart(2, '0')}-${label}.png`); await d.shot(f); r.shots.push(path.relative(out, f)); return f; },
    video: (label) => { const f = path.join(dir, `${label}.mp4`); r.videos.push(path.relative(out, f)); return startVideo(udid, f); },
    check: (what, ok, detail) => { r.checks.push({ what, ok: !!ok, detail: detail === undefined ? '' : String(detail) }); log(`  ${ok ? 'PASS' : 'FAIL'} ${what}${ok ? '' : ' — ' + detail}`); },
    inconclusive: (what, detail) => { r.checks.push({ what, ok: null, detail: String(detail) }); log(`  INCONCLUSIVE ${what} — ${detail}`); },
    note: (m) => { r.notes.push(m); log('  note: ' + m); },
  };
}
// --hold: keep this one booted device and serve scenario runs from a command file, so fixing a
// scenario does not cost another boot. Each command line: [pwa|safari] scenario... | quit.
// scenarios.mjs is re-imported per command (edits apply); lib/ changes need a new run.
async function holdLoop(d, aport) {
  const cmdFile = path.join(out, 'hold.cmd');
  log(`HOLD: write "[pwa|safari] <scenario...>" or "quit" to ${cmdFile} (max 45 min)`);
  const end = Date.now() + 45 * 60000;
  while (Date.now() < end) {
    alive();
    if (fs.existsSync(cmdFile)) {
      const words = fs.readFileSync(cmdFile, 'utf8').trim().split(/\s+/).filter(Boolean);
      fs.unlinkSync(cmdFile);
      if (words[0] === 'quit') break;
      const want = ['pwa', 'safari'].includes(words[0]) ? words.shift() : d.lane;
      if (want !== d.lane) {
        await d.close();
        d = await session(aport, udid, want);
        if (want === 'safari') await d.b.url(stack.origin + '/');
        else await d.b.execute('mobile: activateApp', { bundleId: 'com.apple.webapp' }).catch(() => {});
        await d.waitWeb(() => document.querySelectorAll('.card').length >= 7 ? 1 : null, `deck in ${want}`, 60000);
      }
      const mod = await import('./scenarios.mjs?v=' + Date.now());
      for (const n of words) {
        if (!mod.scenarios[n]) { log('HOLD: unknown scenario ' + n); continue; }
        await run(d.lane, n, mod.scenarios[n], d, stack, udid);
      }
      log('HOLD: done ' + words.join(' '));
      writeSummary(false);
    }
    await sleep(2000);
  }
  log('HOLD: released');
  return d;
}

const alive = () => { if (watchdog?.tripped()) throw new Error('watchdog tripped: ' + env.watchdog + ' (device shut down; run aborted)'); };
async function run(laneName, name, fn, d, stack, udid) {
  alive();
  await waitForLoad(log, `${laneName}/${name}`); // pause, don't pile on, if the laptop is busy
  log(`== ${laneName} / ${name} (load ${load1().toFixed(0)})`);
  const t = ctx(laneName, name, d, stack, udid);
  // a hung scenario must not hold the device: 6 min cap
  try { await Promise.race([fn(t), new Promise((_, rej) => setTimeout(() => rej(new Error('scenario timed out after 6 min')), 6 * 60000))]); } catch (e) {
    t.r.error = e.message.split('\n')[0].slice(0, 400);
    t.check('scenario ran to completion', false, t.r.error);
    await t.shot('error').catch(() => {});
    // A timed-out scenario is still driving the device: abort instead of starting the next one.
    if (/timed out after 6 min/.test(t.r.error)) throw new Error(`${laneName}/${name} timed out; run aborted`);
  }
  return t;
}

let stack, stopAppium, udid, runtime, watchdog, keepLow;
const t0 = Date.now();
const env = { started: new Date().toISOString(), diskBefore: disk() };
try {
  if (goldenOnly) { await prepareGolden(log); log('golden ready'); process.exit(0); }
  const dev = await freshDevice(log);
  ({ udid, runtime } = dev);
  watchdog = startWatchdog(log, async (why) => { env.watchdog = why; shutdownAll(); });
  // keep the whole device tree at background QoS: anything launchd_sim starts later included
  keepLow = setInterval(() => { if (!watchdog.tripped()) dev.deprioritize(); }, 15000);
  const aport = await freePort();
  stopAppium = await startAppium(aport, path.join(out, 'appium.log'));
  log('appium up on ' + aport);
  stack = await startStack({ dir: path.join(out, 'stack'), ref: doSw ? oldRef : newRef, log });
  env.initialBuild = stack.sha;

  // Safari: load (old) shell; install the PWA from here.
  alive();
  let d = await session(aport, udid, 'safari');
  await d.b.url(stack.phoneURL);
  await d.waitWeb(() => document.querySelectorAll('.card').length >= 7 ? 1 : null, 'deck in Safari', 60000);
  if (doSw && lanes.includes('safari')) await run('safari', 'sw-update-old', t => swCheck(t, 'old', 'deck-remote-v66'), d, stack, udid);
  if (lanes.includes('pwa')) {
    const inst = await run('pwa', 'install', async (t) => { await installPWA(d, t.dir, log); t.check('Add to Home Screen + launch', true); }, d, stack, udid);
    // Without the installed app, still run the Safari lane on this boot (a boot is expensive).
    if (inst.r.error) { log('PWA install failed; skipping the PWA lane: ' + inst.r.error); lanes.splice(lanes.indexOf('pwa'), 1); env.pwaSkipped = inst.r.error; }
  }
  await d.close();

  const newBuild = doSw ? stack.buildAt(newRef) : null;
  if (lanes.includes('pwa')) {
    alive();
    d = await session(aport, udid, 'pwa');
    // The installed app has its own storage (no token): provision it like a paste of the token.
    await d.waitWeb(() => document.readyState === 'complete' ? 1 : null, 'PWA page', 60000);
    const mode = await d.web((tok) => { localStorage.setItem('deck_remote_token', tok); setTimeout(() => location.reload(), 50); return { standalone: navigator.standalone, displayMode: matchMedia('(display-mode: standalone)').matches }; }, stack.token);
    log('PWA display: ' + JSON.stringify(mode)); env.pwaMode = mode;
    await sleep(2000);
    await d.waitWeb(() => document.querySelectorAll('.card').length >= 7 ? 1 : null, 'deck in PWA', 60000);
    if (doSw) {
      await run('pwa', 'sw-update-old', t => swCheck(t, 'old', 'deck-remote-v66'), d, stack, udid);
      await stack.swap(newBuild);
      // relaunch the installed app, the way the operator picks up a new build
      await d.b.execute('mobile: terminateApp', { bundleId: 'com.apple.webapp' }).catch(() => {});
      await sleep(1500);
      await d.b.execute('mobile: activateApp', { bundleId: 'com.apple.webapp' }).catch(() => {});
      d.webCtx = null; await sleep(4000);
      await run('pwa', 'sw-update-new', t => swCheck(t, 'new', 'deck-remote-v68'), d, stack, udid);
    }
    for (const n of picked) await run('pwa', n, scenarios[n], d, stack, udid);
    if (hold) d = await holdLoop(d, aport);
    await d.close();
  } else if (doSw) await stack.swap(newBuild);

  if (lanes.includes('safari')) {
    alive();
    d = await session(aport, udid, 'safari');
    await d.b.url(stack.origin + '/');
    await d.waitWeb(() => document.querySelectorAll('.card').length >= 7 ? 1 : null, 'deck in Safari', 60000);
    if (doSw) await run('safari', 'sw-update-new', t => swCheck(t, 'new', 'deck-remote-v68'), d, stack, udid);
    for (const n of picked) await run('safari', n, scenarios[n], d, stack, udid);
    if (hold && env.pwaSkipped) d = await holdLoop(d, aport);
    await d.close();
  }
  env.finalBuild = stack.sha;
} catch (e) {
  log('RUN ABORTED: ' + e.stack);
  results.push({ lane: '-', name: 'harness', checks: [{ what: 'harness ran', ok: false, detail: e.message.split('\n')[0] }], notes: [], shots: [], videos: [], error: e.message });
} finally {
  if (stack) {
    try { fs.writeFileSync(path.join(out, 'fakedeck-state.json'), JSON.stringify(await stack.state(), null, 1)); } catch {}
    await stack.stop();
  }
  clearInterval(keepLow);
  if (stopAppium) { stopAppium(); await sleep(3000); } // let WDA/dtdeviceinfod detach before shutdown
  if (watchdog) { watchdog.stop(); env.peakLoad = watchdog.peak().toFixed(0); }
  shutdownAll(); // one booted device at most, and none after a run
  env.diskAfter = disk();
  // Simulator crash reports this run caused: keep them as evidence in the artifacts, out of the
  // operator's ~/Library/Logs/DiagnosticReports.
  const crashDir = path.join(out, 'sim-crash-reports'); fs.mkdirSync(crashDir, { recursive: true });
  // shutdown itself makes a few daemons crash; their reports land up to a minute later
  if (udid) await sleep(60000);
  env.crashes = simCrashReports(t0).map(f => { try { fs.renameSync(f, path.join(crashDir, path.basename(f))); } catch {} return path.basename(f); });
  env.minutes = ((Date.now() - t0) / 60000).toFixed(1);
  writeSummary();
  logf.end();
  process.exit(process.exitCode ?? 0); // never linger: a stale run's watchdog would act on the next run's device
}

function writeSummary(final = true) {
  const pass = (r) => r.checks.length && r.checks.every(c => c.ok !== false);
  const verdict = (r) => !pass(r) ? 'FAIL' : r.checks.some(c => c.ok === null) ? 'PASS (some checks inconclusive)' : 'PASS';
  const lines = [`# Playtest ${ts}`, '',
    `- Simulator: ${udid || '?'} ${runtime || ''} (${process.env.PLAYTEST_DEVICE_TYPE || 'iPhone 16 Pro'})`,
    `- Lanes: ${lanes.join(', ')}; scenarios: ${picked.join(', ')}; SW update path: ${doSw ? `from ${oldRef}` : 'skipped'}`,
    `- Builds: initial ${env.initialBuild || '?'}, final ${env.finalBuild || '?'}`,
    `- PWA display mode: ${JSON.stringify(env.pwaMode || null)}`,
    `- Disk before: ${env.diskBefore}; after: ${env.diskAfter}; wall time ${env.minutes} min; peak 1-min load ${env.peakLoad || '?'}`,
    `- Simulator crash reports written on the host during the run: ${env.crashes?.length ?? '?'}${env.crashes?.length ? ' (' + env.crashes.join(', ') + ')' : ''}`,
    ...(env.watchdog ? [`- **WATCHDOG TRIPPED, device shut down mid-run:** ${env.watchdog}`] : []), '',
    '| Lane | Scenario | Result | Checks |', '| --- | --- | --- | --- |',
    ...results.map(r => `| ${r.lane} | ${r.name} | ${verdict(r)} | ${r.checks.filter(c => c.ok).length}/${r.checks.length} |`), ''];
  for (const r of results) {
    lines.push(`## ${r.lane} / ${r.name}: ${verdict(r)}`, '');
    for (const c of r.checks) lines.push(`- ${c.ok ? '✅' : c.ok === null ? '⚠️ inconclusive:' : '❌'} ${c.what}${c.detail ? ` — \`${c.detail.slice(0, 300).replace(/`/g, "'")}\`` : ''}`);
    for (const n of r.notes) lines.push(`- note: ${n}`);
    if (r.shots.length) lines.push('', 'Screenshots: ' + r.shots.map(s => `[${path.basename(s)}](${s})`).join(', '));
    if (r.videos.length) lines.push('', 'Video: ' + r.videos.map(s => `[${path.basename(s)}](${s})`).join(', '));
    lines.push('');
  }
  fs.writeFileSync(path.join(out, 'summary.md'), lines.join('\n'));
  log('summary: ' + path.join(out, 'summary.md'));
  const failed = results.filter(r => !pass(r)).length;
  log(failed ? `${failed} scenario(s) FAILED` : 'all scenarios passed');
  process.exitCode = failed ? 1 : 0;
}
