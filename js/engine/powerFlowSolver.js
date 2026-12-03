/**
 * GridPulse power-flow and cascade engine.
 *
 * Pure JavaScript with no DOM access, so the same code runs in the browser and under `node --test`.
 *
 * Two clocks:
 *   dtSec: protection clock. Relays, frequency, governors and conductor temperature.
 *   dtMin: day clock. Battery energy, SAIDI/SAIFI, energy not served.
 *
 * DC power flow: for every energised island, P = B·θ, with B built from 1/x and one
 * reference bus at θ = 0. The reduced matrix is symmetric positive definite, so a Cholesky
 * factorisation solves it. Line flow is (θ_from − θ_to) / x.
 *
 * Frequency: df/dt = (P_gen − P_load) / M with M = Σ 2·H·S / f0 for each island.
 */

export const RELAY_PCT = 105;
export const RELAY_SECONDS = 3.0;
export const DROOP = 0.05;
export const GOVERNOR_TAU = 1.2;
export const SCHEDULE_TAU = 8;
export const LOAD_DAMPING = 1.5;
export const INERTIA_H = { BULK_SUB: 5, BESS: 1 };
export const BESS_DROOP = 0.02;
export const BESS_DEADBAND = 0.001;
export const SOC_MIN = 5;
export const SOC_MAX = 98;
export const BESS_EFFICIENCY = 0.94;
export const UFLS_PICKUP = 0.2;
export const SYNC_LIMIT_PU = 0.003;

/** Share of load shed by under-frequency stage 0–5. Tier 1 is never on the scheme. */
export const UFLS_SHED = { 2: [0, 0, 0, 15, 35, 60], 3: [0, 25, 50, 75, 100, 100] };

export const LOAD_TYPES = new Set(['SUBSTATION', 'CRITICAL_LOAD', 'COMMERCIAL', 'RESIDENTIAL']);
const BUS_BREAKER = new Set(['BULK_SUB', 'SUBSTATION']);
const EPS = 1e-6;

/** Stage thresholds as hertz below nominal: 49.0 Hz and down on 50 Hz, 59.3 Hz and down on 60 Hz. */
export function uflsThresholds(f0) {
  const steps = f0 === 60 ? [0.7, 1.0, 1.3, 1.6, 1.9] : [1.0, 1.3, 1.6, 1.9, 2.2];
  return steps.map((s) => f0 - s);
}

/* ------------------------------------------------------------------ state */

export function createGridState(net) {
  const nodes = net.nodes.map((n) => ({
    ...n,
    tripped: false,
    faulted: false,
    overloadS: 0,
    energized: true,
    islandId: 0,
    freqHz: net.f0,
    uflsStage: 0,
    uflsTimer: 0,
    demandMw: 0,
    servedMw: 0,
    rooftopOutMw: 0,
    solarMw: 0,
    solarCurtailedMw: 0,
    bessMw: 0,
    bessSetpointMw: 0,
    schedMw: 0,
    mechMw: 0,
    thermalPct: 0,
    tempC: 40,
    interruptedFrac: 0,
    shedBy: null,
  }));
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const feeders = net.feeders.map((f) => ({
    ...f,
    a: index.get(f.from),
    b: index.get(f.to),
    tripped: false,
    faulted: false,
    overloadS: 0,
    flowMw: 0,
    thermalLoadPct: 0,
    energized: true,
    openedBy: null,
    tempC: 35,
  }));
  return {
    net,
    f0: net.f0,
    nodes,
    feeders,
    index,
    islands: [],
    freqHz: net.f0,
    events: [],
    eventSeq: 0,
    clockS: 0,
    /** Bumped on every solve, so views know when values changed. */
    version: 0,
    metrics: {
      saidiMin: 0,
      saifi: 0,
      ensMwh: 0,
      t1UpMin: 0,
      t1Min: 0,
      tier1UptimePct: 100,
      demandMw: 0,
      servedMw: 0,
      shedMw: 0,
      blackoutMw: 0,
      solarCurtailedMw: 0,
      bulkMw: 0,
      renewableMw: 0,
      bessMw: 0,
      reserveMw: 0,
      reservePct: 0,
      carbonG: 0,
      customersOut: 0,
      customersTotal: nodes.reduce((s, n) => s + (n.customers || 0), 0),
      trips: 0,
    },
  };
}

