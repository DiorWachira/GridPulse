/**
 * GridPulse: simulation loop, state, crisis drills and UI bindings.
 *
 * Two clocks run here. The protection clock advances in real seconds (dt = 0.1 s), so relays give
 * the operator real time to react. The day clock advances one minute per second times the speed.
 */

import { DEFAULT_NETWORK, NETWORKS } from './data/gridNetworks.js';
import * as solver from './engine/powerFlowSolver.js';
import { applyPlan, needsAttention, peakShave, planIsland, planStabilization } from './engine/gridOptimizer.js';
import { SCENARIOS, envAt, fallbackWeather, fetchWeather } from './engine/weatherCoupler.js';
import { createGridMap } from './map/gridMapRenderer.js';
import { createGuide } from './ui/guide.js';
import { $, createInspector, createLog, createReedMeter, createSpans, createTiles, h } from './ui/panels.js';
import { createScene, drawCrossarm, spangleUrl } from './ui/scene.js';
import { clockText, createStripChart } from './ui/telemetryCharts.js';

const DT = 0.1;
const MAX_CATCHUP_S = 0.3;
const RAMP_S = 4;
const START_MIN = 17 * 60;
const PANEL_MS = 200;

const sim = {
  net: null,
  state: null,
  weather: null,
  minutes: START_MIN,
  speed: 1,
  paused: false,
  scenario: null,
  scenarioStart: 0,
  autopilot: false,
  lastPlan: -99,
  lastShave: -99,
  seenEvent: 0,
  acc: 0,
};

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
document.documentElement.style.setProperty('--spangle', spangleUrl());

const scene = createScene($('scene'));
const reed = createReedMeter();
const tiles = createTiles();
const log = createLog();
const chart = createStripChart({ canvas: $('chart'), tip: $('chartTip') });
const spans = createSpans((f) => select({ feeder: f.id }, { reveal: true, focusMap: true }));
const guide = createGuide({ onBusy: (busy) => document.body.classList.toggle('touring', busy) });
drawCrossarm($('crossarm'));

let map = null;
let weatherToken = 0;

/* ------------------------------------------------------------------ environment */

const hourNow = () => (((sim.minutes / 60) % 24) + 24) % 24;

function env() {
  const ramp = sim.scenario ? Math.min(1, (sim.state.clockS - sim.scenarioStart) / RAMP_S) : 1;
  return envAt(sim.net, sim.weather, hourNow(), sim.scenario, ramp);
}

/** Normal-day projection for the chart: one steady solve every 15 minutes. */
function buildForecast() {
  const pts = [];
  const st = solver.createGridState(sim.net);
  for (let q = 0; q < 96; q++) {
    solver.solveSteady(st, envAt(sim.net, sim.weather, q / 4));
    pts.push({ load: st.metrics.servedMw, bulk: st.metrics.bulkMw, ren: st.metrics.renewableMw });
  }
  return (min) => {
    const x = ((((min / 15) % 96) + 96) % 96);
    const i = Math.floor(x);
    const t = x - i;
    const a = pts[i];
    const b = pts[(i + 1) % 96];
    return { load: a.load + (b.load - a.load) * t, bulk: a.bulk + (b.bulk - a.bulk) * t, ren: a.ren + (b.ren - a.ren) * t };
  };
}

async function loadWeather({ announce = false } = {}) {
  const token = ++weatherToken;
  const net = sim.net;
  const w = await fetchWeather(net);
  if (token !== weatherToken || net !== sim.net) return;
  sim.weather = w;
  chart.configure({ f0: net.f0, forecast: buildForecast() });
  if (!sim.state.events.length && !sim.scenario) {
    solver.rebalance(sim.state, env());
    chart.reset(sim.minutes);
  }
  paintWeather();
  if (announce) toast(w.source === 'live' ? 'Live weather refreshed' : `Weather is simulated: ${w.reason}`);
}

/* ------------------------------------------------------------------ network and drills */

