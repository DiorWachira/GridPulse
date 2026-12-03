/**
 * Instrument panels: reed meter, metric tiles, sag spans, asset inspector and decision log.
 * Text always goes in through textContent; SVG markup is built from numbers only.
 */

import { LOAD_TYPES, effectiveShedPct } from '../engine/powerFlowSolver.js';
import { band, feederOut, nodeDark } from '../map/gridMapRenderer.js';
import { insulator, spanPath } from './scene.js';

export const $ = (id) => document.getElementById(id);

export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  el.append(...kids.filter((x) => x != null));
  return el;
}

const svgEl = (cls, viewBox, markup, extra = {}) => {
  // Markup here is built only from numbers and constants in this file, never from data or input.
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  if (cls) el.setAttribute('class', cls);
  el.setAttribute('viewBox', viewBox);
  el.setAttribute('aria-hidden', 'true');
  for (const [k, v] of Object.entries(extra)) el.setAttribute(k, v);
  el.innerHTML = markup;
  return el;
};

const setText = (el, text) => {
  if (el && el.textContent !== text) el.textContent = text;
};

export const TYPE_NAMES = {
  BULK_SUB: 'Bulk supply substation',
  SUBSTATION: 'Step-down substation',
  SOLAR_GEN: 'Solar generation',
  BESS: 'Battery storage',
  CRITICAL_LOAD: 'Critical load',
  COMMERCIAL: 'Commercial district',
  RESIDENTIAL: 'Residential district',
};

const COLOR = { ok: '#10b981', warn: '#f59e0b', crit: '#ef4444', out: '#5b6b80' };

/* ------------------------------------------------------------------ reed meter */

const REEDS = 17;
const REED_STEP = 0.25;

export function createReedMeter() {
  const svg = $('reedSvg');
  const reeds = [];
  let f0 = 0;

  function build(nominal) {
    f0 = nominal;
    reeds.length = 0;
    const pitch = 320 / (REEDS + 0.6);
    let out = '<rect x="4" y="4" width="312" height="50" fill="#05080d" stroke="#334155"/><path d="M4 29.5H316" stroke="#16212f"/>';
    for (let i = 0; i < REEDS; i++) {
      const x = pitch * (i + 0.8);
      out += `<rect data-r x="${(x - 4.5).toFixed(1)}" width="9" y="26" height="7" rx="1"/>`;
      if (i % 4 === 0) {
        const f = f0 + (i - (REEDS - 1) / 2) * REED_STEP;
        out += `<text x="${x.toFixed(1)}" y="69" text-anchor="middle" font-family="Red Hat Mono, monospace" font-size="12.5" fill="#a9b6c8">${f.toFixed(0)}</text>`;
      }
    }
    svg.innerHTML = out;
    svg.querySelectorAll('[data-r]').forEach((el, i) => reeds.push({ el, f: f0 + (i - (REEDS - 1) / 2) * REED_STEP, a: 0 }));
  }

  return {
    build,
    /** Each reed is a tuned resonator: the nearer its pitch to the grid, the taller its blur. */
    update(hz, dt) {
      for (const r of reeds) {
        const target = hz > 0 ? 1 / Math.sqrt(1 + ((hz - r.f) / 0.13) ** 2) : 0;
        r.a += (target - r.a) * Math.min(1, dt * 7);
        const height = 5 + 38 * r.a;
        r.el.setAttribute('y', (29 - height / 2).toFixed(1));
        r.el.setAttribute('height', height.toFixed(1));
        r.el.setAttribute('fill', r.a > 0.12 ? '#f1f5f9' : '#64748b');
        r.el.setAttribute('opacity', (0.55 + 0.45 * Math.max(r.a, 0.12)).toFixed(2));
      }
      const off = hz > 0 ? Math.abs(hz - f0) / f0 : 1;
      $('reed').className = `reed ${off > 0.015 ? 's-crit' : off > 0.004 ? 's-warn' : ''}`;
      setText($('hz'), hz > 0 ? hz.toFixed(2) : '0.00');
      setText($('hzNote'), hz <= 0 ? 'Hz, total blackout' : off <= 0.004 ? 'Hz, in step' : hz < f0 ? 'Hz, short of supply' : 'Hz, excess supply');
      svg.setAttribute('aria-label', `Vibrating-reed frequency meter: ${hz.toFixed(2)} hertz`);
    },
  };
}

