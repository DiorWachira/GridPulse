/**
 * First-run guide and help drawer.
 *
 * Opt-in: a small invitation shows once. Each step hangs a numbered aerial marker ball on a
 * sagging cable between the card and its target. The target stays clickable through the veil.
 */

import { $, h } from './panels.js';
import { spanPath } from './scene.js';

const SEEN = 'gridpulse.guide.seen';

const STEPS = [
  { target: '#drills', group: 'controls', title: 'Start here: a crisis drill', text: 'Each drill sets the clock and breaks something. With nobody at the desk, the evening peak blacks out most of Nairobi within 20 seconds.' },
  { target: '#situation', group: 'controls', title: 'Read the situation line', text: 'It stays pinned at the top and always says what is wrong and what to do next. Red means a line is about to trip.' },
  { target: '#stabilizer', group: 'controls', title: 'Ask for help', text: 'Stabilize grid dispatches batteries, switches tie-lines, then solves for the smallest load shed. Auto-pilot runs it whenever a limit is close.' },
  { target: '#reed', group: 'metrics', title: 'Frequency is the pulse', text: 'Each reed is tuned to one frequency, and the tallest marks where the grid is running. Too little supply drags it left, and relays start shedding load.' },
  { target: '#tiles', group: 'metrics', title: 'Your score', text: 'Each tile says what it measures. Keep SAIDI, the minutes without power, low and Tier-1 uptime at 100.' },
  { target: '.map-panel', group: 'map', title: 'This is your grid', text: 'Lines carry power from bulk substations to districts. Moving dots show the direction of flow; faster dots mean a line is working harder.' },
  { target: '#legend', group: 'map', title: 'Watch the colour', text: 'Green is comfortable, amber is above 75% of rating, crimson is overloaded. Dashed lines are out of service.' },
  { target: '#inspector', group: 'map', title: 'Take the controls', text: 'Click anything on the map, or pick it here. Each control says what it does. The discs on the string show priority: three discs is Tier 1.' },
  { target: '#dock', group: 'time', title: 'Two clocks', text: 'Drag through the day to change sun and demand. The day runs fast, but relays always count real seconds, so you have time to act.' },
  { target: '#spansPanel', group: 'map', title: 'Hot lines sag', text: 'Real conductors droop as they heat. The worst line is on top. Click one to inspect it.' },
  { target: '#logPanel', group: 'controls', title: 'Every move is explained', text: 'The log records each switch, relay and stabilizer move with its reason. Filter it to see only what the stabilizer did, or only what you did.' },
  { target: '#btnHelp', group: 'time', title: 'Come back any time', text: 'Press ? for this guide, the keyboard map and a glossary. Now start the evening drill and press S.' },
];

const GROUPS = { controls: 'Drills and controls', metrics: 'Meters', map: 'Map and lines', time: 'Time' };

const KEYS = [
  ['Space', 'Pause or run'],
  ['S', 'Stabilize grid'],
  ['A', 'Auto-pilot on or off'],
  ['1 to 4', 'Start a crisis drill'],
  ['G', 'Switch city'],
  ['F', 'Show the whole grid on the map'],
  ['Ctrl + scroll', 'Zoom the map (two fingers on a phone)'],
  ['?', 'Open this drawer'],
  ['← →', 'Guide steps, or read the chart'],
  ['Esc', 'Close'],
];

const TERMS = [
  ['Feeder', 'A line that carries power to a district.'],
  ['Tie-switch', 'A normally open link to a neighbour, closed in an emergency.'],
  ['Islanding', 'Splitting a part of the grid off so it can run alone.'],
  ['Minimum cut', 'The set of lines that separates two areas while interrupting the least power.'],
  ['Load shed', 'Switching off some demand on purpose to save the rest.'],
  ['Under-frequency relay', 'Sheds load by itself when frequency falls too far.'],
  ['BESS', 'A battery big enough to help a city.'],
  ['C-rate', 'How fast a battery may charge or discharge.'],
  ['Reserve margin', 'Spare supply as a share of load.'],
  ['SAIDI, SAIFI', 'Average minutes without power, and average number of interruptions, per customer.'],
];

const FLOW = [
  'Weather and the hour set demand and solar output for every node.',
  'The solver finds connected islands and solves DC power flow in each one.',
  'Supply minus demand, divided by inertia, moves frequency.',
  'Relays time every overload and open at 3 seconds.',
  'The stabilizer tries moves on a copy of the grid and applies the cheapest plan.',
];

const store = {
  get: () => {
    try {
      return localStorage.getItem(SEEN);
    } catch {
      return null;
    }
  },
  set: () => {
    try {
      localStorage.setItem(SEEN, '1');
    } catch {
      /* private mode: the invitation may show again */
    }
  },
};

