import { test as base, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const weather = {
  current: { time: '2026-12-03T17:00', temperature_2m: 24, cloud_cover: 30, shortwave_radiation: 250 },
  hourly: { temperature_2m: Array(24).fill(22), cloud_cover: Array(24).fill(30), shortwave_radiation: Array.from({ length: 24 }, (_, h) => (h > 6 && h < 18 ? 500 : 0)) },
};

/**
 * Network is fixed: mocked weather, no tiles. Map libraries are blocked unless a test asks for them,
 * so the simulation runs at full speed on the schematic.
 */
const test = base.extend({
  options: [{ libs: false, seen: true, weather: 'ok' }, { option: true }],
  // Each test gets its own browser. With software WebGL, a page opened in a browser that has just run
  // a heavy test can stall for a minute in the shared GPU process; that says nothing about the app.
  page: async ({ playwright, launchOptions, viewport }, use) => {
    const browser = await playwright.chromium.launch(launchOptions);
    const page = await (await browser.newContext({ viewport })).newPage();
    await use(page);
    await browser.close();
  },
  app: async ({ page, options }, use) => {
    const problems = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      // axe re-fetches stylesheets with fetch(), which the page's CSP rightly blocks; the app never does.
      const axeCss = /^Connecting to 'https:\/\/[^']+(\.css|\/css2\?[^']*)' violates .*connect-src/.test(m.text());
      if (m.type() === 'error' && !axeCss && !/Failed to load resource|net::ERR|integrity/i.test(m.text())) problems.push(m.text());
    });
    await page.route('**/api.open-meteo.com/**', (r) => (options.weather === 'ok' ? r.fulfill({ json: weather }) : r.abort()));
    await page.route('**/tiles.openfreemap.org/**', (r) => r.abort());
    await page.route('**/fonts.g*.com/**', (r) => r.abort());
    if (!options.libs) await page.route('**/cdn.jsdelivr.net/**', (r) => r.abort());
    if (options.seen) await page.addInitScript(() => localStorage.setItem('gridpulse.guide.seen', '1'));
    await use({ page, problems });
    expect(problems).toEqual([]);
  },
});

const metrics = (page) => page.evaluate(() => ({ ...globalThis.gridpulse.state.metrics, hz: globalThis.gridpulse.state.freqHz }));
/** Wait on the simulation's own protection clock, so a slow machine cannot fail a test. */
const simSeconds = async (page, s) => {
  const start = await page.evaluate(() => globalThis.gridpulse.state.clockS);
  await expect.poll(() => page.evaluate(() => globalThis.gridpulse.state.clockS), { timeout: 80_000, message: `simulation clock from ${start} s` }).toBeGreaterThan(start + s);
};
const ready = (page) => expect(page.locator('#stage')).toHaveAttribute('data-mode', /.+/, { timeout: 30_000 });

test('loads on the schematic with no errors and no sideways scroll', async ({ app: { page } }) => {
  await page.goto('/');
  await ready(page);
  await expect(page.locator('#stage')).toHaveAttribute('data-mode', 'schematic');
  await expect(page.locator('.schematic circle')).toHaveCount(26);
  await expect(page.locator('#hz')).toHaveText(/^(49\.9|50\.0)/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});

test('an unattended evening peak blacks the city out, and the stabilizer rebuilds it', async ({ app: { page } }) => {
  await page.goto('/');
  await ready(page);
  await page.getByRole('button', { name: /Evening EV/ }).click();
  await expect(page.locator('#situation')).toContainText('trips in', { timeout: 15_000 });
  await expect.poll(async () => (await metrics(page)).trips, { timeout: 45_000 }).toBeGreaterThan(5);
  await expect.poll(async () => (await metrics(page)).blackoutMw, { timeout: 20_000 }).toBeGreaterThan(300);
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('s');
    await simSeconds(page, 2.5);
  }
  const m = await metrics(page);
  expect(m.servedMw / m.demandMw).toBeGreaterThan(0.9);
  expect(Math.abs(m.hz - 50)).toBeLessThan(0.4);
  await expect(page.locator('#log')).toContainText('RECLOSE');
});