/** Independent copy for what-if trials. Network data stays shared; runtime fields are copied. */
export function cloneState(state) {
  return {
    ...state,
    nodes: state.nodes.map((n) => ({ ...n })),
    feeders: state.feeders.map((f) => ({ ...f })),
    islands: [],
    events: [],
    metrics: { ...state.metrics },
  };
}

export const nodeById = (state, id) => state.nodes[state.index.get(id)];
export const feederById = (state, id) => state.feeders.find((f) => f.id === id);

export function logEvent(state, level, text, ref = null) {
  state.events.push({ seq: ++state.eventSeq, t: state.clockS, level, text, ref });
  if (state.events.length > 200) state.events.splice(0, state.events.length - 200);
}

/* ----------------------------------------------------------------- demand */

/** Gross demand of a node (MW) for an environment from weatherCoupler.envAt(). */
export function demandFor(node, env) {
  if (!LOAD_TYPES.has(node.type)) return 0;
  const shape = env.curve[node.type] ?? 1;
  const hvac = 1 + (env.hvac[node.type] ?? 0);
  const mult = env.demandMult[node.type] ?? 1;
  const ev = node.baseMw * (node.evShare || 0) * env.evCurve * env.evMult;
  return node.baseMw * shape * hvac * mult + ev;
}

export function effectiveShedPct(node) {
  const ufls = UFLS_SHED[node.priorityTier]?.[node.uflsStage] ?? 0;
  return Math.max(node.shedPct, ufls);
}

/* --------------------------------------------------------------- topology */

export const busInService = (n) => !BUS_BREAKER.has(n.type) || n.breakerClosed;

export function feederActive(state, f) {
  return f.switchClosed && !f.tripped && busInService(state.nodes[f.a]) && busInService(state.nodes[f.b]);
}

function canForm(n) {
  if (!n.breakerClosed) return false;
  return n.type === 'BULK_SUB' || (n.type === 'BESS' && n.batterySocPct > SOC_MIN);
}

/** BFS over closed, in-service feeders. An island is live if it has a source that can form a grid. */
export function findIslands(state) {
  const { nodes, feeders } = state;
  const adj = nodes.map(() => []);
  feeders.forEach((f, k) => {
    if (!feederActive(state, f)) return;
    adj[f.a].push([f.b, k]);
    adj[f.b].push([f.a, k]);
  });
  const seen = new Array(nodes.length).fill(false);
  const islands = [];
  for (let s = 0; s < nodes.length; s++) {
    if (seen[s]) continue;
    seen[s] = true;
    const queue = [s];
    const members = [];
    const edgeSet = new Set();
    while (queue.length) {
      const i = queue.shift();
      members.push(i);
      for (const [j, k] of adj[i]) {
        edgeSet.add(k);
        if (!seen[j]) {
          seen[j] = true;
          queue.push(j);
        }
      }
    }
    const formers = members.filter((i) => busInService(nodes[i]) && canForm(nodes[i]));
    const bulk = formers.filter((i) => nodes[i].type === 'BULK_SUB');
    islands.push({ id: islands.length, members, edges: [...edgeSet], formers, bulk, live: formers.length > 0, freqHz: state.f0 });
  }
  return islands;
}

/* ------------------------------------------------------------ linear solve */

/** Cholesky factor L of a symmetric positive-definite matrix (array of rows), or null if singular. */
export function cholesky(A) {
  const n = A.length;
  const L = A.map((r) => Float64Array.from(r));
  for (let j = 0; j < n; j++) {
    let d = L[j][j];
    for (let k = 0; k < j; k++) d -= L[j][k] * L[j][k];
    if (!(d > 1e-12)) return null;
    const dj = Math.sqrt(d);
    L[j][j] = dj;
    for (let i = j + 1; i < n; i++) {
      let v = L[i][j];
      for (let k = 0; k < j; k++) v -= L[i][k] * L[j][k];
      L[i][j] = v / dj;
    }
  }
  return L;
}

