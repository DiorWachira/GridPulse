/**
 * Geospatial SCADA view: MapLibre GL basemap with deck.gl layers on top.
 *
 * Interaction model:
 * - The page scrolls past the map. Zooming takes Ctrl/⌘ + scroll, and panning on a phone takes
 *   two fingers (MapLibre cooperative gestures), so the map never traps the page.
 * - Hovering lights up the line or node under the pointer, with a tooltip that keeps updating.
 * - Selecting draws a ripple and a breathing ring. Picking from a list brings the asset into view.
 * - Colours and sizes ease between solver updates. Only flow pulses and the crimson blink are
 *   recomputed every frame; everything else updates when the solver's version changes.
 *
 * It degrades in two steps. No tiles: the same map on a plain ground. No WebGL or no CDN: an SVG
 * schematic drawn from the same data, with the same hover, tooltip and clicks.
 */

import { LOAD_TYPES } from '../engine/powerFlowSolver.js';

const STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';
const STYLE_TIMEOUT_MS = 7000;
const EASE_MS = 450;
const easeOut = (t) => 1 - (1 - t) ** 3;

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
const LABEL_PRIORITY = { BULK_SUB: 60, CRITICAL_LOAD: 50, SUBSTATION: 40, BESS: 30, SOLAR_GEN: 30, COMMERCIAL: 20, RESIDENTIAL: 20 };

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

const lineWidth = (f) => (f.voltageKv >= 200 ? 5.2 : f.voltageKv >= 100 ? 4 : 2.8);
const isHot = (n) => n.energized && n.thermalPct >= 75 && !NO_HEAT.has(n.type);
const sameRef = (a, b) => Boolean(a && b) && a.node === b.node && a.feeder === b.feeder;
const refOf = (o) => ('from' in o ? { feeder: o.id } : { node: o.id });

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

/** Fade the map out and back in around an abrupt change, such as switching city. */
function crossfade(el, change, reducedMotion) {
  if (reducedMotion || !el.animate) {
    change();
    return;
  }
  el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: 'ease-in', fill: 'forwards' }).finished.then(() => {
    change();
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: 'cubic-bezier(.23,1,.32,1)', fill: 'forwards' });
  });
}

