/**
 * GridPulse stabilizer: battery dispatch, tie-switching, linear load-shed optimisation and
 * minimum-cut islanding. Every plan is built on a clone of the grid and carries its own reasons.
 *
 * Tier-1 loads are never variables in the shed problem, so no plan can shed them.
 */

import {
  BESS_EFFICIENCY,
  LOAD_TYPES,
  SOC_MAX,
  SOC_MIN,
  busInService,
  cloneState,
  dcFlow,
  factorIsland,
  nodeById,
  setBess,
  setBreaker,
  setShed,
  setSwitch,
  solveSteady,
  worstLoading,
} from './powerFlowSolver.js';

/** Plans aim below the rating, so a relay timer at 105% never starts. */
export const PLAN_LIMIT = 0.97;
/** Cost per MW shed, before the customer-density term. */
export const SHED_WEIGHT = { 2: 4, 3: 1 };
/** Cost per MW left in blackout. */
export const BLACKOUT_WEIGHT = { 1: 1000, 2: 12, 3: 6 };
/** Below this share of nominal frequency, battery sectors are islanded without waiting. */
export const EMERGENCY_PU = 0.975;
/** Under-frequency relays may be reset above this share of nominal frequency. */
export const UFLS_RESET_PU = 0.992;
const ELASTIC_COST = 5000;
const EPS = 1e-7;

/* ------------------------------------------------------------------ linear programme */

/**
 * Minimise c·x subject to A·x ≥ b and x ≥ 0, with c ≥ 0, by the dual simplex method.
 * The all-slack basis is dual-feasible because c ≥ 0. Returns { x, value } or null if infeasible.
 */
export function solveLpMin(c, A, b) {
  const m = A.length;
  const n = c.length;
  const w = n + m + 1;
  const T = [];
  for (let i = 0; i < m; i++) {
    const row = new Float64Array(w);
    for (let j = 0; j < n; j++) row[j] = -A[i][j];
    row[n + i] = 1;
    row[w - 1] = -b[i];
    T.push(row);
  }
  const z = new Float64Array(w);
  for (let j = 0; j < n; j++) z[j] = c[j];
  const basis = Array.from({ length: m }, (_, i) => n + i);
  for (let iter = 0; iter < 2000; iter++) {
    let r = -1;
    let worst = -EPS;
    for (let i = 0; i < m; i++) {
      if (T[i][w - 1] < worst) {
        worst = T[i][w - 1];
        r = i;
      }
    }
    if (r < 0) {
      const x = new Float64Array(n);
      basis.forEach((col, i) => {
        if (col < n) x[col] = T[i][w - 1];
      });
      return { x, value: x.reduce((s, v, j) => s + v * c[j], 0) };
    }
    let q = -1;
    let best = Infinity;
    for (let j = 0; j < w - 1; j++) {
      if (T[r][j] < -EPS) {
        const ratio = z[j] / -T[r][j];
        if (ratio < best - 1e-12) {
          best = ratio;
          q = j;
        }
      }
    }
    if (q < 0) return null;
    const piv = T[r][q];
    for (let j = 0; j < w; j++) T[r][j] /= piv;
    for (let i = 0; i < m; i++) {
      if (i === r || Math.abs(T[i][q]) < 1e-14) continue;
      const k = T[i][q];
      for (let j = 0; j < w; j++) T[i][j] -= k * T[r][j];
    }
    const kz = z[q];
    if (kz !== 0) for (let j = 0; j < w; j++) z[j] -= kz * T[r][j];
    basis[r] = q;
  }
  return null;
}

/* ------------------------------------------------------------------ minimum cut */

/**
 * Edmonds–Karp minimum s–t cut on an undirected graph. edges: [{ u, v, cap, key }].
 * Returns { value, cut: [key], sinkSide: Set }.
 */