test('auto-pilot holds the evening peak without a trip or a Tier-1 outage', async ({ app: { page } }) => {
  await page.goto('/');
  await ready(page);
  await page.keyboard.press('a');
  await expect(page.locator('#autopilot')).toBeChecked();
  await page.keyboard.press('1');
  await simSeconds(page, 15);
  const m = await metrics(page);
  expect(m.trips).toBe(0);
  expect(m.tier1UptimePct).toBe(100);
  await expect(page.locator('#log')).toContainText('SHED');
  await expect(page.locator('#log')).toContainText('Cheapest way to relieve');
});

test('operator controls: breaker, shed, battery and tie-switch', async ({ app: { page } }) => {
  await page.goto('/');
  await ready(page);
  await page.locator('#assetSelect').selectOption({ label: 'Westlands' });
  const breaker = page.locator('#ctlBreaker');
  await breaker.click();
  await expect(breaker).toHaveAttribute('aria-checked', 'false');
  await expect(page.locator('#situation')).toContainText('dark');
  await breaker.click();
  await expect(breaker).toHaveAttribute('aria-checked', 'true');
  await page.locator('#shed50').click();
  await expect(page.locator('#shed50')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => (await metrics(page)).shedMw).toBeGreaterThan(10);

  await page.locator('#assetSelect').selectOption({ label: 'Embakasi BESS' });
  await page.locator('#ctlBess').fill('60');
  await expect.poll(async () => (await metrics(page)).bessMw).toBeGreaterThan(50);

  await page.locator('#assetSelect').selectOption({ label: 'EMB-JUJ (132 kV, tie)' });
  await page.locator('#ctlBreaker').click();
  await expect(page.locator('#log')).toContainText('Close feeder EMB-JUJ');
});

test('a faulted line refuses to close and says why', async ({ app: { page } }) => {
  await page.goto('/#grid=nairobi&t=1095&drill=fire');
  await ready(page);
  await page.locator('#assetSelect').selectOption({ label: 'DAN-EMB (220 kV)' });
  await page.locator('#ctlBreaker').click();
  await expect(page.locator('#inspectorBody [role=status]')).toContainText('locked out');
  await expect(page.locator('#log')).toContainText('REFUSED');
});

test('schematic hover shows a live tooltip and a click inspects', async ({ app: { page } }) => {
  await page.goto('/');
  await ready(page);
  const node = page.locator('.schematic circle[data-id="NBO-KNH"]');
  await node.hover();
  await expect(page.locator('#tip')).toHaveClass(/on/);
  await expect(page.locator('#tip')).toContainText('Kenyatta National Hospital');
  await node.click();
  await expect(page.locator('#inspectorBody h3')).toHaveText('Kenyatta National Hospital');
  await page.mouse.move(5, 5);
  await expect(page.locator('#tip')).not.toHaveClass(/on/);
});

test('islanding a battery sector separates it', async ({ app: { page } }) => {
  await page.goto('/#grid=nairobi&t=120');
  await ready(page);
  await page.locator('#assetSelect').selectOption({ label: 'Dagoretti BESS' });
  await page.locator('#ctlIsland').click();
  await expect(page.locator('#log')).toContainText('Minimum cut');
  await expect.poll(() => page.evaluate(() => globalThis.gridpulse.state.islands.filter((i) => i.live).length)).toBeGreaterThan(1);
});

test('preset switch, share link and reset leak no state', async ({ app: { page } }) => {
  await page.goto('/#grid=nairobi&t=1170&drill=evening');
  await ready(page);
  await expect(page.getByRole('button', { name: /Evening EV/ })).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(3000);
  await page.getByRole('button', { name: 'San Francisco Bay' }).click();
  await expect(page.locator('#hz')).toHaveText(/^(59\.9|60\.0)/);
  await expect(page.getByRole('button', { name: /Evening EV/ })).toHaveAttribute('aria-pressed', 'false');
  expect((await metrics(page)).trips).toBe(0);
  await expect(page.locator('.schematic circle')).toHaveCount(24);
  await expect.poll(() => page.url()).toContain('grid=sanfrancisco');
});