export async function createGridMap({ container, tip, onSelect, reducedMotion = false }) {
  const { maplibregl, deck } = globalThis;
  const tooltip = createTooltip(tip, container);
  if (!maplibregl || !deck || !deck.MapboxOverlay || !webglAvailable()) return createSchematic({ container, tooltip, onSelect, reducedMotion });

  // deck.gl rasterises its label font once, so the web font has to be there first.
  const font = document.fonts?.load?.("600 64px 'Sofia Sans Condensed'").catch(() => {});
  const [{ style, tiles }] = await Promise.all([loadStyle(), Promise.race([font, new Promise((r) => setTimeout(r, 2500))])]);
  let map;
  let overlay;
  try {
    map = new maplibregl.Map({
      container,
      style,
      center: [36.82, -1.29],
      zoom: 10.5,
      attributionControl: false,
      maxPitch: 60,
      fadeDuration: 0,
      // The page scrolls past the map: zoom with Ctrl/⌘ + scroll, pan on touch with two fingers.
      cooperativeGestures: true,
      locale: {
        'CooperativeGesturesHandler.WindowsHelpText': 'Hold Ctrl and scroll to zoom the map',
        'CooperativeGesturesHandler.MacHelpText': 'Hold ⌘ and scroll to zoom the map',
        'CooperativeGesturesHandler.MobileHelpText': 'Use two fingers to move the map',
      },
    });
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
    map.addControl(new FitControl(() => fit({ animate: true })), 'bottom-right');
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
    overlay = new deck.MapboxOverlay({ interleaved: false, layers: [], pickingRadius: 8 });
    map.addControl(overlay);
  } catch {
    map?.remove();
    container.replaceChildren();
    return createSchematic({ container, tooltip, onSelect, reducedMotion });
  }
  // Tile hiccups after load are cosmetic: the grid itself is drawn from local data.
  map.on('error', () => {});
  map.getCanvas().setAttribute('aria-label', 'Grid map. Ctrl and scroll to zoom. Use the Asset list to select equipment by keyboard.');
  map.on('dragstart', () => tooltip.hide());
  map.on('zoomstart', () => tooltip.hide());
  // A plain wheel scrolls the page and MapLibre shows its "hold Ctrl" hint: clear the tooltip for it.
  container.addEventListener('wheel', () => tooltip.hide(), { passive: true });

  // One instance each, for good: new extensions every frame would recompile shaders every frame.
  const dash = [new deck.PathStyleExtension({ dash: true })];
  const ease = reducedMotion ? undefined : { duration: EASE_MS, easing: easeOut };
  const transitions = (...keys) => (ease ? Object.fromEntries(keys.map((k) => [k, ease])) : {});

  let net = null;
  let state = null;
  let selected = null;
  let selectedAt = -1e9;
  let hovered = null;
  let lastFrame = 0;
  let pulses = [];
  let tracks = new Map();
  let firstFit = true;
  let shownKey = '';
  let shownNodes = [];

  /**
   * Label declutter on the CPU: place labels in screen space by priority and drop any that would
   * overlap one already placed. 26 labels, so this is cheap enough to run every frame. Hovered and
   * selected assets always keep their label.
   */
  function declutter(named) {
    const W = container.clientWidth;
    const H = container.clientHeight;
    const pri = (n) => (n.id === selected?.node || n.id === hovered?.node ? 1000 : LABEL_PRIORITY[n.type] + Math.min(9, n.baseMw / 20));
    const placed = [];
    const next = new Set();
    for (const n of [...state.nodes].sort((a, b) => pri(b) - pri(a))) {
      const p = map.project(n.coords);
      const text = named ? n.name.replace(/ \d+ kV$/, '') : n.code;
      const w = text.length * (named ? 7.2 : 8) + 8;
      const y = p.y - (RADIUS[n.type] + 9);
      const box = [p.x - w / 2, y - 9, p.x + w / 2, y + 9];
      if (box[2] < 0 || box[0] > W || box[3] < 0 || box[1] > H) continue;
      if (placed.some((q) => box[0] < q[2] + 2 && box[2] > q[0] - 2 && box[1] < q[3] + 1 && box[3] > q[1] - 1)) continue;
      placed.push(box);
      next.add(n.id);
    }
    // A new array only when the set changes, so the label layer is rebuilt only then.
    const key = [...next].sort().join();
    if (key !== shownKey) {
      shownKey = key;
      shownNodes = state.nodes.filter((n) => next.has(n.id));
    }
  }

  function hover(info) {
    const o = info.object || null;
    map.getCanvas().style.cursor = o ? 'pointer' : '';
    const ref = o && refOf(o);
    if (!sameRef(ref, hovered)) hovered = ref;
    if (o) tooltip.show(o, info.x, info.y);
    else tooltip.hide();
  }
  const pick = (info) => {
    if (!info.object) return;
    tooltip.hide();
    onSelect(info.object);
  };

  function bounds(list) {
    const lng = list.map((c) => c[0]);
    const lat = list.map((c) => c[1]);
    return [[Math.min(...lng), Math.min(...lat)], [Math.max(...lng), Math.max(...lat)]];
  }

  function fit({ animate = false } = {}) {
    if (!net) return;
    const narrow = container.clientWidth < 640;
    map.fitBounds(bounds(net.nodes.map((n) => n.coords)), {
      padding: narrow ? { top: 40, bottom: 40, left: 24, right: 24 } : { top: 40, bottom: 56, left: 70, right: 70 },
      pitch: narrow ? 0 : 24,
      bearing: 0,
      duration: animate && !reducedMotion ? 700 : 0,
      easing: easeOut,
    });
  }

  /** Bring an asset picked outside the map into view, gently, only if it is not already visible. */
  function reveal(ref) {
    if (!state || !ref) return;
    const pts = ref.node ? [state.nodes.find((n) => n.id === ref.node)?.coords] : state.feeders.find((f) => f.id === ref.feeder)?.coords;
    if (!pts?.[0]) return;
    const W = container.clientWidth;
    const H = container.clientHeight;
    const inset = 60;
    const inView = pts.every((c) => {
      const p = map.project(c);
      return p.x > inset && p.x < W - inset && p.y > inset && p.y < H - inset;
    });
    if (inView) return;
    const [[w, s], [e, n]] = bounds(pts);
    map.easeTo({ center: [(w + e) / 2, (s + n) / 2], duration: reducedMotion ? 0 : 700, easing: easeOut });
  }

  function stepPulses(dt) {
    pulses = [];
    for (const f of state.feeders) {
      if (feederOut(f)) continue;
      const track = tracks.get(f.id);
      const util = Math.min(1.3, Math.abs(f.flowMw) / f.thermalLimitMw);
      if (util < 0.02) continue;
      const len = track.cum[track.cum.length - 1];
      const n = Math.max(1, Math.min(5, Math.round(len / 0.014)));
      if (!reducedMotion) track.phase = (track.phase + (dt * (0.006 + 0.026 * util)) / Math.max(len, 0.008)) % 1;
      const green = state.nodes[f.a].type === 'SOLAR_GEN' || state.nodes[f.a].type === 'BESS' || state.nodes[f.b].type === 'SOLAR_GEN' || state.nodes[f.b].type === 'BESS';
      const tint = green ? [103, 232, 249] : [209, 250, 229];
      for (let i = 0; i < n; i++) {
        const p = (track.phase + i / n) % 1;
        pulses.push({ position: along(f.coords, track.cum, f.flowMw >= 0 ? p : 1 - p), tint, r: 1.9 + 1.5 * Math.min(1, util) });
      }
    }
  }

  function layers(now) {
    const t = now / 1000;
    const blink = reducedMotion ? 1 : 0.55 + 0.45 * Math.sin(t * 6);
    const ver = state.version;
    const { PathLayer, ScatterplotLayer, TextLayer } = deck;
    const common = { pickable: false, parameters: { depthTest: false } };
    const named = map.getZoom() > 11.4;
    const hovFeeder = hovered?.feeder ? state.feeders.filter((f) => f.id === hovered.feeder) : [];
    const hovNode = hovered?.node ? state.nodes.filter((n) => n.id === hovered.node) : [];
    const selFeeder = selected?.feeder ? state.feeders.filter((f) => f.id === selected.feeder) : [];
    const selNode = selected?.node ? state.nodes.filter((n) => n.id === selected.node) : [];
    const sinceSel = (now - selectedAt) / 1000;
    const ripple = reducedMotion ? 1 : Math.min(1, sinceSel / 0.6);
    const breathe = reducedMotion ? 1 : 1 + 0.1 * Math.sin(t * 3.2);
    const hotFeeders = state.feeders.filter((f) => !feederOut(f) && f.thermalLoadPct >= 100);
    declutter(named);

    return [
      // Lines. One stable array per layer, so colour and width can ease between solves.
      new PathLayer({ ...common, id: 'casing', data: state.feeders, getPath: (f) => f.coords, getColor: [4, 7, 12, 220], getWidth: (f) => lineWidth(f) + 3.5, widthUnits: 'pixels', capRounded: true, jointRounded: true }),
      new PathLayer({ ...common, id: 'hover-feeder', data: hovFeeder, getPath: (f) => f.coords, getColor: [226, 232, 240, 110], getWidth: (f) => lineWidth(f) + 9, widthUnits: 'pixels', capRounded: true, jointRounded: true }),
      new PathLayer({ ...common, id: 'selected-feeder', data: selFeeder, getPath: (f) => f.coords, getColor: [255, 255, 255, 235], getWidth: (f) => lineWidth(f) + 5, widthUnits: 'pixels', capRounded: true, jointRounded: true, opacity: reducedMotion ? 1 : 0.75 + 0.25 * Math.sin(t * 3.2) }),
      new PathLayer({ ...common, id: 'feeders-out', data: state.feeders, getPath: (f) => f.coords, getColor: (f) => (!feederOut(f) ? [0, 0, 0, 0] : f.tripped ? [...RGB.crit, 180] : [...RGB.out, 200]), getWidth: 2, widthUnits: 'pixels', getDashArray: [4, 4], extensions: dash, updateTriggers: { getColor: ver }, transitions: transitions('getColor') }),
      new PathLayer({ ...common, id: 'feeders', data: state.feeders, getPath: (f) => f.coords, getColor: (f) => (feederOut(f) ? [...RGB[band(f.thermalLoadPct)], 0] : [...RGB[band(f.thermalLoadPct)], 235]), getWidth: lineWidth, widthUnits: 'pixels', capRounded: true, jointRounded: true, updateTriggers: { getColor: ver }, transitions: transitions('getColor') }),
      // Overloaded lines pulse: the blink is a uniform, so no attributes are rebuilt for it.
      new PathLayer({ ...common, id: 'feeders-hot', data: hotFeeders, getPath: (f) => f.coords, getColor: [255, 170, 170, 255], getWidth: (f) => Math.max(1.4, lineWidth(f) - 2.2), widthUnits: 'pixels', capRounded: true, opacity: 1 - blink, updateTriggers: { getWidth: ver } }),
      new PathLayer({ id: 'feeder-hit', data: state.feeders, pickable: true, getPath: (f) => f.coords, getColor: [0, 0, 0, 1], getWidth: 16, widthUnits: 'pixels', onHover: hover, onClick: pick, parameters: { depthTest: false } }),

      // Flow pulses: recomputed every frame.
      new ScatterplotLayer({ ...common, id: 'pulse-halo', data: pulses, getPosition: (p) => p.position, getRadius: (p) => p.r + 1.8, radiusUnits: 'pixels', filled: false, stroked: true, getLineColor: (p) => [...p.tint, 90], getLineWidth: 1, lineWidthUnits: 'pixels' }),
      new ScatterplotLayer({ ...common, id: 'pulse-core', data: pulses, getPosition: (p) => p.position, getRadius: (p) => p.r, radiusUnits: 'pixels', getFillColor: (p) => [...p.tint, 245] }),

      // Nodes.
      new ScatterplotLayer({ ...common, id: 'heat', data: state.nodes, getPosition: (n) => n.coords, getRadius: (n) => (isHot(n) ? RADIUS[n.type] + 4 + Math.min(14, (n.thermalPct - 75) * 0.28) : RADIUS[n.type]), radiusUnits: 'pixels', filled: true, getFillColor: (n) => [...RGB[band(n.thermalPct)], isHot(n) ? 34 : 0], stroked: true, getLineColor: (n) => [...RGB[band(n.thermalPct)], isHot(n) ? 200 : 0], getLineWidth: 1.6, lineWidthUnits: 'pixels', updateTriggers: { getRadius: ver, getFillColor: ver, getLineColor: ver }, transitions: transitions('getRadius', 'getFillColor', 'getLineColor') }),
      new ScatterplotLayer({ ...common, id: 'hover-node', data: hovNode, getPosition: (n) => n.coords, getRadius: (n) => RADIUS[n.type] + 7, radiusUnits: 'pixels', filled: true, getFillColor: [226, 232, 240, 40], stroked: true, getLineColor: [226, 232, 240, 170], getLineWidth: 1.5, lineWidthUnits: 'pixels' }),
      new ScatterplotLayer({ ...common, id: 'select-ripple', data: ripple < 1 ? selNode : [], getPosition: (n) => n.coords, getRadius: (n) => RADIUS[n.type] + 4, radiusUnits: 'pixels', radiusScale: 1 + 2.2 * easeOut(ripple), filled: false, stroked: true, getLineColor: [255, 255, 255, 255], getLineWidth: 2, lineWidthUnits: 'pixels', opacity: 1 - ripple }),
      new ScatterplotLayer({ ...common, id: 'selected-node', data: selNode, getPosition: (n) => n.coords, getRadius: (n) => RADIUS[n.type] + 5.5, radiusUnits: 'pixels', radiusScale: breathe, filled: false, stroked: true, getLineColor: [255, 255, 255, 255], getLineWidth: 2, lineWidthUnits: 'pixels' }),
      new ScatterplotLayer({ id: 'nodes', data: state.nodes, pickable: true, onHover: hover, onClick: pick, parameters: { depthTest: false }, getPosition: (n) => n.coords, getRadius: (n) => RADIUS[n.type], radiusUnits: 'pixels', stroked: true, getFillColor: (n) => (nodeDark(n) ? [...RGB.ground, 255] : n.type === 'BULK_SUB' ? [...nodeColor(n), 255] : [12, 22, 34, 255]), getLineColor: (n) => [...nodeColor(n), 255], getLineWidth: (n) => (n.priorityTier === 1 ? 3.2 : 2.2), lineWidthUnits: 'pixels', updateTriggers: { getFillColor: ver, getLineColor: ver }, transitions: transitions('getFillColor', 'getLineColor') }),
      new ScatterplotLayer({ ...common, id: 'node-core', data: state.nodes, getPosition: (n) => n.coords, getRadius: (n) => (n.type === 'BULK_SUB' || nodeDark(n) ? 0 : LOAD_TYPES.has(n.type) ? (RADIUS[n.type] - 3) * Math.sqrt(Math.max(0, n.demandMw > 0 ? n.servedMw / n.demandMw : 0)) : 2.4), radiusUnits: 'pixels', getFillColor: (n) => [...nodeColor(n), 255], updateTriggers: { getRadius: ver, getFillColor: ver }, transitions: transitions('getRadius', 'getFillColor') }),

      // Labels, decluttered by declutter() above: a name that would overlap a more important one is left out.
      new TextLayer({
        ...common,
        id: 'labels',
        data: shownNodes,
        getPosition: (n) => n.coords,
        getText: (n) => (named ? n.name.replace(/ \d+ kV$/, '') : n.code),
        getSize: named ? 14 : 13,
        sizeUnits: 'pixels',
        getColor: (n) => (nodeDark(n) ? [255, 160, 160, 255] : [214, 224, 238, 255]),
        getPixelOffset: (n) => [0, -(RADIUS[n.type] + 9)],
        fontFamily: "'Sofia Sans Condensed', 'Arial Narrow', sans-serif",
        fontWeight: 600,
        characterSet: 'auto',
        fontSettings: { sdf: true, fontSize: 64, radius: 14, buffer: 8, cutoff: 0.2, smoothing: 0.2 },
        outlineWidth: 5,
        outlineColor: [6, 9, 15, 255],
        updateTriggers: { getText: named, getSize: named, getColor: ver },
      }),
    ];
  }

  const ro = new ResizeObserver(() => map.resize());
  ro.observe(container);

  return {
    mode: tiles ? 'map' : 'plain',
    setNetwork(nextNet, nextState) {
      const cityChanged = net && net.id !== nextNet.id;
      const apply = () => {
        net = nextNet;
        state = nextState;
        hovered = null;
        shownKey = '';
        tracks = new Map(state.feeders.map((f) => [f.id, { cum: measure(f.coords), phase: (f.impedance * 97) % 1 }]));
        pulses = [];
        fit({ animate: false });
      };
      if (cityChanged && !firstFit) crossfade(container, apply, reducedMotion);
      else apply();
      firstFit = false;
    },
    setState(next) {
      state = next;
    },
    select(ref, { reveal: bringIntoView = false } = {}) {
      if (!sameRef(ref, selected)) selectedAt = performance.now();
      selected = ref;
      if (bringIntoView) reveal(ref);
    },
    frame(now) {
      if (!state) return;
      const dt = Math.min(0.1, Math.max(0, (now - lastFrame) / 1000));
      lastFrame = now;
      stepPulses(dt);
      overlay.setProps({ layers: layers(now) });
      tooltip.refresh();
    },
    fit,
    /** Read-only hooks for tests. */
    debug: { zoom: () => map.getZoom(), center: () => map.getCenter().toArray(), project: (c) => map.project(c), scrollZoomCooperative: () => map.cooperativeGestures?.isEnabled?.() ?? true },
  };
}