export function minCut(n, edges, s, t) {
  const arcs = [];
  const adj = Array.from({ length: n }, () => []);
  for (const e of edges) {
    adj[e.u].push(arcs.length);
    arcs.push({ to: e.v, cap: e.cap });
    adj[e.v].push(arcs.length);
    arcs.push({ to: e.u, cap: e.cap });
  }
  let value = 0;
  for (;;) {
    const prev = new Array(n).fill(-1);
    const seen = new Array(n).fill(false);
    seen[s] = true;
    const q = [s];
    while (q.length && !seen[t]) {
      const u = q.shift();
      for (const a of adj[u]) {
        const { to, cap } = arcs[a];
        if (!seen[to] && cap > 1e-9) {
          seen[to] = true;
          prev[to] = a;
          q.push(to);
        }
      }
    }
    if (!seen[t]) {
      const sinkSide = new Set();
      for (let i = 0; i < n; i++) if (!seen[i]) sinkSide.add(i);
      const cut = edges.filter((e) => seen[e.u] !== seen[e.v]).map((e) => e.key);
      return { value, cut, sinkSide };
    }
    let flow = Infinity;
    for (let v = t; v !== s; v = arcs[prev[v] ^ 1].to) flow = Math.min(flow, arcs[prev[v]].cap);
    for (let v = t; v !== s; v = arcs[prev[v] ^ 1].to) {
      arcs[prev[v]].cap -= flow;
      arcs[prev[v] ^ 1].cap += flow;
    }
    value += flow;
  }
}

/* ------------------------------------------------------------------ shed optimisation */

const connected = (n) => n.energized && n.breakerClosed;

/**
 * Cheapest load shed for one live island, as a linear programme on DC power-transfer factors.
 * Elastic columns keep it feasible; their total is the overload no shed can remove.
 */
function shedIsland(state, isl) {
  const { nodes, feeders } = state;
  const vars = isl.members.filter((i) => {
    const n = nodes[i];
    return LOAD_TYPES.has(n.type) && n.priorityTier > 1 && connected(n) && n.servedMw > 0.01;
  });
  const n = vars.length;
  const rows = [];
  const rhs = [];
  const names = [];
  const push = (coef, b, name) => {
    rows.push(coef);
    rhs.push(b);
    names.push(name);
  };
  const t = isl.totals;

  // How a MW of shed load is taken off the sources: pro rata to capability.
  const share = new Map();
  if (isl.bulk.length) for (const i of isl.bulk) share.set(i, nodes[i].maxCapacityMw / t.cap);
  else for (const i of isl.formers) share.set(i, nodes[i].maxCapacityMw / isl.formers.reduce((s, k) => s + nodes[k].maxCapacityMw, 0));

  const factor = factorIsland(state, isl);
  const sens = vars.map((v) => {
    const inj = new Float64Array(nodes.length);
    inj[v] += 1;
    for (const [i, w] of share) inj[i] -= w;
    return dcFlow(state, isl, inj, factor);
  });

  for (const k of isl.edges) {
    const f = feeders[k];
    const lim = f.thermalLimitMw * PLAN_LIMIT;
    const S = sens.map((m) => m.get(k) || 0);
    const reach = S.reduce((s, v, j) => s + Math.abs(v) * nodes[vars[j]].servedMw, 0);
    if (f.flowMw + reach > lim) push(S.map((v) => -v), f.flowMw - lim, f.id);
    if (-f.flowMw + reach > lim) push(S, -f.flowMw - lim, f.id);
  }
  for (const i of isl.members) {
    const node = nodes[i];
    const lim = node.maxCapacityMw * PLAN_LIMIT;
    const j = vars.indexOf(i);
    if (node.type === 'SUBSTATION' && busInService(node)) {
      const coef = new Array(n).fill(0);
      for (const k of isl.edges) {
        const f = feeders[k];
        if (f.a !== i && f.b !== i) continue;
        const sg = Math.sign(f.flowMw) * 0.5;
        sens.forEach((m, v) => (coef[v] += sg * (m.get(k) || 0)));
      }
      if (j >= 0) coef[j] -= 0.5;
      push(coef.map((v) => -v), node.throughputMw - lim, `${node.name} transformer`);
    } else if (j >= 0 && node.servedMw > lim) {
      const coef = new Array(n).fill(0);
      coef[j] = 1;
      push(coef, node.servedMw - lim, `${node.name} transformer`);
    }
  }
  const firm = isl.bulk.length ? t.cap * 0.985 + t.solar + t.rooftop + t.bess : t.bessHi * 0.92 + t.solar + t.rooftop;
  if (t.load > firm) push(new Array(n).fill(1), t.load - firm, 'the supply shortfall');

  const limitRows = rows.length;
  const c = vars.map((i) => {
    const node = nodes[i];
    const density = (node.customers || 0) / Math.max(1, node.demandMw) / 1500;
    return SHED_WEIGHT[node.priorityTier] * (1 + density);
  });
  const A = rows.map((r, k) => {
    const full = new Float64Array(n + limitRows);
    r.forEach((v, j) => (full[j] = v));
    full[n + k] = 1;
    return full;
  });
  vars.forEach((i, j) => {
    const full = new Float64Array(n + limitRows);
    full[j] = -1;
    A.push(full);
    rhs.push(-nodes[i].servedMw);
  });
  const cost = [...c, ...new Array(limitRows).fill(ELASTIC_COST)];
  const sol = rows.length ? solveLpMin(cost, A, rhs) : { x: new Float64Array(n), value: 0 };
  if (!sol) return { sheds: [], residual: Infinity, cost: Infinity };
  let residual = 0;
  for (let k = 0; k < limitRows; k++) residual += sol.x[n + k];
  const sheds = [];
  let shedCost = 0;
  vars.forEach((i, j) => {
    if (sol.x[j] > 0.02) {
      // The tight limit this shed moves most is the reason given in the log.
      let relieves = '';
      let most = 0.02;
      rows.forEach((r, k) => {
        const lhs = r.reduce((s, v, q) => s + v * sol.x[q], sol.x[n + k]);
        if (lhs - rhs[k] < 0.05 && r[j] > most) {
          most = r[j];
          relieves = names[k];
        }
      });
      sheds.push({ i, mw: sol.x[j], relieves });
      shedCost += sol.x[j] * c[j];
    }
  });
  return { sheds, residual, cost: shedCost };
}