export function createGuide({ onBusy }) {
  let steps = [];
  let at = -1;
  let card = null;
  let veil = [];
  let svg = null;
  let raf = 0;
  let back = null;
  let invite = null;
  let lastBox = '';

  const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function offer() {
    if (store.get()) return;
    invite = h(
      'aside',
      { class: 'invite', role: 'dialog', 'aria-label': 'Guide offer' },
      h('h2', {}, 'First time at the desk?'),
      h('p', {}, 'Twelve short stops show how the grid fails and how you save it.'),
      h('div', {}, h('button', { type: 'button', class: 'btn', id: 'inviteStart', onclick: () => start() }, 'Start guide'), h('button', { type: 'button', class: 'btn quiet', id: 'inviteSkip', onclick: () => dismiss() }, 'Not now')),
    );
    document.body.append(invite);
  }

  function dismiss() {
    store.set();
    invite?.remove();
    invite = null;
  }

  function start(group = null) {
    dismiss();
    if (help.open) help.close();
    stop(false);
    steps = STEPS.filter((s) => (!group || s.group === group) && document.querySelector(s.target)?.getClientRects().length);
    if (!steps.length) return;
    back = document.activeElement;
    onBusy?.(true);
    veil = [0, 1, 2, 3].map(() => h('div', { class: 'veil' }));
    svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'guide-svg');
    svg.setAttribute('aria-hidden', 'true');
    card = h('section', { class: 'guide-card', role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': 'guideTitle', tabindex: '-1' });
    document.body.append(...veil, svg, card);
    document.addEventListener('keydown', onKey, true);
    go(0);
    loop();
  }

  function stop(restore = true) {
    if (at < 0) return;
    at = -1;
    cancelAnimationFrame(raf);
    document.removeEventListener('keydown', onKey, true);
    for (const v of veil) v.remove();
    svg?.remove();
    card?.remove();
    card = null;
    lastBox = '';
    onBusy?.(false);
    if (restore) (back?.isConnected ? back : $('btnHelp')).focus?.();
  }

  function go(i) {
    if (i < 0) return;
    if (i >= steps.length) {
      stop();
      return;
    }
    at = i;
    const s = steps[i];
    const n = steps.length;
    const balls = steps.map((_, k) => `<circle cx="${8 + (k * 296) / Math.max(1, n - 1)}" cy="${(6 + 22 * (k / Math.max(1, n - 1)) * (1 - k / Math.max(1, n - 1))).toFixed(1)}" r="${k === i ? 5.5 : 3.6}" fill="${k <= i ? '#ff6a13' : '#334155'}"/>`).join('');
    const progress = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    progress.setAttribute('class', 'guide-progress');
    progress.setAttribute('viewBox', '0 0 312 22');
    progress.setAttribute('aria-hidden', 'true');
    progress.innerHTML = `<path d="${spanPath(8, 6, 304, 6, 5.5)}" fill="none" stroke="#5b6b80"/>${balls}`;
    card.replaceChildren(
      h('button', { type: 'button', class: 'close', 'aria-label': 'Close guide', onclick: () => stop() }, '×'),
      h('h2', { id: 'guideTitle' }, s.title),
      h('p', { 'aria-live': 'polite' }, s.text),
      progress,
      h(
        'div',
        { class: 'guide-nav' },
        h('span', { class: 'num' }, `${i + 1} / ${n}`),
        i > 0 ? h('button', { type: 'button', class: 'btn', id: 'guideBack', onclick: () => go(i - 1) }, 'Back') : null,
        h('button', { type: 'button', class: 'btn go', id: 'guideNext', onclick: () => go(i + 1) }, i === n - 1 ? 'Finish' : 'Next'),
      ),
    );
    const el = document.querySelector(s.target);
    el?.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' });
    lastBox = '';
    card.querySelector('#guideNext').focus({ preventScroll: true });
  }

  function place() {
    const el = document.querySelector(steps[at].target);
    if (!el || !card) return;
    const r = el.getBoundingClientRect();
    const W = window.innerWidth;
    const H = window.innerHeight;
    const pad = 5;
    // Clamp to the viewport. While the page is still scrolling to a target, it can be off screen:
    // the box collapses to an empty band instead of going negative.
    const t = Math.min(H, Math.max(0, r.top - pad));
    const box = { l: Math.max(0, r.left - pad), t, r: Math.min(W, r.right + pad), b: Math.max(t, Math.min(H, r.bottom + pad)) };
    const visible = box.b - box.t > 8 && box.r - box.l > 8;
    const cw = card.offsetWidth;
    const ch = card.offsetHeight;
    const k = [box.l, box.t, box.r, box.b, W, H, cw, ch].map(Math.round).join();
    if (k === lastBox) return;
    lastBox = k;
    const set = (d, l, t, w, hh) => Object.assign(d.style, { left: `${l}px`, top: `${t}px`, width: `${Math.max(0, w)}px`, height: `${Math.max(0, hh)}px` });
    set(veil[0], 0, 0, W, box.t);
    set(veil[1], 0, box.b, W, H - box.b);
    set(veil[2], 0, box.t, box.l, box.b - box.t);
    set(veil[3], box.r, box.t, W - box.r, box.b - box.t);

    const gap = 74;
    let x;
    let y;
    if (W <= 640) {
      x = 12;
      y = (box.t + box.b) / 2 > H / 2 ? 12 : H - ch - 12;
    } else {
      const mid = Math.min(H - ch - 12, Math.max(12, (box.t + box.b) / 2 - ch / 2));
      if (W - box.r > cw + gap + 12) [x, y] = [box.r + gap, mid];
      else if (box.l > cw + gap + 12) [x, y] = [box.l - gap - cw, mid];
      else if (H - box.b > ch + gap) [x, y] = [Math.min(W - cw - 12, Math.max(12, (box.l + box.r) / 2 - cw / 2)), box.b + gap];
      else if (box.t > ch + gap) [x, y] = [Math.min(W - cw - 12, Math.max(12, (box.l + box.r) / 2 - cw / 2)), box.t - gap - ch];
      else [x, y] = [W / 2 - cw / 2, H - ch - 40];
    }
    Object.assign(card.style, { left: `${x}px`, top: `${y}px` });
    const tx = Math.min(box.r - 10, Math.max(box.l + 10, x + cw / 2));
    const ty = Math.min(box.b - 8, Math.max(box.t + 8, y + ch / 2));
    const sx = tx > x + cw ? x + cw : tx < x ? x : tx;
    const sy = ty > y + ch ? y + ch : ty < y ? y : y + ch / 2;
    const ex = sx >= box.l && sx <= box.r ? sx : sx < box.l ? box.l : box.r;
    const ey = sy >= box.t && sy <= box.b ? sy : sy < box.t ? box.t : box.b;
    const len = Math.hypot(ex - sx, ey - sy);
    const sag = Math.min(16, len * 0.16);
    const bx = (sx + ex) / 2;
    const by = (sy + ey) / 2 + sag;
    if (!visible) {
      svg.innerHTML = '';
      return;
    }
    const ring = `<rect x="${box.l + 1}" y="${box.t + 1}" width="${box.r - box.l - 2}" height="${box.b - box.t - 2}" fill="none" stroke="#ff6a13" stroke-width="2"/>`;
    const cable = W > 640 && len > 24 ? `<path d="${spanPath(sx, sy, ex, ey, sag)}" fill="none" stroke="#cbd5e1" stroke-width="1.6"/><circle cx="${bx}" cy="${by}" r="15" fill="#ff6a13"/><path d="M${bx - 15} ${by}h30" stroke="#b8470a" stroke-width="1.4"/><text x="${bx}" y="${by + 5}" text-anchor="middle" font-family="Red Hat Mono, monospace" font-size="14" font-weight="600" fill="#160800">${at + 1}</text>` : '';
    svg.innerHTML = ring + cable;
  }

  function loop() {
    if (at < 0) return;
    place();
    raf = requestAnimationFrame(loop);
  }

  function onKey(ev) {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      stop();
    } else if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
      if (ev.target.matches?.('input, select, canvas')) return;
      ev.preventDefault();
      ev.stopPropagation();
      go(at + (ev.key === 'ArrowRight' ? 1 : -1));
    } else if (ev.key === 'Tab') {
      const items = [...card.querySelectorAll('button')];
      const first = items[0];
      const last = items[items.length - 1];
      if (!card.contains(document.activeElement)) {
        ev.preventDefault();
        first.focus();
      } else if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    }
  }

  const help = h(
    'dialog',
    { class: 'help', id: 'helpDialog', 'aria-labelledby': 'helpTitle' },
    h('div', { class: 'panel-head' }, h('h2', { id: 'helpTitle' }, 'Guide and help'), h('button', { type: 'button', class: 'btn quiet small', onclick: () => help.close() }, 'Close')),
    h(
      'div',
      { class: 'tours' },
      h('button', { type: 'button', class: 'btn', id: 'tourAll', onclick: () => start() }, 'Full guide'),
      ...Object.entries(GROUPS).map(([g, label]) => h('button', { type: 'button', class: 'btn quiet', onclick: () => start(g) }, label)),
    ),
    h('h3', {}, 'How it works'),
    h('ol', {}, ...FLOW.map((t) => h('li', {}, t))),
    h('h3', {}, 'Keyboard'),
    h('dl', {}, ...KEYS.flatMap(([k, t]) => [h('dt', {}, h('kbd', {}, k)), h('dd', {}, t)])),
    h('h3', {}, 'Words'),
    h('dl', {}, ...TERMS.flatMap(([k, t]) => [h('dt', {}, k), h('dd', {}, t)])),
  );
  document.body.append(help);
  help.addEventListener('click', (ev) => {
    if (ev.target === help) help.close();
  });

  return {
    offer,
    start,
    stop,
    get running() {
      return at >= 0;
    },
    toggleHelp() {
      if (at >= 0) return;
      if (help.open) help.close();
      else help.showModal();
    },
  };
}
