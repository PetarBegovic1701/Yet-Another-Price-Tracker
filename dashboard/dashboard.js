import * as db from '../lib/db.js';
import {
  DAY, getSettings, saveSettings, uid, normDomain, hostOf, originPattern, hasAccess, storeForUrl, normalizeUrl,
  fmtPrice, fmtPct, pctChange, fmtDate, fmtDateTime, timeAgo, historyStats, esc, send, COMMON_CURRENCIES,
} from '../lib/util.js';
import { renderChart, sparkline } from '../ui/chart.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const view = $('#view');

const D = { stores: [], storeById: new Map(), products: [], categories: [], hist: new Map(), access: new Map() };
const UI = { filter: 'all', q: '', store: '', cat: '', sort: 'checked', asc: false, selected: new Set(), range: 90 };

function toast(msg, ms = 3000) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), ms);
}

async function load() {
  D.stores = await db.getAll('stores');
  D.storeById = new Map(D.stores.map((s) => [s.id, s]));
  D.products = await db.getAll('products');
  D.categories = await db.getAll('categories');
  const hist = await db.getAll('history');
  D.hist = new Map();
  for (const h of hist) {
    if (!D.hist.has(h.productId)) D.hist.set(h.productId, []);
    D.hist.get(h.productId).push(h);
  }
  for (const rows of D.hist.values()) rows.sort((a, b) => a.t - b.t);
  for (const s of D.stores) D.access.set(s.id, await hasAccess(s.domain));
  $('#nProducts').textContent = D.products.length || '';
  $('#nCategories').textContent = D.categories.length || '';
  $('#nStores').textContent = D.stores.length || '';
  const unread = await db.count('events', 'read', 0);
  $('#nUnread').textContent = unread || '';
}

/* ------------------------------------------------------------------ */
/* Routing                                                             */
/* ------------------------------------------------------------------ */

async function route() {
  const hash = location.hash.slice(1);
  const [name, arg] = hash.split('=');
  const v = ['products', 'categories', 'stores', 'activity', 'settings'].includes(name) ? name : 'products';
  $$('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.view === v));
  if (name !== 'product' && name !== 'store') $('#drawer').classList.add('hidden');
  await load();
  VIEWS[v](name === 'welcome');
  if (name === 'product' && arg) openProduct(arg);
  if (name === 'store' && arg) openStoreEditor(D.storeById.get(arg));
}
window.addEventListener('hashchange', route);

let reloadTimer = null;
function softReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(async () => {
    const v = $('#nav a.on').dataset.view;
    await load();
    if (!$('#drawer').classList.contains('hidden') && v !== 'products') return;
    if (document.activeElement && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) && view.contains(document.activeElement)) return;
    VIEWS[v]();
  }, 400);
}

/* ------------------------------------------------------------------ */
/* Products                                                            */
/* ------------------------------------------------------------------ */

const FILTERS = [
  ['all', 'All', () => true],
  ['drops', 'Dropped this week', (p) => p.prevPrice != null && p.price < p.prevPrice && Date.now() - p.lastChangeAt < 7 * DAY],
  ['lowest', 'At lowest price', (p) => p.price != null && p.lowest != null && p.price <= p.lowest && (D.hist.get(p.id) || []).length > 1],
  ['target', 'Target reached', (p) => p.targetPrice != null && p.price != null && p.price <= p.targetPrice],
  ['suspicious', 'Suspicious deals', (p) => p.flags && (p.flags.fakeDrop || p.flags.inflatedWas)],
  ['oos', 'Out of stock', (p) => p.inStock === false],
  ['errors', 'Problems', (p) => ['error', 'access', 'gone'].includes(p.status)],
  ['paused', 'Paused', (p) => p.paused],
];

function productRows() {
  const f = FILTERS.find((x) => x[0] === UI.filter)[2];
  const q = UI.q.toLowerCase();
  let rows = D.products.filter((p) => f(p)
    && (!UI.store || p.storeId === UI.store)
    && (!UI.cat || (p.categoryIds || []).includes(UI.cat))
    && (!q || `${p.title} ${p.url} ${(D.storeById.get(p.storeId) || {}).name}`.toLowerCase().includes(q)));
  const key = {
    title: (p) => (p.title || '').toLowerCase(),
    price: (p) => (p.price == null ? Infinity : p.price),
    change: (p) => (p.prevPrice ? pctChange(p.prevPrice, p.price) : 0),
    lowest: (p) => (p.lowest ? p.price / p.lowest : Infinity),
    checked: (p) => p.lastCheckedAt || 0,
    added: (p) => p.addedAt || 0,
  }[UI.sort];
  rows.sort((a, b) => { const x = key(a); const y = key(b); return (x < y ? -1 : x > y ? 1 : 0) * (UI.asc ? 1 : -1); });
  return rows;
}

function statusCell(p) {
  if (p.paused) return '<span class="chip">Paused</span>';
  if (p.status === 'new') return '<span class="chip">Waiting</span>';
  if (p.status === 'access') return '<span class="chip warn" title="Grant access in Stores">No access</span>';
  if (p.status === 'gone') return `<span class="chip up" title="${esc(p.lastError)}">Gone</span>`;
  if (p.status === 'error') return `<span class="chip warn" title="${esc(p.lastError)}">Problem</span>`;
  return `<span class="muted small" title="${esc(fmtDateTime(p.lastCheckedAt))}">${esc(timeAgo(p.lastCheckedAt))}</span>`;
}

function changeCell(p) {
  if (p.prevPrice == null || p.price == null) return '<span class="muted">—</span>';
  const pc = pctChange(p.prevPrice, p.price);
  const cls = pc < 0 ? 'down' : 'up';
  return `<span class="chip ${cls}" title="from ${esc(fmtPrice(p.prevPrice, p.currency))}">${pc < 0 ? '▼' : '▲'} ${esc(fmtPct(pc).replace(/^[+−]/, ''))}</span>
    <div class="muted small">${esc(fmtDate(p.lastChangeAt))}</div>`;
}

function flagsChips(p) {
  const out = [];
  if (p.flags && p.flags.fakeDrop) out.push('<span class="chip warn" title="The latest drop is not lower than the 30-day low">Fake drop?</span>');
  if (p.flags && p.flags.inflatedWas) out.push('<span class="chip warn" title="The crossed-out price is higher than any price seen in 30 days">Inflated "was"</span>');
  if (p.targetPrice != null && p.price != null && p.price <= p.targetPrice) out.push('<span class="chip down">Target hit</span>');
  if (p.missingSince) out.push('<span class="chip" title="No longer listed in its category">Unlisted</span>');
  return out.join(' ');
}