test('time scrubber, pause, chart readout and table', async ({ app: { page } }) => {
  await page.goto('/');
  await ready(page);
  await page.keyboard.press('Space');
  await expect(page.locator('#btnPlay')).toHaveText('Run');
  await page.locator('#scrubber').fill('780');
  await expect(page.locator('#clock')).toHaveText('13:00');
  await page.locator('#chart').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('#chartTip')).toContainText('Frequency');
  await page.locator('#btnTable').click();
  await expect(page.locator('#table tbody tr').first()).toContainText('13:00');
  await page.keyboard.press('Escape');
  await expect(page.locator('#tableDialog')).not.toBeVisible();
});

test('live weather is labelled live', async ({ app: { page } }) => {
  await page.goto('/');
  await expect(page.locator('#weather')).toContainText('Live');
});

test.describe('weather offline', () => {
  test.use({ options: { libs: false, seen: true, weather: 'fail' } });
  test('is labelled simulated and the grid still runs', async ({ app: { page } }) => {
    await page.goto('/');
    await expect(page.locator('#weather')).toContainText('Simulated');
    await expect(page.locator('#hz')).toHaveText(/^(49\.9|50\.0)/);
  });
});

test.describe('first visit', () => {
  test.use({ options: { libs: false, seen: false, weather: 'ok' } });
  test('invitation, guide across the desk, Esc, never again', async ({ app: { page } }) => {
    await page.goto('/');
    await ready(page);
    await page.locator('#inviteStart').click();
    await expect(page.locator('.guide-card')).toContainText('1 / 12');
    await expect(page.locator('#guideNext')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.guide-card')).toContainText('Ask for help');
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.guide-card')).toContainText('2 / 12');
    for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowRight');
    await expect(page.locator('#guideNext')).toHaveText('Finish');
    await page.keyboard.press('Escape');
    await expect(page.locator('.guide-card')).toHaveCount(0);
    await page.reload();
    await ready(page);
    await expect(page.locator('.invite')).toHaveCount(0);
  });

  test('not now is remembered', async ({ app: { page } }) => {
    await page.goto('/');
    await page.locator('#inviteSkip').click();
    await page.reload();
    await ready(page);
    await expect(page.locator('.invite')).toHaveCount(0);
  });
});

test('help drawer opens with ? and runs a part tour', async ({ app: { page } }) => {
  await page.goto('/');
  await ready(page);
  await page.keyboard.press('?');
  await expect(page.locator('#helpDialog')).toBeVisible();
  await page.getByRole('button', { name: 'Meters' }).click();
  await expect(page.locator('.guide-card')).toContainText('1 / 2');
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('fits 390 px and docks the guide', async ({ app: { page } }) => {
    await page.goto('/');
    await ready(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await page.locator('#btnHelp').click();
    await page.locator('#tourAll').click();
    const box = await page.locator('.guide-card').boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
  });
});

test.describe('with map libraries', () => {
  test.use({ options: { libs: true, seen: true, weather: 'ok' } });
  test('MapLibre and deck.gl start, and lost tiles do not stop the grid', async ({ app: { page } }) => {
    await page.goto('/');
    await ready(page);
    await expect(page.locator('#stage')).toHaveAttribute('data-mode', 'plain');
    await expect(page.locator('#map canvas')).toHaveCount(2);
    await simSeconds(page, 4);
    await expect(page.locator('#hz')).toHaveText(/^(49\.|50\.)/);
  });

  test('the map lets the page scroll, zooms with Ctrl, picks on click and follows list picks', async ({ app: { page } }) => {
    await page.goto('/');
    await ready(page);
    await page.locator('#workspace').scrollIntoViewIfNeeded();
    await page.evaluate(() => document.getElementById('workspace').scrollIntoView({ block: 'start' }));
    const box = await page.locator('#map').boundingBox();
    const mid = { x: box.x + box.width / 2, y: box.y + Math.min(box.height, 500) / 2 };
    const zoom = () => page.evaluate(() => globalThis.gridpulse.map.zoom());
    const z0 = await zoom();
    const y0 = await page.evaluate(() => scrollY);

    await page.mouse.move(mid.x, mid.y);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(y0);
    expect(await zoom()).toBeCloseTo(z0, 2);

    await page.evaluate(() => document.getElementById('workspace').scrollIntoView({ block: 'start' }));
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -300);
    await page.keyboard.up('Control');
    await expect.poll(zoom).toBeGreaterThan(z0 + 0.1);

    await page.keyboard.press('f');
    await expect.poll(zoom).toBeLessThan(z0 + 0.05);

    const map = await page.locator('#map').boundingBox();
    const pt = await page.evaluate(() => {
      const q = globalThis.gridpulse.map.project(globalThis.gridpulse.state.nodes.find((n) => n.code === 'NNO').coords);
      return { x: q.x, y: q.y };
    });
    await page.mouse.move(map.x + pt.x, map.y + pt.y);
    await expect(page.locator('#tip')).toHaveClass(/on/, { timeout: 20_000 });
    await expect(page.locator('#tip')).toContainText('Nairobi North');
    await page.mouse.click(map.x + pt.x, map.y + pt.y);
    await expect(page.locator('#inspectorBody h3')).toHaveText('Nairobi North 220 kV', { timeout: 20_000 });

    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -900);
    await page.keyboard.up('Control');
    await expect.poll(zoom).toBeGreaterThan(z0 + 0.5);
    const c0 = await page.evaluate(() => globalThis.gridpulse.map.center());
    await page.locator('#assetSelect').selectOption({ label: 'Syokimau Solar Farm' });
    await expect.poll(async () => {
      const c = await page.evaluate(() => globalThis.gridpulse.map.center());
      return Math.hypot(c[0] - c0[0], c[1] - c0[1]);
    }).toBeGreaterThan(0.02);
  });
});