function loadNetwork(id, { minutes = sim.minutes } = {}) {
  sim.net = NETWORKS[id];
  sim.state = solver.createGridState(sim.net);
  sim.weather = fallbackWeather(sim.net, 'loading');
  sim.minutes = minutes;
  sim.scenario = null;
  sim.lastPlan = -99;
  sim.lastShave = -99;
  sim.seenEvent = 0;
  sim.acc = 0;
  solver.rebalance(sim.state, env());
  log.clear();
  scene.build(sim.net);
  reed.build(sim.net.f0);
  chart.configure({ f0: sim.net.f0, forecast: buildForecast() });
  chart.reset(sim.minutes);
  inspector.fillOptions(sim.state);
  map?.setNetwork(sim.net, sim.state);
  select({ node: sim.net.nodes.find((n) => n.type === 'BESS').id });
  for (const b of $('presets').children) b.setAttribute('aria-pressed', String(b.dataset.id === id));
  paintDrills();
  paint();
  saveHash();
  loadWeather();
}

/** Same city, same hour, fresh equipment. */
function resetGrid({ keepLog = false } = {}) {
  sim.state = solver.createGridState(sim.net);
  sim.scenario = null;
  sim.lastPlan = -99;
  sim.lastShave = -99;
  sim.seenEvent = 0;
  solver.rebalance(sim.state, env());
  if (!keepLog) log.clear();
  chart.reset(sim.minutes);
  map?.setNetwork(sim.net, sim.state);
  select(inspector.ref);
  paintDrills();
  paint();
  saveHash();
}

function startDrill(id) {
  if (sim.scenario === id) {
    resetGrid();
    toast('Drill ended. Grid reset.');
    return;
  }
  const sc = SCENARIOS[id];
  sim.minutes = Math.round(sc.hour * 60);
  resetGrid();
  sim.scenario = id;
  sim.scenarioStart = sim.state.clockS;
  solver.rebalance(sim.state, env());
  chart.reset(sim.minutes);
  record('DRILL', sc.title, sc.brief);
  if (id === 'fire') solver.applyFault(sim.state, { feeder: sim.net.fireFeeder });
  if (sim.paused) setPaused(false);
  paintDrills();
  paint();
  saveHash();
}

/* ------------------------------------------------------------------ operator actions */

const record = (kind, text, why) => log.add(clockText(sim.minutes), kind, text, why);

function outcome(r, kind, text, why) {
  if (r.ok) {
    inspector.say('');
    record(kind, text, why);
  } else {
    inspector.say(r.reason);
    record('REFUSED', text, r.reason);
  }
  refreshNow();
}

const act = {
  state: () => sim.state,
  select: (ref) => select(ref, { focusMap: true }),
  breaker(id, closed) {
    const n = solver.nodeById(sim.state, id);
    outcome(solver.setBreaker(sim.state, id, closed), 'OPERATOR', `${closed ? 'Close' : 'Open'} breaker at ${n.name}`);
  },
  feeder(id, closed) {
    outcome(solver.setSwitch(sim.state, id, closed), 'OPERATOR', `${closed ? 'Close' : 'Open'} feeder ${id}`);
  },
  shed(id, pct) {
    const n = solver.nodeById(sim.state, id);
    const warn = n.priorityTier === 1 && pct > 0 ? 'Tier-1 load: the stabilizer would never do this.' : '';
    outcome(solver.setShed(sim.state, id, pct), 'OPERATOR', pct > 0 ? `Shed ${pct}% of ${n.name}` : `Restore ${n.name}`, warn);
  },
  bess(id, mw) {
    solver.setBess(sim.state, id, mw);
    clearTimeout(act.bessTimer);
    act.bessTimer = setTimeout(() => {
      const n = solver.nodeById(sim.state, id);
      record('OPERATOR', `${n.name}: ${mw === 0 ? 'hold' : `${mw > 0 ? 'discharge' : 'charge'} ${Math.abs(mw)} MW`}`);
    }, 500);
  },
  island(id) {
    const r = planIsland(sim.state, env(), id);
    const name = solver.nodeById(sim.state, id).name;
    if (!r.ok) {
      outcome(r, 'ISLAND', `Island a sector around ${name}`);
      return;
    }
    const sheds = r.score.sheds.map(({ i, mw }) => ({ n: r.trial.nodes[i], mw }));
    for (const s of sheds) solver.setShed(sim.state, s.n.id, Math.min(100, Math.ceil((s.mw / s.n.demandMw) * 100) + s.n.shedPct), 'auto');
    for (const f of r.open) solver.setSwitch(sim.state, f, false, 'operator');
    const cost = sheds.length ? ` Shed inside it: ${sheds.map((s) => s.n.name).join(', ')}.` : '';
    outcome({ ok: true }, 'ISLAND', `Island ${r.size} nodes around ${name} by opening ${r.open.join(', ')}`, `Minimum cut, interrupting ${r.value.toFixed(0)} MW.${cost}`);
  },
};