function renderProducts(welcome) {
  if (!D.products.length) {
    view.innerHTML = `
      <div class="head"><h1>Products</h1></div>
      <div class="card empty">
        <h2>${welcome ? 'Welcome! Let\'s track your first prices.' : 'No products tracked yet'}</h2>
        <ol style="text-align:left;display:inline-block;margin:10px 0 0;line-height:1.9;color:var(--ink-2)">
          <li>Open a store's <b>category page</b> (a list of products) or a single product page.</li>
          <li>Click the <b>Price Tracker</b> icon in the toolbar and <b>Add store</b>. Allow access when Chrome asks.</li>
          <li>Pick the products to track. Tick <b>Watch this category daily</b> to auto-add new ones.</li>
          <li>Prices are checked every day. Change the time in <a href="#settings">Settings</a>.</li>
        </ol>
        <p class="small">Tip: pin the extension (puzzle icon → pin) so it's always one click away.</p>
      </div>`;
    return;
  }
  const rows = productRows();
  const counts = Object.fromEntries(FILTERS.map(([k, , f]) => [k, D.products.filter(f).length]));
  view.innerHTML = `
    <div class="head">
      <h1>Products</h1><span class="grow"></span>
      <input id="addUrl" type="url" placeholder="Paste a product link to track" style="width:280px">
      <button id="addUrlBtn">Track</button>
    </div>
    <div class="filters">${FILTERS.map(([k, label]) => (k === 'all' || counts[k]) ? `<button data-f="${k}" class="${UI.filter === k ? 'on' : ''}">${label} <span class="n">${counts[k]}</span></button>` : '').join('')}</div>
    <div class="toolbar">
      <input type="search" id="q" placeholder="Search products" value="${esc(UI.q)}">
      <select id="fStore"><option value="">All stores</option>${D.stores.map((s) => `<option value="${s.id}" ${UI.store === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
      ${D.categories.length ? `<select id="fCat"><option value="">All categories</option>${D.categories.map((c) => `<option value="${c.id}" ${UI.cat === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>` : ''}
      <span class="muted small">${rows.length} shown</span>
    </div>
    <div id="bulk"></div>
    <div class="table-wrap"><table>
      <thead><tr>
        <th style="width:28px"><input type="checkbox" id="selAll" aria-label="Select all"></th>
        <th data-sort="title">Product</th>
        <th data-sort="price" class="r">Price</th>
        <th data-sort="change">Last change</th>
        <th data-sort="lowest" class="r" title="Sort by how close the price is to its lowest">Lowest</th>
        <th>History</th>
        <th>Stock</th>
        <th data-sort="checked">Checked</th>
      </tr></thead>
      <tbody>${rows.map((p) => {
        const s = D.storeById.get(p.storeId) || {};
        const atLow = p.price != null && p.lowest != null && p.price <= p.lowest && (D.hist.get(p.id) || []).length > 1;
        return `<tr class="click" data-id="${p.id}">
          <td><input type="checkbox" data-sel="${p.id}" ${UI.selected.has(p.id) ? 'checked' : ''} aria-label="Select"></td>
          <td><div class="pcell">${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy">` : '<div class="ph"></div>'}
            <div><div class="t" title="${esc(p.title)}">${esc(p.title || p.url)}</div><div class="s">${esc(s.name || '')} ${flagsChips(p)}</div></div></div></td>
          <td class="r num"><div class="price">${esc(fmtPrice(p.price, p.currency))}</div>${p.oldPrice ? `<div class="muted small" style="text-decoration:line-through">${esc(fmtPrice(p.oldPrice, p.currency))}</div>` : ''}${p.targetPrice != null ? `<div class="muted small">target ${esc(fmtPrice(p.targetPrice, p.currency))}</div>` : ''}</td>
          <td>${changeCell(p)}</td>
          <td class="r num">${atLow ? '<span class="chip down">Lowest now</span>' : esc(fmtPrice(p.lowest, p.currency))}</td>
          <td>${sparkline(D.hist.get(p.id) || [])}</td>
          <td>${p.inStock === false ? '<span class="chip up">Out</span>' : p.inStock === true ? '<span class="chip ok">In stock</span>' : '<span class="muted">—</span>'}</td>
          <td>${statusCell(p)}</td>
        </tr>`;
      }).join('') || '<tr><td colspan="8" class="empty">Nothing matches these filters.</td></tr>'}</tbody>
    </table></div>`;

  $$('[data-f]').forEach((b) => b.onclick = () => { UI.filter = b.dataset.f; renderProducts(); });
  $('#q').oninput = (e) => { UI.q = e.target.value; const pos = e.target.selectionStart; renderProducts(); const q = $('#q'); q.focus(); q.setSelectionRange(pos, pos); };
  $('#fStore').onchange = (e) => { UI.store = e.target.value; renderProducts(); };
  if ($('#fCat')) $('#fCat').onchange = (e) => { UI.cat = e.target.value; renderProducts(); };
  $$('th[data-sort]').forEach((th) => {
    th.classList.toggle('sorted', th.dataset.sort === UI.sort);
    th.classList.toggle('asc', th.dataset.sort === UI.sort && UI.asc);
    th.onclick = () => { if (UI.sort === th.dataset.sort) UI.asc = !UI.asc; else { UI.sort = th.dataset.sort; UI.asc = ['title', 'lowest', 'price'].includes(UI.sort); } renderProducts(); };
  });
  $$('tr.click').forEach((tr) => tr.onclick = (e) => { if (e.target.closest('input')) return; openProduct(tr.dataset.id); });
  $$('[data-sel]').forEach((cb) => cb.onchange = () => { cb.checked ? UI.selected.add(cb.dataset.sel) : UI.selected.delete(cb.dataset.sel); renderBulk(); });
  $('#selAll').onchange = (e) => { rows.forEach((p) => (e.target.checked ? UI.selected.add(p.id) : UI.selected.delete(p.id))); renderProducts(); };
  $('#addUrlBtn').onclick = addByUrl;
  $('#addUrl').onkeydown = (e) => { if (e.key === 'Enter') addByUrl(); };
  renderBulk();
}

function renderBulk() {
  const n = [...UI.selected].filter((id) => D.products.some((p) => p.id === id)).length;
  const el = $('#bulk');
  if (!el) return;
  if (!n) { el.innerHTML = ''; return; }
  el.innerHTML = `<div class="bulk"><b>${n} selected</b><span style="flex:1"></span>
    <button class="small" data-b="check">Check now</button>
    <button class="small" data-b="pause">Pause</button>
    <button class="small" data-b="resume">Resume</button>
    <button class="small danger" data-b="delete">Delete</button>
    <button class="small ghost" data-b="clear">Clear</button></div>`;
  $$('[data-b]', el).forEach((b) => b.onclick = () => bulk(b.dataset.b));
}

async function bulk(action) {
  const ids = [...UI.selected];
  if (action === 'clear') { UI.selected.clear(); renderProducts(); return; }
  if (action === 'check') { await send('runNow', { productIds: ids }); toast(`Checking ${ids.length} products…`); return; }
  if (action === 'pause' || action === 'resume') {
    for (const id of ids) await db.update('products', id, (p) => p && { ...p, paused: action === 'pause' });
  }
  if (action === 'delete') {
    if (!confirm(`Delete ${ids.length} products and their price history? This can't be undone.`)) return;
    await db.deleteProducts(ids);
    UI.selected.clear();
    await send('refreshBadge');
  }
  await load();
  renderProducts();
}

async function addByUrl() {
  const raw = $('#addUrl').value.trim();
  const url = normalizeUrl(raw);
  if (!url || !/^https?:/.test(url)) { toast('Paste a full link that starts with https://'); return; }
  const store = storeForUrl(D.stores, url);
  if (!store) {
    if (confirm(`${hostOf(url)} is not one of your stores yet. Add it now?`)) {
      openStoreEditor(null, { domain: normDomain(hostOf(url)), name: hostOf(url).replace(/^www\./, '') });
    }
    return;
  }
  const r = await send('addProducts', { storeId: store.id, items: [{ url }] });
  $('#addUrl').value = '';
  toast(r.added ? 'Added. Reading the price now…' : 'That product is already tracked.');
  await load();
  renderProducts();
}

/* ---------------- product drawer ---------------- */

function openDrawer(html) {
  $('#drawerPanel').innerHTML = html;
  $('#drawer').classList.remove('hidden');
  $('#drawerPanel').scrollTop = 0;
}
function closeDrawer() {
  $('#drawer').classList.add('hidden');
  if (/^#(product|store)=/.test(location.hash)) history.replaceState(null, '', '#' + ($('#nav a.on') || {}).dataset.view);
}
$('#drawer').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeDrawer(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#drawer').classList.contains('hidden')) closeDrawer(); });

async function openProduct(id) {
  const p = await db.get('products', id);
  if (!p) { toast('That product no longer exists.'); return; }
  const s = D.storeById.get(p.storeId) || {};
  const rows = await db.history(id);
  const events = (await db.getAll('events', 'productId', id)).sort((a, b) => b.t - a.t);
  const st = historyStats(rows);
  const cur = p.currency;
  const cats = D.categories.filter((c) => (p.categoryIds || []).includes(c.id));
  const changes = rows.filter((r, i) => i === 0 || r.price !== rows[i - 1].price || r.inStock !== rows[i - 1].inStock).reverse();
  const vsLow = st && p.price != null ? pctChange(st.low.price, p.price) : null;

  openDrawer(`
    <div class="dhead">
      ${p.image ? `<img src="${esc(p.image)}" alt="">` : '<div class="ph"></div>'}
      <div>
        <h2>${esc(p.title || p.url)}</h2>
        <div class="muted small">${esc(s.name || '')}${cats.length ? ' · ' + cats.map((c) => esc(c.name)).join(', ') : ''} · <a href="${esc(p.url)}" target="_blank" rel="noopener">Open product page ↗</a></div>
        <div class="row" style="display:flex;gap:10px;align-items:baseline;margin-top:8px;flex-wrap:wrap">
          <span class="bigprice num">${esc(fmtPrice(p.price, cur))}</span>
          ${p.oldPrice ? `<span class="muted num" style="text-decoration:line-through">${esc(fmtPrice(p.oldPrice, cur))}</span>` : ''}
          ${p.inStock === false ? '<span class="chip up">Out of stock</span>' : p.inStock === true ? '<span class="chip ok">In stock</span>' : ''}
          ${flagsChips(p)}
        </div>
      </div>
      <button class="ghost close-x" data-close aria-label="Close">×</button>
    </div>
    ${p.lastError ? `<div class="notice" style="margin-top:12px">${esc(p.lastError)}</div>` : ''}
    ${p.flags && p.flags.inflatedWas ? `<div class="notice" style="margin-top:12px">The store's crossed-out price (${esc(fmtPrice(p.oldPrice, cur))}) is higher than any price we recorded in the last 30 days (max ${esc(fmtPrice(p.flags.wasMax30, cur))}). The "discount" is likely inflated.</div>` : ''}
    ${p.flags && p.flags.fakeDrop ? `<div class="notice" style="margin-top:12px">The latest price drop is not a real low: the price was this low or lower within the last 30 days.</div>` : ''}
    <div class="tiles">
      <div class="tile"><div class="l">Lowest</div><div class="v num">${esc(fmtPrice(st && st.low.price, cur))}</div><div class="d">${st ? esc(fmtDate(st.low.t)) : '—'}${vsLow ? ` · now ${esc(fmtPct(vsLow))}` : ''}</div></div>
      <div class="tile"><div class="l">30-day low</div><div class="v num">${esc(fmtPrice(st && st.low30 && st.low30.price, cur))}</div><div class="d">${st && st.low30 ? esc(fmtDate(st.low30.t)) : '—'}</div></div>
      <div class="tile"><div class="l">Highest</div><div class="v num">${esc(fmtPrice(st && st.high.price, cur))}</div><div class="d">${st ? esc(fmtDate(st.high.t)) : '—'}</div></div>
      <div class="tile"><div class="l">Average</div><div class="v num">${esc(fmtPrice(st && (st.avg >= 100 ? Math.round(st.avg) : Math.round(st.avg * 100) / 100), cur))}</div><div class="d">since ${esc(fmtDate(p.firstSeenAt || p.addedAt))}</div></div>
    </div>
    <div class="card chart-card">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
        <b>Price history</b><span style="flex:1"></span>
        <div class="ranges">${[[30, '1M'], [90, '3M'], [365, '1Y'], [0, 'All']].map(([d, l]) => `<button data-range="${d}" class="${UI.range === d ? 'on' : ''}">${l}</button>`).join('')}</div>
      </div>
      <div id="chart"></div>
      <div class="legend"><span><i></i>Price</span>${p.targetPrice != null ? '<span><i class="t"></i>Your target</span>' : ''}${rows.some((r) => r.oldPrice) ? '<span><i class="w"></i>Store\'s "was" price</span>' : ''}${rows.some((r) => r.inStock === false) ? '<span><i class="o"></i>Out of stock</span>' : ''}</div>
    </div>

    <div class="section card pad">
      <div class="form-grid">
        <label for="pTarget">Alert when price is at or below</label>
        <div><div class="inline"><input id="pTarget" type="number" step="any" min="0" value="${p.targetPrice != null ? p.targetPrice : ''}" style="width:160px"> <span class="muted">${esc(cur || '')}</span></div>
          <div class="hint">Leave empty for no target. Drops are still reported based on your Settings.</div></div>
        <label for="pNotify">Notifications</label>
        <select id="pNotify"><option value="default" ${p.notify !== 'none' ? 'selected' : ''}>Use my settings</option><option value="none" ${p.notify === 'none' ? 'selected' : ''}>Never notify for this product</option></select>
        ${p.variants ? `<label for="pVariant">Variant</label><div><input id="pVariant" value="${esc(p.variantSku || '')}" placeholder="SKU of the variant to follow"><div class="hint">This page has ${p.variants} variants. Empty = follow the lowest in-stock price.</div></div>` : ''}
        <label for="pTitle">Name</label><input id="pTitle" value="${esc(p.title || '')}">
        <label for="pNotes">Notes</label><textarea id="pNotes" rows="2">${esc(p.notes || '')}</textarea>
        <label>Checks</label><label class="check"><input type="checkbox" id="pPaused" ${p.paused ? 'checked' : ''}> Pause daily checks</label>
      </div>
      <div class="actions" style="justify-content:flex-end">
        <button class="danger" id="pDelete">Delete</button><span style="flex:1"></span>
        <button id="pCheck">Check now</button>
        <button class="primary" id="pSave">Save</button>
      </div>
    </div>

    <div class="section"><h2>Changes</h2>
      <div class="table-wrap"><table><thead><tr><th>Date</th><th class="r">Price</th><th class="r">Change</th><th class="r">"Was" price</th><th>Stock</th></tr></thead>
      <tbody>${changes.slice(0, 60).map((r) => {
        const i = rows.indexOf(r);
        const prev = rows.slice(0, i).reverse().find((x) => x.price != null);
        const pc = prev && r.price != null ? pctChange(prev.price, r.price) : null;
        return `<tr><td>${esc(fmtDateTime(r.t))}</td><td class="r num">${esc(fmtPrice(r.price, r.currency || cur))}</td>
          <td class="r">${pc ? `<span class="${pc < 0 ? 'down' : 'up'} num">${esc(fmtPct(pc, 1))}</span>` : '<span class="muted">—</span>'}</td>
          <td class="r num muted">${r.oldPrice ? esc(fmtPrice(r.oldPrice, cur)) : ''}</td>
          <td>${r.inStock === false ? '<span class="up">Out</span>' : r.inStock === true ? 'In' : '—'}</td></tr>`;
      }).join('') || '<tr><td colspan="5" class="empty">No prices recorded yet.</td></tr>'}</tbody></table></div>
      <div class="muted small" style="margin-top:6px">${rows.length} checks recorded · last checked ${esc(fmtDateTime(p.lastCheckedAt))}${p.source ? ` · read from ${esc(p.source)}${p.via === 'tab' ? ' in a tab' : ''}` : ''}</div>
    </div>
    ${events.length ? `<div class="section"><h2>Alerts</h2><div class="card feed">${events.slice(0, 30).map(eventRow).join('')}</div></div>` : ''}
  `);

  const draw = () => renderChart($('#chart'), rows, { currency: cur, target: p.targetPrice, showWas: true, from: UI.range ? Date.now() - UI.range * DAY : 0, height: 240 });
  requestAnimationFrame(draw);
  $$('[data-range]').forEach((b) => b.onclick = () => { UI.range = Number(b.dataset.range); $$('[data-range]').forEach((x) => x.classList.toggle('on', x === b)); draw(); });
  $('#pSave').onclick = async () => {
    const t = parseFloat($('#pTarget').value);
    await db.update('products', id, (x) => x && {
      ...x,
      targetPrice: isFinite(t) ? t : null,
      targetHitAt: isFinite(t) && t === x.targetPrice ? x.targetHitAt : null,
      notify: $('#pNotify').value, notes: $('#pNotes').value, paused: $('#pPaused').checked,
      title: $('#pTitle').value.trim() || x.title, titleLocked: $('#pTitle').value.trim() !== (x.title || '') ? true : x.titleLocked,
      variantSku: $('#pVariant') ? $('#pVariant').value.trim() || null : x.variantSku,
    });
    toast('Saved');
    await load();
    openProduct(id);
    renderProducts();
  };
  $('#pCheck').onclick = async () => { await send('runNow', { productIds: [id] }); toast('Checking…'); };
  $('#pDelete').onclick = async () => {
    if (!confirm('Delete this product and its price history?')) return;
    await db.deleteProducts([id]);
    await send('refreshBadge');
    closeDrawer();
    await load();
    renderProducts();
  };
}

/* ------------------------------------------------------------------ */
/* Categories                                                          */
/* ------------------------------------------------------------------ */

function renderCategories() {
  const cats = D.categories.slice().sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  view.innerHTML = `
    <div class="head"><h1>Watched categories</h1><span class="grow"></span>
      ${cats.length ? '<button id="scanAll">Scan all now</button>' : ''}</div>
    <p class="muted" style="margin-top:-6px">Each category is scanned on every daily check. New products are tracked automatically and you get an alert; products that disappear are marked "Unlisted".</p>
    ${cats.length ? `<div class="grid">${cats.map((c) => {
      const s = D.storeById.get(c.storeId) || {};
      const n = D.products.filter((p) => (p.categoryIds || []).includes(c.id)).length;
      return `<div class="card pad" data-id="${c.id}">
        <div style="display:flex;gap:8px;align-items:start"><div style="flex:1;min-width:0"><b>${esc(c.name)}</b>
          <div class="muted small" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.url.replace(/^https?:\/\//, ''))}</a></div></div>
          ${c.enabled === false ? '<span class="chip">Off</span>' : ''}</div>
        ${c.lastError ? `<div class="notice" style="margin-top:8px">${esc(c.lastError)}</div>` : ''}
        <dl class="kv" style="margin-top:10px">
          <dt>Store</dt><dd>${esc(s.name || '?')}</dd>
          <dt>Tracked</dt><dd>${n} products</dd>
          <dt>Last scan</dt><dd>${esc(fmtDateTime(c.lastScanAt))} · ${c.lastCount || 0} listed${c.lastNew ? ` · <span class="down">${c.lastNew} new</span>` : ''}${c.lastRemoved ? ` · ${c.lastRemoved} gone` : ''}${c.lastComplete === false ? ' · <span title="Stopped at the page limit; raise it to see everything">page limit hit</span>' : ''}</dd>
        </dl>
        <div class="form-grid" style="grid-template-columns:auto 1fr;margin-top:10px;gap:6px 10px">
          <label style="padding-top:4px">Pages to scan</label><input type="number" min="1" max="50" data-k="maxPages" value="${c.maxPages || 5}" style="width:80px">
        </div>
        <div style="display:flex;flex-direction:column;gap:5px;margin-top:8px">
          <label class="check"><input type="checkbox" data-k="autoAdd" ${c.autoAdd !== false ? 'checked' : ''}> Track new products automatically</label>
          <label class="check"><input type="checkbox" data-k="notifyNew" ${c.notifyNew !== false ? 'checked' : ''}> Alert me about new products</label>
          <label class="check"><input type="checkbox" data-k="scroll" ${c.scroll ? 'checked' : ''}> Page loads more on scroll</label>
          <label class="check"><input type="checkbox" data-k="enabled" ${c.enabled !== false ? 'checked' : ''}> Scan daily</label>
        </div>
        <div class="actions"><button class="small" data-a="scan">Scan now</button><button class="small" data-a="show">Show products</button><span style="flex:1"></span><button class="small danger" data-a="del">Remove</button></div>
      </div>`;
    }).join('')}</div>` : `<div class="card empty"><h2>No watched categories</h2>Open a category page, click the extension icon, and tick <b>Watch this category daily</b> before tracking.</div>`}`;

  if ($('#scanAll')) $('#scanAll').onclick = async () => { await send('runNow', { categoryIds: cats.map((c) => c.id) }); toast('Scanning categories…'); };
  $$('.card[data-id]').forEach((card) => {
    const id = card.dataset.id;
    $$('[data-k]', card).forEach((inp) => inp.onchange = async () => {
      const v = inp.type === 'checkbox' ? inp.checked : Math.max(1, Math.min(50, parseInt(inp.value, 10) || 5));
      await db.update('categories', id, (c) => c && { ...c, [inp.dataset.k]: v });
      toast('Saved');
    });
    $$('[data-a]', card).forEach((b) => b.onclick = async () => {
      if (b.dataset.a === 'scan') { await send('runNow', { categoryIds: [id] }); toast('Scanning…'); }
      if (b.dataset.a === 'show') { UI.cat = id; UI.filter = 'all'; location.hash = 'products'; }
      if (b.dataset.a === 'del') {
        if (!confirm('Stop watching this category? Its products stay tracked.')) return;
        await db.del('categories', id);
        for (const p of D.products.filter((x) => (x.categoryIds || []).includes(id))) {
          await db.update('products', p.id, (x) => x && { ...x, categoryIds: (x.categoryIds || []).filter((c) => c !== id) });
        }
        await load();
        renderCategories();
      }
    });
  });
}

/* ------------------------------------------------------------------ */
/* Stores                                                              */
/* ------------------------------------------------------------------ */

function renderStores() {
  view.innerHTML = `
    <div class="head"><h1>Stores</h1><span class="grow"></span><button class="primary" id="newStore">Add store</button></div>
    <p class="muted" style="margin-top:-6px">Any web store works. Most stores need no setup; if prices are wrong or missing, use the popup's <b>Pick</b> tools on the store's page, or set selectors here.</p>
    ${D.stores.length ? `<div class="grid">${D.stores.map((s) => {
      const ps = D.products.filter((p) => p.storeId === s.id);
      const problems = ps.filter((p) => ['error', 'access', 'gone'].includes(p.status)).length;
      const custom = Object.entries(s.selectors || {}).filter(([, v]) => v).map(([k]) => k);
      const access = D.access.get(s.id);
      return `<div class="card pad" data-id="${s.id}">
        <div style="display:flex;gap:8px;align-items:center"><b style="flex:1">${esc(s.name)}</b>
          ${access ? '<span class="chip ok">Access granted</span>' : '<span class="chip warn">No access</span>'}
          ${s.enabled === false ? '<span class="chip">Off</span>' : ''}</div>
        <dl class="kv" style="margin-top:10px">
          <dt>Domain</dt><dd>${esc(s.domain)}</dd>
          <dt>Products</dt><dd>${ps.length}${problems ? ` · <span class="warn-text">${problems} with problems</span>` : ''}</dd>
          <dt>Reading</dt><dd>${{ auto: 'Automatic (fetch, tab if needed)', fetch: 'Background fetch only', tab: 'Open in a tab' }[s.mode || 'auto']} · ${s.delaySec != null ? s.delaySec : 4}s between pages</dd>
          <dt>Custom</dt><dd>${custom.length ? custom.join(', ') : '<span class="muted">none (automatic detection)</span>'}</dd>
        </dl>
        <div class="actions">${access ? '' : '<button class="small primary" data-a="grant">Grant access</button>'}
          <button class="small" data-a="edit">Edit & test</button><button class="small" data-a="show">Show products</button></div>
      </div>`;
    }).join('')}</div>` : '<div class="card empty"><h2>No stores yet</h2>Click <b>Add store</b>, or open a store in a tab and use the extension icon.</div>'}`;
  $('#newStore').onclick = () => openStoreEditor(null);
  $$('.card[data-id]').forEach((card) => {
    const s = D.storeById.get(card.dataset.id);
    $$('[data-a]', card).forEach((b) => b.onclick = async () => {
      if (b.dataset.a === 'grant') { if (await requestAccess(s.domain)) { await load(); renderStores(); } }
      if (b.dataset.a === 'edit') openStoreEditor(s);
      if (b.dataset.a === 'show') { UI.store = s.id; UI.filter = 'all'; location.hash = 'products'; }
    });
  });
}

async function requestAccess(domain) {
  try {
    const ok = await chrome.permissions.request({ origins: [originPattern(domain)] });
    if (!ok) toast('Access was not granted.');
    return ok;
  } catch (e) { toast(e.message); return false; }
}

const SELECTOR_FIELDS = [
  ['price', 'Price', 'The current price on a product page'],
  ['oldPrice', 'Old price', 'The crossed-out "was" price'],
  ['title', 'Title', 'Product name'],
  ['stock', 'Stock', 'Availability text, e.g. "Na stanju"'],
  ['productLink', 'Product links', 'Links to products on a category page'],
  ['nextPage', 'Next page', 'The "next page" link on a category page'],
];

function openStoreEditor(s, preset = {}) {
  const isNew = !s;
  s = s || {
    id: uid(), name: preset.name || '', domain: preset.domain || '', currency: '', mode: 'auto', delaySec: 4, tabWaitSec: 3,
    decimal: 'auto', credentials: 'include', selectors: {}, inStockPattern: '', outOfStockPattern: '', stockPresence: false,
    productUrlPattern: '', enabled: true, createdAt: Date.now(),
  };
  const sel = s.selectors || {};
  const curOpts = [...new Set([s.currency, ...COMMON_CURRENCIES].filter(Boolean))];
  openDrawer(`
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:14px"><h1 style="flex:1">${isNew ? 'Add store' : esc(s.name)}</h1><button class="ghost close-x" data-close aria-label="Close">×</button></div>
    <fieldset><legend>Store</legend><div class="form-grid">
      <label for="sName">Name</label><input id="sName" value="${esc(s.name)}" placeholder="e.g. Gigatron">
      <label for="sDomain">Domain</label><div><input id="sDomain" value="${esc(s.domain)}" placeholder="example.rs"><div class="hint">All pages on this domain and its subdomains belong to this store.</div></div>
      <label for="sCur">Currency</label><div><select id="sCur"><option value="">Detect from page</option>${curOpts.map((c) => `<option ${c === s.currency ? 'selected' : ''}>${c}</option>`).join('')}</select><div class="hint">Used when the page does not say.</div></div>
      <label>Status</label><label class="check"><input type="checkbox" id="sEnabled" ${s.enabled !== false ? 'checked' : ''}> Check this store's products</label>
    </div></fieldset>

    <fieldset><legend>How pages are read</legend><div class="form-grid">
      <label for="sMode">Method</label><div><select id="sMode">
        <option value="auto" ${s.mode === 'auto' || !s.mode ? 'selected' : ''}>Automatic: background fetch, open a tab if that fails</option>
        <option value="fetch" ${s.mode === 'fetch' ? 'selected' : ''}>Background fetch only (fast)</option>
        <option value="tab" ${s.mode === 'tab' ? 'selected' : ''}>Always open in a tab (for JavaScript-heavy stores)</option>
      </select><div class="hint">Tabs open in a minimized window and close right after reading.</div></div>
      <label for="sDelay">Wait between pages</label><div class="inline"><input id="sDelay" type="number" min="0.5" step="0.5" value="${s.delaySec != null ? s.delaySec : 4}" style="width:90px"> seconds <span class="hint">Be polite: stores may block fast visitors.</span></div>
      <label for="sTabWait">Tab wait</label><div class="inline"><input id="sTabWait" type="number" min="0" step="0.5" value="${s.tabWaitSec != null ? s.tabWaitSec : 3}" style="width:90px"> seconds after load</div>
      <label for="sDec">Decimal separator</label><select id="sDec">
        <option value="auto" ${!s.decimal || s.decimal === 'auto' ? 'selected' : ''}>Detect (12.999 = twelve thousand)</option>
        <option value="," ${s.decimal === ',' ? 'selected' : ''}>Comma: 1.299,99</option>
        <option value="." ${s.decimal === '.' ? 'selected' : ''}>Dot: 1,299.99</option></select>
      <label>Cookies</label><label class="check"><input type="checkbox" id="sCookies" ${s.credentials !== 'omit' ? 'checked' : ''}> Send my cookies (see prices as when logged in)</label>
    </div></fieldset>

    <fieldset><legend>Custom selectors <span class="muted small" style="font-weight:400">optional, CSS</span></legend>
      <div class="form-grid">
        ${SELECTOR_FIELDS.map(([k, label, hint]) => `<label for="sel_${k}">${label}</label><div><input class="mono" id="sel_${k}" value="${esc(sel[k] || '')}" placeholder="automatic"><div class="hint">${hint}</div></div>`).join('')}
        <label for="sIn">In-stock text</label><div><input class="mono" id="sIn" value="${esc(s.inStockPattern || '')}" placeholder="e.g. na stanju|dostupno"><div class="hint">Regular expression, case-insensitive. Checked against the stock element (or whole page).</div></div>
        <label for="sOut">Out-of-stock text</label><input class="mono" id="sOut" value="${esc(s.outOfStockPattern || '')}" placeholder="e.g. nema na stanju|rasprodato">
        <label></label><label class="check"><input type="checkbox" id="sPresence" ${s.stockPresence ? 'checked' : ''}> The stock element only exists when in stock (e.g. the "Add to cart" button)</label>
        <label for="sPattern">Product link pattern</label><div><input class="mono" id="sPattern" value="${esc(s.productUrlPattern || '')}" placeholder="e.g. /proizvod/"><div class="hint">Only links matching this regular expression count as products in a category scan.</div></div>
      </div>
    </fieldset>

    <fieldset><legend>Test</legend>
      <div style="display:flex;gap:8px"><input id="tUrl" type="url" placeholder="Paste a product or category link from this store" style="flex:1">
        <button id="tProduct">Test product</button><button id="tCat">Test category</button></div>
      <div class="hint muted small" style="margin-top:4px">Uses the settings above, even before you save.</div>
      <div id="tOut"></div>
    </fieldset>

    <div class="actions" style="display:flex;gap:8px">
      ${isNew ? '' : '<button class="danger" id="sDelete">Delete store</button>'}<span style="flex:1"></span>
      <button data-close>Cancel</button><button class="primary" id="sSave">${isNew ? 'Add store' : 'Save'}</button>
    </div>`);

  const read = () => ({
    ...s,
    name: $('#sName').value.trim() || normDomain($('#sDomain').value),
    domain: normDomain($('#sDomain').value),
    currency: $('#sCur').value || null,
    enabled: $('#sEnabled').checked,
    mode: $('#sMode').value,
    delaySec: Math.max(0.5, parseFloat($('#sDelay').value) || 4),
    tabWaitSec: Math.max(0, parseFloat($('#sTabWait').value) || 0),
    decimal: $('#sDec').value,
    credentials: $('#sCookies').checked ? 'include' : 'omit',
    selectors: Object.fromEntries(SELECTOR_FIELDS.map(([k]) => [k, $('#sel_' + k).value.trim()])),
    inStockPattern: $('#sIn').value.trim(),
    outOfStockPattern: $('#sOut').value.trim(),
    stockPresence: $('#sPresence').checked,
    productUrlPattern: $('#sPattern').value.trim(),
  });

  const validate = (st) => {
    if (!st.domain || !/^[a-z0-9.-]+\.[a-z]{2,}$|^localhost$/.test(st.domain)) return 'Enter a domain like example.rs';
    for (const [k, v] of Object.entries(st.selectors)) { if (v) { try { document.createDocumentFragment().querySelector(v); } catch { return `The ${k} selector is not valid CSS.`; } } }
    for (const p of [st.inStockPattern, st.outOfStockPattern, st.productUrlPattern]) { if (p) { try { new RegExp(p); } catch { return `"${p}" is not a valid regular expression.`; } } }
    const clash = D.stores.find((o) => o.id !== st.id && o.domain === st.domain);
    if (clash) return `${clash.name} already uses ${st.domain}.`;
    return null;
  };

  $('#sSave').onclick = async () => {
    const st = read();
    const err = validate(st);
    if (err) { toast(err); return; }
    await db.put('stores', st);
    if (!(await hasAccess(st.domain))) await requestAccess(st.domain);
    toast(isNew ? 'Store added' : 'Saved');
    closeDrawer();
    await load();
    if ($('#nav a.on').dataset.view === 'stores') renderStores(); else route();
  };
  if ($('#sDelete')) $('#sDelete').onclick = async () => {
    const n = D.products.filter((p) => p.storeId === s.id).length;
    if (!confirm(`Delete ${s.name}${n ? ` and its ${n} tracked products with all price history` : ''}? This can't be undone.`)) return;
    await db.deleteStore(s.id);
    await send('refreshBadge');
    closeDrawer();
    await load();
    renderStores();
  };

  const test = async (kind) => {
    const st = read();
    const err = validate(st);
    const url = $('#tUrl').value.trim();
    const out = $('#tOut');
    if (err) { toast(err); return; }
    if (!/^https?:\/\//.test(url)) { toast('Paste a full link first.'); return; }
    if (!(await hasAccess(st.domain)) && !(await requestAccess(st.domain))) return;
    out.innerHTML = '<div class="test-out muted">Reading the page…</div>';
    let r;
    try { r = await send('testUrl', { store: st, url, kind }); } catch (e) { r = { ok: false, error: e.message }; }
    out.innerHTML = `<div class="test-out">${testReport(r, kind, st)}</div>`;
  };
  $('#tProduct').onclick = () => test('product');
  $('#tCat').onclick = () => test('category');
}

function testReport(r, kind, st) {
  const via = r.via ? `<span class="muted small"> · ${r.via === 'tab' ? 'read in a tab' : 'background fetch'}, ${(r.ms / 1000).toFixed(1)} s</span>` : '';
  if (!r.ok && !r.data) return `<b class="warn-text">Failed.</b> ${esc(r.error || '')}${via}`;
  const d = r.data || {};
  if (kind === 'product') {
    const src = { jsonld: 'structured data (JSON-LD)', microdata: 'microdata', meta: 'meta tags', selector: 'your selector', heuristic: 'a guess (check it!)' }[d.source] || '—';
    return `${r.ok ? '<b class="down">Works.</b>' : `<b class="warn-text">${esc(r.error || 'Problem')}</b>`}${via}
      <dl class="kv" style="margin-top:8px">
        <dt>Title</dt><dd>${esc(d.title || '—')}</dd>
        <dt>Price</dt><dd><b class="num">${esc(fmtPrice(d.price, d.currency || st.currency))}</b> <span class="muted">from ${src}</span></dd>
        <dt>Old price</dt><dd class="num">${esc(fmtPrice(d.oldPrice, d.currency || st.currency))}</dd>
        <dt>Stock</dt><dd>${d.inStock === true ? 'In stock' : d.inStock === false ? 'Out of stock' : 'Unknown'}</dd>
        ${d.variants ? `<dt>Variants</dt><dd>${d.variants.length} (tracking the lowest in-stock price)</dd>` : ''}
        ${d.sku ? `<dt>SKU</dt><dd>${esc(d.sku)}</dd>` : ''}
      </dl>${(d.warnings || []).map((w) => `<div class="notice" style="margin-top:6px">${esc(w)}</div>`).join('')}`;
  }
  const links = d.links || [];
  return `${r.ok ? `<b class="down">Found ${links.length} products.</b>` : `<b class="warn-text">${esc(r.error || 'No products found')}</b>`}${via}
    <div class="small" style="margin-top:4px">Method: ${esc(d.method || '—')} · Next page: ${d.nextUrl ? `<a href="${esc(d.nextUrl)}" target="_blank" rel="noopener">${esc(d.nextUrl.replace(/^https?:\/\/[^/]+/, ''))}</a>` : '<span class="muted">none found</span>'}</div>
    <div class="list">${links.slice(0, 40).map((l) => `<div class="small" style="display:flex;gap:8px;padding:2px 0"><span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(l.title || l.url)}</span><span class="num muted">${l.price != null ? esc(fmtPrice(l.price, st.currency)) : ''}</span></div>`).join('')}</div>`;
}

/* ------------------------------------------------------------------ */
/* Activity                                                            */
/* ------------------------------------------------------------------ */

const EV_ICON = {
  drop: ['▼', 'down'], rise: ['▲', 'up'], target: ['✓', 'down'], instock: ['+', 'down'], outofstock: ['–', 'up'],
  'new-in-category': ['★', ''], removed: ['×', ''], gone: ['!', 'warn'], error: ['!', 'warn'],
};

function eventRow(e) {
  const P = (v) => esc(fmtPrice(v, e.currency));
  const [icon, cls] = EV_ICON[e.type] || ['•', ''];
  const name = `<a href="#product=${e.productId}">${esc(e.title || e.url || '')}</a>`;
  let what = '';
  switch (e.type) {
    case 'drop': what = `Dropped ${esc(fmtPct(e.pct, 1).slice(1))} to <b class="num">${P(e.to)}</b> <span class="muted num">from ${P(e.from)}</span>${e.fake ? ` <span class="chip warn" title="It was ${P(e.priorLow)} on ${esc(fmtDate(e.priorLowAt))}">Not a 30-day low</span>` : ''}`; break;
    case 'rise': what = `Went up ${esc(fmtPct(e.pct, 1).slice(1))} to <b class="num">${P(e.to)}</b> <span class="muted num">from ${P(e.from)}</span>`; break;
    case 'target': what = `Reached your target: <b class="num">${P(e.to)}</b> <span class="muted">(target ${P(e.target)})</span>`; break;
    case 'instock': what = `Back in stock${e.to != null ? ` at <b class="num">${P(e.to)}</b>` : ''}`; break;
    case 'outofstock': what = 'Went out of stock'; break;
    case 'new-in-category': return `<div class="ev ${e.read ? '' : 'unread'}"><span class="ic">${icon}</span><div>
        <div class="what">${e.count} new in <a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.title)}</a>${e.added ? ` <span class="muted">· ${e.added} added to tracking</span>` : ''}</div>
        <div class="small muted">${(e.titles || []).map(esc).join(' · ')}</div></div><span class="when">${esc(fmtDateTime(e.t))}</span></div>`;
    case 'removed': what = `No longer listed in ${esc(e.note || 'its category')}`; break;
    case 'gone': what = 'Product page removed (not found)'; break;
    case 'error': what = `Can't read it: ${esc(e.note || '')}`; break;
    default: what = esc(e.type);
  }
  const target = e.productId ? name : `<a href="${esc(e.url || '#')}" target="_blank" rel="noopener">${esc(e.title || '')}</a>`;
  return `<div class="ev ${e.read ? '' : 'unread'}"><span class="ic ${cls}">${icon}</span>
    <div><div class="what">${target}</div><div class="small">${what}</div></div>
    <span class="when">${esc(fmtDateTime(e.t))}</span></div>`;
}

async function renderActivity() {
  const events = (await db.getAll('events')).sort((a, b) => b.t - a.t).slice(0, 500);
  const { lastRun } = await chrome.storage.local.get('lastRun');
  const type = UI.evType || '';
  const list = events.filter((e) => !type || e.type === type || (type === 'stock' && /stock/.test(e.type)));
  let day = '';
  const html = list.map((e) => {
    const d = new Date(e.t).toDateString();
    const header = d !== day ? `<div class="day">${esc(fmtDate(e.t, true) === fmtDate(Date.now(), true) ? 'Today' : fmtDate(e.t, true))}</div>` : '';
    day = d;
    return header + eventRow(e);
  }).join('');
  view.innerHTML = `
    <div class="head"><h1>Activity</h1><span class="grow"></span>
      <select id="evType"><option value="">All alerts</option>
        <option value="drop" ${type === 'drop' ? 'selected' : ''}>Price drops</option><option value="rise" ${type === 'rise' ? 'selected' : ''}>Price rises</option>
        <option value="target" ${type === 'target' ? 'selected' : ''}>Targets</option><option value="stock" ${type === 'stock' ? 'selected' : ''}>Stock</option>
        <option value="new-in-category" ${type === 'new-in-category' ? 'selected' : ''}>New products</option><option value="error" ${type === 'error' ? 'selected' : ''}>Problems</option></select>
      <button id="markRead">Mark all read</button></div>
    ${lastRun ? `<div class="notice info" style="margin-bottom:12px">Last check ${esc(fmtDateTime(lastRun.finishedAt))}: ${lastRun.done} checked, ${lastRun.ok} OK, ${lastRun.errors} problems, ${lastRun.drops} drop${lastRun.drops === 1 ? '' : 's'}, ${lastRun.rises} rise${lastRun.rises === 1 ? '' : 's'}${lastRun.added ? `, ${lastRun.added} new products` : ''}${lastRun.stopped ? ' (stopped)' : ''}.</div>` : ''}
    ${html ? `<div class="card feed">${html}</div>` : '<div class="card empty">No alerts yet. They appear here after the daily check finds a change.</div>'}`;
  $('#evType').onchange = (e) => { UI.evType = e.target.value; renderActivity(); };
  $('#markRead').onclick = async () => { await db.markAllRead(); await send('refreshBadge'); await load(); renderActivity(); };
  $$('.feed a[href^="#product="]').forEach((a) => a.onclick = (e) => { e.preventDefault(); openProduct(a.getAttribute('href').split('=')[1]); });
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

async function renderSettings() {
  const s = await getSettings();
  const n = s.notify;
  view.innerHTML = `
    <div class="head"><h1>Settings</h1></div>
    <fieldset class="card"><legend>Daily check</legend><div class="form-grid">
      <label>Schedule</label><div style="display:flex;flex-direction:column;gap:6px">
        <label class="check"><input type="checkbox" id="schOn" ${s.schedule.enabled !== false ? 'checked' : ''}> Check prices automatically</label>
        <div class="inline"><label class="check"><input type="radio" name="mode" value="daily" ${s.schedule.mode !== 'interval' ? 'checked' : ''}> Every day at</label>
          <input type="time" id="schTime" value="${esc(s.schedule.time)}"></div>
        <div class="inline"><label class="check"><input type="radio" name="mode" value="interval" ${s.schedule.mode === 'interval' ? 'checked' : ''}> Every</label>
          <select id="schHours">${[3, 6, 8, 12].map((h) => `<option ${s.schedule.hours === h ? 'selected' : ''}>${h}</option>`).join('')}</select> hours</div>
        <div class="hint">Chrome must be running. If it was closed at check time, the check runs as soon as Chrome starts.</div></div>
      <label for="defDelay">Default wait between pages</label><div class="inline"><input id="defDelay" type="number" min="0.5" step="0.5" value="${s.defaultDelaySec}" style="width:90px"> seconds (for new stores)</div>
    </div></fieldset>

    <fieldset class="card"><legend>Notifications</legend><div class="form-grid">
      <label>Notify me when</label><div style="display:flex;flex-direction:column;gap:6px">
        <div class="inline"><label class="check"><input type="checkbox" id="nDrops" ${n.drops ? 'checked' : ''}> A price drops by at least</label> <input id="nMin" type="number" min="0" step="0.5" value="${n.minDropPct}" style="width:70px"> %</div>
        <label class="check"><input type="checkbox" id="nTarget" ${n.target ? 'checked' : ''}> A product reaches my target price</label>
        <label class="check"><input type="checkbox" id="nStock" ${n.stock ? 'checked' : ''}> A product is back in stock</label>
        <label class="check"><input type="checkbox" id="nNew" ${n.newInCategory ? 'checked' : ''}> New products appear in a watched category</label>
        <label class="check"><input type="checkbox" id="nRises" ${n.rises ? 'checked' : ''}> A price goes up</label>
        <label class="check"><input type="checkbox" id="nOut" ${n.outOfStock ? 'checked' : ''}> A product goes out of stock</label>
        <label class="check"><input type="checkbox" id="nErr" ${n.errors ? 'checked' : ''}> A price can't be read 3 times in a row</label></div>
      <label for="nMax">Bundle notifications</label><div class="inline">Show at most <input id="nMax" type="number" min="1" max="20" value="${s.maxIndividualNotifications}" style="width:70px"> per check, then one summary</div>
    </div></fieldset>
    <div style="display:flex;justify-content:flex-end;margin-bottom:22px"><button class="primary" id="saveSettings">Save settings</button></div>

    <fieldset class="card"><legend>Your data</legend>
      <p class="muted" style="margin-top:0">Everything stays in this Chrome profile. Nothing is sent anywhere except the store pages being checked.</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button id="expJson">Download backup (JSON)</button>
        <button id="expCsv">Export price history (CSV)</button>
        <label class="btn" for="impJson">Restore backup…</label><input type="file" id="impJson" accept=".json,application/json" hidden>
        <span style="flex:1"></span><button class="danger" id="wipe">Delete all data</button>
      </div>
    </fieldset>`;

  $('#saveSettings').onclick = async () => {
    await saveSettings({
      schedule: { enabled: $('#schOn').checked, mode: $('input[name=mode]:checked').value, time: $('#schTime').value || '08:00', hours: Number($('#schHours').value) },
      notify: {
        drops: $('#nDrops').checked, minDropPct: Math.max(0, parseFloat($('#nMin').value) || 0), target: $('#nTarget').checked,
        stock: $('#nStock').checked, newInCategory: $('#nNew').checked, rises: $('#nRises').checked, outOfStock: $('#nOut').checked, errors: $('#nErr').checked,
      },
      defaultDelaySec: Math.max(0.5, parseFloat($('#defDelay').value) || 4),
      maxIndividualNotifications: Math.max(1, parseInt($('#nMax').value, 10) || 3),
    });
    await send('settingsChanged');
    toast('Settings saved');
    renderSide();
  };
  $('#expJson').onclick = async () => {
    const data = { app: 'price-tracker', version: 1, exportedAt: new Date().toISOString(), settings: await getSettings(), ...(await db.exportAll()) };
    download(`price-tracker-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data), 'application/json');
  };
  $('#expCsv').onclick = async () => {
    const q = (v) => { const s = v == null ? '' : String(v); return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = [['date', 'store', 'product', 'url', 'price', 'currency', 'old_price', 'in_stock'].join(',')];
    const byId = new Map(D.products.map((p) => [p.id, p]));
    for (const [pid, rows] of D.hist) {
      const p = byId.get(pid);
      if (!p) continue;
      const s = D.storeById.get(p.storeId) || {};
      for (const r of rows) lines.push([new Date(r.t).toISOString(), s.name, p.title, p.url, r.price, r.currency || p.currency, r.oldPrice, r.inStock].map(q).join(','));
    }
    download(`price-history-${new Date().toISOString().slice(0, 10)}.csv`, '﻿' + lines.join('\n'), 'text/csv');
  };
  $('#impJson').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (data.app !== 'price-tracker') throw new Error('This is not a Price Tracker backup.');
      if (!confirm(`Replace all current data with this backup (${(data.products || []).length} products)?`)) return;
      await db.importAll(data, { replace: true });
      if (data.settings) await chrome.storage.local.set({ settings: data.settings });
      await send('refreshBadge');
      toast('Backup restored. Grant store access again if Chrome asks.');
      await load();
      renderSettings();
    } catch (err) { toast('Could not restore: ' + err.message); }
  };
  $('#wipe').onclick = async () => {
    if (!confirm('Delete all stores, products, price history and alerts? This cannot be undone.')) return;
    if (!confirm('Really delete everything?')) return;
    await send('stopRun');
    await db.clearAll();
    await chrome.storage.local.remove(['lastRun', 'lastFullRunAt']);
    await send('refreshBadge');
    await load();
    toast('All data deleted.');
    renderSettings();
  };
}

function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ------------------------------------------------------------------ */
/* Sidebar run status                                                  */
/* ------------------------------------------------------------------ */

async function renderSide() {
  const el = $('#sideRun');
  let st;
  try { st = await send('status'); } catch { return; }
  const r = st.run;
  if (r && r.active) {
    el.innerHTML = `<b>Checking prices…</b><span>${r.done} of ${r.total}${r.current && r.current.storeName ? ` · ${esc(r.current.storeName)}` : ''}</span>
      <div class="progress"><i style="width:${r.total ? Math.round((r.done / r.total) * 100) : 0}%"></i></div>
      <button class="small" id="stop">Stop</button>`;
    $('#stop').onclick = async () => { await send('stopRun'); renderSide(); };
    return;
  }
  const lr = st.lastRun;
  el.innerHTML = `<span>${lr ? `Last check<br><b>${esc(fmtDateTime(lr.finishedAt))}</b>` : 'No checks yet'}</span>
    ${st.nextRunAt ? `<span class="muted">Next: ${esc(st.nextRunAt <= Date.now() + 60000 ? 'soon' : fmtDateTime(st.nextRunAt))}</span>` : '<span class="muted">Automatic checks are off</span>'}
    <button class="small" id="runAll" ${D.products.length || D.categories.length ? '' : 'disabled'}>Check all now</button>`;
  $('#runAll').onclick = async () => { await send('runNow'); renderSide(); };
}

/* Live updates while a check runs. */
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.runStatus || changes.lastRun) {
    renderSide();
    const a = changes.runStatus && changes.runStatus.newValue;
    const b = changes.runStatus && changes.runStatus.oldValue;
    if (!a || !b || a.done !== b.done) softReload();
  }
});

const VIEWS = { products: renderProducts, categories: renderCategories, stores: renderStores, activity: renderActivity, settings: renderSettings };

route().then(renderSide);