/** Solve L·Lᵀ·x = b by forward and back substitution. */
export function cholSolve(L, b) {
  const n = b.length;
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let v = b[i];
    for (let k = 0; k < i; k++) v -= L[i][k] * y[k];
    y[i] = v / L[i][i];
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let v = y[i];
    for (let k = i + 1; k < n; k++) v -= L[k][i] * x[k];
    x[i] = v / L[i][i];
  }
  return x;
}

/** Solve A·x = b for symmetric positive-definite A. Returns null if singular. */
export function choleskySolve(A, b) {
  const L = cholesky(A);
  return L && cholSolve(L, b);
}

/** Reduced susceptance matrix of an island, with the first member as the reference bus. */
export function islandMatrix(state, island) {
  const pos = new Map(island.members.map((i, k) => [i, k - 1]));
  const n = island.members.length - 1;
  const B = Array.from({ length: n }, () => new Float64Array(n));
  for (const k of island.edges) {
    const f = state.feeders[k];
    const y = 1 / f.impedance;
    const i = pos.get(f.a);
    const j = pos.get(f.b);
    if (i >= 0) B[i][i] += y;
    if (j >= 0) B[j][j] += y;
    if (i >= 0 && j >= 0) {
      B[i][j] -= y;
      B[j][i] -= y;
    }
  }
  return { B, pos, n };
}

/** Factorise an island's matrix once, for many flow solves on the same switching. */
export function factorIsland(state, island) {
  const { B, pos, n } = islandMatrix(state, island);
  return { L: n > 0 ? cholesky(B) : null, pos, n };
}

/** DC load flow for one island. `inj` is MW per node index and must sum to zero over the island. */
export function dcFlow(state, island, inj, factor = factorIsland(state, island)) {
  const { L, pos, n } = factor;
  const p = new Float64Array(n);
  for (let k = 1; k < island.members.length; k++) p[k - 1] = inj[island.members[k]];
  const theta = n > 0 ? L && cholSolve(L, p) : new Float64Array(0);
  const flows = new Map();
  for (const k of island.edges) {
    const f = state.feeders[k];
    const i = pos.get(f.a);
    const j = pos.get(f.b);
    const ti = i >= 0 && theta ? theta[i] : 0;
    const tj = j >= 0 && theta ? theta[j] : 0;
    flows.set(k, (ti - tj) / f.impedance);
  }
  return flows;
}

/* --------------------------------------------------------- injections/flow */

function setDemands(state, env) {
  for (const n of state.nodes) {
    n.demandMw = demandFor(n, env);
    n.solarAvailMw = n.type === 'SOLAR_GEN' ? n.maxCapacityMw * env.solarPu : 0;
    n.rooftopAvailMw = (n.rooftopMw || 0) * env.solarPu;
  }
}

function refreshIslands(state) {
  const islands = findIslands(state);
  for (const isl of islands) {
    let w = 0;
    let wf = 0;
    for (const i of isl.formers) {
      const n = state.nodes[i];
      const weight = (INERTIA_H[n.type] || 0) * n.maxCapacityMw;
      const f = n.energized ? n.freqHz : state.f0;
      w += weight;
      wf += weight * f;
    }
    // A dead section picked up by a source: its governors start at the load they pick up.
    isl.coldStart = isl.bulk.length > 0 && isl.bulk.every((i) => !state.nodes[i].energized);
    isl.freqHz = isl.live && w > 0 ? wf / w : 0;
    isl.inertiaMws = (2 * w) / state.f0;
    for (const i of isl.members) {
      const n = state.nodes[i];
      n.islandId = isl.id;
      n.energized = isl.live && busInService(n);
      n.freqHz = isl.freqHz;
    }
  }
  state.islands = islands;
}

