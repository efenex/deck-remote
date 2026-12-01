// Add to Home Screen from Mobile Safari, then launch the installed web app (com.apple.webapp).
// The share sheet is a remote view (not in WDA's tree), so its two rows are tapped by position
// for the pinned device (iPhone 16 Pro, iOS 27.x); each step is verified before the next and a
// failure names the screenshot to look at.
import path from 'node:path';
import { readPng } from './sim.mjs';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// points on a 402x874 iPhone 16 Pro, iOS 27.2 share sheet (collapsed -> "View More" -> list)
const VIEW_MORE = { x: 332, y: 780 };
const ADD_TO_HOME = { x: 155, y: 637 };

export async function installPWA(d, dir, log) {
  const shot = (n) => d.shot(path.join(dir, `install-${n}.png`));
  await d.tap('Page Menu', { type: 'Button' }).catch(() => d.tap('MoreMenuButton'));
  await sleep(1200);
  await d.tap('Share', { type: 'Button' }); await sleep(3500); await shot('1-share');
  // The expanded sheet covers the top of the page with its light background; retry until it does.
  const expanded = async (n) => { const img = readPng(await shot(n)); const i = (Math.round(110 * 3) * img.width + 200 * 3) * 4; return img.data[i] + img.data[i + 1] + img.data[i + 2] > 600; };
  let open = false;
  for (let i = 0; i < 4 && !open; i++) {
    await d.tapAt(VIEW_MORE.x, VIEW_MORE.y);
    for (let k = 0; k < 8 && !open; k++) { await sleep(700); open = await expanded(`2-more-${i}`); }
  }
  if (!open) throw new Error('share sheet did not expand (View More); see install-2-more-*.png');
  await d.tapAt(ADD_TO_HOME.x, ADD_TO_HOME.y); await sleep(2500); await shot('3-add');
  const add = await d.el('Add', { type: 'Button', ms: 8000 }).catch(() => { throw new Error('Add to Home Screen sheet did not open; see install-*.png'); });
  // The sheet loads the page's title/icon first; Add stays disabled until then (slow on a reniced device).
  for (let i = 0; i < 40 && !(await add.isEnabled().catch(() => false)); i++) await sleep(500);
  if (!(await add.isEnabled().catch(() => false))) { await shot('3-add-disabled'); throw new Error('Add stayed disabled for 20 s'); }
  await sleep(500); await shot('3b-add-ready');
  await d.tapEl(add); await sleep(3000);
  await d.native();
  await d.b.execute('mobile: pressButton', { name: 'home' }); await sleep(1500);
  await d.b.execute('mobile: activateApp', { bundleId: 'com.apple.springboard' }).catch(() => {});
  // Home-screen icon frames are in page-layout coordinates (page 2 starts at x = screen width), and
  // WDA neither reports them visible nor scrolls to them. Swipe to the icon's page, tap x mod width.
  const W = 402;
  // The icon appears asynchronously after Add (slow on a reniced device): poll for it.
  let icon;
  for (let i = 0; i < 30 && !icon; i++) {
    icon = (await d.b.$$('-ios predicate string:type == "XCUIElementTypeIcon" AND (name == "deck" OR label == "deck")'))[0];
    if (!icon) await sleep(1000);
  }
  if (!icon) { await shot('4-no-icon'); throw new Error('home-screen icon "deck" not in the springboard tree'); }
  const r = await d.b.getElementRect(icon.elementId);
  const page = Math.max(0, Math.floor(r.x / W));
  for (let i = 0; i < page; i++) { await d.b.execute('mobile: swipe', { direction: 'left' }); await sleep(1200); }
  await d.tapAt(r.x - page * W + r.width / 2, r.y + r.height / 3);
  for (let i = 0; i < 20; i++) {
    await sleep(1000);
    const front = await d.b.execute('mobile: activeAppInfo').catch(() => ({}));
    if (front.bundleId === 'com.apple.webapp') { await shot('4-launched'); log(`PWA installed and launched from its icon (home page ${page + 1})`); return; }
    if (i === 19) log('front app after icon tap: ' + JSON.stringify(front));
  }
  await shot('4-not-launched');
  throw new Error(`tapped the "deck" icon (page ${page + 1}, frame ${JSON.stringify(r)}) but the web app did not come to the front`);
}