test('unknown address shows the themed 404', async ({ page }) => {
  const res = await page.goto('/nope');
  expect(res.status()).toBe(404);
  await expect(page.getByRole('heading')).toHaveText('No supply at this address');
});

test('no WCAG 2.2 AA violations in calm, crisis and help states', async ({ app: { page } }) => {
  const audit = async () => (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
  await page.goto('/');
  await ready(page);
  expect(await audit()).toEqual([]);
  await page.keyboard.press('1');
  await simSeconds(page, 5);
  expect(await audit()).toEqual([]);
  await page.keyboard.press('?');
  expect(await audit()).toEqual([]);
});

test('situation line, drill cards, inspector heading and log filter guide the user', async ({ app: { page } }) => {
  await page.goto('/');
  await ready(page);
  await expect(page.locator('#situation')).toHaveClass(/s-ok/);
  await expect(page.locator('#situation')).toContainText('Start a crisis drill');
  await page.locator('#assetSelect').selectOption({ label: 'Kenyatta National Hospital' });
  await expect(page.locator('#inspectorBody h3')).toHaveText('Kenyatta National Hospital');
  await expect(page.locator('#inspectorBody')).toContainText('the stabilizer never sheds this load');

  const drill = page.getByRole('button', { name: /Evening EV/ });
  await drill.click();
  await expect(drill).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#situation')).toHaveClass(/s-crit/, { timeout: 20_000 });
  await expect(page.locator('#command')).toBeInViewport();
  await page.locator('#logPanel').scrollIntoViewIfNeeded();
  await expect(page.locator('#command')).toBeInViewport();

  await page.keyboard.press('s');
  await page.getByRole('button', { name: 'Relays' }).click();
  await expect(page.locator('#log li[data-cat="stab"]').first()).toBeHidden();
  await page.getByRole('button', { name: 'Stabilizer' }).click();
  await expect(page.locator('#log li[data-cat="stab"]').first()).toBeVisible();
  await expect(page.locator('#log li[data-cat="you"]').first()).toBeHidden();
});