/* ------------------------------------------------------------------ metric tiles */

const fixed = (v, d = 0) => v.toFixed(d);
const TILES = [
  { key: 'load', label: 'Load served', about: 'Power reaching customers', unit: 'MW', value: (m) => fixed(m.servedMw), stress: (m) => m.servedMw / Math.max(1, m.servedMw + m.reserveMw) },
  { key: 'reserve', label: 'Reserve margin', about: 'Spare supply on top of load', unit: '%', value: (m) => fixed(m.reservePct), stress: (m) => Math.max(0, 1 - m.reservePct / 60), level: (m) => (m.reservePct < 3 ? 'crit' : m.reservePct < 10 ? 'warn' : '') },
  { key: 'unserved', label: 'Shed and dark', about: 'Demand not being served', unit: 'MW', value: (m) => fixed(m.shedMw + m.blackoutMw), stress: (m) => Math.min(1.2, ((m.shedMw + m.blackoutMw) / Math.max(1, m.demandMw)) * 2.5), level: (m) => (m.blackoutMw > 1 ? 'crit' : m.shedMw > 0.5 ? 'warn' : '') },
  { key: 'saidi', label: 'SAIDI', about: 'Average minutes without power', unit: 'min', value: (m) => fixed(m.saidiMin, 2), stress: (m) => Math.min(1.2, m.saidiMin / 30) },
  { key: 'saifi', label: 'SAIFI', about: 'Average interruptions per customer', unit: '', value: (m) => fixed(m.saifi, 2), stress: (m) => Math.min(1.2, m.saifi) },
  { key: 'tier1', label: 'Tier-1 uptime', about: 'Hospitals, water and data centres', unit: '%', value: (m) => fixed(m.tier1UptimePct, m.tier1UptimePct >= 99.95 ? 0 : 1), stress: (m) => Math.min(1.2, (100 - m.tier1UptimePct) / 30), level: (m) => (m.tier1UptimePct < 99.95 ? 'crit' : '') },
  { key: 'carbon', label: 'Carbon intensity', about: 'Grams of CO₂ per kWh supplied', unit: 'g/kWh', value: (m) => fixed(m.carbonG), stress: (m) => Math.min(1.1, m.carbonG / 350) },
];

export function createTiles() {
  const root = $('tiles');
  root.replaceChildren(
    ...TILES.map((t) => {
      const path = svgEl('', '0 0 120 27', '<path d="M0 3V27M120 3V27" stroke="#3c4b60" stroke-width="2"/><path data-s fill="none" stroke-width="1.6"/>', { preserveAspectRatio: 'none' });
      t.val = document.createTextNode('');
      t.span = path.querySelector('[data-s]');
      t.el = h('dl', { class: 'tile', 'data-tile': t.key }, h('dt', {}, t.label), h('dd', {}, t.val, t.unit ? h('small', {}, t.unit) : null, h('span', { class: 'about' }, t.about)), path);
      return t.el;
    }),
  );
  return {
    update(m) {
      for (const t of TILES) {
        const v = t.value(m);
        if (t.val.data !== v) t.val.data = v;
        const s = t.stress(m);
        const lvl = t.level?.(m) ?? '';
        t.el.className = `tile ${lvl ? `s-${lvl}` : ''}`;
        t.span.setAttribute('d', spanPath(0, 5, 120, 5, 2 + 17 * Math.max(0, s)));
        t.span.setAttribute('stroke', lvl ? COLOR[lvl] : '#64748b');
      }
    },
  };
}

/* ------------------------------------------------------------------ sag spans */

const ROWS = 12;

