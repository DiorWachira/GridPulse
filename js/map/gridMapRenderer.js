/**
 * Geospatial SCADA view: MapLibre GL basemap with deck.gl layers on top.
 *
 * Degrades in two steps. No tiles: the same map on a plain ground. No WebGL or no CDN: an SVG
 * schematic drawn from the same data, with the same clicks.
 */

import { LOAD_TYPES } from '../engine/powerFlowSolver.js';

const STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';
const STYLE_TIMEOUT_MS = 7000;
const FRAME_MS = 33;

export const RGB = {
  ok: [16, 185, 129],
  warn: [245, 158, 11],
  crit: [239, 68, 68],
  cyan: [6, 182, 212],
  out: [91, 107, 128],
  steel: [148, 163, 184],
  ground: [8, 12, 20],
  ink: [226, 232, 240],
};

/** Thermal band shared by the map, the span list and the inspector. */
export function band(pct) {
  if (pct >= 100) return 'crit';
  if (pct >= 75) return 'warn';
  return 'ok';
}

export const feederOut = (f) => !f.energized || f.tripped || !f.switchClosed;

/** Sources run up to 100% of rating by design; only transformers feeding load get a heat ring. */
const NO_HEAT = new Set(['BULK_SUB', 'BESS', 'SOLAR_GEN']);

const RADIUS = { BULK_SUB: 10, SUBSTATION: 8, CRITICAL_LOAD: 8, COMMERCIAL: 6.5, RESIDENTIAL: 6.5, SOLAR_GEN: 7, BESS: 7.5 };

export function nodeDark(n) {
  if (!n.energized) return true;
  return !n.breakerClosed;
}

function nodeColor(n) {
  if (nodeDark(n)) return RGB.crit;
  if (n.type === 'SOLAR_GEN' || n.type === 'BESS') return RGB.cyan;
  if (LOAD_TYPES.has(n.type) && n.servedMw < n.demandMw - 0.05) return RGB.warn;
  return RGB.ok;
}

/** Quiet slate restyle of the OpenFreeMap dark style: land, water, parks and roads only, few names. */
function tameStyle(style) {
  const keepNames = new Set(['place_suburb', 'place_town', 'place_city', 'place_city_large', 'water_name']);
  const layers = [];
  for (const layer of style.layers) {
    const l = { ...layer, paint: { ...layer.paint } };
    const id = l.id;
    if (l.type === 'symbol') {
      if (!keepNames.has(id)) continue;
      l.layout = { ...l.layout };
      delete l.layout['icon-image'];
      l.paint = { 'text-color': id === 'water_name' ? '#37597b' : '#5a6f8b', 'text-halo-color': '#080c14', 'text-halo-width': 1.2 };
    } else if (l.type === 'background') l.paint = { 'background-color': '#0a101a' };
    else if (l.type === 'fill') {
      const fill = /water/.test(id) ? '#0f2740' : /wood|park/.test(id) ? '#0c1d20' : /building/.test(id) ? '#131e2c' : '#0c1420';
      l.paint = { 'fill-color': fill, 'fill-antialias': true };
    } else if (l.type === 'line') {
      if (/casing|railway|taxiway/.test(id)) continue;
      const color = /waterway/.test(id) ? '#0f2740' : /motorway|major/.test(id) ? '#2a3c54' : /boundary/.test(id) ? '#2d405c' : '#1b2838';
      l.paint = { ...l.paint, 'line-color': color };
      delete l.paint['line-gap-width'];
    } else continue;
    layers.push(l);
  }
  return { ...style, layers };
}

async function loadStyle() {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), STYLE_TIMEOUT_MS);
  try {
    const res = await fetch(STYLE_URL, { signal: ctl.signal });
    if (!res.ok) throw new Error(`basemap answered ${res.status}`);
    return { style: tameStyle(await res.json()), tiles: true };
  } catch {
    return { style: { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#080d15' } }] }, tiles: false };
  } finally {
    clearTimeout(timer);
  }
}

function measure(coords) {
  const k = Math.cos((coords[0][1] * Math.PI) / 180);
  const cum = [0];
  for (let i = 1; i < coords.length; i++) {
    cum.push(cum[i - 1] + Math.hypot((coords[i][0] - coords[i - 1][0]) * k, coords[i][1] - coords[i - 1][1]));
  }
  return cum;
}

function along(coords, cum, t) {
  const d = t * cum[cum.length - 1];
  let i = 1;
  while (i < cum.length - 1 && cum[i] < d) i++;
  const s = cum[i] - cum[i - 1] || 1;
  const u = (d - cum[i - 1]) / s;
  return [coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * u, coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * u];
}

function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    // Hand the probe context back at once: browsers cap how many can be live.
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return Boolean(gl);
  } catch {
    return false;
  }
}

