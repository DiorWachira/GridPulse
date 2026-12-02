/**
 * Scrolling 24-hour strip chart on a high-DPI canvas.
 *
 * Two lanes that share the time axis and nothing else: power (MW) above, frequency (Hz) below.
 * The window runs from 18 h ago to 6 h ahead; what is ahead is the forecast, drawn dashed.
 */

const COLORS = {
  load: '#e2e8f0',
  bulk: '#0d9b6c',
  ren: '#2f9fd8',
  grid: '#1a2534',
  text: '#8593a8',
  ink: '#e2e8f0',
  warn: '#f59e0b',
  crit: '#ef4444',
  ok: '#10b981',
};
export const BACK_MIN = 18 * 60;
export const AHEAD_MIN = 6 * 60;
const MAX_SAMPLES = 2400;

const pad2 = (n) => String(n).padStart(2, '0');
export const clockText = (min) => {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
};

export function createStripChart({ canvas, tip }) {
  const ctx = canvas.getContext('2d');
  let history = [];
  let forecast = null; // (absoluteMinute) => { load, bulk, ren }
  let f0 = 50;
  let now = 0;
  let cursor = null;
  let box = { w: 0, h: 0 };
  let dirty = true;
  let hatch = null;

  function resize() {
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    box = { w, h };
    hatch = makeHatch(ctx);
    dirty = true;
  }
  new ResizeObserver(resize).observe(canvas);

  const geom = () => {
    const L = 46;
    const R = 12;
    const hzH = Math.max(34, Math.min(52, box.h * 0.28));
    const top = 8;
    const bottom = 18;
    const gap = 10;
    return { L, R, top, hzH, powerH: box.h - top - bottom - gap - hzH, hzTop: box.h - bottom - hzH, axisY: box.h - 4 };
  };

  function sampleAt(min) {
    if (!history.length) return null;
    let lo = 0;
    let hi = history.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (history[mid].min < min) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs(history[lo - 1].min - min) < Math.abs(history[lo].min - min)) lo -= 1;
    return Math.abs(history[lo].min - min) < 30 ? history[lo] : null;
  }

  function draw() {
    if (!box.w) return;
    dirty = false;
    const g = geom();
    const t0 = now - BACK_MIN;
    const t1 = now + AHEAD_MIN;
    const X = (m) => g.L + ((m - t0) / (t1 - t0)) * (box.w - g.L - g.R);
    const ahead = [];
    if (forecast) for (let m = now; m <= t1; m += 10) ahead.push({ min: m, ...forecast(m) });
    const vis = history.filter((s) => s.min >= t0 - 10);

    let max = 100;
    let min = 0;
    for (const s of vis) {
      max = Math.max(max, s.load, s.bulk, s.ren);
      min = Math.min(min, s.bess);
    }
    for (const s of ahead) max = Math.max(max, s.load);
    const step = max > 700 ? 400 : max > 350 ? 200 : 100;
    max = Math.ceil((max * 1.04) / step) * step;
    min = min < -1 ? Math.min(-step / 4, min * 1.1) : 0;
    const Y = (v) => g.top + (1 - (v - min) / (max - min)) * g.powerH;

    ctx.clearRect(0, 0, box.w, box.h);
    ctx.font = "400 12px 'Red Hat Mono', monospace";
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 1;

    for (let v = 0; v <= max; v += step) {
      ctx.strokeStyle = COLORS.grid;
      line(g.L, Math.round(Y(v)) + 0.5, box.w - g.R, Math.round(Y(v)) + 0.5);
      ctx.fillStyle = COLORS.text;
      ctx.textAlign = 'right';
      ctx.fillText(String(v), g.L - 7, Y(v));
    }
    ctx.textAlign = 'left';
    ctx.fillText('MW', g.L + 5, g.top + 5);

    // Hour ticks every three hours, on the hour.
    const first = Math.ceil(t0 / 180) * 180;
    for (let m = first; m <= t1; m += 180) {
      const x = Math.round(X(m)) + 0.5;
      ctx.strokeStyle = COLORS.grid;
      line(x, g.top, x, g.hzTop + g.hzH);
      ctx.fillStyle = COLORS.text;
      ctx.textAlign = 'center';
      if (x > g.L + 14 && x < box.w - 22) ctx.fillText(clockText(m), x, g.axisY - 3);
    }

    // Battery net as hatched bars about zero.
    if (vis.length) {
      ctx.fillStyle = hatch;
      ctx.beginPath();
      for (let i = 0; i < vis.length; i++) {
        const s = vis[i];
        if (Math.abs(s.bess) < 0.5) continue;
        const x = X(s.min);
        const x2 = i + 1 < vis.length ? X(vis[i + 1].min) : X(now);
        const y = Y(Math.max(0, s.bess));
        ctx.rect(x, y, Math.max(0.6, Math.min(8, x2 - x)), Math.abs(Y(s.bess) - Y(0)));
      }
      ctx.fill();
    }
    series(vis, 'ren', COLORS.ren, 2);
    series(vis, 'bulk', COLORS.bulk, 2);
    series(vis, 'load', COLORS.load, 2);
    ctx.setLineDash([4, 4]);
    ctx.globalAlpha = 0.75;
    series(ahead, 'ren', COLORS.ren, 1.5);
    series(ahead, 'bulk', COLORS.bulk, 1.5);
    series(ahead, 'load', COLORS.load, 1.5);
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);

    // Frequency lane: its own axis, its own band.
    let span = 0.5;
    for (const s of vis) if (s.hz > 0) span = Math.max(span, Math.abs(s.hz - f0) * 1.1);
    span = Math.min(3.2, span);
    const F = (hz) => g.hzTop + (0.5 - (hz - f0) / (2 * span)) * g.hzH;
    ctx.fillStyle = '#0f1b27';
    const tol = f0 * 0.004;
    ctx.fillRect(g.L, F(f0 + tol), box.w - g.L - g.R, F(f0 - tol) - F(f0 + tol));
    ctx.strokeStyle = COLORS.grid;
    line(g.L, g.hzTop - 4.5, box.w - g.R, g.hzTop - 4.5);
    ctx.fillStyle = COLORS.text;
    ctx.textAlign = 'right';
    ctx.fillText(f0.toFixed(0), g.L - 7, F(f0));
    ctx.textAlign = 'left';
    ctx.fillText('Hz', g.L + 5, g.hzTop + 5);
    ctx.lineWidth = 1.6;
    ctx.lineJoin = 'round';
    for (let i = 1; i < vis.length; i++) {
      const a = vis[i - 1];
      const b = vis[i];
      if (a.hz <= 0 || b.hz <= 0) {
        if (b.hz <= 0) {
          ctx.fillStyle = COLORS.crit;
          ctx.fillRect(X(a.min), g.hzTop + g.hzH - 3, Math.max(1, X(b.min) - X(a.min)), 3);
        }
        continue;
      }
      const off = Math.abs(b.hz - f0) / f0;
      ctx.strokeStyle = off > 0.015 ? COLORS.crit : off > 0.004 ? COLORS.warn : COLORS.ok;
      const cl = (y) => Math.max(g.hzTop, Math.min(g.hzTop + g.hzH, y));
      line(X(a.min), cl(F(a.hz)), X(b.min), cl(F(b.hz)));
    }

    // Now line and the direct label on the headline series.
    const xn = Math.round(X(now)) + 0.5;
    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 1;
    line(xn, g.top, xn, g.hzTop + g.hzH);
    ctx.fillStyle = COLORS.ink;
    ctx.font = "600 13px 'Sofia Sans Condensed', sans-serif";
    ctx.textAlign = 'left';
    ctx.fillText('now', xn + 5, g.top + 5);
    ctx.fillStyle = COLORS.text;
    ctx.textAlign = 'right';
    ctx.fillText('forecast', box.w - g.R - 2, g.top + 5);

    if (cursor !== null) drawCursor(X, Y, g, t0, t1);
    else tip.hidden = true;

    function series(data, key, color, lw) {
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let pen = false;
      for (const s of data) {
        const x = X(s.min);
        const y = Y(s[key]);
        if (pen) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
        pen = true;
      }
      ctx.stroke();
    }
  }

  function line(x1, y1, x2, y2) {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  function drawCursor(X, Y, g, t0, t1) {
    const m = t0 + cursor * (t1 - t0);
    const past = m <= now;
    const s = past ? sampleAt(m) : forecast ? { min: m, ...forecast(m) } : null;
    if (!s) {
      tip.hidden = true;
      return;
    }
    const x = X(m);
    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = 1;
    line(Math.round(x) + 0.5, g.top, Math.round(x) + 0.5, g.hzTop + g.hzH);
    for (const [k, c] of [['load', COLORS.load], ['bulk', COLORS.bulk], ['ren', COLORS.ren]]) {
      ctx.beginPath();
      ctx.arc(x, Y(s[k]), 4, 0, 7);
      ctx.fillStyle = c;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#0b1119';
      ctx.stroke();
    }
    const rows = [['Load', `${s.load.toFixed(0)} MW`], ['Bulk supply', `${s.bulk.toFixed(0)} MW`], ['Solar', `${s.ren.toFixed(0)} MW`]];
    if (past) rows.push(['Battery net', `${s.bess.toFixed(0)} MW`], ['Frequency', s.hz > 0 ? `${s.hz.toFixed(2)} Hz` : 'dark']);
    tip.replaceChildren();
    const head = document.createElement('div');
    const strong = document.createElement('b');
    strong.textContent = clockText(m);
    head.append(strong, past ? '' : 'forecast');
    tip.append(head);
    for (const [k, v] of rows) {
      const d = document.createElement('div');
      const b = document.createElement('b');
      b.textContent = v;
      d.append(k, b);
      tip.append(d);
    }
    tip.hidden = false;
    const w = tip.offsetWidth;
    tip.style.left = `${x + 12 + w > box.w ? x - w - 12 : x + 12}px`;
    tip.style.top = `${Math.min(0, box.h - tip.offsetHeight)}px`;
  }

  const setCursor = (v) => {
    cursor = v === null ? null : Math.min(1, Math.max(0, v));
    draw();
  };
  canvas.addEventListener('pointermove', (ev) => {
    const g = geom();
    const r = canvas.getBoundingClientRect();
    setCursor((ev.clientX - r.left - g.L) / (box.w - g.L - g.R));
  });
  canvas.addEventListener('pointerleave', () => setCursor(null));
  canvas.addEventListener('blur', () => setCursor(null));
  canvas.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') return setCursor(null);
    const d = { ArrowLeft: -1, ArrowRight: 1 }[ev.key];
    if (!d) return undefined;
    ev.preventDefault();
    return setCursor((cursor ?? BACK_MIN / (BACK_MIN + AHEAD_MIN)) + d * (ev.shiftKey ? 0.04 : 0.01));
  });

  return {
    configure(opts) {
      f0 = opts.f0;
      forecast = opts.forecast;
      dirty = true;
    },
    /** Start again at a time, with the modelled day behind it. */
    reset(nowMin) {
      now = nowMin;
      history = [];
      if (forecast) for (let m = nowMin - BACK_MIN; m < nowMin; m += 10) history.push({ min: m, ...forecast(m), bess: 0, hz: f0 });
      dirty = true;
    },
    push(sample) {
      now = sample.min;
      const last = history[history.length - 1];
      // Keep every frequency excursion, thin out the quiet stretches.
      const moved = !last || sample.min - last.min >= 4 || Math.abs(sample.hz - last.hz) > 0.04 || Math.abs(sample.load - last.load) > 12;
      if (moved) history.push(sample);
      if (history.length > MAX_SAMPLES) history = history.filter((s) => s.min > now - BACK_MIN - 20).slice(-MAX_SAMPLES);
      dirty = true;
    },
    draw() {
      if (dirty || cursor !== null) draw();
    },
    rows() {
      const out = [];
      for (let m = Math.floor(now / 30) * 30; m >= now - BACK_MIN; m -= 30) {
        const s = sampleAt(m);
        if (s) out.push({ time: clockText(m), ...s });
      }
      return out;
    },
  };
}

function makeHatch(ctx) {
  const c = document.createElement('canvas');
  c.width = 6;
  c.height = 6;
  const g = c.getContext('2d');
  g.strokeStyle = COLORS.ren;
  g.lineWidth = 1.4;
  for (const o of [-6, 0, 6]) {
    g.beginPath();
    g.moveTo(o, 6);
    g.lineTo(o + 6, 0);
    g.stroke();
  }
  return ctx.createPattern(c, 'repeat');
}