/** "Show the whole grid" button, styled like MapLibre's own controls. */
class FitControl {
  constructor(onFit) {
    this.onFit = onFit;
  }

  onAdd() {
    const box = document.createElement('div');
    box.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'gp-fit';
    b.title = 'Show the whole grid (F)';
    b.setAttribute('aria-label', 'Show the whole grid');
    // Constant markup: four corner brackets.
    b.innerHTML = '<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M3 7V3h4M13 3h4v4M17 13v4h-4M7 17H3v-4" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
    b.addEventListener('click', () => this.onFit());
    box.append(b);
    this.box = box;
    return box;
  }

  onRemove() {
    this.box.remove();
  }
}

/* ------------------------------------------------------------------ tooltip */

/** One tooltip, built once. Text updates in place while hovered; position moves by transform. */
function createTooltip(tip, container) {
  const title = document.createElement('b');
  const line = document.createElement('span');
  line.className = 'tip-line';
  const meter = document.createElement('span');
  meter.className = 'tip-meter';
  const fill = document.createElement('i');
  meter.append(fill);
  const cue = document.createElement('span');
  cue.className = 'cue';
  cue.textContent = 'Click to inspect';
  tip.replaceChildren(title, line, meter, cue);
  tip.hidden = false;
  tip.setAttribute('aria-hidden', 'true');
  let obj = null;
  let x = 0;
  let y = 0;
  let lastText = '';

  function content() {
    const o = obj;
    let pct = null;
    let text;
    let name;
    if ('from' in o) {
      name = `${o.id}, ${o.voltageKv} kV${o.isTieLine ? ' tie' : ''}`;
      if (o.faulted) text = 'Faulted and locked out';
      else if (o.tripped) text = 'Tripped on overload';
      else if (!o.switchClosed) text = 'Switched open';
      else {
        text = `${Math.abs(o.flowMw).toFixed(0)} of ${o.thermalLimitMw} MW · ${o.thermalLoadPct.toFixed(0)}%`;
        pct = o.thermalLoadPct;
      }
    } else {
      name = o.name;
      if (nodeDark(o)) text = o.breakerClosed ? 'No supply reaches it' : 'Breaker open';
      else if (o.type === 'BULK_SUB') {
        text = `Supplying ${o.mechMw.toFixed(0)} of ${o.maxCapacityMw} MW`;
        pct = (o.mechMw / o.maxCapacityMw) * 100;
      } else if (o.type === 'BESS') text = `${o.bessMw >= 0 ? 'Discharging' : 'Charging'} ${Math.abs(o.bessMw).toFixed(0)} MW · ${o.batterySocPct.toFixed(0)}% full`;
      else if (o.type === 'SOLAR_GEN') text = `Generating ${o.solarMw.toFixed(1)} MW`;
      else {
        text = `Serving ${o.servedMw.toFixed(0)} of ${o.demandMw.toFixed(0)} MW`;
        pct = o.thermalPct;
      }
    }
    const key = `${name}|${text}|${pct === null ? '' : Math.round(pct)}`;
    if (key === lastText) return;
    lastText = key;
    title.textContent = name;
    line.textContent = text;
    meter.hidden = pct === null;
    if (pct !== null) {
      fill.style.width = `${Math.min(100, pct).toFixed(0)}%`;
      fill.dataset.band = band(pct);
    }
  }

  function place() {
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const left = Math.max(6, Math.min(x + 16, container.clientWidth - w - 6));
    const top = y + 18 + h > container.clientHeight ? Math.max(6, y - h - 14) : y + 18;
    tip.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }

  return {
    show(o, px, py) {
      const changed = o !== obj;
      obj = o;
      x = px;
      y = py;
      if (changed) lastText = '';
      content();
      place();
      tip.classList.add('on');
    },
    hide() {
      obj = null;
      tip.classList.remove('on');
    },
    /** Keep the numbers live while the pointer rests. */
    refresh() {
      if (obj) content();
    },
  };
}