function bessLimits(n) {
  if (n.type !== 'BESS' || !n.breakerClosed) return [0, 0];
  const lo = n.batterySocPct >= SOC_MAX ? 0 : -n.maxCapacityMw;
  const hi = n.batterySocPct <= SOC_MIN ? 0 : n.maxCapacityMw;
  return [lo, hi];
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Fill served load, solar and battery output for an island. Returns its totals. */
function dispatchIsland(state, isl, { steady }) {
  const { nodes, f0 } = state;
  const t = { load: 0, solar: 0, rooftop: 0, bess: 0, bessSet: 0, cap: 0, bessLo: 0, bessHi: 0 };
  const dfPu = (isl.freqHz - f0) / f0;
  for (const i of isl.members) {
    const n = nodes[i];
    const on = isl.live && busInService(n);
    const connected = on && n.breakerClosed;
    n.servedMw = connected && LOAD_TYPES.has(n.type) ? n.demandMw * (1 - effectiveShedPct(n) / 100) : 0;
    n.rooftopOutMw = connected ? n.rooftopAvailMw : 0;
    n.solarMw = connected && n.type === 'SOLAR_GEN' ? n.solarAvailMw : 0;
    n.solarCurtailedMw = n.type === 'SOLAR_GEN' ? n.solarAvailMw - n.solarMw : 0;
    if (n.type === 'BESS') {
      const [lo, hi] = connected ? bessLimits(n) : [0, 0];
      let p = clamp(n.bessSetpointMw, lo, hi);
      t.bessSet += p;
      if (!steady && isl.bulk.length && Math.abs(dfPu) > BESS_DEADBAND) {
        const excess = dfPu - Math.sign(dfPu) * BESS_DEADBAND;
        p = clamp(p - (excess / BESS_DROOP) * n.maxCapacityMw, lo, hi);
      }
      n.bessMw = p;
      t.bess += p;
      t.bessLo += lo;
      t.bessHi += hi;
    }
    if (n.type === 'BULK_SUB') {
      if (connected) t.cap += n.maxCapacityMw;
      else {
        n.mechMw = 0;
        n.schedMw = 0;
      }
    }
    t.load += n.servedMw;
    t.solar += n.solarMw;
    t.rooftop += n.rooftopOutMw;
  }
  if (!isl.live) return t;

  if (!isl.bulk.length) {
    // Microgrid: batteries form the grid and follow net load inside their limits.
    const need = t.load - t.solar - t.rooftop;
    const p = clamp(need, t.bessLo, t.bessHi);
    const span = need >= 0 ? t.bessHi : -t.bessLo;
    for (const i of isl.members) {
      const n = nodes[i];
      if (n.type !== 'BESS') continue;
      const [lo, hi] = bessLimits(n);
      const lim = need >= 0 ? hi : -lo;
      n.bessMw = span > EPS ? (p * lim) / span : 0;
    }
    t.bess = p;
    let surplus = p - need;
    if (surplus > EPS) {
      for (const i of isl.members) {
        const n = nodes[i];
        const cut = Math.min(surplus, n.solarMw);
        n.solarMw -= cut;
        n.solarCurtailedMw += cut;
        t.solar -= cut;
        surplus -= cut;
        const cutRoof = Math.min(surplus, n.rooftopOutMw);
        n.rooftopOutMw -= cutRoof;
        t.rooftop -= cutRoof;
        surplus -= cutRoof;
      }
    }
  }
  return t;
}

function setBulkSteady(state, isl, t) {
  const need = t.load - t.solar - t.rooftop - t.bess;
  const share = t.cap > 0 ? clamp(need / t.cap, 0, 1) : 0;
  for (const i of isl.bulk) {
    const n = state.nodes[i];
    n.schedMw = share * n.maxCapacityMw;
    n.mechMw = n.schedMw;
  }
}

/** Net injections that sum to zero: any imbalance is carried by the island's inertia. */
function injections(state, isl) {
  const inj = new Float64Array(state.nodes.length);
  let sum = 0;
  let w = 0;
  for (const i of isl.members) {
    const n = state.nodes[i];
    const p = (n.type === 'BULK_SUB' && n.breakerClosed ? n.mechMw : 0) + n.solarMw + n.rooftopOutMw + (n.type === 'BESS' ? n.bessMw : 0) - n.servedMw;
    inj[i] = p;
    sum += p;
  }
  for (const i of isl.formers) w += (INERTIA_H[state.nodes[i].type] || 0) * state.nodes[i].maxCapacityMw;
  if (w > 0) {
    for (const i of isl.formers) inj[i] -= (sum * (INERTIA_H[state.nodes[i].type] || 0) * state.nodes[i].maxCapacityMw) / w;
  }
  return { inj, imbalance: sum };
}

function applyFlows(state) {
  for (const f of state.feeders) {
    f.flowMw = 0;
    f.thermalLoadPct = 0;
    f.energized = false;
  }
  const through = new Float64Array(state.nodes.length);
  for (const isl of state.islands) {
    if (!isl.live) continue;
    const { inj, imbalance } = injections(state, isl);
    isl.imbalanceMw = imbalance;
    const flows = dcFlow(state, isl, inj);
    for (const [k, mw] of flows) {
      const f = state.feeders[k];
      f.flowMw = mw;
      f.thermalLoadPct = (Math.abs(mw) / f.thermalLimitMw) * 100;
      f.energized = true;
      through[mw >= 0 ? f.b : f.a] += Math.abs(mw);
    }
    for (const i of isl.members) {
      if (inj[i] > 0) through[i] += inj[i];
    }
  }
  state.nodes.forEach((n, i) => {
    n.throughputMw = n.energized ? through[i] : 0;
    let mw = 0;
    if (n.type === 'SUBSTATION') mw = n.throughputMw;
    else if (n.type === 'BULK_SUB') mw = n.mechMw;
    else if (n.type === 'SOLAR_GEN') mw = n.solarMw;
    else if (n.type === 'BESS') mw = Math.abs(n.bessMw);
    else mw = n.servedMw;
    n.thermalPct = n.maxCapacityMw > 0 && n.energized ? (mw / n.maxCapacityMw) * 100 : 0;
  });
}

/** Steady-state solve at the current switching. Frequency is set to nominal wherever supply is adequate. */
export function solveSteady(state, env) {
  state.version += 1;
  setDemands(state, env);
  refreshIslands(state);
  for (const isl of state.islands) {
    const t = dispatchIsland(state, isl, { steady: true });
    if (isl.live) {
      setBulkSteady(state, isl, t);
      const gen = isl.bulk.reduce((s, i) => s + state.nodes[i].mechMw, 0) + t.solar + t.rooftop + t.bess;
      isl.deficitMw = Math.max(0, t.load - gen);
      isl.totals = t;
    } else {
      isl.deficitMw = 0;
      isl.totals = t;
    }
  }
  applyFlows(state);
  updateInstantMetrics(state);
  return state;
}

/** Re-dispatch to nominal frequency, for example after the time-of-day scrubber moves. */
export function rebalance(state, env) {
  solveSteady(state, env);
  for (const isl of state.islands) {
    if (!isl.live) continue;
    for (const i of isl.members) state.nodes[i].freqHz = state.f0;
    isl.freqHz = state.f0;
  }
  state.freqHz = systemFrequency(state);
}

/** Frequency of the island that serves the most load. Zero in a total blackout. */
export function systemFrequency(state) {
  let best = null;
  let bestLoad = -1;
  for (const isl of state.islands) {
    if (!isl.live) continue;
    const load = isl.members.reduce((s, i) => s + state.nodes[i].servedMw, 0);
    if (load > bestLoad) {
      bestLoad = load;
      best = isl;
    }
  }
  return best && bestLoad > EPS ? best.freqHz : 0;
}

/* ------------------------------------------------------------------ dynamics */

function stepFrequency(state, isl, t, dt) {
  const { f0 } = state;
  const gen = isl.bulk.reduce((s, i) => s + state.nodes[i].mechMw, 0) + t.solar + t.rooftop + t.bess;
  const damp = 1 + (LOAD_DAMPING * (isl.freqHz - f0)) / f0;
  const load = t.load * damp;
  if (isl.bulk.length) {
    isl.freqHz += (dt * (gen - load)) / isl.inertiaMws;
    const dfPu = (isl.freqHz - f0) / f0;
    // Schedules follow the battery's order, not its droop response, so frequency settles at nominal.
    const need = t.load - t.solar - t.rooftop - t.bessSet;
    const share = t.cap > 0 ? clamp(need / t.cap, 0, 1) : 0;
    for (const i of isl.bulk) {
      const n = state.nodes[i];
      n.schedMw += ((share * n.maxCapacityMw - n.schedMw) * dt) / SCHEDULE_TAU;
      const target = clamp(n.schedMw - (dfPu / DROOP) * n.maxCapacityMw, 0, n.maxCapacityMw);
      n.mechMw += ((target - n.mechMw) * dt) / GOVERNOR_TAU;
    }
  } else {
    // Inverter-formed microgrid: stiff while inside limits, falls at a bounded rate when short.
    const deficit = t.load - gen;
    if (deficit > 0.05) isl.freqHz -= dt * clamp((deficit / Math.max(1, t.bessHi)) * 4, 0.2, 4);
    else isl.freqHz += (f0 - isl.freqHz) * Math.min(1, dt / 0.8);
  }
  for (const i of isl.members) state.nodes[i].freqHz = isl.freqHz;
}

function stepUfls(state, isl, dt) {
  const thresholds = uflsThresholds(state.f0);
  let announced = 0;
  for (const i of isl.members) {
    const n = state.nodes[i];
    if (!UFLS_SHED[n.priorityTier] || !LOAD_TYPES.has(n.type) || n.uflsStage >= thresholds.length) continue;
    if (isl.freqHz < thresholds[n.uflsStage]) {
      n.uflsTimer += dt;
      if (n.uflsTimer >= UFLS_PICKUP - EPS) {
        n.uflsStage += 1;
        n.uflsTimer = 0;
        announced = Math.max(announced, n.uflsStage);
      }
    } else n.uflsTimer = 0;
  }
  if (announced) logEvent(state, 'warn', `Under-frequency relays operated: stage ${announced} at ${isl.freqHz.toFixed(2)} Hz. Tier-1 loads are not on the scheme.`);
}

function checkCollapse(state, isl) {
  const { f0 } = state;
  if (!isl.live || (isl.freqHz > f0 * 0.94 && isl.freqHz < f0 * 1.04)) return false;
  for (const i of isl.formers) {
    const n = state.nodes[i];
    n.breakerClosed = false;
    n.tripped = true;
    n.mechMw = 0;
    n.schedMw = 0;
    n.bessMw = 0;
    state.metrics.trips += 1;
  }
  logEvent(state, 'crit', `Island collapsed at ${isl.freqHz.toFixed(2)} Hz. ${isl.formers.length} source${isl.formers.length === 1 ? '' : 's'} disconnected.`);
  return true;
}

function stepRelays(state, dt) {
  let tripped = false;
  for (const f of state.feeders) {
    if (f.energized && f.thermalLoadPct > RELAY_PCT) {
      f.overloadS += dt;
      if (f.overloadS >= RELAY_SECONDS - EPS) {
        f.tripped = true;
        f.overloadS = 0;
        state.metrics.trips += 1;
        tripped = true;
        logEvent(state, 'crit', `${f.id} tripped on overload at ${f.thermalLoadPct.toFixed(0)}% of rating. Its load moves to parallel paths.`, { feeder: f.id });
      }
    } else f.overloadS = 0;
  }
  for (const n of state.nodes) {
    if (n.type === 'BULK_SUB' || n.type === 'BESS' || n.type === 'SOLAR_GEN') continue;
    if (n.energized && n.breakerClosed && n.thermalPct > RELAY_PCT) {
      n.overloadS += dt;
      if (n.overloadS >= RELAY_SECONDS - EPS) {
        n.tripped = true;
        n.breakerClosed = false;
        n.overloadS = 0;
        state.metrics.trips += 1;
        tripped = true;
        logEvent(state, 'crit', `${n.name} transformer tripped at ${n.thermalPct.toFixed(0)}% of rating.`, { node: n.id });
      }
    } else n.overloadS = 0;
  }
  return tripped;
}

function stepTemperatures(state, env, dt) {
  for (const f of state.feeders) {
    const target = env.tempC + 45 * (f.thermalLoadPct / 100) ** 2;
    f.tempC += (target - f.tempC) * Math.min(1, dt / 6);
  }
  for (const n of state.nodes) {
    const target = env.tempC + 60 * (n.thermalPct / 100) ** 1.6;
    n.tempC += (target - n.tempC) * Math.min(1, dt / 12);
  }
}

function stepEnergy(state, dtMin) {
  if (dtMin <= 0) return;
  const m = state.metrics;
  for (const n of state.nodes) {
    if (n.type === 'BESS' && n.batteryMwh > 0) {
      const mwh = (n.bessMw * dtMin) / 60;
      const stored = mwh >= 0 ? mwh / BESS_EFFICIENCY : mwh * BESS_EFFICIENCY;
      n.batterySocPct = clamp(n.batterySocPct - (stored / n.batteryMwh) * 100, 0, 100);
    }
    if (!LOAD_TYPES.has(n.type) || n.demandMw <= EPS) continue;
    const frac = clamp(1 - n.servedMw / n.demandMw, 0, 1);
    const customers = n.customers || 0;
    m.saidiMin += (customers * frac * dtMin) / m.customersTotal;
    m.ensMwh += ((n.demandMw - n.servedMw) * dtMin) / 60;
    if (n.priorityTier === 1) {
      m.t1Min += dtMin;
      m.t1UpMin += dtMin * (1 - frac);
    }
  }
  m.tier1UptimePct = m.t1Min > 0 ? (m.t1UpMin / m.t1Min) * 100 : 100;
}

/** SAIFI counts interruptions when they begin, whatever the day clock is doing. */
function stepInterruptions(state) {
  const m = state.metrics;
  for (const n of state.nodes) {
    if (!LOAD_TYPES.has(n.type) || n.demandMw <= EPS) continue;
    const frac = clamp(1 - n.servedMw / n.demandMw, 0, 1);
    if (frac > n.interruptedFrac + 0.005) m.saifi += ((n.customers || 0) * (frac - n.interruptedFrac)) / m.customersTotal;
    n.interruptedFrac = frac;
  }
}

function updateInstantMetrics(state) {
  const m = state.metrics;
  let demand = 0;
  let served = 0;
  let blackout = 0;
  let curtailed = 0;
  let bulk = 0;
  let renewable = 0;
  let bess = 0;
  let cap = 0;
  let carbon = 0;
  let out = 0;
  for (const n of state.nodes) {
    demand += n.demandMw;
    served += n.servedMw;
    if (LOAD_TYPES.has(n.type)) {
      if (!n.energized || !n.breakerClosed) blackout += n.demandMw;
      if (n.demandMw > EPS) out += (n.customers || 0) * clamp(1 - n.servedMw / n.demandMw, 0, 1);
    }
    curtailed += n.solarCurtailedMw;
    renewable += n.solarMw + n.rooftopOutMw;
    if (n.type === 'BESS') bess += n.bessMw;
    if (n.type === 'BULK_SUB' && n.breakerClosed) {
      bulk += n.mechMw;
      cap += n.maxCapacityMw;
      carbon += n.mechMw * (n.carbonG || 0);
    }
  }
  const supply = bulk + renewable + Math.max(0, bess);
  Object.assign(m, {
    demandMw: demand,
    servedMw: served,
    blackoutMw: blackout,
    shedMw: Math.max(0, demand - served - blackout),
    solarCurtailedMw: curtailed,
    bulkMw: bulk,
    renewableMw: renewable,
    bessMw: bess,
    reserveMw: Math.max(0, cap - bulk),
    reservePct: served > EPS ? (Math.max(0, cap - bulk) / served) * 100 : 0,
    carbonG: supply > EPS ? (carbon + renewable * 41) / supply : 0,
    customersOut: out,
  });
}

/**
 * Advance the simulation. dtSec is the protection clock, dtMin the day clock.
 * Returns { trips } so the caller can react to new outages.
 */
export function step(state, env, dtSec, dtMin) {
  state.clockS += dtSec;
  state.version += 1;
  setDemands(state, env);
  refreshIslands(state);
  for (const isl of state.islands) {
    const t = dispatchIsland(state, isl, { steady: false });
    isl.totals = t;
    if (!isl.live) continue;
    if (isl.coldStart) setBulkSteady(state, isl, t);
    stepFrequency(state, isl, t, dtSec);
    stepUfls(state, isl, dtSec);
  }
  const before = state.metrics.trips;
  let changed = false;
  for (const isl of state.islands) changed = checkCollapse(state, isl) || changed;
  if (changed) {
    refreshIslands(state);
    for (const isl of state.islands) isl.totals = dispatchIsland(state, isl, { steady: false });
  }
  applyFlows(state);
  if (stepRelays(state, dtSec)) {
    refreshIslands(state);
    for (const isl of state.islands) isl.totals = dispatchIsland(state, isl, { steady: false });
    applyFlows(state);
  }
  stepTemperatures(state, env, dtSec);
  updateInstantMetrics(state);
  stepInterruptions(state);
  stepEnergy(state, dtMin);
  state.freqHz = systemFrequency(state);
  return { trips: state.metrics.trips - before };
}

/* ------------------------------------------------------------ operator actions */

/** Open or close a feeder switch. Closing is refused on a faulted line or across unsynchronised islands. */
export function setSwitch(state, feederId, closed, by = 'operator') {
  const f = feederById(state, feederId);
  if (!f) return { ok: false, reason: `Unknown feeder ${feederId}` };
  if (!closed) {
    f.switchClosed = false;
    f.openedBy = by;
    f.overloadS = 0;
    return { ok: true };
  }
  if (f.faulted) return { ok: false, reason: `${f.id} is faulted and locked out.` };
  const a = state.nodes[f.a];
  const b = state.nodes[f.b];
  if (a.energized && b.energized && a.islandId !== b.islandId && Math.abs(a.freqHz - b.freqHz) > SYNC_LIMIT_PU * state.f0) {
    return { ok: false, reason: `Synchro-check refused ${f.id}: ${a.freqHz.toFixed(2)} Hz against ${b.freqHz.toFixed(2)} Hz.` };
  }
  f.switchClosed = true;
  f.openedBy = null;
  f.tripped = false;
  f.overloadS = 0;
  return { ok: true };
}

/** Open or close a node's circuit breaker. */
export function setBreaker(state, nodeId, closed) {
  const n = nodeById(state, nodeId);
  if (!n) return { ok: false, reason: `Unknown node ${nodeId}` };
  if (closed && n.faulted) return { ok: false, reason: `${n.name} is faulted and locked out.` };
  n.breakerClosed = closed;
  n.overloadS = 0;
  if (closed) n.tripped = false;
  return { ok: true };
}

/** Manual load shed, 0–100 %. Setting it also resets the node's under-frequency relay. */
export function setShed(state, nodeId, pct, by = 'operator') {
  const n = nodeById(state, nodeId);
  if (!n || !LOAD_TYPES.has(n.type)) return { ok: false, reason: 'Only load nodes can be shed.' };
  n.shedPct = clamp(Number(pct) || 0, 0, 100);
  n.shedBy = n.shedPct > 0 ? by : null;
  n.uflsStage = 0;
  n.uflsTimer = 0;
  return { ok: true };
}

/** Battery setpoint in MW: positive discharges, negative charges. Clamped to the C-rate limit. */
export function setBess(state, nodeId, mw) {
  const n = nodeById(state, nodeId);
  if (!n || n.type !== 'BESS') return { ok: false, reason: 'Not a battery.' };
  n.bessSetpointMw = clamp(Number(mw) || 0, -n.maxCapacityMw, n.maxCapacityMw);
  return { ok: true };
}

/** Put a permanent fault on a feeder or node: it trips and stays locked out. */
export function applyFault(state, ref) {
  if (ref.feeder) {
    const f = feederById(state, ref.feeder);
    f.faulted = true;
    f.tripped = true;
    logEvent(state, 'crit', `${f.id} faulted and locked out.`, ref);
  }
  if (ref.node) {
    const n = nodeById(state, ref.node);
    n.faulted = true;
    n.tripped = true;
    n.breakerClosed = false;
    logEvent(state, 'crit', `${n.name} faulted and locked out.`, ref);
  }
  state.metrics.trips += 1;
}

/** Worst thermal loading across feeders and transformers. */
export function worstLoading(state) {
  let pct = 0;
  let ref = null;
  for (const f of state.feeders) if (f.energized && f.thermalLoadPct > pct) (pct = f.thermalLoadPct), (ref = { feeder: f.id });
  for (const n of state.nodes) {
    if (n.type === 'BULK_SUB' || n.type === 'BESS' || n.type === 'SOLAR_GEN') continue;
    if (n.energized && n.thermalPct > pct) (pct = n.thermalPct), (ref = { node: n.id });
  }
  return { pct, ref };
}
