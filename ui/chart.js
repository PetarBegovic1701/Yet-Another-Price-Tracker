// Price history charts: a step line (price holds until it changes),
// shaded out-of-stock spans, optional target and "was" lines, and a
// crosshair tooltip. Plain SVG, no libraries.

import { fmtPrice, fmtDate, fmtDateTime, esc } from '../lib/util.js';

const NS = 'http://www.w3.org/2000/svg';

function niceTicks(min, max, count = 4) {
  if (min === max) { const pad = Math.abs(min) * 0.05 || 1; min -= pad; max += pad; }
  const span = max - min;
  const step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) || 10 * mag;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 100) / 100);
  return { lo, hi, ticks };
}

function shortPrice(v, cur) {
  if (v >= 1e6) return (v / 1e6).toLocaleString(undefined, { maximumFractionDigits: 1 }) + 'M';
  if (v >= 1e4) return (v / 1e3).toLocaleString(undefined, { maximumFractionDigits: 1 }) + 'k';
  return fmtPrice(v, null);
}

/** Tiny sparkline for tables and the popup. */
export function sparkline(rows, { width = 96, height = 26 } = {}) {
  const pts = rows.filter((r) => r.price != null);
  if (pts.length < 2) return `<svg width="${width}" height="${height}" aria-hidden="true"></svg>`;
  const now = Date.now();
  const t0 = pts[0].t;
  const t1 = Math.max(now, pts[pts.length - 1].t);
  const ps = pts.map((p) => p.price);
  let lo = Math.min(...ps);
  let hi = Math.max(...ps);
  if (lo === hi) { lo -= 1; hi += 1; }
  const x = (t) => 1 + ((t - t0) / (t1 - t0 || 1)) * (width - 2);
  const y = (v) => 3 + (1 - (v - lo) / (hi - lo)) * (height - 6);
  let d = `M${x(pts[0].t).toFixed(1)},${y(pts[0].price).toFixed(1)}`;
  for (let i = 1; i < pts.length; i++) d += `H${x(pts[i].t).toFixed(1)}V${y(pts[i].price).toFixed(1)}`;
  d += `H${x(t1).toFixed(1)}`;
  const last = pts[pts.length - 1];
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">
    <path d="${d}" fill="none" stroke="var(--chart-line)" stroke-width="1.5" stroke-linejoin="round"/>
    <circle cx="${x(t1).toFixed(1)}" cy="${y(last.price).toFixed(1)}" r="2.2" fill="var(--chart-line)"/>
  </svg>`;
}

/**
 * Full chart. rows: [{t, price, oldPrice, inStock}] oldest first.
 * opts: { currency, target, height, showWas }
 */
export function renderChart(container, rows, opts = {}) {
  container.classList.add('chart');
  container.innerHTML = '';
  const cur = opts.currency || null;
  const priced = rows.filter((r) => r.price != null);
  if (!priced.length) {
    container.innerHTML = '<div class="muted small" style="padding:24px 0;text-align:center">No prices recorded yet.</div>';
    return;
  }
  const W = Math.max(280, container.clientWidth || 600);
  const H = opts.height || 220;
  const m = { l: 52, r: 14, t: 14, b: 26 };
  const now = Date.now();
  const t0 = opts.from && opts.from > rows[0].t ? opts.from : rows[0].t;
  const t1 = Math.max(now, rows[rows.length - 1].t);
  // Rows in range, plus the row in force at the start of the range.
  const before = rows.filter((r) => r.t < t0);
  const vis = (before.length ? [{ ...before[before.length - 1], t: t0 }] : []).concat(rows.filter((r) => r.t >= t0));
  const vals = vis.filter((r) => r.price != null).map((r) => r.price);
  if (opts.target != null) vals.push(opts.target);
  if (opts.showWas) vis.forEach((r) => r.oldPrice && vals.push(r.oldPrice));
  if (!vals.length) vals.push(...priced.map((r) => r.price));
  const { lo, hi, ticks } = niceTicks(Math.min(...vals), Math.max(...vals));
  const X = (t) => m.l + ((t - t0) / (t1 - t0 || 1)) * (W - m.l - m.r);
  const Y = (v) => m.t + (1 - (v - lo) / (hi - lo || 1)) * (H - m.t - m.b);

  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('height', H);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `Price history, ${priced.length} observations`);
  let html = '';

  // Grid and y labels.
  for (const v of ticks) {
    const y = Y(v).toFixed(1);
    html += `<line x1="${m.l}" x2="${W - m.r}" y1="${y}" y2="${y}" stroke="var(--chart-grid)" stroke-width="1"/>`;
    html += `<text x="${m.l - 8}" y="${y}" dy="0.32em" text-anchor="end" font-size="11" fill="var(--muted)" class="num">${esc(shortPrice(v, cur))}</text>`;
  }
  // X labels: ~5 dates.
  const n = Math.max(2, Math.min(6, Math.floor((W - m.l - m.r) / 90)));
  for (let i = 0; i < n; i++) {
    const t = t0 + ((t1 - t0) * i) / (n - 1);
    const anchor = i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle';
    html += `<text x="${X(t).toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" font-size="11" fill="var(--muted)">${esc(fmtDate(t))}</text>`;
  }

  // Out-of-stock spans.
  for (let i = 0; i < vis.length; i++) {
    if (vis[i].inStock !== false) continue;
    const a = X(vis[i].t);
    const b = X(i + 1 < vis.length ? vis[i + 1].t : t1);
    html += `<rect x="${a.toFixed(1)}" y="${m.t}" width="${Math.max(2, b - a).toFixed(1)}" height="${H - m.t - m.b}" fill="var(--up)" opacity="0.08"/>`;
  }

  // Target line.
  if (opts.target != null) {
    const y = Y(opts.target).toFixed(1);
    html += `<line x1="${m.l}" x2="${W - m.r}" y1="${y}" y2="${y}" stroke="var(--down)" stroke-width="1.5" stroke-dasharray="5 4"/>`;
  }

  // Store's "was" price, faint dotted.
  if (opts.showWas) {
    let d = '';
    for (let i = 0; i < vis.length; i++) {
      const r = vis[i];
      const end = i + 1 < vis.length ? vis[i + 1].t : t1;
      if (r.oldPrice) d += `M${X(r.t).toFixed(1)},${Y(r.oldPrice).toFixed(1)}H${X(end).toFixed(1)}`;
    }
    if (d) html += `<path d="${d}" fill="none" stroke="var(--muted)" stroke-width="1.5" stroke-dasharray="1.5 3" stroke-linecap="round"/>`;
  }

  // Price step line (gaps where no price was found).
  let d = '';
  let pen = false;
  for (let i = 0; i < vis.length; i++) {
    const r = vis[i];
    const end = i + 1 < vis.length ? vis[i + 1].t : t1;
    if (r.price == null) { pen = false; continue; }
    const x = X(r.t).toFixed(1);
    const y = Y(r.price).toFixed(1);
    d += pen ? `H${x}V${y}` : `M${x},${y}`;
    d += `H${X(end).toFixed(1)}`;
    pen = true;
  }
  html += `<path d="${d}" fill="none" stroke="var(--chart-line)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;

  // Lowest point marker + label (and the target label, placed so the two don't overlap).
  let targetLabelY = null;
  const visPriced = vis.filter((r) => r.price != null);
  if (visPriced.length > 1) {
    const low = visPriced.reduce((a, b) => (b.price < a.price ? b : a));
    const lx = X(low.t);
    const ly = Y(low.price);
    html += `<circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="4" fill="var(--down)" stroke="var(--surface)" stroke-width="2"/>`;
    const anchor = lx > W - 120 ? 'end' : lx < m.l + 60 ? 'start' : 'middle';
    let lowY = ly + 16;
    if (opts.target != null) {
      // Keep the "Target" label (right end of its line) and the "Lowest" label apart.
      const ty = Y(opts.target);
      let tY = ty - 5;
      const near = (a, b) => Math.abs(a - b) < 13;
      const sameSide = anchor !== 'start' || lx > W - 260;
      if (sameSide && near(tY, lowY)) {
        if (!near(ty + 14, lowY)) tY = ty + 14;
        else lowY = ly - 8;
      }
      targetLabelY = tY;
    }
    html += `<text x="${lx.toFixed(1)}" y="${lowY.toFixed(1)}" text-anchor="${anchor}" font-size="11" fill="var(--ink-2)">Lowest ${esc(fmtPrice(low.price, cur))}</text>`;
  }
  if (opts.target != null) {
    const y = targetLabelY != null ? targetLabelY : Y(opts.target) - 5;
    html += `<text x="${W - m.r}" y="${y.toFixed(1)}" text-anchor="end" font-size="11" fill="var(--ink-2)">Target ${esc(fmtPrice(opts.target, cur))}</text>`;
  }
  const last = visPriced[visPriced.length - 1];
  if (last) html += `<circle cx="${X(t1).toFixed(1)}" cy="${Y(last.price).toFixed(1)}" r="4" fill="var(--chart-line)" stroke="var(--surface)" stroke-width="2"/>`;

  html += `<line class="xh" x1="0" x2="0" y1="${m.t}" y2="${H - m.b}" stroke="var(--line-strong)" stroke-width="1" visibility="hidden"/>`;
  html += `<circle class="dot" r="4.5" fill="var(--chart-line)" stroke="var(--surface)" stroke-width="2" visibility="hidden"/>`;
  html += `<rect class="hit" x="${m.l}" y="0" width="${W - m.l - m.r}" height="${H}" fill="transparent"/>`;
  svg.innerHTML = html;
  container.appendChild(svg);

  // Hover: crosshair + tooltip with the price in force at that moment.
  const tip = document.createElement('div');
  tip.className = 'tip hidden';
  container.appendChild(tip);
  const xh = svg.querySelector('.xh');
  const dot = svg.querySelector('.dot');
  const hit = svg.querySelector('.hit');
  const at = (t) => { let r = vis[0]; for (const v of vis) { if (v.t <= t) r = v; else break; } return r; };
  hit.addEventListener('pointermove', (e) => {
    const box = svg.getBoundingClientRect();
    const sx = ((e.clientX - box.left) / box.width) * W;
    const t = t0 + ((sx - m.l) / (W - m.l - m.r)) * (t1 - t0);
    const r = at(t);
    if (!r) return;
    const realT = rows.find((x) => x.t === r.t) ? r.t : t0;
    xh.setAttribute('x1', sx); xh.setAttribute('x2', sx); xh.setAttribute('visibility', 'visible');
    if (r.price != null) {
      dot.setAttribute('cx', sx); dot.setAttribute('cy', Y(r.price)); dot.setAttribute('visibility', 'visible');
    } else dot.setAttribute('visibility', 'hidden');
    tip.innerHTML = `<b class="num">${r.price != null ? esc(fmtPrice(r.price, cur)) : 'No price'}</b>` +
      (r.oldPrice ? ` <span class="muted num" style="text-decoration:line-through">${esc(fmtPrice(r.oldPrice, cur))}</span>` : '') +
      (r.inStock === false ? ' <span class="up">· out of stock</span>' : '') +
      `<div class="muted">since ${esc(fmtDateTime(realT))}</div>`;
    tip.classList.remove('hidden');
    tip.style.left = `${(sx / W) * box.width}px`;
    tip.style.top = `${r.price != null ? (Y(r.price) / H) * box.height : 20}px`;
  });
  hit.addEventListener('pointerleave', () => {
    tip.classList.add('hidden'); xh.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden');
  });
}
