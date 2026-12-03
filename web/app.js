// Price Tracker web app (phone-first, works in any browser). Reads from and writes to the home server API.
// The token is kept in this browser (localStorage) and sent as a Bearer header.

import { fmtPrice, fmtPct, pctChange, fmtDate, fmtDateTime, timeAgo, historyStats, esc, DAY } from '/shared/lib/util.js';
import { eventText } from '/shared/lib/rules.js';
import { renderChart, sparkline } from '/shared/ui/chart.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const view = $('#view');
const TOKEN_KEY = 'pt.token';

const S = { stores: new Map(), lists: [], listById: new Map(), loadedAt: 0, objectUrls: [] };
const PF = { q: '', filter: 'all', list: '', store: '', sort: 'change' }; // product filters, kept while the app is open

/* ---------------- Basics ---------------- */

function toast(msg, ms = 2800) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), ms);
}

const token = () => localStorage.getItem(TOKEN_KEY) || '';

class AuthError extends Error {}

async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { Authorization: `Bearer ${token()}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch {
    setOffline(true);
    throw new Error(method === 'GET' ? 'No connection to the server, and nothing saved for this page yet.' : 'No connection to the server. Try again when you are online.');
  }
  setOffline(res.headers.get('X-From-Cache') === '1');
  if (res.status === 401) throw new AuthError('The token is not valid any more.');
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error((json && json.error) || `The server answered HTTP ${res.status}.`);
  return json;
}

function setOffline(on) { $('#net').hidden = !on; }

/** Loads stores and lists (small, used everywhere). */
async function loadBasics(force = false) {
  if (!force && Date.now() - S.loadedAt < 60e3) return;
  const [stores, lists] = await Promise.all([api('/api/stores'), api('/api/lists')]);
  S.stores = new Map(stores.map((s) => [s.id, s]));
  S.lists = lists;
  S.listById = new Map(lists.map((l) => [l.id, l]));
  S.loadedAt = Date.now();
}

async function refreshUnread() {
  try {
    const s = await api('/api/summary');
    const b = $('#unread');
    b.hidden = !s.unread;
    b.textContent = s.unread > 99 ? '99+' : String(s.unread);
    return s;
  } catch { return null; }
}

function freeObjectUrls() {
  for (const u of S.objectUrls) URL.revokeObjectURL(u);
  S.objectUrls = [];
}

/** Product images come from the stores; only https ones are shown. */
function imgTag(src, cls = 'thumb') {
  return src && /^https:\/\//i.test(src)
    ? `<img class="${cls}" src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : `<span class="${cls} none">🏷️</span>`;
}

function changeHtml(p) {
  if (p.price == null || p.prevPrice == null) return '';
  const pct = pctChange(p.prevPrice, p.price);
  if (!pct) return '';
  return `<div class="small ${pct < 0 ? 'down' : 'up'}">${esc(fmtPct(pct))}</div>`;
}

/**
 * A typed amount: "850", "850,50", "850.50", "1.234,50", "1,234.50", "1 234,50", "1.234".
 * The last separator marks the decimals, except a lone separator followed by exactly
 * three digits, which groups thousands (prices never have three decimals).
 * Empty → null, not a number → NaN.
 */