export function createSpans(onSelect) {
  const root = $('spans');
  const rows = [];
  for (let i = 0; i < ROWS; i++) {
    const id = document.createTextNode('');
    const sub = h('small');
    const pct = h('span', { class: 'pct' });
    const svg = svgEl('', '0 0 110 32', `${insulator(5, 1, 2, 3, 3.4, '#7488a5')}${insulator(105, 1, 2, 3, 3.4, '#7488a5')}<path d="M0 30.5H110" stroke="#1e293b" stroke-dasharray="2 3"/><path data-s fill="none" stroke-width="2"/>`, { preserveAspectRatio: 'none' });
    const btn = h('button', { type: 'button', onclick: () => rows[i].f && onSelect(rows[i].f) }, h('span', { class: 'id' }, id, sub), svg, pct);
    const li = h('li', {}, btn);
    root.append(li);
    rows.push({ li, btn, id, sub, pct, span: svg.querySelector('[data-s]'), f: null });
  }
  return {
    update(state) {
      const key = (f) => (f.tripped ? 1000 : 0) + f.thermalLoadPct;
      const top = state.feeders
        .filter((f) => f.tripped || !feederOut(f))
        .sort((a, b) => key(b) - key(a))
        .slice(0, ROWS);
      rows.forEach((r, i) => {
        const f = top[i] || null;
        r.f = f;
        r.li.hidden = !f;
        if (!f) return;
        const out = feederOut(f);
        if (r.id.data !== f.id) r.id.data = f.id;
        setText(r.sub, out ? `${f.voltageKv} kV` : `${Math.abs(f.flowMw).toFixed(0)} MW ${f.tempC.toFixed(0)}°C`);
        setText(r.pct, f.faulted ? 'Fault' : f.tripped ? 'Tripped' : `${Math.floor(f.thermalLoadPct)}%`);
        r.li.className = out ? 'is-out' : '';
        const b = out ? 'out' : band(f.thermalLoadPct);
        r.span.setAttribute('stroke', COLOR[b]);
        r.span.setAttribute('stroke-dasharray', out ? '4 4' : 'none');
        r.span.setAttribute('d', spanPath(5, 13, 105, 13, 1.5 + 8 * Math.min(1.35, f.thermalLoadPct / 100) ** 1.5));
      });
    },
  };
}

/* ------------------------------------------------------------------ inspector */

const tierString = (tier) => svgEl('string', '0 0 26 40', insulator(13, 3, 4 - tier, 10, 9.5, tier === 1 ? '#67e8f9' : '#8fa1b8'));

function breakerButton(id, closed, label, onclick) {
  const svg = svgEl('', '0 0 52 24', '<path d="M2 12H14M38 12H50" stroke="currentColor" stroke-width="2.4"/><circle cx="14" cy="12" r="3" fill="currentColor"/><circle cx="38" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="2"/><path class="blade" d="M14 12H37" stroke="currentColor" stroke-width="2.6"/>');
  return h('button', { type: 'button', class: 'breaker', role: 'switch', id, 'aria-checked': String(closed), 'aria-label': label, onclick }, svg, closed ? 'Closed' : 'Open');
}

