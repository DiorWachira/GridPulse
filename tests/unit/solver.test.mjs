import test from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../../js/data/gridNetworks.js';
import { envAt, fallbackWeather, SCENARIOS } from '../../js/engine/weatherCoupler.js';
import * as S from '../../js/engine/powerFlowSolver.js';

const flat = { hour: 12, tempC: 25, solarPu: 0, curve: {}, hvac: {}, demandMult: {}, evCurve: 0, evMult: 1 };
const node = (id, type, o = {}) => ({ id, name: id, code: id, type, priorityTier: 3, coords: [0, 0], baseMw: 0, maxCapacityMw: 500, batteryMwh: 0, batterySocPct: 0, breakerClosed: true, shedPct: 0, customers: 0, evShare: 0, rooftopMw: 0, ...o });
const line = (id, from, to, impedance = 0.1, thermalLimitMw = 500, o = {}) => ({ id, from, to, voltageKv: 66, thermalLimitMw, impedance, coords: [[0, 0], [1, 1]], switchClosed: true, isTieLine: false, ...o });
const tiny = (nodes, feeders, f0 = 50) => S.createGridState({ id: 't', name: 't', f0, nodes, feeders });
const run = (st, env, seconds, dtMin = 0) => {
  for (let i = 0; i < Math.round(seconds * 10); i++) S.step(st, env, 0.1, dtMin);
};

test('two parallel lines split flow in inverse proportion to impedance', () => {
  const st = tiny([node('G', 'BULK_SUB'), node('L', 'RESIDENTIAL', { baseMw: 90 })], [line('A', 'G', 'L', 0.1), line('B', 'G', 'L', 0.2)]);
  S.solveSteady(st, flat);
  assert.ok(Math.abs(st.feeders[0].flowMw - 60) < 1e-6);
  assert.ok(Math.abs(st.feeders[1].flowMw - 30) < 1e-6);
});

for (const net of Object.values(NETWORKS)) {
  test(`${net.id}: power balances at every bus at every hour`, () => {
    for (let h = 0; h < 24; h++) {
      const st = S.createGridState(net);
      S.solveSteady(st, envAt(net, fallbackWeather(net), h));
      st.nodes.forEach((n, i) => {
        let net = n.mechMw + n.solarMw + n.rooftopOutMw + n.bessMw - n.servedMw;
        st.feeders.forEach((f) => {
          if (f.a === i) net -= f.flowMw;
          if (f.b === i) net += f.flowMw;
        });
        assert.ok(Math.abs(net) < 1e-6, `${n.id} at ${h}:00 is off by ${net}`);
      });
      assert.ok(S.worstLoading(st).pct < 100, `no overload on a normal day at ${h}:00`);
    }
  });
}

test('relay trips at 3.0 s above 105 % and not before', () => {
  const st = tiny([node('G', 'BULK_SUB'), node('L', 'RESIDENTIAL', { baseMw: 110 })], [line('A', 'G', 'L', 0.1, 100)]);
  S.rebalance(st, flat);
  run(st, flat, 2.9);
  assert.equal(st.feeders[0].tripped, false);
  run(st, flat, 0.1);
  assert.equal(st.feeders[0].tripped, true);
  assert.equal(st.nodes[1].energized, false);
});

test('104 % never trips', () => {
  const st = tiny([node('G', 'BULK_SUB'), node('L', 'RESIDENTIAL', { baseMw: 104 })], [line('A', 'G', 'L', 0.1, 100)]);
  S.rebalance(st, flat);
  run(st, flat, 20);
  assert.equal(st.feeders[0].tripped, false);
});

test('frequency falls on a deficit at (Pgen − Pload) / M, then load shedding spares Tier 1', () => {
  const st = tiny(
    [node('G', 'BULK_SUB', { maxCapacityMw: 100 }), node('H', 'CRITICAL_LOAD', { baseMw: 30, priorityTier: 1, customers: 1 }), node('R', 'RESIDENTIAL', { baseMw: 120, customers: 9 })],
    [line('A', 'G', 'H'), line('B', 'G', 'R')],
  );
  S.rebalance(st, flat);
  S.step(st, flat, 0.1, 0);
  const M = (2 * 5 * 100) / 50;
  assert.ok(Math.abs(st.freqHz - (50 + (0.1 * (100 - 150)) / M)) < 1e-6);
  run(st, flat, 20);
  const [, h, r] = st.nodes;
  assert.ok(r.uflsStage > 0);
  assert.equal(h.uflsStage, 0);
  assert.ok(Math.abs(h.servedMw - 30) < 1e-9);
  assert.ok(st.freqHz > 49, `recovered to ${st.freqHz}`);
});

test('uncontrolled evening peak cascades in Nairobi', () => {
  const net = NETWORKS.nairobi;
  const w = fallbackWeather(net);
  const st = S.createGridState(net);
  S.rebalance(st, envAt(net, w, 19.5, 'evening', 0));
  for (let i = 0; i < 400; i++) S.step(st, envAt(net, w, 19.5, 'evening', Math.min(1, i / 40)), 0.1, 0);
  assert.ok(st.metrics.trips > 5 && st.metrics.blackoutMw > 300, `${st.metrics.trips} trips, ${st.metrics.blackoutMw} MW dark`);
});