const violated = (state, isl) =>
  isl.deficitMw > 0.01 ||
  isl.edges.some((k) => state.feeders[k].thermalLoadPct > PLAN_LIMIT * 100 + 0.5) ||
  isl.members.some((i) => {
    const n = state.nodes[i];
    return LOAD_TYPES.has(n.type) && n.energized && n.thermalPct > PLAN_LIMIT * 100 + 0.5;
  }) ||
  (!isl.bulk.length && isl.totals.load > isl.totals.bessHi * 0.92 + isl.totals.solar + isl.totals.rooftop + 0.01);

/** Solve a trial grid, add the cheapest shed, and price what is left in blackout. */
export function evaluate(state, env) {
  solveSteady(state, env);
  let cost = 0;
  let residual = 0;
  const sheds = [];
  for (const isl of state.islands) {
    if (!isl.live || !violated(state, isl)) continue;
    const r = shedIsland(state, isl);
    sheds.push(...r.sheds);
    cost += r.cost;
    residual += r.residual;
  }
  let tier1Dark = 0;
  for (const n of state.nodes) {
    if (!LOAD_TYPES.has(n.type) || connected(n)) continue;
    cost += n.demandMw * (BLACKOUT_WEIGHT[n.priorityTier] || 1);
    if (n.priorityTier === 1) tier1Dark += n.demandMw;
  }
  return { cost: cost + residual * ELASTIC_COST, residual, sheds, tier1Dark };
}

/* ------------------------------------------------------------------ planning */

const fmt = (mw) => `${Math.abs(mw) < 9.95 ? mw.toFixed(1) : mw.toFixed(0)} MW`;

const shedTotal = (score) => score.sheds.reduce((s, x) => s + x.mw, 0);

/** What a change buys, measured as the shed the grid would still need. */
function gain(was, now) {
  const a = shedTotal(was) + was.residual;
  const b = shedTotal(now) + now.residual;
  if (b < a - 0.05) return `Shed still needed falls from ${fmt(a)} to ${fmt(b)}.`;
  return `Dark or restricted load costs less: ${Math.round(was.cost)} to ${Math.round(now.cost)} on the priority scale.`;
}