export function createInspector({ act }) {
  const body = $('inspectorBody');
  const select = $('assetSelect');
  let ref = null;
  let key = '';
  let values = [];
  let message = '';

  select.addEventListener('change', () => {
    const [kind, id] = select.value.split('|');
    act.select({ [kind]: id });
  });

  function fillOptions(state) {
    const group = (label, items) => h('optgroup', { label }, ...items);
    const byType = (t) => state.nodes.filter((n) => n.type === t).map((n) => h('option', { value: `node|${n.id}` }, n.name));
    select.replaceChildren(
      ...Object.entries(TYPE_NAMES).map(([t, label]) => group(label, byType(t))),
      group('Feeders', state.feeders.map((f) => h('option', { value: `feeder|${f.id}` }, `${f.id} (${f.voltageKv} kV${f.isTieLine ? ', tie' : ''})`))),
    );
  }

  const fact = (label, fn) => {
    const dd = h('dd');
    values.push([dd, fn]);
    return h('div', {}, h('dt', {}, label), dd);
  };

  function renderNode(state, id) {
    const i = state.index.get(id);
    const cur = (s) => s.nodes[i];
    const n = cur(state);
    const isLoad = LOAD_TYPES.has(n.type);
    const facts = h('dl', { class: 'facts' });
    if (isLoad) facts.append(fact('Demand', (s) => `${cur(s).demandMw.toFixed(1)} MW`), fact('Served', (s) => `${cur(s).servedMw.toFixed(1)} MW`));
    if (n.type === 'BULK_SUB') facts.append(fact('Supplying', (s) => `${cur(s).mechMw.toFixed(0)} MW`), fact('Capacity', (s) => `${cur(s).maxCapacityMw} MW`), fact('Carbon', () => `${n.carbonG} g`), fact('Spare', (s) => `${Math.max(0, cur(s).maxCapacityMw - cur(s).mechMw).toFixed(0)} MW`));
    if (n.type === 'SOLAR_GEN') facts.append(fact('Output', (s) => `${cur(s).solarMw.toFixed(1)} MW`), fact('Curtailed', (s) => `${cur(s).solarCurtailedMw.toFixed(1)} MW`));
    if (n.type !== 'BULK_SUB') facts.append(fact('Transformer', (s) => `${cur(s).thermalPct.toFixed(0)}%`), fact('Hot spot', (s) => `${cur(s).tempC.toFixed(0)} °C`));
    if (n.rooftopMw) facts.append(fact('Rooftop solar', (s) => `${cur(s).rooftopOutMw.toFixed(1)} MW`));
    if (n.customers) facts.append(fact('Customers', () => n.customers.toLocaleString()));
    facts.append(fact('Frequency', (s) => (cur(s).energized ? `${cur(s).freqHz.toFixed(2)} Hz` : 'dark')));

    const tier = isLoad ? `, Tier ${n.priorityTier} priority` : n.mix ? `, ${n.mix}` : '';
    const status = h('p', { class: 'state-line' }, h('i'), h('span'));
    values.push([null, (s) => paintStatus(status, nodeState(cur(s)))]);
    const breakerHint = isLoad ? 'Open it to disconnect this district.' : BUS.has(n.type) ? 'Open it to take the whole substation out of service.' : 'Open it to disconnect this plant.';
    const out = [
      h('div', { class: 'asset-title' }, h('div', {}, h('h3', {}, n.name), h('p', {}, `${TYPE_NAMES[n.type]}${tier}`)), isLoad ? tierString(n.priorityTier) : null),
      status,
      facts,
      group(h('div', { class: 'ctl' }, h('span', {}, 'Circuit breaker'), breakerButton('ctlBreaker', n.breakerClosed, `Circuit breaker of ${n.name}`, () => act.breaker(n.id, !cur(act.state()).breakerClosed))), breakerHint),
    ];
    if (isLoad) {
      const eff = effectiveShedPct(n);
      const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Load shed' });
      for (const p of [0, 25, 50, 100]) seg.append(h('button', { type: 'button', id: `shed${p}`, 'aria-pressed': String(Math.round(eff) === p), onclick: () => act.shed(n.id, p) }, `${p}%`));
      let hint = n.priorityTier === 1 ? 'Tier 1: the stabilizer never sheds this load.' : 'Switch off part of this district to relieve the lines that feed it.';
      if (eff > 0 && ![25, 50, 100].includes(Math.round(eff))) hint = n.uflsStage > 0 ? `The under-frequency relay is shedding ${eff}%.` : `The stabilizer is shedding ${Math.round(eff)}%.`;
      out.push(group(h('div', { class: 'ctl' }, h('span', {}, 'Load shed'), seg), hint));
    }
    if (n.type === 'BESS') {
      const val = h('span', { class: 'num' });
      const range = h('input', { type: 'range', id: 'ctlBess', min: -n.maxCapacityMw, max: n.maxCapacityMw, step: 1, value: Math.round(n.bessSetpointMw), oninput: (e) => act.bess(n.id, Number(e.target.value)) });
      const soc = h('i');
      values.push([val, (s) => `${Math.abs(cur(s).bessMw) < 0.5 ? '' : cur(s).bessMw > 0 ? '+' : '−'}${Math.abs(cur(s).bessMw).toFixed(0)} MW`]);
      values.push([null, (s) => {
        soc.style.width = `${cur(s).batterySocPct.toFixed(1)}%`;
        if (document.activeElement !== range) range.value = Math.round(cur(s).bessSetpointMw);
      }]);
      const socText = h('span', { class: 'num' });
      values.push([socText, (s) => `${cur(s).batterySocPct.toFixed(0)}% of ${n.batteryMwh} MWh`]);
      out.push(
        group(h('div', { class: 'bess' }, h('label', { for: 'ctlBess' }, 'Dispatch', val), range, h('div', { class: 'ends' }, h('span', {}, `Charge ${n.maxCapacityMw} MW`), h('span', {}, 'Hold'), h('span', {}, `Discharge ${n.maxCapacityMw} MW`)), h('div', { class: 'soc', 'aria-hidden': 'true' }, soc), h('p', { class: 'hint' }, 'Charged ', socText)), 'Discharge to support the grid at the peak; charge to soak up midday solar.'),
        group(h('div', { class: 'ctl' }, h('span', {}, 'Run nearby area on battery'), h('button', { type: 'button', class: 'btn', id: 'ctlIsland', onclick: () => act.island(n.id) }, 'Island this sector')), 'Cuts the area around this battery free along the lines that carry the least power, and runs it alone.'),
      );
    }
    const list = h('ul', { class: 'lines-list' });
    state.feeders.forEach((f, k) => {
      if (f.from !== id && f.to !== id) return;
      const v = h('span', { class: 'num' });
      values.push([v, (s) => lineText(s.feeders[k])]);
      const shut = f.switchClosed && !f.tripped;
      list.append(h('li', {}, h('span', {}, f.id), v, h('button', { type: 'button', class: 'btn', id: `sw-${f.id}`, 'aria-label': `${shut ? 'Open' : 'Close'} feeder ${f.id}`, onclick: () => act.feeder(f.id, !shut) }, shut ? 'Open' : 'Close')));
    });
    out.push(group(h('div', {}, h('span', { class: 'ctl-title' }, 'Lines connected here'), list), 'Opening a line moves its power onto parallel paths.'));
    return out;
  }

  const lineText = (f) => (f.faulted ? 'fault' : f.tripped ? 'tripped' : !f.switchClosed ? 'open' : f.energized ? `${f.thermalLoadPct.toFixed(0)}%` : 'dead');

  function renderFeeder(state, id) {
    const k = state.feeders.findIndex((f) => f.id === id);
    const cur = (s) => s.feeders[k];
    const f = cur(state);
    const a = state.nodes[f.a].name;
    const b = state.nodes[f.b].name;
    const shut = f.switchClosed && !f.tripped;
    const status = h('p', { class: 'state-line' }, h('i'), h('span'));
    values.push([null, (s) => paintStatus(status, feederState(cur(s)))]);
    return [
      h('div', { class: 'asset-title' }, h('div', {}, h('h3', {}, f.id), h('p', {}, `${f.voltageKv} kV ${f.isTieLine ? 'tie-line' : 'feeder'} between ${a} and ${b}`))),
      status,
      h('dl', { class: 'facts' }, fact('Flow', (s) => `${Math.abs(cur(s).flowMw).toFixed(1)} MW`), fact('Rating', () => `${f.thermalLimitMw} MW`), fact('Loading', (s) => `${cur(s).thermalLoadPct.toFixed(0)}%`), fact('Conductor', (s) => `${cur(s).tempC.toFixed(0)} °C`), fact('Reactance', () => `${f.impedance} pu`), fact('Relay', (s) => (cur(s).overloadS > 0 ? `${Math.max(0, 3 - cur(s).overloadS).toFixed(1)} s` : 'quiet'))),
      group(h('div', { class: 'ctl' }, h('span', {}, f.isTieLine ? 'Tie-switch' : 'Line switch'), breakerButton('ctlBreaker', shut, `Switch of feeder ${f.id}`, () => act.feeder(f.id, !(cur(act.state()).switchClosed && !cur(act.state()).tripped)))), f.isTieLine ? 'Normally open. Closing it adds a parallel path between two areas.' : 'Opening it moves its power onto parallel paths.'),
    ].filter(Boolean);
  }

  function structure(state) {
    if (!ref) return '';
    if (ref.feeder) {
      const f = state.feeders.find((x) => x.id === ref.feeder);
      return [ref.feeder, f.switchClosed, f.tripped, f.faulted].join();
    }
    const n = state.nodes[state.index.get(ref.node)];
    const lines = state.feeders.filter((f) => f.from === n.id || f.to === n.id).map((f) => `${f.switchClosed}${f.tripped}`);
    return [n.id, n.breakerClosed, n.faulted, effectiveShedPct(n), n.uflsStage, ...lines].join();
  }

  return {
    fillOptions,
    get ref() {
      return ref;
    },
    select(next, state) {
      ref = next;
      message = '';
      key = '';
      select.value = next.node ? `node|${next.node}` : `feeder|${next.feeder}`;
      this.update(state);
    },
    say(text) {
      message = text;
      key = '';
    },
    update(state) {
      if (!ref) return;
      const k = structure(state) + message;
      if (k !== key) {
        key = k;
        const had = body.contains(document.activeElement) ? document.activeElement.id : null;
        values = [];
        body.replaceChildren(...(ref.feeder ? renderFeeder(state, ref.feeder) : renderNode(state, ref.node)));
        if (message) body.append(h('p', { class: 'msg', role: 'status' }, message));
        if (had) $(had)?.focus({ preventScroll: true });
      }
      for (const [el, fn] of values) {
        const t = fn(state);
        if (el) setText(el, t);
      }
    },
  };
}