test('synchro-check refuses to close between islands at different frequencies', () => {
  const st = tiny([node('G', 'BULK_SUB'), node('H', 'BULK_SUB')], [line('T', 'G', 'H', 0.1, 500, { switchClosed: false, isTieLine: true })]);
  S.solveSteady(st, flat);
  st.nodes[1].freqHz = 49.5;
  const r = S.setSwitch(st, 'T', true);
  assert.equal(r.ok, false);
  assert.match(r.reason, /Synchro-check/);
  st.nodes[1].freqHz = 50.05;
  assert.equal(S.setSwitch(st, 'T', true).ok, true);
});

test('faulted equipment stays locked out', () => {
  const st = S.createGridState(NETWORKS.nairobi);
  S.applyFault(st, { feeder: 'DAN-EMB', node: 'NBO-KAR' });
  assert.equal(S.setSwitch(st, 'DAN-EMB', true).ok, false);
  assert.equal(S.setBreaker(st, 'NBO-KAR', true).ok, false);
});

test('SAIDI and SAIFI arithmetic', () => {
  const st = tiny([node('G', 'BULK_SUB'), node('L', 'RESIDENTIAL', { baseMw: 10, customers: 25 }), node('K', 'RESIDENTIAL', { baseMw: 10, customers: 75 })], [line('A', 'G', 'L'), line('B', 'G', 'K')]);
  S.rebalance(st, flat);
  S.setShed(st, 'L', 100);
  for (let i = 0; i < 60; i++) S.step(st, flat, 0.1, 1);
  assert.ok(Math.abs(st.metrics.saidiMin - 15) < 1e-6, '25% of customers out for 60 minutes');
  assert.ok(Math.abs(st.metrics.saifi - 0.25) < 1e-6);
});

test('battery state of charge follows energy and efficiency, and stops at its floor', () => {
  const st = tiny([node('G', 'BULK_SUB'), node('B', 'BESS', { maxCapacityMw: 50, batteryMwh: 100, batterySocPct: 60 }), node('L', 'RESIDENTIAL', { baseMw: 100 })], [line('A', 'G', 'L'), line('C', 'B', 'L')]);
  S.setBess(st, 'B', 47);
  S.rebalance(st, flat);
  for (let i = 0; i < 600; i++) S.step(st, flat, 0.1, 0.1);
  assert.ok(Math.abs(st.nodes[1].batterySocPct - 10) < 0.2, `${st.nodes[1].batterySocPct}`);
  for (let i = 0; i < 600; i++) S.step(st, flat, 0.1, 0.1);
  assert.ok(st.nodes[1].batterySocPct >= S.SOC_MIN - 0.2);
  assert.equal(st.nodes[1].bessMw, 0);
});

test('a battery-only island serves its load and curtails surplus solar', () => {
  const st = tiny([node('B', 'BESS', { maxCapacityMw: 20, batteryMwh: 100, batterySocPct: 99 }), node('V', 'SOLAR_GEN', { maxCapacityMw: 40 }), node('L', 'RESIDENTIAL', { baseMw: 10 })], [line('A', 'B', 'L'), line('C', 'V', 'L')]);
  S.solveSteady(st, { ...flat, solarPu: 1 });
  assert.equal(st.nodes[2].servedMw, 10);
  assert.ok(Math.abs(st.nodes[1].solarMw - 10) < 1e-6);
  assert.ok(Math.abs(st.metrics.solarCurtailedMw - 30) < 1e-6);
});

test('a dead city can be black-started by reclosing a source with load it can carry', () => {
  const st = tiny([node('G', 'BULK_SUB', { maxCapacityMw: 100 }), node('L', 'RESIDENTIAL', { baseMw: 60 })], [line('A', 'G', 'L')]);
  S.rebalance(st, flat);
  S.setBreaker(st, 'G', false);
  run(st, flat, 1);
  assert.equal(st.freqHz, 0);
  S.setBreaker(st, 'G', true);
  run(st, flat, 5);
  assert.ok(Math.abs(st.freqHz - 50) < 0.1);
  assert.equal(st.nodes[1].servedMw, 60);
});

test('every crisis on every grid stays finite for two minutes', () => {
  for (const net of Object.values(NETWORKS)) {
    const w = fallbackWeather(net);
    for (const sc of Object.values(SCENARIOS)) {
      const st = S.createGridState(net);
      S.rebalance(st, envAt(net, w, sc.hour, sc.id, 0));
      if (sc.id === 'fire') S.applyFault(st, { feeder: net.fireFeeder });
      for (let i = 0; i < 1200; i++) S.step(st, envAt(net, w, sc.hour + i / 600, sc.id, 1), 0.1, 0.1);
      for (const [k, v] of Object.entries(st.metrics)) assert.ok(Number.isFinite(v), `${net.id} ${sc.id} ${k} = ${v}`);
      for (const f of st.feeders) assert.ok(Number.isFinite(f.flowMw), f.id);
    }
  }
});

test('after a disturbance, frequency settles at nominal and batteries return to their order', () => {
  const net = NETWORKS.nairobi;
  const st = S.createGridState(net);
  const env = envAt(net, fallbackWeather(net), 13);
  S.rebalance(st, env);
  S.setShed(st, 'NBO-IND', 100);
  run(st, env, 60);
  assert.ok(Math.abs(st.freqHz - 50) < 0.06, `${st.freqHz}`);
  assert.ok(st.nodes.filter((n) => n.type === 'BESS').every((b) => Math.abs(b.bessMw) < 1));
});