/**
 * Keep sheds the operator set by hand and release earlier automatic ones so they can be re-planned.
 * Under-frequency relays are only reset once frequency has recovered, or they would operate again.
 */
function clearAutomaticSheds(st) {
  for (const n of st.nodes) {
    if (!n.energized || n.freqHz > st.f0 * UFLS_RESET_PU) {
      n.uflsStage = 0;
      n.uflsTimer = 0;
    }
    if (n.shedBy !== 'operator') n.shedPct = 0;
  }
}

/** Copy, change, score. A mutate that returns false cancels the trial. */
function tryChange(base, env, mutate) {
  const trial = cloneState(base);
  if (mutate(trial) === false) return null;
  const score = evaluate(trial, env);
  return { trial, score };
}

/**
 * Find a minimum-power cut that separates a battery-backed sector from the bulk sources.
 * Capacity of each line is the power it carries, so the cut interrupts as little as possible.
 */
export function planIsland(state, env, bessId) {
  const st = cloneState(state);
  clearAutomaticSheds(st);
  solveSteady(st, env);
  const b = st.index.get(bessId);
  const bess = st.nodes[b];
  if (!bess || bess.type !== 'BESS' || !bess.breakerClosed || bess.batterySocPct <= SOC_MIN) {
    return { actions: [], ok: false, reason: 'This battery cannot form an island: it is open or empty.' };
  }
  const home = st.islands.find((i) => i.members.includes(b));
  if (!home?.bulk.length) return { actions: [], ok: false, reason: 'This battery is already running as an island.' };

  // Grow a connected sector outward from the battery until it is full. Tier 1 joins first.
  const budget = bess.maxCapacityMw * 0.92;
  let used = 0;
  const seeds = new Set([b]);
  const firm = (i) => (LOAD_TYPES.has(st.nodes[i].type) ? st.nodes[i].servedMw * (st.nodes[i].priorityTier === 1 ? 1 : 0.4) : 0);
  for (;;) {
    const rim = new Set();
    for (const k of home.edges) {
      const f = st.feeders[k];
      if (seeds.has(f.a) !== seeds.has(f.b)) rim.add(seeds.has(f.a) ? f.b : f.a);
    }
    const next = [...rim]
      .filter((i) => st.nodes[i].type !== 'BULK_SUB' && used + firm(i) <= budget)
      .sort((x, y) => (st.nodes[x].priorityTier === 1 ? 0 : 1) - (st.nodes[y].priorityTier === 1 ? 0 : 1) || firm(x) - firm(y))[0];
    if (next === undefined) break;
    used += firm(next);
    seeds.add(next);
  }
  if (seeds.size < 2) return { actions: [], ok: false, reason: `${bess.name} has no load nearby to form a sector with.` };
  const N = st.nodes.length;
  const S = N;
  const T = N + 1;
  const edges = home.edges.map((k) => {
    const f = st.feeders[k];
    return { u: f.a, v: f.b, cap: Math.abs(f.flowMw) + 0.5, key: f.id };
  });
  for (const i of home.bulk) edges.push({ u: S, v: i, cap: 1e9, key: null });
  for (const i of seeds) edges.push({ u: i, v: T, cap: 1e9, key: null });
  const { cut, sinkSide, value } = minCut(N + 2, edges, S, T);
  const open = cut.filter(Boolean);
  const r = tryChange(st, env, (t) => open.forEach((id) => setSwitch(t, id, false, 'auto')));
  const tier1Lost = r.score.tier1Dark > evaluate(st, env).tier1Dark + 0.01;
  if (tier1Lost) return { actions: [], ok: false, reason: 'Every minimum cut around this battery would isolate a Tier-1 load.' };
  return { ok: true, trial: r.trial, score: r.score, open, value, size: home.members.filter((i) => sinkSide.has(i)).length };
}

/**
 * Build a stabilisation plan. Order: batteries, tie-switches, restoration, shed optimisation, islanding.
 * Returns { needed, actions, log, before, after }.
 */
