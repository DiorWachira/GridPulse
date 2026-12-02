import test from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../../js/data/gridNetworks.js';

const TYPES = new Set(['BULK_SUB', 'SUBSTATION', 'SOLAR_GEN', 'BESS', 'CRITICAL_LOAD', 'COMMERCIAL', 'RESIDENTIAL']);
const NODE_KEYS = ['id', 'name', 'code', 'type', 'priorityTier', 'coords', 'baseMw', 'maxCapacityMw', 'batteryMwh', 'batterySocPct', 'breakerClosed', 'shedPct'];
const FEEDER_KEYS = ['id', 'from', 'to', 'voltageKv', 'thermalLimitMw', 'impedance', 'coords', 'switchClosed', 'isTieLine'];

test('presets have the specified size and nominal frequency', () => {
  const { nairobi, sanfrancisco } = NETWORKS;
  assert.deepEqual([nairobi.nodes.length, nairobi.feeders.length, nairobi.f0], [26, 38, 50]);
  assert.deepEqual([sanfrancisco.nodes.length, sanfrancisco.feeders.length, sanfrancisco.f0], [24, 35, 60]);
});

for (const net of Object.values(NETWORKS)) {
  test(`${net.id}: schema, unique ids and valid endpoints`, () => {
    const ids = new Set(net.nodes.map((n) => n.id));
    assert.equal(ids.size, net.nodes.length);
    assert.equal(new Set(net.feeders.map((f) => f.id)).size, net.feeders.length);
    for (const n of net.nodes) {
      for (const k of NODE_KEYS) assert.ok(k in n, `${n.id} has ${k}`);
      assert.ok(TYPES.has(n.type) && [1, 2, 3].includes(n.priorityTier), n.id);
      const [[w, s], [e, nn]] = net.bounds;
      assert.ok(n.coords[0] >= w && n.coords[0] <= e && n.coords[1] >= s && n.coords[1] <= nn, `${n.id} is on the map`);
    }
    for (const f of net.feeders) {
      for (const k of FEEDER_KEYS) assert.ok(k in f, `${f.id} has ${k}`);
      assert.ok(ids.has(f.from) && ids.has(f.to) && f.from !== f.to, f.id);
      assert.ok(f.impedance > 0 && f.thermalLimitMw > 0 && f.thermalLimitMw < 2000, f.id);
      assert.equal(f.switchClosed, !f.isTieLine, 'ties are normally open');
    }
    assert.ok(net.feeders.some((f) => f.id === net.fireFeeder && f.voltageKv >= 220), 'fire drill names a 220 kV class circuit');
  });

  test(`${net.id}: connected with every tie open, with Tier-1 load and batteries`, () => {
    const adj = new Map(net.nodes.map((n) => [n.id, []]));
    net.feeders.filter((f) => !f.isTieLine).forEach((f) => (adj.get(f.from).push(f.to), adj.get(f.to).push(f.from)));
    const seen = new Set([net.nodes[0].id]);
    const q = [...seen];
    while (q.length) for (const j of adj.get(q.shift())) if (!seen.has(j)) (seen.add(j), q.push(j));
    assert.equal(seen.size, net.nodes.length);
    assert.ok(net.nodes.filter((n) => n.type === 'CRITICAL_LOAD').every((n) => n.priorityTier === 1));
    assert.equal(net.nodes.filter((n) => n.type === 'BESS').length, 2);
  });
}