const inspector = createInspector({ act });

/**
 * Select an asset. `reveal` scrolls the inspector into view when it is off screen (a pick on the map
 * on a phone, or from the hottest lines). `focusMap` brings the asset into view on the map when it
 * was picked somewhere else.
 */
function select(ref, { reveal = false, focusMap = false } = {}) {
  if (!ref) return;
  inspector.select(ref, sim.state);
  map?.select(ref, { reveal: focusMap });
  if (reveal) {
    const r = $('inspector').getBoundingClientRect();
    if (r.top > window.innerHeight - 120 || r.bottom < 0) $('inspector').scrollIntoView({ block: 'start', behavior: reducedMotion ? 'auto' : 'smooth' });
  }
}

function stabilize({ auto = false } = {}) {
  const e = env();
  const plan = planStabilization(sim.state, e);
  const refused = applyPlan(sim.state, plan);
  sim.lastPlan = sim.state.clockS;
  for (const l of plan.log) if (!auto || l.kind !== 'HOLD') record(l.kind, l.text, l.why);
  for (const r of refused) record('REFUSED', `${r.action.closed ? 'Close' : 'Open'} ${r.action.id}`, r.reason);
  if (!auto) toast(plan.needed ? `Stabilizer took ${plan.actions.length} action${plan.actions.length === 1 ? '' : 's'}. See the log.` : 'Nothing to do: every limit holds.');
  refreshNow();
}

function setAutopilot(on) {
  sim.autopilot = on;
  $('autopilot').checked = on;
  record('AUTO', on ? 'Auto-pilot on' : 'Auto-pilot off', on ? 'It acts when loading passes 98% or frequency drifts, and shaves the evening peak.' : '');
}

function runAutopilot() {
  const { state } = sim;
  const worst = solver.worstLoading(state).pct;
  const since = state.clockS - sim.lastPlan;
  if (needsAttention(state)) {
    if ((worst > 98 && since >= 1) || since >= 5) stabilize({ auto: true });
    return;
  }
  if (state.clockS - sim.lastShave < 5 || worst > 92) return;
  sim.lastShave = state.clockS;
  for (const b of peakShave(state, env(), hourNow())) {
    const n = solver.nodeById(state, b.id);
    const before = n.bessSetpointMw;
    if (Math.abs(b.mw - before) < 1) continue;
    solver.setBess(state, b.id, b.mw);
    if (Math.abs(b.mw - before) >= 10 || Math.sign(b.mw) !== Math.sign(before)) record('BESS', `${b.name}: ${b.mw === 0 ? 'hold' : `${b.mw > 0 ? 'discharge' : 'charge'} ${Math.abs(b.mw).toFixed(0)} MW`}`, b.why);
  }
}

function setPaused(p) {
  sim.paused = p;
  $('btnPlay').textContent = p ? 'Run' : 'Pause';
}

/** After an action while paused, show its effect at once. */
function refreshNow() {
  if (sim.paused) solver.step(sim.state, env(), 0, 0);
  drainEvents();
  paint();
}

/* ------------------------------------------------------------------ painting */

function drainEvents() {
  for (const e of sim.state.events) {
    if (e.seq <= sim.seenEvent) continue;
    sim.seenEvent = e.seq;
    record(e.level === 'crit' ? 'TRIP' : 'RELAY', e.text);
    if (e.level === 'crit') $('live').textContent = e.text;
  }
}