export function planStabilization(state, env) {
  const log = [];
  const actions = [];
  const note = (kind, text, why) => log.push({ kind, text, why });

  let work = cloneState(state);
  clearAutomaticSheds(work);
  // A battery left on a manual setpoint is re-planned from zero, so its relief is measured fairly.
  let best = evaluate(work, env);
  const before = { worst: worstLoading(state).pct, served: work.metrics.servedMw, tier1Dark: best.tier1Dark, cost: best.cost };
  const improve = (cand, margin) => cand && cand.score.cost < best.cost - margin;

  // 0. Frequency is collapsing: cut Tier-1 sectors free on battery before the sources disconnect.
  const emergency = new Set();
  for (const n of state.nodes) {
    if (n.type !== 'BESS' || !n.energized || !n.breakerClosed || n.freqHz > state.f0 * EMERGENCY_PU) continue;
    const isl = planIsland(work, env, n.id);
    if (!isl.ok) continue;
    work = isl.trial;
    best = evaluate(work, env);
    emergency.add(n.id);
    actions.push({ type: 'island', id: n.id, open: isl.open });
    isl.open.forEach((id) => actions.push({ type: 'switch', id, closed: false, by: 'auto' }));
    note('ISLAND', `Island ${isl.size} nodes around ${n.name} by opening ${isl.open.join(', ')}`, `Frequency is ${n.freqHz.toFixed(2)} Hz and falling. The minimum cut interrupts ${fmt(isl.value)} and keeps the sector on battery.`);
  }

  // 1. Batteries, up to their C-rate.
  if (best.cost > 0.5) {
    for (const n of work.nodes) {
      if (n.type !== 'BESS' || !n.energized || !n.breakerClosed) continue;
      const from = n.bessSetpointMw;
      let pick = null;
      for (const k of [0, 0.25, 0.5, 0.75, 1, -0.5]) {
        const mw = k * n.maxCapacityMw;
        if (mw > 0 && n.batterySocPct <= SOC_MIN) continue;
        if (mw < 0 && n.batterySocPct >= SOC_MAX) continue;
        if (Math.abs(mw - from) < 0.5) continue;
        const cand = tryChange(work, env, (t) => setBess(t, n.id, mw));
        if (improve(cand, 0.4 + Math.abs(mw) * 0.002) && (!pick || cand.score.cost < pick.score.cost - 0.2)) pick = { ...cand, mw };
      }
      if (!pick) continue;
      const was = best;
      work = pick.trial;
      best = pick.score;
      actions.push({ type: 'bess', id: n.id, mw: pick.mw });
      note('BESS', `${n.name}: ${pick.mw === 0 ? 'stop' : `${pick.mw > 0 ? 'discharge' : 'charge'} ${fmt(Math.abs(pick.mw))}`}`, `${gain(was, best)} Battery at ${n.batterySocPct.toFixed(0)}%.`);
    }
  }

  // 2. Tie-switches, best first.
  for (let round = 0; round < 3 && best.cost > 0.5; round++) {
    let pick = null;
    for (const f of work.feeders) {
      if (!f.isTieLine || f.faulted || f.tripped) continue;
      const cand = tryChange(work, env, (t) => setSwitch(t, f.id, !f.switchClosed).ok);
      if (improve(cand, Math.max(0.5, best.cost * 0.01)) && (!pick || cand.score.cost < pick.score.cost)) pick = { ...cand, f };
    }
    if (!pick) break;
    const was = best;
    work = pick.trial;
    best = pick.score;
    const closing = !pick.f.switchClosed;
    actions.push({ type: 'switch', id: pick.f.id, closed: closing });
    note('TIE', `${closing ? 'Close' : 'Open'} tie-switch ${pick.f.id}`, `${closing ? 'Adds a parallel path.' : 'Stops a loop flow.'} ${gain(was, best)}`);
  }

  // 3. Put back healthy equipment that tripped, sources first, when it makes nothing worse.
  const lost = (f) => !f.faulted && ((f.tripped && f.switchClosed) || (!f.switchClosed && !f.isTieLine && f.openedBy === 'auto'));
  if (!emergency.size && work.feeders.filter(lost).length + work.nodes.filter((n) => n.tripped && !n.faulted).length > 1) {
    // Often the cheapest state is simply everything healthy back in service at once.
    let pick = null;
    for (const normalTies of [false, true]) {
      const done = [];
      const cand = tryChange(work, env, (t) => {
        for (const n of t.nodes) if (n.tripped && !n.faulted && setBreaker(t, n.id, true).ok) done.push({ type: 'breaker', id: n.id, closed: true });
        for (const f of t.feeders) {
          if (lost(f)) {
            if (setSwitch(t, f.id, true).ok) done.push({ type: 'switch', id: f.id, closed: true });
          } else if (normalTies && f.isTieLine && f.switchClosed) {
            setSwitch(t, f.id, false, 'auto');
            done.push({ type: 'switch', id: f.id, closed: false, by: 'auto' });
          }
        }
      });
      if (improve(cand, 0.5) && (!pick || cand.score.cost < pick.score.cost)) pick = { ...cand, done };
    }
    if (pick) {
      const was = best;
      work = pick.trial;
      best = pick.score;
      actions.push(...pick.done);
      note('RECLOSE', `Restore ${pick.done.filter((a) => a.closed).map((a) => (a.type === 'breaker' ? nodeById(work, a.id).name : a.id)).join(', ')}`, `All of it tripped on overload, not on a fault. ${gain(was, best)}`);
    }
  }
  const rank = { BULK_SUB: 0, BESS: 1, SUBSTATION: 2 };
  const deadNodes = work.nodes.filter((n) => n.tripped && !n.faulted).sort((x, y) => (rank[x.type] ?? 3) - (rank[y.type] ?? 3));
  for (const n of deadNodes) {
    const cand = tryChange(work, env, (t) => setBreaker(t, n.id, true).ok);
    if (!cand || cand.score.cost > best.cost + 0.01) continue;
    work = cand.trial;
    best = cand.score;
    actions.push({ type: 'breaker', id: n.id, closed: true });
    note('RECLOSE', `Reclose ${n.name}`, 'It tripped on overload, not on a fault, and the trial solve stays inside limits.');
  }
  for (let pass = 0; pass < 2; pass++) {
    for (const f0 of emergency.size ? [] : work.feeders.filter(lost)) {
      const cand = tryChange(work, env, (t) => setSwitch(t, f0.id, true).ok);
      if (!cand || cand.score.cost > best.cost + 0.01) continue;
      work = cand.trial;
      best = cand.score;
      actions.push({ type: 'switch', id: f0.id, closed: true });
      note('RECLOSE', `Reclose feeder ${f0.id}`, f0.tripped ? 'It tripped on overload, not on a fault, and the trial solve stays inside limits.' : 'The island it separated can rejoin: both sides are in step.');
    }
  }

  // Some lines only help together: one alone moves the overload somewhere else.
  const stuck = emergency.size ? [] : work.feeders.filter(lost).map((f) => f.id);
  if (best.cost > 0.5 && stuck.length > 1 && stuck.length <= 6) {
    let pick = null;
    for (let i = 0; i < stuck.length; i++) {
      for (let j = i + 1; j < stuck.length; j++) {
        const ids = [stuck[i], stuck[j]];
        const cand = tryChange(work, env, (t) => ids.every((id) => setSwitch(t, id, true).ok));
        if (improve(cand, 0.5) && (!pick || cand.score.cost < pick.score.cost)) pick = { ...cand, ids };
      }
    }
    if (pick) {
      const was = best;
      work = pick.trial;
      best = pick.score;
      pick.ids.forEach((id) => actions.push({ type: 'switch', id, closed: true }));
      note('RECLOSE', `Reclose ${pick.ids.join(' and ')} together`, `Either one alone moves the overload. ${gain(was, best)}`);
    }
  }

  // 4. Minimum-cut islanding, only when shedding alone leaves overload behind or costs more.
  if (best.residual > 0.05 || best.sheds.length) {
    let pick = null;
    for (const n of work.nodes) {
      if (n.type !== 'BESS' || emergency.has(n.id) || !n.energized || !n.breakerClosed) continue;
      const isl = planIsland(work, env, n.id);
      if (isl.ok && isl.score.cost < best.cost - 5 && (!pick || isl.score.cost < pick.score.cost)) pick = { ...isl, n };
    }
    if (pick) {
      actions.push({ type: 'island', id: pick.n.id, open: pick.open });
      pick.open.forEach((id) => actions.push({ type: 'switch', id, closed: false, by: 'auto' }));
      note('ISLAND', `Island ${pick.size} nodes around ${pick.n.name} by opening ${pick.open.join(', ')}`, `Minimum cut: it interrupts only ${fmt(pick.value)} and lowers the total cost of the plan.`);
      work = pick.trial;
      best = pick.score;
    } else if (best.residual > 0.05) {
      note('ISLAND', 'No minimum cut lowers the cost', 'Every battery-backed sector was tried. Staying connected serves more load.');
    }
  }

  // 5. Surgical shed. Re-solve on the true network and repeat if the linear estimate was short.
  const targets = new Map();
  const reasons = new Map();
  for (let pass = 0; pass < 4; pass++) {
    const trial = cloneState(work);
    for (const [id, pct] of targets) setShed(trial, id, pct, 'auto');
    const r = evaluate(trial, env);
    if (!r.sheds.length) break;
    for (const { i, mw, relieves } of r.sheds) {
      const n = trial.nodes[i];
      if (relieves && !reasons.has(n.id)) reasons.set(n.id, relieves);
      const already = n.demandMw - n.servedMw;
      const pct = Math.min(100, Math.ceil(((already + mw) / Math.max(0.01, n.demandMw)) * 100));
      targets.set(n.id, Math.max(pct, targets.get(n.id) || 0));
    }
  }
  for (const [id, pct] of targets) setShed(work, id, pct, 'auto');
  solveSteady(work, env);

  const sheds = [];
  for (const n of state.nodes) {
    if (!LOAD_TYPES.has(n.type) || n.priorityTier === 1) continue;
    const w = nodeById(work, n.id);
    // Small releases wait until they are worth a switching operation.
    const drop = n.shedPct - w.shedPct;
    if (n.uflsStage === w.uflsStage && drop > 0 && drop < 6 && w.shedPct > 0) setShed(work, n.id, n.shedPct, n.shedBy);
    const changed = Math.abs(w.shedPct - n.shedPct) > 0.4 || n.uflsStage > w.uflsStage;
    if (!changed) continue;
    actions.push({ type: 'shed', id: n.id, pct: w.shedPct, by: w.shedPct > 0 ? w.shedBy || 'auto' : 'auto' });
    sheds.push({ n, pct: w.shedPct, mw: (w.demandMw * w.shedPct) / 100, up: w.shedPct > n.shedPct });
  }
  for (const s of sheds.filter((x) => x.pct > 0).sort((a, b) => b.mw - a.mw)) {
    note('SHED', `${s.n.name}: shed ${s.pct}% (${fmt(s.mw)})`, `Tier ${s.n.priorityTier}. Cheapest way to relieve ${reasons.get(s.n.id) || 'the binding limit'}.`);
  }
  const restored = sheds.filter((x) => x.pct === 0).map((x) => x.n.name);
  if (restored.length) note('RESTORE', `Restore full supply: ${restored.join(', ')}`, 'Every limit holds without this shed.');

  for (const n of work.nodes) {
    if (n.priorityTier === 1 && LOAD_TYPES.has(n.type) && !connected(n)) {
      note('TIER 1', `${n.name} is cut off`, 'No healthy path or battery can reach it. It was not shed; its supply line is out.');
    }
  }

  const after = { worst: worstLoading(work).pct, served: work.metrics.servedMw, tier1Dark: best.tier1Dark, residual: best.residual };
  if (after.worst > 105) note('LIMIT', `Worst loading stays at ${Math.round(after.worst)}%`, 'Remaining flow feeds Tier-1 load, which is never shed.');
  if (!actions.length) note('HOLD', 'No action needed', `Worst loading ${Math.round(before.worst)}%, all limits hold.`);
  return { needed: actions.length > 0, actions, log, before, after, schedules: work.nodes.filter((n) => n.type === 'BULK_SUB').map((n) => [n.id, n.schedMw]) };
}