export async function createGridMap({ container, tip, onSelect, reducedMotion = false }) {
  const { maplibregl, deck } = globalThis;
  if (!maplibregl || !deck || !deck.MapboxOverlay || !webglAvailable()) return createSchematic({ container, tip, onSelect });

  // deck.gl rasterises its label font once, so the web font has to be there first.
  const font = document.fonts?.load?.("600 64px 'Sofia Sans Condensed'").catch(() => {});
  const [{ style, tiles }] = await Promise.all([loadStyle(), Promise.race([font, new Promise((r) => setTimeout(r, 2500))])]);
  let map;
  let overlay;
  try {
    map = new maplibregl.Map({ container, style, center: [36.82, -1.29], zoom: 10.5, attributionControl: false, dragRotate: true, maxPitch: 60, fadeDuration: 0 });
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
    overlay = new deck.MapboxOverlay({ interleaved: false, layers: [] });
    map.addControl(overlay);
  } catch {
    map?.remove();
    container.replaceChildren();
    return createSchematic({ container, tip, onSelect });
  }
  // Tile hiccups after load are cosmetic: the grid itself is drawn from local data.
  map.on('error', () => {});
  map.getCanvas().setAttribute('aria-label', 'Map. Use the Asset list to select equipment by keyboard.');

  // One instance for good: a new extension each frame would recompile the shader each frame.
  const dash = [new deck.PathStyleExtension({ dash: true })];
  let net = null;
  let state = null;
  let selected = null;
  let lastFrame = 0;
  let pulses = [];
  let tracks = new Map();

  function hover(info) {
    const o = info.object;
    map.getCanvas().style.cursor = o ? 'pointer' : '';
    showTip(tip, container, o || null, info.x, info.y);
  }
  const pick = (info) => {
    if (info.object) onSelect(info.object);
  };

  function fit() {
    if (!net) return;
    const narrow = container.clientWidth < 640;
    const lng = net.nodes.map((n) => n.coords[0]);
    const lat = net.nodes.map((n) => n.coords[1]);
    const box = [[Math.min(...lng), Math.min(...lat)], [Math.max(...lng), Math.max(...lat)]];
    map.fitBounds(box, { padding: narrow ? { top: 60, bottom: 84, left: 30, right: 30 } : { top: 46, bottom: 92, left: 70, right: 70 }, duration: 0, pitch: narrow ? 0 : 24 });
  }

  function layers(now) {
    const t = now / 1000;
    const blink = reducedMotion ? 1 : 0.62 + 0.38 * Math.sin(t * 6);
    const live = state.feeders.filter((f) => !feederOut(f));
    const dead = state.feeders.filter(feederOut);
    const width = (f) => (f.voltageKv >= 200 ? 5.2 : f.voltageKv >= 100 ? 4 : 2.8);
    const colorOf = (f) => {
      const b = band(f.thermalLoadPct);
      return b === 'crit' ? [...RGB.crit, 255 * blink] : [...RGB[b], 235];
    };

    pulses.length = 0;
    for (const f of live) {
      const track = tracks.get(f.id);
      const util = Math.min(1.3, Math.abs(f.flowMw) / f.thermalLimitMw);
      if (util < 0.02) continue;
      const len = track.cum[track.cum.length - 1];
      const n = Math.max(1, Math.min(5, Math.round(len / 0.014)));
      if (!reducedMotion) track.phase = (track.phase + (track.dt * (0.006 + 0.026 * util)) / Math.max(len, 0.008)) % 1;
      const from = state.nodes[f.a];
      const to = state.nodes[f.b];
      const green = [from, to].some((x) => x.type === 'SOLAR_GEN' || x.type === 'BESS');
      const tint = green ? [103, 232, 249] : [209, 250, 229];
      for (let i = 0; i < n; i++) {
        const p = (track.phase + i / n) % 1;
        pulses.push({ position: along(f.coords, track.cum, f.flowMw >= 0 ? p : 1 - p), tint, r: 1.9 + 1.5 * Math.min(1, util) });
      }
    }

    const { PathLayer, ScatterplotLayer, TextLayer } = deck;
    const sel = selected;
    const selFeeder = sel?.feeder ? state.feeders.filter((f) => f.id === sel.feeder) : [];
    const selNode = sel?.node ? state.nodes.filter((n) => n.id === sel.node) : [];
    const common = { pickable: false, parameters: { depthTest: false } };
    const zoom = map.getZoom();
    const named = zoom > 11.4;

    return [
      new PathLayer({ ...common, id: 'casing', data: state.feeders, getPath: (f) => f.coords, getColor: [4, 7, 12, 220], getWidth: (f) => width(f) + 3.5, widthUnits: 'pixels', capRounded: true, jointRounded: true }),
      new PathLayer({ ...common, id: 'selected-feeder', data: selFeeder, getPath: (f) => f.coords, getColor: [255, 255, 255, 230], getWidth: (f) => width(f) + 5, widthUnits: 'pixels', capRounded: true }),
      new PathLayer({ ...common, id: 'feeders-out', data: dead, getPath: (f) => f.coords, getColor: (f) => (f.tripped ? [...RGB.crit, 170] : [...RGB.out, 190]), getWidth: 2, widthUnits: 'pixels', getDashArray: [4, 4], extensions: dash, updateTriggers: { getColor: dead.map((f) => f.tripped).join() } }),
      new PathLayer({ ...common, id: 'feeders', data: live, getPath: (f) => f.coords, getColor: colorOf, getWidth: width, widthUnits: 'pixels', capRounded: true, jointRounded: true, updateTriggers: { getColor: now } }),
      new PathLayer({ id: 'feeder-hit', data: state.feeders, pickable: true, getPath: (f) => f.coords, getColor: [0, 0, 0, 1], getWidth: 16, widthUnits: 'pixels', onHover: hover, onClick: pick, parameters: { depthTest: false } }),
      new ScatterplotLayer({ ...common, id: 'pulse-halo', data: pulses.slice(), getPosition: (p) => p.position, getRadius: (p) => p.r + 1.8, radiusUnits: 'pixels', filled: false, stroked: true, getLineColor: (p) => [...p.tint, 90], getLineWidth: 1, lineWidthUnits: 'pixels' }),
      new ScatterplotLayer({ ...common, id: 'pulse-core', data: pulses.slice(), getPosition: (p) => p.position, getRadius: (p) => p.r, radiusUnits: 'pixels', getFillColor: (p) => [...p.tint, 245] }),
      new ScatterplotLayer({ ...common, id: 'heat', data: state.nodes.filter((n) => n.energized && n.thermalPct >= 75 && !NO_HEAT.has(n.type)), getPosition: (n) => n.coords, getRadius: (n) => RADIUS[n.type] + 4 + Math.min(14, (n.thermalPct - 75) * 0.28), radiusUnits: 'pixels', filled: true, getFillColor: (n) => [...RGB[band(n.thermalPct)], 34], stroked: true, getLineColor: (n) => [...RGB[band(n.thermalPct)], n.thermalPct >= 100 ? 255 * blink : 190], getLineWidth: 1.6, lineWidthUnits: 'pixels', updateTriggers: { getRadius: now, getLineColor: now, getFillColor: now } }),
      new ScatterplotLayer({ ...common, id: 'selected-node', data: selNode, getPosition: (n) => n.coords, getRadius: (n) => RADIUS[n.type] + 5.5, radiusUnits: 'pixels', filled: false, stroked: true, getLineColor: [255, 255, 255, 255], getLineWidth: 2, lineWidthUnits: 'pixels' }),
      new ScatterplotLayer({ id: 'nodes', data: state.nodes, pickable: true, onHover: hover, onClick: pick, parameters: { depthTest: false }, getPosition: (n) => n.coords, getRadius: (n) => RADIUS[n.type], radiusUnits: 'pixels', stroked: true, getFillColor: (n) => (nodeDark(n) ? [...RGB.ground, 255] : n.type === 'BULK_SUB' ? [...nodeColor(n), 255] : [12, 22, 34, 255]), getLineColor: (n) => [...nodeColor(n), 255], getLineWidth: (n) => (n.priorityTier === 1 ? 3.2 : 2.2), lineWidthUnits: 'pixels', updateTriggers: { getFillColor: now, getLineColor: now } }),
      new ScatterplotLayer({ ...common, id: 'node-core', data: state.nodes.filter((n) => n.type !== 'BULK_SUB' && !nodeDark(n)), getPosition: (n) => n.coords, getRadius: (n) => (LOAD_TYPES.has(n.type) ? (RADIUS[n.type] - 3) * Math.sqrt(Math.max(0, n.demandMw > 0 ? n.servedMw / n.demandMw : 0)) : 2.4), radiusUnits: 'pixels', getFillColor: (n) => [...nodeColor(n), 255], updateTriggers: { getRadius: now, getFillColor: now } }),
      new TextLayer({ ...common, id: 'labels', data: state.nodes, getPosition: (n) => n.coords, getText: (n) => (named ? n.name.replace(/ \d+ kV$/, '') : n.code), getSize: named ? 14 : 13, sizeUnits: 'pixels', getColor: (n) => (nodeDark(n) ? [255, 160, 160, 255] : [214, 224, 238, 255]), getPixelOffset: (n) => [0, -(RADIUS[n.type] + 9)], fontFamily: "'Sofia Sans Condensed', 'Arial Narrow', sans-serif", fontWeight: 600, characterSet: 'auto', fontSettings: { sdf: true, fontSize: 64, radius: 14, buffer: 8, cutoff: 0.2, smoothing: 0.2 }, outlineWidth: 5, outlineColor: [6, 9, 15, 255], updateTriggers: { getText: named, getSize: named, getColor: state.nodes.map((n) => (nodeDark(n) ? 1 : 0)).join('') } }),
    ];
  }

  const ro = new ResizeObserver(() => map.resize());
  ro.observe(container);

  return {
    mode: tiles ? 'map' : 'plain',
    setNetwork(nextNet, nextState) {
      net = nextNet;
      state = nextState;
      tracks = new Map(state.feeders.map((f) => [f.id, { cum: measure(f.coords), phase: (f.impedance * 97) % 1, dt: 0 }]));
      pulses = [];
      fit();
    },
    setState(next) {
      state = next;
    },
    select(ref) {
      selected = ref;
    },
    frame(now) {
      if (!state || now - lastFrame < FRAME_MS) return;
      const dt = Math.min(0.1, (now - lastFrame) / 1000);
      lastFrame = now;
      for (const tr of tracks.values()) tr.dt = dt;
      overlay.setProps({ layers: layers(now) });
    },
    fit,
  };
}