const BUS = new Set(['BULK_SUB', 'SUBSTATION']);

/** A control with one line underneath saying what it does. */
const group = (content, hint) => h('div', { class: 'ctl-group' }, content, hint ? h('p', { class: 'hint' }, hint) : null);

function paintStatus(el, [level, text]) {
  const cls = `state-line ${level}`;
  if (el.className !== cls) el.className = cls;
  setText(el.lastElementChild, text);
}

function nodeState(n) {
  if (n.faulted) return ['crit', 'Faulted and locked out'];
  if (n.tripped) return ['crit', 'Tripped on overload. Close the breaker to try again.'];
  if (!n.breakerClosed) return ['crit', 'Breaker open'];
  if (!n.energized) return ['crit', 'No supply reaches it'];
  if (n.thermalPct >= 100 && !BUS.has(n.type) && LOAD_TYPES.has(n.type)) return ['crit', `Transformer overloaded at ${n.thermalPct.toFixed(0)}%`];
  if (LOAD_TYPES.has(n.type) && n.servedMw < n.demandMw - 0.05) return ['warn', `On reduced supply: ${Math.round(effectiveShedPct(n))}% shed`];
  if (n.thermalPct >= 75 && LOAD_TYPES.has(n.type)) return ['warn', `Transformer warm at ${n.thermalPct.toFixed(0)}%`];
  return ['', 'In service'];
}