export function parseAmount(text) {
  let s = String(text).trim().replace(/[\s ']/g, '');
  if (!s) return null;
  const seps = s.match(/[.,]/g) || [];
  const last = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
  if (seps.length === 1 && s.length - last - 1 === 3) s = s.replace(/[.,]/, '');
  else if (last >= 0) s = s.slice(0, last).replace(/[.,]/g, '') + '.' + s.slice(last + 1);
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
}

function setTitle(t, back = false) {
  $('#title').textContent = t;
  $('#back').hidden = !back;
}

function setTab(name) {
  $$('#tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === name));
}

/* ---------------- Login ---------------- */

function renderLogin(message = '') {
  setTitle('Price Tracker');
  setTab('');
  $('#tabs').hidden = true;
  view.innerHTML = `<div class="login">
    <img src="/icons/icon-192.png" alt="">
    <h2>Connect to your server</h2>
    <p class="muted">Make a token on the server and paste it here. It stays on this phone.</p>
    <p class="muted small"><code>docker compose exec api node src/cli.js token create phone</code></p>
    ${message ? `<p class="err">${esc(message)}</p>` : ''}
    <div class="field"><label for="tok">Token</label><input id="tok" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="pt_…"></div>
    <button class="primary big-btn" id="go">Connect</button>
  </div>`;
  const go = async () => {
    const t = $('#tok').value.trim();
    if (!t) return;
    localStorage.setItem(TOKEN_KEY, t);
    try {
      await api('/api/summary');
      $('#tabs').hidden = false;
      location.hash = '#/alerts';
      route();
    } catch (e) {
      localStorage.removeItem(TOKEN_KEY);
      renderLogin(e instanceof AuthError ? 'This token is not accepted. Check it and try again.' : e.message);
    }
  };
  $('#go').onclick = go;
  $('#tok').onkeydown = (e) => { if (e.key === 'Enter') go(); };
}

function logout() {
  localStorage.removeItem(TOKEN_KEY);
  if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage('clear-data');
  renderLogin();
}

/* ---------------- Alerts ---------------- */

const EVENT_ICON = { drop: '↓', rise: '↑', target: '🎯', instock: '✓', outofstock: '∅', 'new-in-category': '＋', gone: '✕', error: '!', removed: '−' };

async function renderAlerts() {
  setTitle('Alerts');
  setTab('alerts');
  let events = await api('/api/events?limit=100');
  const draw = () => {
    if (!events.length) { view.innerHTML = '<div class="empty">No alerts yet. They appear after the extension checks prices.</div>'; return; }
    let html = `<div class="row" style="margin-bottom:4px"><span class="muted small">${events.filter((e) => !e.read).length} unread</span><span class="spacer"></span>
      <button class="small" id="readAll">Mark all read</button></div>`;
    let day = '';
    let open = false;
    for (const e of events) {
      const d = fmtDate(e.t, true);
      if (d !== day) {
        if (open) html += '</ul>';
        html += `<div class="day">${esc(new Date(e.t).toDateString() === new Date().toDateString() ? 'Today' : d)}</div><ul class="items">`;
        day = d;
        open = true;
      }
      const txt = eventText(e);
      const cls = e.type === 'drop' || e.type === 'target' || e.type === 'instock' ? 'down' : e.type === 'rise' || e.type === 'error' || e.type === 'gone' ? 'up' : '';
      const href = e.productId ? `#/product/${encodeURIComponent(e.productId)}` : e.url && /^https?:/i.test(e.url) ? esc(e.url) : '';
      html += `<li><a class="item ${e.read ? '' : 'unread'}" ${href ? `href="${href}"` : ''} data-ev="${esc(e.id)}" ${href.startsWith('http') ? 'target="_blank" rel="noopener noreferrer"' : ''}>
        <span class="thumb none ${cls}" style="font-weight:700">${EVENT_ICON[e.type] || '•'}</span>
        <span class="main"><div class="name">${esc(txt.title)}</div><div class="sub">${esc(txt.message || '')}</div>
          ${txt.context ? `<div class="sub">${esc(txt.context)}</div>` : ''}</span>
        <span class="side muted small">${esc(new Date(e.t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }))}</span></a></li>`;
    }
    if (open) html += '</ul>';
    if (events.length >= 100) html += '<button class="more" id="moreEv">Show older</button>';
    view.innerHTML = html;
    $('#readAll').onclick = async () => {
      await api('/api/events/read', { method: 'POST', body: { all: true } });
      events = events.map((e) => ({ ...e, read: 1 }));
      draw();
      refreshUnread();
    };
    $$('[data-ev]').forEach((a) => a.addEventListener('click', () => {
      const ev = events.find((x) => x.id === a.dataset.ev);
      if (ev && !ev.read) api('/api/events/read', { method: 'POST', body: { ids: [ev.id] } }).then(refreshUnread).catch(() => {});
    }));
    const more = $('#moreEv');
    if (more) more.onclick = async () => {
      more.disabled = true;
      const older = await api(`/api/events?limit=100&before=${events[events.length - 1].t}`);
      events = events.concat(older);
      draw();
    };
  };
  draw();
}

/* ---------------- Products ---------------- */

const FILTERS = [
  ['all', 'All'], ['fav', '★ Favorites'], ['drops', 'Price dropped'], ['target', 'Target reached'],
  ['low', 'At lowest'], ['out', 'Out of stock'], ['problems', 'Problems'],
];
const SORTS = [['change', 'Recently changed'], ['checked', 'Recently checked'], ['name', 'Name'], ['price', 'Price'], ['drop', 'Biggest drop']];

function matches(p) {
  switch (PF.filter) {
    case 'fav': return !!p.favorite;
    case 'drops': return p.price != null && p.prevPrice != null && p.price < p.prevPrice;
    case 'target': return p.targetPrice != null && p.price != null && p.price <= p.targetPrice;
    case 'low': return p.price != null && p.lowest != null && p.price <= p.lowest;
    case 'out': return p.inStock === false;
    case 'problems': return p.status === 'error' || p.status === 'gone' || p.status === 'access';
    default: return true;
  }
}

function sorted(list) {
  const by = {
    change: (a, b) => (b.lastChangeAt || 0) - (a.lastChangeAt || 0),
    checked: (a, b) => (b.lastCheckedAt || 0) - (a.lastCheckedAt || 0),
    name: (a, b) => (a.title || a.url).localeCompare(b.title || b.url),
    price: (a, b) => (a.price ?? Infinity) - (b.price ?? Infinity),
    drop: (a, b) => (pctChange(a.prevPrice, a.price) ?? 0) - (pctChange(b.prevPrice, b.price) ?? 0),
  }[PF.sort];
  return [...list].sort(by);
}

function productRow(p) {
  const store = S.stores.get(p.storeId);
  const flags = [];
  if (p.targetPrice != null && p.price != null && p.price <= p.targetPrice) flags.push('<span class="down">🎯 target</span>');
  if (p.inStock === false) flags.push('<span class="warn">out of stock</span>');
  if (p.status === 'error' || p.status === 'gone' || p.status === 'access') flags.push('<span class="up">problem</span>');
  if (p.paused) flags.push('paused');
  return `<li class="prow"><a class="item" href="#/product/${encodeURIComponent(p.id)}">
    ${imgTag(p.image)}
    <span class="main"><div class="name">${esc(p.title || p.url)}</div>
      <div class="sub">${esc(store ? store.name : '')}${flags.length ? ' · ' + flags.join(' · ') : ''}</div></span>
    <span class="side">${p.recent ? sparkline(p.recent, { width: 64, height: 22 }) : ''}
      <div class="price">${esc(fmtPrice(p.price, p.currency))}</div>${changeHtml(p)}</span></a>
    <button class="star ${p.favorite ? 'on' : ''}" data-star="${esc(p.id)}" aria-label="Favorite">${p.favorite ? '★' : '☆'}</button></li>`;
}

async function renderProducts(params) {
  setTitle('Products');
  setTab('products');
  if (params.get('list')) PF.list = params.get('list');
  if (params.get('filter')) PF.filter = params.get('filter');
  await loadBasics();
  const products = await api('/api/products?limit=5000&history=60');

  view.innerHTML = `<input class="search" id="q" type="search" placeholder="Search products" value="${esc(PF.q)}">
    <div class="chips" id="chips">${FILTERS.map(([v, l]) => `<button class="chip ${PF.filter === v ? 'on' : ''}" data-f="${v}">${l}</button>`).join('')}</div>
    <div class="selects">
      <select id="fList" aria-label="My category"><option value="">All categories</option>
        ${S.lists.map((l) => `<option value="${esc(l.id)}" ${PF.list === l.id ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select>
      <select id="fStore" aria-label="Store"><option value="">All stores</option>
        ${[...S.stores.values()].map((s) => `<option value="${esc(s.id)}" ${PF.store === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
      <select id="fSort" aria-label="Sort">${SORTS.map(([v, l]) => `<option value="${v}" ${PF.sort === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
    </div>
    <div id="plist"></div>`;

  const drawList = () => {
    const q = PF.q.trim().toLowerCase();
    const list = sorted(products.filter((p) => matches(p)
      && (!PF.list || (p.listIds || []).includes(PF.list))
      && (!PF.store || p.storeId === PF.store)
      && (!q || (p.title || '').toLowerCase().includes(q) || (p.url || '').toLowerCase().includes(q))));
    const shown = list.slice(0, 300);
    $('#plist').innerHTML = list.length
      ? `<div class="muted small" style="margin:0 4px 6px">${list.length} product${list.length > 1 ? 's' : ''}</div>
         <ul class="items">${shown.map(productRow).join('')}</ul>
         ${list.length > shown.length ? `<p class="muted small" style="text-align:center">Showing the first ${shown.length}. Search to narrow it down.</p>` : ''}`
      : '<div class="empty">No products match.</div>';
    $$('[data-star]').forEach((b) => b.onclick = async () => {
      const p = products.find((x) => x.id === b.dataset.star);
      const next = !p.favorite;
      b.classList.toggle('on', next);
      b.textContent = next ? '★' : '☆';
      try { await api(`/api/products/${encodeURIComponent(p.id)}`, { method: 'PATCH', body: { favorite: next } }); p.favorite = next; } catch (err) { toast(err.message); drawList(); }
    });
  };
  drawList();
  $('#q').oninput = (e) => { PF.q = e.target.value; drawList(); };
  $$('[data-f]').forEach((b) => b.onclick = () => { PF.filter = b.dataset.f; $$('[data-f]').forEach((x) => x.classList.toggle('on', x === b)); drawList(); });
  $('#fList').onchange = (e) => { PF.list = e.target.value; drawList(); };
  $('#fStore').onchange = (e) => { PF.store = e.target.value; drawList(); };
  $('#fSort').onchange = (e) => { PF.sort = e.target.value; drawList(); };
}

/* ---------------- Product ---------------- */

async function renderProduct(id) {
  setTab('products');
  setTitle('Product', true);
  await loadBasics();
  const enc = encodeURIComponent(id);
  const [p, hist, events, shots] = await Promise.all([
    api(`/api/products/${enc}`), api(`/api/products/${enc}/history`),
    api(`/api/events?product=${enc}&limit=20`), api(`/api/shots?product=${enc}`).catch(() => []),
  ]);
  const store = S.stores.get(p.storeId);
  const st = historyStats(hist) || {};
  setTitle(store ? store.name : 'Product', true);
  const cur = p.currency;
  const P = (v) => fmtPrice(v, cur);
  const flags = [];
  if (p.targetPrice != null && p.price != null && p.price <= p.targetPrice) flags.push('<span class="flag good">🎯 Target reached</span>');
  if (p.price != null && p.lowest != null && p.price <= p.lowest) flags.push('<span class="flag good">Lowest seen</span>');
  if (p.inStock === false) flags.push('<span class="flag warn">Out of stock</span>');
  if (p.flags && p.flags.fakeDrop) flags.push('<span class="flag warn">Drop not below 30-day low</span>');
  if (p.flags && p.flags.inflatedWas) flags.push('<span class="flag warn">Inflated "was" price</span>');
  if (p.status === 'error' || p.status === 'access') flags.push(`<span class="flag bad">Can't read the price${p.lastError ? ': ' + esc(p.lastError) : ''}</span>`);
  if (p.status === 'gone') flags.push('<span class="flag bad">Page removed</span>');
  if (p.paused) flags.push('<span class="flag">Paused</span>');

  view.innerHTML = `
    <div class="card">
      <div class="p-head">${imgTag(p.image, 'p-img')}
        <div style="min-width:0;flex:1"><h2>${esc(p.title || p.url)}</h2>
          <div class="p-price">${esc(P(p.price))}</div>
          <div class="small">${p.prevPrice != null && p.price != null && p.prevPrice !== p.price
            ? `<span class="${p.price < p.prevPrice ? 'down' : 'up'}">${esc(fmtPct(pctChange(p.prevPrice, p.price)))}</span> from ${esc(P(p.prevPrice))}${p.lastChangeAt ? ` · ${esc(timeAgo(p.lastChangeAt))}` : ''}`
            : p.oldPrice ? `<span class="muted">was ${esc(P(p.oldPrice))}</span>` : ''}</div>
          <div class="muted small">Checked ${esc(timeAgo(p.lastCheckedAt))}</div>
        </div>
        <button class="star ${p.favorite ? 'on' : ''}" id="pStar" aria-label="Favorite">${p.favorite ? '★' : '☆'}</button>
      </div>
      ${flags.length ? `<div class="p-flags">${flags.join('')}</div>` : ''}
      <div class="row" style="margin-top:10px">${/^https?:\/\//i.test(p.url) ? `<a class="btn primary big-btn" style="text-align:center" href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">Open in store</a>` : ''}</div>
    </div>

    <div class="card"><div class="stats">
      <div><b>${esc(P(st.low ? st.low.price : p.lowest))}</b><span>Lowest${st.low ? ` · ${esc(fmtDate(st.low.t))}` : ''}</span></div>
      <div><b>${esc(P(st.avg))}</b><span>Average</span></div>
      <div><b>${esc(P(st.high ? st.high.price : p.highest))}</b><span>Highest</span></div>
    </div></div>

    <div class="card"><h2>Price history</h2>
      <div class="ranges">${[[30, '1M'], [90, '3M'], [365, '1Y'], [0, 'All']].map(([d, l]) => `<button class="chip ${d === 90 ? 'on' : ''}" data-range="${d}">${l}</button>`).join('')}</div>
      <div id="chart"></div></div>

    <div class="card"><h2>Target price</h2>
      <div class="row"><input id="pTarget" type="text" inputmode="decimal" autocomplete="off" placeholder="No target" value="${p.targetPrice ?? ''}"
        style="flex:1;padding:9px 10px;border-radius:8px;border:1px solid var(--line-strong);background:var(--surface);color:var(--ink)">
        <button class="primary" id="pTargetSave">Save</button></div>
      <div class="muted small" style="margin-top:4px">You get an alert when the price is at or below it.${cur ? ` Currency: ${esc(cur)}.` : ''}</div></div>

    <div class="card"><h2>My categories</h2>
      <div class="chips" style="flex-wrap:wrap">${S.lists.length ? S.lists.map((l) => `<button class="chip ${(p.listIds || []).includes(l.id) ? 'on' : ''}" data-list="${esc(l.id)}">
        <span class="dot" style="background:${esc(l.color || '#888')}"></span>${esc(l.name)}</button>`).join('') : '<span class="muted small">No categories yet. Make one under Lists.</span>'}</div></div>

    <div class="card"><h2>Notes</h2>
      <div class="field"><textarea id="pNotes" placeholder="Anything to remember">${esc(p.notes || '')}</textarea></div>
      <button id="pNotesSave">Save notes</button></div>

    <div class="card"><h2>Options</h2>
      <label class="switch">Pause checks for this product<input type="checkbox" id="pPaused" ${p.paused ? 'checked' : ''}></label>
      <label class="switch">Notify me about this product<input type="checkbox" id="pNotify" ${p.notify !== 'none' ? 'checked' : ''}></label>
      <div class="switch">Screenshots when the price changes<select id="pShots">
        <option value="default" ${!p.screenshots || p.screenshots === 'default' ? 'selected' : ''}>Use settings</option>
        <option value="always" ${p.screenshots === 'always' ? 'selected' : ''}>Always</option>
        <option value="never" ${p.screenshots === 'never' ? 'selected' : ''}>Never</option></select></div>
      <div class="muted small">Changes reach the extension on its next sync.</div></div>

    ${shots.length ? `<div class="card"><h2>Screenshots</h2><div class="shots">${shots.filter((x) => x.image).map((x, i) =>
      `<button data-shot="${i}"><img data-src="${esc(x.image)}" alt=""><small>${esc(fmtDate(x.t))} · ${esc(fmtPrice(x.price, x.currency || cur))}</small></button>`).join('')}</div></div>` : ''}

    ${events.length ? `<div class="card"><h2>Alerts</h2><table class="hist">${events.map((e) => `<tr><td>${esc(eventText(e).title)}</td><td class="muted">${esc(fmtDate(e.t))}</td></tr>`).join('')}</table></div>` : ''}

    <div class="card"><h2>Recorded prices</h2><table class="hist">${hist.slice(-30).reverse().map((h) =>
      `<tr><td>${esc(fmtDateTime(h.seen || h.t))}</td><td>${h.inStock === false ? '<span class="warn small">out of stock</span> ' : ''}${esc(P(h.price))}</td></tr>`).join('') || '<tr><td class="muted">No prices yet.</td></tr>'}</table></div>

    <div class="card"><button class="danger big-btn" id="pDelete">Stop tracking this product</button></div>`;

  // Chart.
  let range = 90;
  const draw = () => renderChart($('#chart'), hist, { currency: cur, target: p.targetPrice, from: range ? Date.now() - range * DAY : 0, height: 200, showWas: true });
  draw();
  $$('[data-range]').forEach((b) => b.onclick = () => { range = Number(b.dataset.range); $$('[data-range]').forEach((x) => x.classList.toggle('on', x === b)); draw(); });

  const patch = async (body, msg) => {
    try {
      const next = await api(`/api/products/${enc}`, { method: 'PATCH', body });
      Object.assign(p, next);
      if (msg) toast(msg);
      return true;
    } catch (e) { toast(e.message); return false; }
  };
  $('#pStar').onclick = async (e) => {
    const next = !p.favorite;
    if (await patch({ favorite: next })) { e.target.classList.toggle('on', next); e.target.textContent = next ? '★' : '☆'; }
  };
  $('#pTargetSave').onclick = async () => {
    const v = parseAmount($('#pTarget').value);
    if (v !== null && (!Number.isFinite(v) || v < 0)) { toast('Enter a price, or leave it empty for no target.'); return; }
    if (await patch({ targetPrice: v }, v === null ? 'Target removed' : `Target set to ${fmtPrice(v, cur)}`)) draw();
  };
  $$('[data-list]').forEach((b) => b.onclick = async () => {
    const ids = new Set(p.listIds || []);
    if (ids.has(b.dataset.list)) ids.delete(b.dataset.list); else ids.add(b.dataset.list);
    if (await patch({ listIds: [...ids] })) b.classList.toggle('on', ids.has(b.dataset.list));
  });
  $('#pNotesSave').onclick = () => patch({ notes: $('#pNotes').value }, 'Notes saved');
  $('#pPaused').onchange = (e) => patch({ paused: e.target.checked }, e.target.checked ? 'Paused' : 'Checks resumed');
  $('#pNotify').onchange = (e) => patch({ notify: e.target.checked ? 'default' : 'none' });
  $('#pShots').onchange = (e) => patch({ screenshots: e.target.value });
  $('#pDelete').onclick = async () => {
    if (!confirm('Stop tracking this product? Its price history, alerts and screenshots are deleted everywhere.')) return;
    try {
      await api(`/api/products/${enc}`, { method: 'DELETE' });
      toast('Product deleted');
      history.back();
    } catch (e) { toast(e.message); }
  };

  // Screenshots: images need the token, so they are fetched and shown as blob: URLs.
  const withImage = shots.filter((x) => x.image);
  const imgs = $$('[data-src]');
  for (const img of imgs) {
    loadImage(img.dataset.src).then((u) => { if (u) img.src = u; });
  }
  $$('[data-shot]').forEach((b) => b.onclick = () => openViewer(withImage, Number(b.dataset.shot), cur));
}

async function loadImage(src) {
  try {
    const res = await fetch(src, { headers: { Authorization: `Bearer ${token()}` } });
    if (!res.ok) return null;
    const u = URL.createObjectURL(await res.blob());
    S.objectUrls.push(u);
    return u;
  } catch { return null; }
}

function openViewer(list, i, cur) {
  const el = document.createElement('div');
  el.className = 'viewer';
  document.body.appendChild(el);
  const show = async () => {
    const x = list[i];
    el.innerHTML = `<div class="bar"><button class="icon-btn" data-a="close" aria-label="Close">✕</button>
      <span style="flex:1">${esc(fmtDateTime(x.t))} · ${esc(fmtPrice(x.price, x.currency || cur))}</span>
      <button class="icon-btn" data-a="prev" ${i === 0 ? 'disabled' : ''} aria-label="Newer">‹</button>
      <button class="icon-btn" data-a="next" ${i === list.length - 1 ? 'disabled' : ''} aria-label="Older">›</button></div>
      <div class="img"><img alt="Screenshot"></div>`;
    const u = await loadImage(x.image);
    if (u) $('img', el).src = u;
    $('[data-a=close]', el).onclick = () => el.remove();
    $('[data-a=prev]', el).onclick = () => { if (i > 0) { i--; show(); } };
    $('[data-a=next]', el).onclick = () => { if (i < list.length - 1) { i++; show(); } };
  };
  show();
}

/* ---------------- Lists ---------------- */

async function renderLists() {
  setTitle('Lists');
  setTab('lists');
  await loadBasics(true);
  const products = await api('/api/products?limit=5000');
  const count = (id) => products.filter((p) => (id === 'fav' ? p.favorite : (p.listIds || []).includes(id))).length;
  view.innerHTML = `<ul class="items">
      <li><a class="item" href="#/products?filter=fav"><span class="thumb none" style="color:#e0a100">★</span><span class="main"><div class="name">Favorites</div></span>
        <span class="side muted">${count('fav')}</span></a></li>
      ${S.lists.map((l) => `<li><div class="list-row"><span class="swatch" style="background:${esc(l.color || '#888')}"></span>
        <a class="link" style="flex:1;color:var(--ink)" href="#/products?list=${encodeURIComponent(l.id)}&filter=all">${esc(l.name)}</a>
        <span class="muted">${count(l.id)}</span>
        <button class="small" data-rename="${esc(l.id)}">Rename</button><button class="small danger" data-del="${esc(l.id)}">Delete</button></div></li>`).join('')}
    </ul>
    <div class="row" style="margin-top:12px"><input id="newList" class="search" placeholder="New category, e.g. Gift ideas"><button class="primary" id="addList">Add</button></div>
    <p class="muted small">These are the same "My categories" as in the extension.</p>`;
  const reload = async () => { S.loadedAt = 0; await renderLists(); };
  $('#addList').onclick = async () => {
    const name = $('#newList').value.trim();
    if (!name) return;
    try { await api('/api/lists', { method: 'POST', body: { name } }); toast(`"${name}" added`); reload(); } catch (e) { toast(e.message); }
  };
  $$('[data-rename]').forEach((b) => b.onclick = async () => {
    const l = S.listById.get(b.dataset.rename);
    const name = prompt('New name:', l.name);
    if (!name || !name.trim()) return;
    try { await api(`/api/lists/${encodeURIComponent(l.id)}`, { method: 'PATCH', body: { name: name.trim() } }); reload(); } catch (e) { toast(e.message); }
  });
  $$('[data-del]').forEach((b) => b.onclick = async () => {
    const l = S.listById.get(b.dataset.del);
    if (!confirm(`Delete "${l.name}"? The products stay; they are only taken out of this category.`)) return;
    try { await api(`/api/lists/${encodeURIComponent(l.id)}`, { method: 'DELETE' }); reload(); } catch (e) { toast(e.message); }
  });
}

/* ---------------- Status ---------------- */

async function renderStatus() {
  setTitle('Status');
  setTab('status');
  const [s, backups] = await Promise.all([api('/api/summary'), api('/api/backups?limit=5').catch(() => null)]);
  const b = s.lastBatch;
  const bk = s.lastBackup;
  const ts = (v) => (v ? new Date(v).getTime() : null);
  const sum = b && b.summary;
  view.innerHTML = `
    <div class="card"><h2>Tracking</h2><dl class="status-grid">
      <dt>Products</dt><dd>${s.products} (${s.favorites} favorites)</dd>
      <dt>Stores</dt><dd>${s.stores}</dd>
      <dt>Watched categories</dt><dd>${s.categories}</dd>
      <dt>Unread alerts</dt><dd>${s.unread}</dd></dl></div>
    <div class="card"><h2>Last check run</h2>${b ? `<dl class="status-grid">
      <dt>Finished</dt><dd>${b.finished_at ? esc(fmtDateTime(ts(b.finished_at))) : 'running…'}</dd>
      <dt>By</dt><dd>${b.source === 'server' ? 'Server' : 'Browser extension'}${b.reason ? ` (${esc(b.reason)})` : ''}</dd>
      ${sum ? `<dt>Result</dt><dd>${sum.done ?? 0} checked, ${sum.changes ?? 0} changed, ${sum.errors ?? 0} errors</dd>` : ''}
      <dt>Backup</dt><dd>${b.backup_status === 'done' ? 'Done' : b.backup_status === 'pending' ? 'Waiting' : b.backup_status === 'failed' ? '<span class="err">Failed</span>' : '—'}</dd></dl>`
      : '<p class="muted">No check runs reported yet. The extension reports them after it syncs.</p>'}
      <p class="muted small">Price checks run in the browser extension. Checks from this app arrive in a later version.</p></div>
    <div class="card"><h2>Backups</h2>${bk ? `<p>Last backup <b>${esc(timeAgo(ts(bk.finished_at)))}</b> (${esc(bk.kind)}, ${Math.round((bk.size_bytes || 0) / 1024)} KB).</p>` : '<p class="muted">No backups yet.</p>'}
      ${backups && backups.backups.some((x) => x.ok === false && !x.removed_at) ? '<p class="err">A recent backup failed. Check the backup service logs.</p>' : ''}
      <button id="backupNow">Back up now</button></div>
    <div class="card"><h2>This phone</h2>
      <p class="muted small">Connected with a token saved on this phone. Pages you opened stay available offline.</p>
      <button class="danger" id="logout">Disconnect this phone</button></div>`;
  $('#backupNow').onclick = async (e) => {
    e.target.disabled = true;
    try { await api('/api/backups', { method: 'POST', body: {} }); toast('Backup requested. It runs within a minute.'); } catch (err) { toast(err.message); e.target.disabled = false; }
  };
  $('#logout').onclick = () => { if (confirm('Disconnect this phone? You need the token to connect again.')) logout(); };
}

/* ---------------- Router ---------------- */

let routing = 0;

async function route() {
  freeObjectUrls();
  if (!token()) { renderLogin(); return; }
  $('#tabs').hidden = false;
  const n = ++routing;
  const [path, query] = (location.hash.slice(1) || '/alerts').split('?');
  const params = new URLSearchParams(query || '');
  const parts = path.split('/').filter(Boolean);
  view.innerHTML = '<div class="empty">Loading…</div>';
  window.scrollTo(0, 0);
  try {
    if (parts[0] === 'product' && parts[1]) await renderProduct(decodeURIComponent(parts[1]));
    else if (parts[0] === 'products') await renderProducts(params);
    else if (parts[0] === 'lists') await renderLists();
    else if (parts[0] === 'status') await renderStatus();
    else await renderAlerts();
  } catch (e) {
    if (n !== routing) return;
    if (e instanceof AuthError) { localStorage.removeItem(TOKEN_KEY); renderLogin(e.message); return; }
    view.innerHTML = `<div class="empty err">${esc(e.message)}</div><button class="more" id="retry">Try again</button>`;
    $('#retry').onclick = route;
  }
  refreshUnread();
}

window.addEventListener('hashchange', route);
$('#back').onclick = () => (history.length > 1 ? history.back() : (location.hash = '#/products'));
$('#refresh').onclick = () => { S.loadedAt = 0; route(); };
document.addEventListener('visibilitychange', () => { if (!document.hidden && token()) refreshUnread(); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
route();