/** Apply a plan to the live grid. Sheds and openings go first so that closing never overloads. */
export function applyPlan(state, plan) {
  const order = { bess: 0, shed: 1, island: 2, switch: 3, breaker: 4 };
  const refused = [];
  const seq = [...plan.actions].sort((a, b) => {
    const oa = a.type === 'switch' && !a.closed ? 1.5 : a.type === 'breaker' && a.closed ? 2.5 : order[a.type];
    const ob = b.type === 'switch' && !b.closed ? 1.5 : b.type === 'breaker' && b.closed ? 2.5 : order[b.type];
    return oa - ob;
  });
  for (const a of seq) {
    let r = { ok: true };
    if (a.type === 'bess') r = setBess(state, a.id, a.mw);
    else if (a.type === 'shed') r = setShed(state, a.id, a.pct, a.by);
    else if (a.type === 'switch') r = setSwitch(state, a.id, a.closed, a.by || 'auto');
    else if (a.type === 'breaker') r = setBreaker(state, a.id, a.closed);
    if (!r.ok) refused.push({ action: a, reason: r.reason });
  }
  // A dispatch instruction: schedules move at once, governors still take their time to follow.
  for (const [id, mw] of plan.schedules) {
    const n = nodeById(state, id);
    if (n.breakerClosed) n.schedMw = mw;
  }
  return refused;
}