function feederState(f) {
  if (f.faulted) return ['crit', 'Faulted and locked out'];
  if (f.tripped) return ['crit', 'Tripped on overload. Close the switch to try again.'];
  if (!f.switchClosed) return ['', f.isTieLine ? 'Open, as normal for a tie' : 'Switched open'];
  if (!f.energized) return ['crit', 'Dead: no supply at either end'];
  if (f.thermalLoadPct >= 100) return ['crit', `Overloaded at ${f.thermalLoadPct.toFixed(0)}%`];
  if (f.thermalLoadPct >= 75) return ['warn', `Running warm at ${f.thermalLoadPct.toFixed(0)}%`];
  return ['', `Carrying ${Math.abs(f.flowMw).toFixed(0)} MW comfortably`];
}

export function nodeStatus(n) {
  if (n.faulted) return 'Faulted';
  if (n.tripped) return 'Tripped';
  if (nodeDark(n)) return 'Dark';
  return 'In service';
}

/* ------------------------------------------------------------------ decision log */

const MAX_LOG = 160;
/** Which filter a log entry belongs to. Everything else is the stabilizer. */
const CATEGORY = { TRIP: 'relay', RELAY: 'relay', OPERATOR: 'you', REFUSED: 'you', DRILL: 'you', AUTO: 'you' };

export function createLog() {
  const root = $('log');
  const entries = [];
  const empty = () => root.replaceChildren(h('li', { class: 'empty' }, 'No actions yet. Start a crisis drill, or open a breaker on the map.'));
  empty();
  return {
    add(time, kind, text, why = '') {
      if (!entries.length) root.replaceChildren();
      entries.unshift({ time, kind, text, why });
      const li = h('li', { 'data-cat': CATEGORY[kind] || 'stab' }, h('time', {}, time), h('div', {}, h('span', { class: `kind k-${kind.toLowerCase().replace(/\W+/g, '-')}` }, kind), h('b', {}, text), why ? h('span', { class: 'why' }, why) : null));
      root.prepend(li);
      while (entries.length > MAX_LOG) {
        entries.pop();
        root.lastElementChild.remove();
      }
    },
    clear() {
      entries.length = 0;
      empty();
    },
    text: () => entries.slice().reverse().map((e) => `${e.time}  ${e.kind}  ${e.text}${e.why ? `  (${e.why})` : ''}`).join('\n'),
  };
}