/* ------------------------------------------------------------------ tooltip */

function showTip(tip, container, o, x, y) {
  if (!o) {
    tip.hidden = true;
    return;
  }
  tip.replaceChildren();
  const title = document.createElement('b');
  const line = document.createElement('span');
  line.className = 'num';
  if ('from' in o) {
    title.textContent = `${o.id} (${o.voltageKv} kV)`;
    line.textContent = o.faulted ? 'Faulted, locked out' : o.tripped ? 'Tripped' : !o.switchClosed ? 'Open' : `${Math.abs(o.flowMw).toFixed(0)} of ${o.thermalLimitMw} MW, ${o.thermalLoadPct.toFixed(0)}%`;
  } else {
    title.textContent = o.name;
    if (nodeDark(o)) line.textContent = o.breakerClosed ? 'No supply' : 'Breaker open';
    else if (o.type === 'BULK_SUB') line.textContent = `Supplying ${o.mechMw.toFixed(0)} of ${o.maxCapacityMw} MW`;
    else if (o.type === 'BESS') line.textContent = `${o.bessMw >= 0 ? 'Discharging' : 'Charging'} ${Math.abs(o.bessMw).toFixed(0)} MW, ${o.batterySocPct.toFixed(0)}% full`;
    else if (o.type === 'SOLAR_GEN') line.textContent = `Generating ${o.solarMw.toFixed(1)} MW`;
    else line.textContent = `Serving ${o.servedMw.toFixed(0)} of ${o.demandMw.toFixed(0)} MW`;
  }
  const cue = document.createElement('span');
  cue.className = 'cue';
  cue.textContent = 'Click to inspect';
  tip.append(title, line, cue);
  tip.hidden = false;
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  tip.style.left = `${Math.max(4, Math.min(x + 14, container.clientWidth - w - 6))}px`;
  tip.style.top = `${y + 16 + h > container.clientHeight ? Math.max(4, y - h - 12) : y + 16}px`;
}