/* ------------------------------------------------------------------ schematic fallback */

function createSchematic({ container, tooltip, onSelect, reducedMotion }) {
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
  let hovered = null;
  let last = 0;
  let ver = -1;
  const els = { feeders: new Map(), nodes: new Map() };
  const css = (c) => `rgb(${c.join(',')})`;

  const find = (ev) => {
    const el = ev.target.closest?.('[data-id]');
    if (!el || !state) return null;
    return el.dataset.kind === 'node' ? state.nodes.find((n) => n.id === el.dataset.id) : state.feeders.find((f) => f.id === el.dataset.id);
  };
  svg.addEventListener('click', (ev) => {
    const o = find(ev);
    if (!o) return;
    tooltip.hide();
    onSelect(o);
  });
  svg.addEventListener('pointermove', (ev) => {
    const o = find(ev);
    const ref = o && refOf(o);
    if (!sameRef(ref, hovered)) {
      hovered = ref;
      ver = -1;
    }
    const r = container.getBoundingClientRect();
    if (o) tooltip.show(o, ev.clientX - r.left, ev.clientY - r.top);
    else tooltip.hide();
  });
  svg.addEventListener('pointerleave', () => {
    hovered = null;
    ver = -1;
    tooltip.hide();
  });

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
        els.feeders.set(f.id, make('path', { d, fill: 'none', 'stroke-linecap': 'round', class: 'sc-line' }));
        make('path', { d, fill: 'none', stroke: 'transparent', 'stroke-width': 18, 'data-id': f.id, 'data-kind': 'feeder' });
      }
      for (const nd of state.nodes) {
        const [x, y] = xy(nd.coords);
        els.nodes.set(nd.id, make('circle', { cx: x, cy: y, r: RADIUS[nd.type] * 1.25, 'data-id': nd.id, 'data-kind': 'node', class: 'sc-node' }));
        make('text', { x, y: y - RADIUS[nd.type] * 1.25 - 7, 'text-anchor': 'middle' }).textContent = nd.code;
      }
      ver = -1;
    },
    setState(next) {
      state = next;
      ver = -1;
    },
    select(ref) {
      selected = ref;
      ver = -1;
    },
    frame(now) {
      if (!state) return;
      tooltip.refresh();
      if (now - last < 100 || ver === state.version) return;
      last = now;
      ver = state.version;
      for (const f of state.feeders) {
        const el = els.feeders.get(f.id);
        const out = feederOut(f);
        const sel = selected?.feeder === f.id;
        const hov = hovered?.feeder === f.id;
        el.style.stroke = sel ? '#fff' : css(out ? (f.tripped ? RGB.crit : RGB.out) : RGB[band(f.thermalLoadPct)]);
        el.style.strokeWidth = (f.voltageKv >= 200 ? 6 : f.voltageKv >= 100 ? 4.5 : 3) + (sel ? 3 : hov ? 3 : 0);
        el.style.strokeDasharray = out ? '6 7' : 'none';
        el.style.opacity = out ? 0.6 : 1;
      }
      for (const n of state.nodes) {
        const el = els.nodes.get(n.id);
        const sel = selected?.node === n.id;
        el.style.stroke = sel ? '#fff' : css(nodeColor(n));
        el.style.fill = n.type === 'BULK_SUB' && !nodeDark(n) ? css(RGB.ok) : hovered?.node === n.id ? '#24344a' : '#0c1622';
        el.style.strokeWidth = (n.priorityTier === 1 ? 4 : 2.6) + (sel ? 1.5 : 0);
        el.classList.toggle('is-selected', sel && !reducedMotion);
      }
    },
    fit() {},
    debug: { zoom: () => 0, center: () => [0, 0], project: () => null, scrollZoomCooperative: () => true },
  };
}
