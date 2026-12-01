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
  // Home-screen icons report visible=false through WDA; go by their frame instead.
  for (let page = 0; page < 3; page++) {
    // Frames are in page-layout coordinates, so let WDA hit-test: click, then check what is in front.
    for (const i of await d.b.$$('-ios predicate string:type == "XCUIElementTypeIcon" AND (name == "deck" OR label == "deck")')) {
      await i.click().catch(() => {});
      await sleep(4000);
      const front = await d.b.execute('mobile: activeAppInfo').catch(() => ({}));
      if (front.bundleId === 'com.apple.webapp') { await shot('4-launched'); log('PWA installed and launched from its icon'); return; }
    }
    if (page < 1) { await d.b.execute('mobile: swipe', { direction: 'left' }); await sleep(1200); } // page 3 is the App Library
  }
  await shot('4-no-icon');
  throw new Error('home-screen icon "deck" not found after install');
}
