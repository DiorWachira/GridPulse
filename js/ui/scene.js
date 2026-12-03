/**
 * The world behind the desk: a transmission corridor at night.
 *
 * Every cluster of lights on the horizon is one real load on the grid, placed by its longitude.
 * Lights go out with their district. The conductors overhead sag with the hottest span.
 */

const NS = 'http://www.w3.org/2000/svg';

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const seedOf = (s) => [...s].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);

/** A conductor between two points, drooping by `sag` at mid-span (parabolic form of the catenary). */
export function spanPath(x1, y1, x2, y2, sag) {
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2 + sag * 2;
  return `M${x1.toFixed(1)} ${y1.toFixed(1)}Q${mx.toFixed(1)} ${my.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
}

/** A vertical insulator string of `discs` sheds from (x, y). */
export function insulator(x, y, discs, r = 4, gap = 5, color = '#8fa1b8') {
  let out = `<path d="M${x} ${y}v${discs * gap + 5}" stroke="${color}" stroke-width="1.4"/>`;
  for (let i = 0; i < discs; i++) {
    const cy = y + 4 + i * gap;
    out += `<path d="M${x - r} ${cy + 1.6}Q${x} ${cy - 3.4} ${x + r} ${cy + 1.6}Z" fill="${color}"/>`;
  }
  return out;
}

/** Lattice tower. Returns SVG and the conductor attachment points. */
function tower(x, base, h, { stroke, width, panels }) {
  const top = base - h;
  const bw = h * 0.13;
  const ww = h * 0.032;
  const waist = top + h * 0.42;
  const leg = (s) => `M${x + s * bw} ${base}L${x + s * ww} ${waist}L${x + s * ww * 0.7} ${top + h * 0.06}L${x} ${top}`;
  let d = leg(-1) + leg(1);
  for (let i = 0; i < panels; i++) {
    const t0 = i / panels;
    const t1 = (i + 1) / panels;
    const y0 = base + (waist - base) * t0;
    const y1 = base + (waist - base) * t1;
    const w0 = bw + (ww - bw) * t0;
    const w1 = bw + (ww - bw) * t1;
    d += `M${x - w0} ${y0}L${x + w1} ${y1}M${x + w0} ${y0}L${x - w1} ${y1}`;
  }
  const ends = [];
  for (let a = 0; a < 3; a++) {
    const y = top + h * (0.1 + a * 0.14);
    const len = h * [0.17, 0.23, 0.19][a];
    d += `M${x - len} ${y}L${x - ww} ${y - h * 0.035}L${x + ww} ${y - h * 0.035}L${x + len} ${y}L${x + ww} ${y + h * 0.012}L${x - ww} ${y + h * 0.012}Z`;
    ends.push([x - len, y], [x + len, y]);
  }
  const drop = h * 0.05;
  return {
    svg: `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linejoin="round"/>`,
    ends,
    drop,
    points: ends.map(([px, py]) => [px, py + drop]),
    top: [x, top],
  };
}

const TOWER_STROKES = ['#2b3d55', '#30445f', '#364c69', '#3d5573', '#476080', '#52698a', '#52698a'];

export function createScene(svg) {
  let groups = new Map();
  let conductors = [];
  let lastSag = -1;

  function setSag(pct) {
    const sag = 3 + 11 * Math.min(1.3, pct / 100) ** 1.5;
    if (Math.abs(sag - lastSag) < 0.15) return;
    lastSag = sag;
    for (const c of conductors) c.el.setAttribute('d', spanPath(c.x1, c.y1, c.x2, c.y2, sag * c.scale));
  }

  function build(net) {
    const W = window.innerWidth;
    const H = Math.max(window.innerHeight, 560);
    // The horizon sits just under the header text, above the command bar.
    const horizon = window.innerWidth <= 640 ? 64 : 100;
    const rand = rng(seedOf(net.id));
    groups = new Map();
    conductors = [];
    lastSag = -1;

    let out = `<defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#060910"/><stop offset=".55" stop-color="#0d1726"/><stop offset="1" stop-color="#20344e"/></linearGradient>
      <linearGradient id="soil" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0c1521"/><stop offset=".3" stop-color="#080d15"/><stop offset="1" stop-color="#05080e"/></linearGradient>
    </defs>
    <rect width="${W}" height="${horizon}" fill="url(#sky)"/>`;
    for (let i = 0; i < 70; i++) {
      out += `<circle cx="${(rand() * W).toFixed(0)}" cy="${(rand() * horizon * 0.7).toFixed(0)}" r="${(0.4 + rand() * 0.6).toFixed(2)}" fill="#c7d5e8" opacity="${(0.15 + rand() * 0.4).toFixed(2)}"/>`;
    }
    for (const [k, fill, amp] of [[0, '#14243a', 17], [1, '#0d1826', 9]]) {
      let d = `M0 ${horizon}`;
      const p = rand() * 6;
      for (let x = 0; x <= W; x += 24) {
        const y = horizon - 2 - amp * (0.55 + 0.45 * Math.sin(x / (190 - k * 70) + p)) * (0.6 + 0.4 * Math.sin(x / 71 + p));
        d += `L${x} ${y.toFixed(1)}`;
      }
      out += `<path d="${d}L${W} ${horizon}Z" fill="${fill}"/>`;
    }
    out += `<rect y="${horizon}" width="${W}" height="${H - horizon}" fill="url(#soil)"/>`;

    // The city: each load is a cluster of lights at its longitude.
    const loads = net.nodes.filter((n) => n.baseMw > 0);
    const lngs = loads.map((n) => n.coords[0]);
    const lo = Math.min(...lngs);
    const hi = Math.max(...lngs);
    for (const n of loads) {
      const cx = W * (0.04 + 0.92 * ((n.coords[0] - lo) / (hi - lo)));
      const count = Math.round(10 + n.baseMw * 0.42);
      const spread = 18 + n.baseMw * 0.7;
      const tint = n.priorityTier === 1 ? '#a5e8f5' : n.type === 'COMMERCIAL' ? '#e8eefc' : '#ffd9a0';
      let g = '';
      for (let i = 0; i < count; i++) {
        const dx = (rand() + rand() - 1) * spread;
        const y = horizon - 1 - rand() * rand() * (n.type === 'COMMERCIAL' ? 13 : 5) + (rand() < 0.35 ? rand() * 7 : 0);
        const s = (0.9 + rand() * 1.1).toFixed(1);
        g += `<rect x="${(cx + dx).toFixed(1)}" y="${y.toFixed(1)}" width="${s}" height="${s}" opacity="${(0.45 + rand() * 0.55).toFixed(2)}"/>`;
      }
      out += `<g data-light="${n.id}" fill="${tint}">${g}</g>`;
    }

    // Towers recede to the horizon on the left and come forward on the right, then leave the frame.
    const spots = [
      [0.3, horizon + 1, 26], [0.345, horizon + 3, 34], [0.405, horizon + 6, 46], [0.49, horizon + 12, 64],
      [0.62, horizon + 26, 96], [0.83, horizon + 62, 138], [1.17, horizon + 150, 240],
    ];
    // On a phone the big near towers would run behind the header text: keep the distant ones.
    if (W <= 640) spots.splice(4);
    const towers = spots.map(([fx, base, h], i) => tower(W * fx, base, h, { stroke: TOWER_STROKES[i], width: 0.5 + i * 0.16, panels: 3 + i }));
    for (let i = 0; i < towers.length - 1; i++) {
      towers[i].points.forEach(([x1, y1], k) => {
        const [x2, y2] = towers[i + 1].points[k];
        conductors.push({ x1, y1, x2, y2, scale: Math.hypot(x2 - x1, y2 - y1) / 300 });
        out += `<path data-c fill="none" stroke="#6d83a3" stroke-opacity="${(0.28 + i * 0.07).toFixed(2)}" stroke-width="${(0.5 + i * 0.14).toFixed(2)}"/>`;
      });
      out += `<path d="${spanPath(...towers[i].top, ...towers[i + 1].top, 4)}" fill="none" stroke="#4a5f7d" stroke-width=".6" stroke-opacity=".6"/>`;
    }
    towers.forEach((t, i) => {
      out += t.svg;
      for (const [x, y] of t.ends) out += `<path d="M${x} ${y}v${t.drop}" stroke="#7488a5" stroke-width="${0.6 + i * 0.25}" stroke-dasharray="${1 + i * 0.3} ${0.6 + i * 0.15}"/>`;
    });

    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('preserveAspectRatio', 'xMidYMin slice');
    svg.innerHTML = out;
    svg.querySelectorAll('[data-light]').forEach((g) => groups.set(g.dataset.light, { g, v: -1 }));
    svg.querySelectorAll('[data-c]').forEach((p, i) => (conductors[i].el = p));
    setSag(60);
  }

  return {
    build,
    update(state, worstPct) {
      for (const n of state.nodes) {
        const item = groups.get(n.id);
        if (!item) continue;
        const v = n.demandMw > 0 ? Math.round((n.servedMw / n.demandMw) * 20) / 20 : 1;
        if (v === item.v) continue;
        item.v = v;
        item.g.setAttribute('opacity', v <= 0 ? '0' : String(0.25 + 0.75 * v));
      }
      setSag(worstPct);
    },
  };
}

/** Steel cross-arm in the foreground, overlapping the map frame. */
export function drawCrossarm(svg) {
  const W = 300;
  const scale = (svg.clientWidth || 236) / W;
  const H = Math.max(190, (svg.clientHeight || 190) / scale);
  const steel = '#8496ae';
  const dark = '#3c4b60';
  const x0 = 34;
  const y0 = 46;
  const x1 = 238;
  const y1 = 66;
  const depth = 30;
  let arm = `M${x0} ${y0}L${x1} ${y1}L${x0} ${y0 + depth}`;
  const n = 7;
  for (let i = 0; i < n; i++) {
    const topAt = (t) => [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t];
    const botAt = (t) => [x0 + (x1 - x0) * t, y0 + depth + (y1 - y0 - depth) * t];
    const [a, b] = i % 2 ? [topAt(i / n), botAt((i + 1) / n)] : [botAt(i / n), topAt((i + 1) / n)];
    arm += `M${a[0].toFixed(1)} ${a[1].toFixed(1)}L${b[0].toFixed(1)} ${b[1].toFixed(1)}`;
  }
  // Two legs with cross-bracing, running out of the bottom of the frame.
  let legs = `M${26 - H * 0.02} ${H}L26 0M${34 + H * 0.02} ${H}L34 0`;
  for (let y = 14, side = 0; y < H; side ^= 1) {
    const next = y + 26 + y * 0.06;
    const xa = side ? 34 + y * 0.02 : 26 - y * 0.02;
    const xb = side ? 26 - next * 0.02 : 34 + next * 0.02;
    legs += `M${xa.toFixed(1)} ${y.toFixed(1)}L${xb.toFixed(1)} ${next.toFixed(1)}`;
    y = next;
  }
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('preserveAspectRatio', 'xMinYMin meet');
  svg.innerHTML =
    `<path d="${legs}${arm}" fill="none" stroke="#04070c" stroke-width="6" stroke-linejoin="round"/>` +
    `<path d="${legs}${arm}" fill="none" stroke="${dark}" stroke-width="3" stroke-linejoin="round"/>` +
    `<path d="${legs}${arm}" fill="none" stroke="${steel}" stroke-width="1.2" transform="translate(-.6 -.8)"/>` +
    insulator(140, 66, 5, 6, 6.4, '#7f93ad') +
    insulator(232, 67, 5, 6, 6.4, '#9fb2c9') +
    '<path d="M232 106Q262 118 300 120" fill="none" stroke="#9fb2c9" stroke-width="1.6"/><path d="M140 105Q220 136 300 138" fill="none" stroke="#7f93ad" stroke-width="1.4"/>';
}

/** Galvanised-steel spangle, as a CSS background image. */
export function spangleUrl() {
  const s = `<svg xmlns='${NS}' width='260' height='260'><filter id='n'><feTurbulence type='turbulence' baseFrequency='.035 .05' numOctaves='2' seed='7'/><feColorMatrix values='0 0 0 0 .62  0 0 0 0 .72  0 0 0 0 .86  .16 .1 0 0 -.06'/></filter><rect width='260' height='260' filter='url(#n)' opacity='.55'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(s)}")`;
}
