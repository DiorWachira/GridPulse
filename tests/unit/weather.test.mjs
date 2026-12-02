import test from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../../js/data/gridNetworks.js';
import * as W from '../../js/engine/weatherCoupler.js';

const net = NETWORKS.nairobi;
const good = () => ({
  current: { time: '2026-12-03T00:15', temperature_2m: 18, cloud_cover: 100, shortwave_radiation: 0 },
  hourly: {
    temperature_2m: Array.from({ length: 24 }, (_, h) => 15 + h / 2),
    cloud_cover: Array(24).fill(20),
    shortwave_radiation: Array.from({ length: 24 }, (_, h) => (h > 6 && h < 18 ? 600 : 0)),
  },
});
const ok = (json) => async () => ({ ok: true, json: async () => json });

test('request is key-free and asks for current and hourly', () => {
  const u = new URL(W.weatherUrl(net));
  assert.equal(u.origin + u.pathname, W.OPEN_METEO);
  assert.equal(u.searchParams.get('current'), 'temperature_2m,cloud_cover,shortwave_radiation');
  assert.equal(u.searchParams.get('timezone'), 'Africa/Nairobi');
});

test('scrubbing to midday at midnight uses the forecast hour, not the midnight reading', async () => {
  const w = await W.fetchWeather(net, ok(good()));
  assert.equal(w.source, 'live');
  assert.equal(W.weatherAt(w, 13).rad, 600);
  assert.equal(W.weatherAt(w, 0.25).observed, true);
  assert.equal(W.weatherAt(w, 23.9).observed, true, 'the window wraps past midnight');
  assert.ok(W.envAt(net, w, 13).solarPu > 0.4);
});

test('bad answers fall back to labelled simulated weather and never NaN', async () => {
  const nulls = good();
  nulls.hourly.temperature_2m[4] = null;
  const cases = [ok(nulls), ok({}), ok(null), async () => ({ ok: false, status: 503 }), async () => { throw new TypeError('offline'); }];
  for (const f of cases) {
    const w = await W.fetchWeather(net, f);
    assert.equal(w.source, 'simulated');
    assert.ok(w.reason);
    for (let h = 0; h < 24; h += 0.5) {
      const e = W.envAt(net, w, h, 'heatwave');
      assert.ok([e.tempC, e.solarPu, e.evCurve, ...Object.values(e.curve), ...Object.values(e.hvac)].every(Number.isFinite));
    }
  }
});

test('missing current block still uses the live forecast', async () => {
  const j = good();
  delete j.current;
  const w = await W.fetchWeather(net, ok(j));
  assert.equal(w.source, 'live');
  assert.equal(w.current, null);
});

test('no sun at night, and cloud cuts irradiance', () => {
  assert.equal(W.clearSky(2), 0);
  assert.equal(W.cloudFactor(0), 1);
  assert.ok(Math.abs(W.cloudFactor(100) - 0.25) < 1e-9);
});

test('scenarios do what they say', () => {
  const w = W.fallbackWeather(net);
  const base = W.envAt(net, w, 12.5, 'cloud', 0);
  const shock = W.envAt(net, w, 12.5, 'cloud', 1);
  assert.ok(Math.abs(shock.solarPu / base.solarPu - 0.25) < 1e-9, 'solar falls 75%');
  const heat = W.envAt(net, w, 15, 'heatwave');
  assert.deepEqual([heat.demandMult.RESIDENTIAL, heat.demandMult.COMMERCIAL], [1.35, 1.35]);
  assert.equal(W.envAt(net, w, 19.5, 'evening').solarPu, 0);
  assert.equal(Object.keys(W.SCENARIOS).length, 4);
});