/* ------------------------------------------------------------------ schematic fallback */

function createSchematic({ container, tip, onSelect }) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'schematic');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Schematic of the grid. Use the Asset list to select equipment by keyboard.');
  container.replaceChildren(svg);
  const note = document.createElement('p');
  note.className = 'map-note';
  note.textContent = 'Schematic view: the map could not load.';
  container.append(note);
  let state = null;
  let selected = null;
  let last = 0;
  const els = { feeders: new Map(), nodes: new Map() };
  const css = (c) => `rgb(${c.join(',')})`;

  const find = (ev) => {
    const el = ev.target.closest?.('[data-id]');
    if (!el || !state) return null;
    return el.dataset.kind === 'node' ? state.nodes.find((n) => n.id === el.dataset.id) : state.feeders.find((f) => f.id === el.dataset.id);
  };
  svg.addEventListener('click', (ev) => {
    const o = find(ev);
    if (o) onSelect(o);
  });
  svg.addEventListener('pointermove', (ev) => {
    const r = container.getBoundingClientRect();
    showTip(tip, container, find(ev), ev.clientX - r.left, ev.clientY - r.top);
  });
  svg.addEventListener('pointerleave', () => showTip(tip, container, null));

  function make(tag, attrs, parent = svg) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    parent.append(el);
    return el;
  }

  return {
    mode: 'schematic',
    setNetwork(net, next) {
      state = next;
      svg.replaceChildren();
      els.feeders.clear();
      els.nodes.clear();
      const [[w, s], [e, n]] = net.bounds;
      const k = Math.cos((((s + n) / 2) * Math.PI) / 180);
      const W = 1000;
      const H = (W * (n - s)) / ((e - w) * k);
      svg.setAttribute('viewBox', `-40 -60 ${W + 80} ${H + 130}`);
      const xy = ([lng, lat]) => [((lng - w) / (e - w)) * W, ((n - lat) / (n - s)) * H];
      for (const f of state.feeders) {
        const d = 'M' + f.coords.map((c) => xy(c).map((v) => v.toFixed(1)).join(' ')).join('L');
        els.feeders.set(f.id, make('path', { d, fill: 'none', 'stroke-linecap': 'round' }));
        make('path', { d, fill: 'none', stroke: 'transparent', 'stroke-width': 18, 'data-id': f.id, 'data-kind': 'feeder' });
      }
      for (const nd of state.nodes) {
        const [x, y] = xy(nd.coords);
        els.nodes.set(nd.id, make('circle', { cx: x, cy: y, r: RADIUS[nd.type] * 1.25, 'data-id': nd.id, 'data-kind': 'node' }));
        make('text', { x, y: y - RADIUS[nd.type] * 1.25 - 7, 'text-anchor': 'middle' }).textContent = nd.code;
      }
    },
    setState(next) {
      state = next;
    },
    select(ref) {
      selected = ref;
      last = 0;
    },
    frame(now) {
      if (!state || now - last < 250) return;
      last = now;
      for (const f of state.feeders) {
        const el = els.feeders.get(f.id);
        const out = feederOut(f);
        el.setAttribute('stroke', css(out ? (f.tripped ? RGB.crit : RGB.out) : RGB[band(f.thermalLoadPct)]));
        el.setAttribute('stroke-width', (f.voltageKv >= 200 ? 6 : f.voltageKv >= 100 ? 4.5 : 3) + (selected?.feeder === f.id ? 4 : 0));
        el.setAttribute('stroke-dasharray', out ? '6 7' : 'none');
        el.setAttribute('opacity', out ? 0.6 : 1);
      }
      for (const n of state.nodes) {
        const el = els.nodes.get(n.id);
        el.setAttribute('stroke', selected?.node === n.id ? '#fff' : css(nodeColor(n)));
        el.setAttribute('fill', n.type === 'BULK_SUB' && !nodeDark(n) ? css(RGB.ok) : '#0c1622');
        el.setAttribute('stroke-width', n.priorityTier === 1 ? 4 : 2.6);
      }
    },
    fit() {},
  };
}
