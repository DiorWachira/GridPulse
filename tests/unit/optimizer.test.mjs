import test from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../../js/data/gridNetworks.js';
import { envAt, fallbackWeather, SCENARIOS } from '../../js/engine/weatherCoupler.js';
import * as S from '../../js/engine/powerFlowSolver.js';
import * as O from '../../js/engine/gridOptimizer.js';

test('linear programme finds a known optimum', () => {
  const r = O.solveLpMin([2, 3], [[1, 1], [1, 0], [0, 1]], [10, 2, 3]);
  assert.ok(Math.abs(r.value - 23) < 1e-6, `${r.value}`);
  assert.ok(Math.abs(r.x[0] - 7) < 1e-6 && Math.abs(r.x[1] - 3) < 1e-6);
});

test('linear programme reports infeasible', () => {
  assert.equal(O.solveLpMin([1], [[1], [-1]], [5, -3]), null);
});

test('minimum cut matches a hand-worked graph', () => {
  const r = O.minCut(4, [{ u: 0, v: 1, cap: 3, key: 'a' }, { u: 0, v: 2, cap: 2, key: 'b' }, { u: 1, v: 3, cap: 2, key: 'c' }, { u: 2, v: 3, cap: 4, key: 'd' }, { u: 1, v: 2, cap: 1, key: 'e' }], 0, 3);
  assert.equal(r.value, 5);
  assert.deepEqual(r.cut.sort(), ['a', 'b']);
});

function drill(net, sc, { from, seconds }) {
  const w = fallbackWeather(net);
  const st = S.createGridState(net);
  S.rebalance(st, envAt(net, w, sc.hour, sc.id, 0));
  if (sc.id === 'fire') S.applyFault(st, { feeder: net.fireFeeder });
  let last = -10;
  for (let i = 0; i < seconds * 10; i++) {
    const t = i / 10;
    const env = envAt(net, w, sc.hour + t / 60, sc.id, Math.min(1, t / 4));
    S.step(st, env, 0.1, 0.1);
    if (t >= from && i % 10 === 0 && O.needsAttention(st) && (S.worstLoading(st).pct > 98 || t - last >= 5)) {
      last = t;
      const plan = O.planStabilization(st, env);
      for (const a of plan.actions) if (a.type === 'shed') assert.notEqual(S.nodeById(st, a.id).priorityTier, 1, 'a plan never sheds Tier 1');
      O.applyPlan(st, plan);
    }
  }
  return st;
}

for (const net of Object.values(NETWORKS)) {
  for (const sc of Object.values(SCENARIOS)) {
    test(`${net.id} ${sc.id}: prompt stabilizer prevents the cascade and keeps Tier 1 whole`, () => {
      const st = drill(net, sc, { from: 1, seconds: 60 });
      assert.equal(st.metrics.trips, sc.id === 'fire' ? 1 : 0);
      assert.ok(S.worstLoading(st).pct < 100, `${S.worstLoading(st).pct}`);
      assert.ok(Math.abs(st.freqHz - net.f0) < 0.15);
      assert.equal(st.metrics.tier1UptimePct, 100);
    });
  }
  test(`${net.id}: late stabilizer rebuilds a collapsed city`, () => {
    const st = drill(net, SCENARIOS.fire, { from: 30, seconds: 100 });
    assert.ok(st.metrics.servedMw / st.metrics.demandMw > 0.95, `${st.metrics.servedMw} of ${st.metrics.demandMw}`);
    assert.ok(Math.abs(st.freqHz - net.f0) < 0.15);
  });
}

test('nothing to do on a calm day', () => {
  const net = NETWORKS.nairobi;
  const st = S.createGridState(net);
  const env = envAt(net, fallbackWeather(net), 13);
  S.rebalance(st, env);
  const p = O.planStabilization(st, env);
  assert.equal(p.needed, false);
  assert.equal(p.log[0].kind, 'HOLD');
});

test('planning never changes the live grid', () => {
  const net = NETWORKS.nairobi;
  const st = S.createGridState(net);
  const env = envAt(net, fallbackWeather(net), 19.5, 'evening');
  S.rebalance(st, env);
  const snap = JSON.stringify([st.nodes, st.feeders]);
  O.planStabilization(st, env);
  assert.equal(JSON.stringify([st.nodes, st.feeders]), snap);
});

test('operator sheds survive a plan', () => {
  const net = NETWORKS.nairobi;
  const st = S.createGridState(net);
  const env = envAt(net, fallbackWeather(net), 19.5, 'evening');
  S.rebalance(st, env);
  S.setShed(st, 'NBO-EAS', 50);
  O.applyPlan(st, O.planStabilization(st, env));
  assert.ok(S.nodeById(st, 'NBO-EAS').shedPct >= 50);
});

test('minimum-cut island around a battery holds its Tier-1 load', () => {
  const net = NETWORKS.nairobi;
  const st = S.createGridState(net);
  const env = envAt(net, fallbackWeather(net), 2);
  S.rebalance(st, env);
  const r = O.planIsland(st, env, 'NBO-DGB');
  assert.equal(r.ok, true, r.reason);
  const b = S.nodeById(r.trial, 'NBO-DGB');
  const h = S.nodeById(r.trial, 'NBO-KNH');
  assert.equal(b.islandId, h.islandId);
  assert.notEqual(b.islandId, S.nodeById(r.trial, 'NBO-DAN').islandId);
  assert.equal(h.energized, true);
});

test('an isolated Tier-1 load is reported, not hidden', () => {
  const net = NETWORKS.nairobi;
  const st = S.createGridState(net);
  const env = envAt(net, fallbackWeather(net), 13);
  S.applyFault(st, { feeder: 'KAR-NGW' });
  S.rebalance(st, env);
  const p = O.planStabilization(st, env);
  assert.ok(p.log.some((l) => l.kind === 'TIER 1' && l.text.includes('Ngong Water')));
});

test('peak shaving charges at midday, discharges in the evening and respects C-rate', () => {
  const net = NETWORKS.sanfrancisco;
  const w = fallbackWeather(net);
  for (const [h, sign] of [[12, -1], [19.5, 1], [3, 0]]) {
    const st = S.createGridState(net);
    const env = envAt(net, w, h);
    S.rebalance(st, env);
    for (const b of O.peakShave(st, env, h)) {
      assert.equal(Math.sign(b.mw), sign, `${b.name} at ${h}`);
      assert.ok(Math.abs(b.mw) <= S.nodeById(st, b.id).maxCapacityMw);
    }
  }
});
