#!/usr/bin/env node
/**
 * README screenshots and GIF frames, from the real app with the live basemap.
 * Usage: node scripts/screenshots.mjs [outDir] [framesDir]
 * Starts its own static server. Waits on the simulation clock, so slow machines still get the same moments.
 */
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const OUT = process.argv[2] || 'docs/screenshots';
const FRAMES = process.argv[3] || null;
const PORT = 4188;
const BASE = `http://localhost:${PORT}`;

const server = spawn(process.execPath, ['scripts/serve.mjs', String(PORT)], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 800));
await mkdir(OUT, { recursive: true });
if (FRAMES) await mkdir(FRAMES, { recursive: true });

// Headless with the real GPU (no window opens). Set GP_SOFTWARE=1 on machines without one.
const browser = await chromium.launch({ args: process.env.GP_SOFTWARE ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : ['--enable-gpu', '--ignore-gpu-blocklist'] });

async function open(path, { width = 1440, height = 900, seen = true } = {}) {
  const page = await (await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })).newPage();
  if (seen) await page.addInitScript(() => localStorage.setItem('gridpulse.guide.seen', '1'));
  await page.goto(BASE + path);
  await page.locator('#stage[data-mode]').waitFor({ timeout: 60_000 });
  // Let tiles, fonts and the label atlas settle.
  await page.waitForTimeout(width < 700 ? 6000 : 12_000);
  return page;
}

const clock = (page) => page.evaluate(() => globalThis.gridpulse.state.clockS);
async function until(page, fn, timeout = 240_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await page.evaluate(fn)) return;
    await page.waitForTimeout(250);
  }
  throw new Error(`timed out waiting for ${fn}`);
}
const shot = (page, name, opts = {}) => page.screenshot({ path: `${OUT}/${name}.png`, timeout: 120_000, ...opts });
/** Frame the map: the sticky command bar stays pinned above it. */
const toMap = (page) => page.evaluate(() => document.getElementById('workspace').scrollIntoView({ block: 'start' }));

try {
  // 1–2: the evening cascade, unattended, with GIF frames along the way.
  {
    const page = await open('/#grid=nairobi&t=1020');
    await shot(page, '00-overview', { fullPage: true });
    await page.keyboard.press('1');
    await toMap(page);
    let i = 0;
    let shotCascade = false;
    const start = await clock(page);
    while ((await clock(page)) - start < 34) {
      if (FRAMES) await page.screenshot({ path: `${FRAMES}/f${String(i++).padStart(3, '0')}.png` });
      const s = await page.evaluate(() => ({ trips: globalThis.gridpulse.state.metrics.trips, hot: globalThis.gridpulse.state.feeders.some((f) => f.overloadS > 1.5) }));
      if (!shotCascade && s.trips >= 1 && s.hot) {
        await shot(page, '01-evening-cascade');
        shotCascade = true;
      }
      await page.waitForTimeout(FRAMES ? 600 : 1000);
    }
    if (!shotCascade) await shot(page, '01-evening-cascade');
    await shot(page, '02-blackout');
    // The rebuild, for the end of the GIF.
    for (let k = 0; k < 5; k++) {
      await page.keyboard.press('s');
      const c = await clock(page);
      await until(page, `globalThis.gridpulse.state.clockS > ${c + 2}`);
      if (FRAMES) for (let j = 0; j < 2; j++) await page.screenshot({ path: `${FRAMES}/f${String(i++).padStart(3, '0')}.png` });
    }
    await shot(page, '03-rebuilt');
    await page.context().close();
  }

  // 4: San Francisco heatwave held by auto-pilot.
  {
    const page = await open('/#grid=sanfrancisco&t=900');
    await page.keyboard.press('a');
    await page.keyboard.press('4');
    await toMap(page);
    const c = await clock(page);
    await until(page, `globalThis.gridpulse.state.clockS > ${c + 12}`);
    await page.locator('#assetSelect').selectOption({ label: 'Financial District' });
    await toMap(page);
    await page.waitForTimeout(1500);
    await shot(page, '04-sf-heatwave-autopilot');
    await page.context().close();
  }

  // 5–6: the guide and the help drawer.
  {
    const page = await open('/', { seen: false });
    await page.locator('#inviteStart').click();
    await page.locator('#guideNext').click();
    await page.locator('#guideNext').click();
    await page.waitForTimeout(1200);
    await shot(page, '05-guide');
    await page.keyboard.press('Escape');
    await page.keyboard.press('?');
    await page.waitForTimeout(600);
    await shot(page, '06-help');
    await page.context().close();
  }

  // 7: phone.
  {
    const page = await open('/#grid=nairobi&t=1170&drill=evening', { width: 390, height: 844 });
    await page.waitForTimeout(8000);
    await shot(page, '07-phone');
    await page.context().close();
  }

  // 8: 404.
  {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
    await page.goto(`${BASE}/nope`);
    await page.waitForTimeout(1500);
    await shot(page, '08-404');
  }
} finally {
  await browser.close();
  server.kill();
}
console.log(`Saved to ${OUT}`);