function paintWeather() {
  const e = env();
  const live = sim.weather.source === 'live';
  const b = (t) => h('b', {}, t);
  const el = $('weather');
  el.className = `wx ${live ? 'live' : ''}`;
  el.replaceChildren(h('span', { class: 'src' }, live ? (e.observed ? 'Live' : 'Live forecast') : sim.weather.reason === 'loading' ? 'Loading weather' : 'Simulated'), h('span', {}, b(`${e.tempC.toFixed(0)} °C`)), h('span', {}, b(`${e.cloudPct.toFixed(0)}%`), ' cloud'), h('span', {}, b(`${e.irradiance.toFixed(0)}`), ' W/m²'));
}

function paintDrills() {
  for (const b of $('drillList').children) b.setAttribute('aria-pressed', String(b.dataset.id === sim.scenario));
}

const people = (n) => `${Math.round(n).toLocaleString()} customer${Math.round(n) === 1 ? '' : 's'}`;

/** One sentence that always says what is wrong and what to do next. */
function situation() {
  const { state } = sim;
  const m = state.metrics;
  const f0 = state.f0;
  const hz = state.freqHz;
  const worst = solver.worstLoading(state);
  const nameOf = (ref) => (ref?.feeder ? ref.feeder : ref?.node ? solver.nodeById(state, ref.node).name : '');
  const timing = [...state.feeders.filter((f) => f.overloadS > 0).map((f) => ({ name: f.id, pct: f.thermalLoadPct, s: f.overloadS })), ...state.nodes.filter((n) => n.overloadS > 0).map((n) => ({ name: n.name, pct: n.thermalPct, s: n.overloadS }))].sort((a, b) => b.s - a.s);
  if (m.servedMw < 1) return ['crit', 'The city is dark.', 'Press Stabilize grid to rebuild it from the equipment that is still healthy.'];
  if (timing.length) {
    const t = timing[0];
    const more = timing.length > 1 ? ` ${timing.length - 1} more line${timing.length > 2 ? 's are' : ' is'} timing too.` : '';
    return ['crit', `${t.name} is at ${t.pct.toFixed(0)}% and trips in ${Math.max(0, solver.RELAY_SECONDS - t.s).toFixed(1)} s.`, `Press Stabilize grid, or shed load it feeds.${more}`];
  }
  if (hz > 0 && hz < f0 * 0.99) return ['crit', `Frequency has fallen to ${hz.toFixed(2)} Hz.`, 'Supply is short. Discharge a battery or shed load, or press Stabilize grid.'];
  if (m.blackoutMw > 1) return ['crit', `${m.blackoutMw.toFixed(0)} MW is dark.`, `${people(m.customersOut)} without full power. Stabilize grid restores what is healthy.`];
  if (worst.pct >= 100) return ['warn', `${nameOf(worst.ref)} is at ${worst.pct.toFixed(0)}% of its rating.`, 'It trips if it passes 105%. Press Stabilize grid to relieve it.'];
  if (m.shedMw > 1) {
    const tier1 = state.nodes.some((n) => n.priorityTier === 1 && solver.LOAD_TYPES.has(n.type) && n.servedMw < n.demandMw - 0.05);
    return ['warn', `Shedding ${m.shedMw.toFixed(0)} MW to keep lines inside their limits.`, `${people(m.customersOut)} on reduced supply. ${tier1 ? 'A Tier-1 load is affected.' : 'Hospitals and water are whole.'}${sim.autopilot ? ' Auto-pilot restores it when limits allow.' : ''}`];
  }
  if (worst.pct >= 90) return ['warn', `${nameOf(worst.ref)} is at ${worst.pct.toFixed(0)}% of its rating.`, 'Close to its limit. Watch it, or press Stabilize grid.'];
  const hint = sim.scenario ? (sim.autopilot ? 'Auto-pilot is holding the drill.' : 'The drill is building. Keep watching the hottest lines.') : 'Start a crisis drill to test it.';
  return ['ok', `Grid steady at ${hz.toFixed(2)} Hz.`, `Hottest line ${nameOf(worst.ref)} at ${Math.round(worst.pct)}%. ${hint}`];
}