/** True when the grid has something for the autopilot to fix or release. */
export function needsAttention(state) {
  if (worstLoading(state).pct > 98) return true;
  for (const isl of state.islands) {
    if (isl.live && isl.members.some((i) => LOAD_TYPES.has(state.nodes[i].type)) && Math.abs(isl.freqHz - state.f0) > 0.006 * state.f0) return true;
  }
  return (
    state.nodes.some((n) => (n.tripped && !n.faulted) || n.uflsStage > 0 || (n.shedPct > 0 && n.shedBy === 'auto')) ||
    state.feeders.some((f) => !f.faulted && (f.tripped || (!f.switchClosed && !f.isTieLine && f.openedBy === 'auto')))
  );
}

/**
 * Peak-shaving schedule. Charges on the midday solar surplus and spreads the stored energy
 * over 18:00–21:30. Each setpoint is cut back until the network stays inside its limits.
 */
export function peakShave(state, env, hour) {
  const out = [];
  const work = cloneState(state);
  for (const n of work.nodes) {
    if (n.type !== 'BESS' || !n.breakerClosed || !n.energized) continue;
    let mw = 0;
    let why = 'Holding charge for the evening.';
    if (hour >= 9.5 && hour < 15.5) {
      const room = ((95 - n.batterySocPct) / 100) * n.batteryMwh;
      mw = room > 0 ? -Math.min(n.maxCapacityMw, room / BESS_EFFICIENCY / Math.max(0.5, 15.5 - hour)) : 0;
      why = 'Charging on the midday solar surplus.';
    } else if (hour >= 18 && hour < 21.5) {
      const energy = ((n.batterySocPct - 12) / 100) * n.batteryMwh * BESS_EFFICIENCY;
      mw = energy > 0 ? Math.min(n.maxCapacityMw, energy / Math.max(0.5, 21.5 - hour)) : 0;
      why = 'Shaving the evening peak.';
    }
    for (let k = 0; k < 4 && Math.abs(mw) > 0.5; k++) {
      setBess(work, n.id, mw);
      solveSteady(work, env);
      if (worstLoading(work).pct <= PLAN_LIMIT * 100) break;
      mw /= 2;
      if (k === 3) mw = 0;
    }
    setBess(work, n.id, mw);
    out.push({ id: n.id, name: n.name, mw: Math.round(mw * 10) / 10, why });
  }
  return out;
}