let lastSituation = '';
function paintSituation() {
  const [level, title, text] = situation();
  const key = level + title + text;
  if (key === lastSituation) return;
  lastSituation = key;
  $('situation').className = `situation s-${level}`;
  $('sitTitle').textContent = title;
  $('sitText').textContent = text;
}

function paint() {
  const { state } = sim;
  const worst = solver.worstLoading(state).pct;
  tiles.update(state.metrics);
  spans.update(state);
  inspector.update(state);
  scene.update(state, worst);
  paintSituation();
  $('clock').textContent = clockText(sim.minutes);
  if (document.activeElement !== $('scrubber') || !scrubbing) $('scrubber').value = Math.round(sim.minutes) % 1440;
  $('scrubber').setAttribute('aria-valuetext', clockText(sim.minutes));
}

let scrubbing = false;
let lastToast = null;

function toast(text) {
  lastToast?.remove();
  const el = h('div', { class: 'toast' }, text);
  lastToast = el;
  $('toasts').append(el);
  setTimeout(() => el.remove(), 4200);
}

function saveHash() {
  const p = new URLSearchParams({ grid: sim.net.id, t: String(Math.round(sim.minutes) % 1440) });
  if (sim.scenario) p.set('drill', sim.scenario);
  history.replaceState(null, '', `#${p}`);
}

/* ------------------------------------------------------------------ loop */

let last = performance.now();
let lastPanel = 0;
let lastWx = 0;

function tick(now) {
  const real = Math.min(MAX_CATCHUP_S, Math.max(0, (now - last) / 1000));
  last = now;
  if (!sim.paused) {
    sim.acc += real;
    while (sim.acc >= DT) {
      sim.acc -= DT;
      const dtMin = DT * sim.speed;
      sim.minutes = (sim.minutes + dtMin) % (1440 * 1000);
      solver.step(sim.state, env(), DT, dtMin);
      const m = sim.state.metrics;
      chart.push({ min: sim.minutes, load: m.servedMw, bulk: m.bulkMw, ren: m.renewableMw, bess: m.bessMw, hz: sim.state.freqHz });
    }
    // At most one plan per frame, however far the clock had to catch up.
    if (sim.autopilot) runAutopilot();
    drainEvents();
  }
  reed.update(sim.state.freqHz, real);
  map?.frame(now);
  if (now - lastPanel >= PANEL_MS) {
    lastPanel = now;
    paint();
    chart.draw();
  }
  if (now - lastWx >= 1000) {
    lastWx = now;
    paintWeather();
  }
  requestAnimationFrame(tick);
}

/* ------------------------------------------------------------------ wiring */

for (const net of Object.values(NETWORKS)) {
  $('presets').append(h('button', { type: 'button', 'data-id': net.id, 'aria-pressed': 'false', onclick: () => net.id !== sim.net.id && loadNetwork(net.id) }, net.name));
}
for (const sc of Object.values(SCENARIOS)) {
  $('drillList').append(h('button', { type: 'button', class: 'drill', 'data-id': sc.id, 'aria-pressed': 'false', onclick: () => startDrill(sc.id) }, h('time', {}, sc.time), h('strong', {}, sc.title), h('span', { class: 'brief' }, sc.brief), h('span', { class: 'state', 'aria-hidden': 'true' })));
}
for (const b of $('speeds').children) {
  b.addEventListener('click', () => {
    sim.speed = Number(b.dataset.speed);
    for (const x of $('speeds').children) x.setAttribute('aria-pressed', String(x === b));
  });
}

$('btnPlay').addEventListener('click', () => setPaused(!sim.paused));
$('btnStabilize').addEventListener('click', () => stabilize());
$('autopilot').addEventListener('change', (e) => setAutopilot(e.target.checked));
$('btnReset').addEventListener('click', () => {
  resetGrid();
  toast('Grid reset');
});
$('btnHelp').addEventListener('click', () => guide.toggleHelp());
$('weather').addEventListener('click', () => loadWeather({ announce: true }));

async function copy(text, done) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast('The browser blocked the clipboard.');
  }
}
$('btnShare').addEventListener('click', () => {
  saveHash();
  copy(location.href, 'Link copied: city, time and drill');
});
$('btnCopyLog').addEventListener('click', () => copy(log.text(), 'Log copied'));
for (const b of $('logFilter').children) {
  b.addEventListener('click', () => {
    $('log').dataset.filter = b.dataset.filter;
    for (const x of $('logFilter').children) x.setAttribute('aria-pressed', String(x === b));
  });
}

$('scrubber').addEventListener('pointerdown', () => (scrubbing = true));
$('scrubber').addEventListener('pointerup', () => (scrubbing = false));
$('scrubber').addEventListener('input', (e) => {
  sim.minutes = Number(e.target.value);
  solver.rebalance(sim.state, env());
  chart.reset(sim.minutes);
  paint();
  paintWeather();
});
$('scrubber').addEventListener('change', saveHash);

$('btnTable').addEventListener('click', () => {
  const cols = [['Time', (r) => r.time], ['Load MW', (r) => r.load.toFixed(0)], ['Bulk MW', (r) => r.bulk.toFixed(0)], ['Solar MW', (r) => r.ren.toFixed(0)], ['Battery MW', (r) => r.bess.toFixed(0)], ['Hz', (r) => (r.hz > 0 ? r.hz.toFixed(2) : 'dark')]];
  $('table').replaceChildren(h('thead', {}, h('tr', {}, ...cols.map(([c]) => h('th', { scope: 'col' }, c)))), h('tbody', {}, ...chart.rows().map((r) => h('tr', {}, ...cols.map(([, f]) => h('td', {}, f(r)))))));
  $('tableDialog').showModal();
});
for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());

document.addEventListener('keydown', (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey || guide.running) return;
  if (ev.key === '?') {
    ev.preventDefault();
    guide.toggleHelp();
    return;
  }
  if (document.querySelector('dialog[open]') || ev.target.closest('input:not([type=checkbox]), select, textarea')) return;
  const key = ev.key.toLowerCase();
  const ids = Object.keys(SCENARIOS);
  if (key === ' ' && !ev.target.closest('button, [role=switch], a')) {
    ev.preventDefault();
    setPaused(!sim.paused);
  } else if (key === 's') stabilize();
  else if (key === 'a') setAutopilot(!sim.autopilot);
  else if (key === 'f') map?.fit({ animate: true });
  else if (key === 'g') loadNetwork(Object.keys(NETWORKS).find((k) => k !== sim.net.id));
  else if (/^[1-4]$/.test(key)) startDrill(ids[Number(key) - 1]);
});

let resizeTimer = 0;
let lastW = window.innerWidth;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (window.innerWidth !== lastW) map?.fit();
    lastW = window.innerWidth;
    scene.build(sim.net);
    drawCrossarm($('crossarm'));
    paint();
  }, 180);
});

/* ------------------------------------------------------------------ start */

function boot() {
  const p = new URLSearchParams(location.hash.slice(1));
  const id = NETWORKS[p.get('grid')] ? p.get('grid') : DEFAULT_NETWORK;
  const t = Number(p.get('t'));
  const drill = p.get('drill');
  loadNetwork(id, { minutes: p.has('t') && Number.isFinite(t) && t >= 0 && t < 1440 ? t : START_MIN });
  requestAnimationFrame((now) => {
    last = now;
    tick(now);
  });
  if (drill && Object.hasOwn(SCENARIOS, drill)) startDrill(drill);
  createGridMap({ container: $('map'), tip: $('tip'), reducedMotion, onSelect: (o) => select('from' in o ? { feeder: o.id } : { node: o.id }, { reveal: true }) }).then((m) => {
    map = m;
    map.setNetwork(sim.net, sim.state);
    map.select(inspector.ref);
    $('stage').dataset.mode = m.mode;
  });
  guide.offer();
  // Read-only handle for tests and for anyone curious in the console.
  globalThis.gridpulse = Object.freeze({ get state() { return sim.state; }, get minutes() { return sim.minutes; }, get map() { return map?.debug; } });
}

boot();
