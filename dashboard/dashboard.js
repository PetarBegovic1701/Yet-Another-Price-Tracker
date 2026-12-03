import * as db from '../lib/db.js';
import {
  DAY, getSettings, saveSettings, uid, normDomain, hostOf, originPattern, hasAccess, storeForUrl, normalizeUrl,
  fmtPrice, fmtPct, pctChange, fmtDate, fmtDateTime, timeAgo, historyStats, esc, send, COMMON_CURRENCIES, LIST_COLORS,
  shotsEnabledFor, shotsDefaultFor,
} from '../lib/util.js';
import { renderChart, sparkline } from '../ui/chart.js';
import { makeZip } from '../lib/zip.js';
import { normalizeServerUrl, serverOrigin } from '../lib/sync.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const view = $('#view');

const D = { settings: null, stores: [], storeById: new Map(), products: [], categories: [], lists: [], listById: new Map(), hist: new Map(), access: new Map(), shotCounts: new Map() };
// list: '' (everything), 'fav' (favorites) or the id of one of "My categories".
const UI = { view: 'products', filter: 'all', q: '', store: '', cat: '', list: '', sort: 'checked', asc: false, selected: new Set(), range: 90 };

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
  D.lists = (await db.getAll('lists')).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  D.listById = new Map(D.lists.map((l) => [l.id, l]));
  if (UI.list && UI.list !== 'fav' && !D.listById.has(UI.list)) UI.list = '';
  D.shotCounts = await db.shotCounts().catch(() => new Map());
  D.settings = await getSettings();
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
  renderSideLists();
}

/* ------------------------------------------------------------------ */
/* Favorites and "My categories"                                       */
/* ------------------------------------------------------------------ */

const inList = (p, listId) => (listId === 'fav' ? !!p.favorite : (p.listIds || []).includes(listId));

function listLabel(id) {
  if (id === 'fav') return '<span class="fav-ic">★</span> Favorites';
  const l = D.listById.get(id);
  return l ? `<i class="dot" style="background:${esc(l.color)}"></i>${esc(l.name)}` : '';
}

function renderSideLists() {
  const el = $('#sideLists');
  const onProducts = UI.view === 'products';
  const item = (id, html) => {
    const n = D.products.filter((p) => inList(p, id)).length;
    return `<a data-list="${id}" class="${onProducts && UI.list === id ? 'on' : ''}">${html}<span class="count">${n || ''}</span></a>`;
  };
  el.innerHTML = `<div class="side-h">My categories<button class="ghost" id="newList" title="New category" aria-label="New category">+</button></div>
    ${item('fav', '<span class="fav-ic">★</span><span class="nm">Favorites</span>')}
    ${D.lists.map((l) => item(l.id, `<i class="dot" style="background:${esc(l.color)}"></i><span class="nm">${esc(l.name)}</span>`)).join('')}
    ${D.lists.length ? '' : '<div class="muted small" style="padding:2px 10px">Group products your way, e.g. "Gift ideas" or "New PC".</div>'}`;
  $('#newList').onclick = async () => { const l = await createList(); if (l) showList(l.id); };
  $$('[data-list]', el).forEach((a) => a.onclick = () => showList(UI.list === a.dataset.list && onProducts ? '' : a.dataset.list));
}

function showList(id) {
  UI.list = id;
  UI.selected.clear();
  if (location.hash.slice(1) !== 'products') location.hash = 'products';
  else {
    $$('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.view === 'products' && !id));
    renderProducts();
    renderSideLists();
  }
}

async function createList(name) {
  name = (name != null ? name : prompt('Name of the new category:') || '').trim();
  if (!name) return null;
  const existing = D.lists.find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (existing) { toast(`"${existing.name}" already exists.`); return existing; }
  const l = { id: uid(), name, color: LIST_COLORS[D.lists.length % LIST_COLORS.length], createdAt: Date.now() };
  await db.put('lists', l);
  await load();
  toast(`Category "${name}" created`);
  return l;
}

async function setFavorite(ids, value) {
  for (const id of ids) await db.update('products', id, (p) => p && { ...p, favorite: value });
}

async function setInList(ids, listId, value) {
  for (const id of ids) {
    await db.update('products', id, (p) => {
      if (!p) return p;
      const cur = new Set(p.listIds || []);
      if (value) cur.add(listId); else cur.delete(listId);
      return { ...p, listIds: [...cur] };
    });
  }
}

/** Per-product screenshot toggle. Matching the Settings default stores "default" again. */
async function setShots(ids, on) {
  for (const id of ids) {
    await db.update('products', id, (p) => p && {
      ...p, screenshots: on === shotsDefaultFor(D.settings, p) ? 'default' : on ? 'always' : 'never',
    });
  }
}

function camButton(p) {
  const on = shotsEnabledFor(D.settings, p);
  const custom = p.screenshots === 'always' || p.screenshots === 'never';
  const title = `Screenshots on price change: ${on ? 'on' : 'off'}${custom ? ' (set for this product)' : ' (from Settings)'}. Click to turn ${on ? 'off' : 'on'}.`;
  return `<button class="cam ${on ? 'on' : ''} ${custom ? 'custom' : ''}" data-cam="${p.id}" title="${esc(title)}" aria-label="${esc(title)}" aria-pressed="${on}">📷</button>`;
}

function listChips(p) {
  return (p.listIds || []).map((id) => D.listById.get(id)).filter(Boolean)
    .map((l) => `<span class="lchip"><i class="dot" style="background:${esc(l.color)}"></i>${esc(l.name)}</span>`).join(' ');
}

/* ------------------------------------------------------------------ */
/* Routing                                                             */
/* ------------------------------------------------------------------ */

async function route() {
  const hash = location.hash.slice(1);
  const [name, arg] = hash.split('=');
  const v = ['products', 'categories', 'stores', 'activity', 'settings'].includes(name) ? name : 'products';
  UI.view = v;
  $$('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.view === v && !(v === 'products' && UI.list)));
  if (name !== 'product' && name !== 'store') $('#drawer').classList.add('hidden');
  await load();
  VIEWS[v](name === 'welcome');
  if (name === 'product' && arg) openProduct(arg);
  if (name === 'store' && arg) openStoreEditor(D.storeById.get(arg));
}
window.addEventListener('hashchange', route);
$('#nav a[data-view="products"]').addEventListener('click', () => {
  if (!UI.list) return;
  UI.list = '';
  if (location.hash === '#products') route();
});

let reloadTimer = null;
function softReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(async () => {
    const v = UI.view;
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
    && (!UI.list || inList(p, UI.list))
    && (!q || `${p.title} ${p.url} ${(D.storeById.get(p.storeId) || {}).name}`.toLowerCase().includes(q)));
  const key = {
    title: (p) => (p.title || '').toLowerCase(),
    price: (p) => (p.price == null ? Infinity : p.price),
    change: (p) => (p.prevPrice ? pctChange(p.prevPrice, p.price) : 0),
    lowest: (p) => (p.lowest ? p.price / p.lowest : Infinity),
    checked: (p) => p.lastCheckedAt || 0,
    added: (p) => p.addedAt || 0,
    fav: (p) => (p.favorite ? 1 : 0),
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
  const curList = UI.list && UI.list !== 'fav' ? D.listById.get(UI.list) : null;
  view.innerHTML = `
    <div class="head">
      <h1>${UI.list ? listLabel(UI.list) : 'Products'}</h1><span class="grow"></span>
      <input id="addUrl" type="url" placeholder="Paste a product link to track" style="width:280px">
      <button id="addUrlBtn">Track</button>
    </div>
    ${UI.list ? `<div class="list-head">
      <button class="small ghost" id="lAll">← All products</button><span class="grow" style="flex:1"></span>
      ${curList ? `<button class="small" id="lRename">Rename</button>
        <select id="lColor" class="small" aria-label="Color">${LIST_COLORS.map((c) => `<option value="${c}" ${c === curList.color ? 'selected' : ''} style="color:${c}">● ${c}</option>`).join('')}</select>
        <button class="small danger" id="lDelete">Delete category</button>` : ''}
      <button class="small" id="lExport">Export CSV</button>
    </div>` : ''}
    <div class="filters">${FILTERS.map(([k, label]) => (k === 'all' || counts[k]) ? `<button data-f="${k}" class="${UI.filter === k ? 'on' : ''}">${label} <span class="n">${counts[k]}</span></button>` : '').join('')}</div>
    <div class="toolbar">
      <input type="search" id="q" placeholder="Search products" value="${esc(UI.q)}">
      <select id="fStore"><option value="">All stores</option>${D.stores.map((s) => `<option value="${s.id}" ${UI.store === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
      <select id="fList"><option value="">All of my categories</option><option value="fav" ${UI.list === 'fav' ? 'selected' : ''}>★ Favorites</option>${D.lists.map((l) => `<option value="${l.id}" ${UI.list === l.id ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select>
      ${D.categories.length ? `<select id="fCat"><option value="">All store categories</option>${D.categories.map((c) => `<option value="${c.id}" ${UI.cat === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>` : ''}
      <span class="muted small">${rows.length} shown</span>
    </div>
    <div id="bulk"></div>
    <div class="table-wrap"><table>
      <thead><tr>
        <th style="width:28px"><input type="checkbox" id="selAll" aria-label="Select all"></th>
        <th data-sort="fav" style="width:58px" title="Favorite (sort favorites first) and screenshot toggle">★ 📷</th>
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
          <td><button class="star ${p.favorite ? 'on' : ''}" data-star="${p.id}" title="${p.favorite ? 'Remove from favorites' : 'Add to favorites'}" aria-pressed="${p.favorite ? 'true' : 'false'}">★</button>${camButton(p)}</td>
          <td><div class="pcell">${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy">` : '<div class="ph"></div>'}
            <div><div class="t" title="${esc(p.title)}">${esc(p.title || p.url)}</div><div class="s">${esc(s.name || '')} ${listChips(p)} ${flagsChips(p)}${D.shotCounts.get(p.id) ? ` <span class="muted" title="${D.shotCounts.get(p.id)} screenshots">📷 ${D.shotCounts.get(p.id)}</span>` : ''}</div></div></div></td>
          <td class="r num"><div class="price">${esc(fmtPrice(p.price, p.currency))}</div>${p.oldPrice ? `<div class="muted small" style="text-decoration:line-through">${esc(fmtPrice(p.oldPrice, p.currency))}</div>` : ''}${p.targetPrice != null ? `<div class="muted small">target ${esc(fmtPrice(p.targetPrice, p.currency))}</div>` : ''}</td>
          <td>${changeCell(p)}</td>
          <td class="r num">${atLow ? '<span class="chip down">Lowest now</span>' : esc(fmtPrice(p.lowest, p.currency))}</td>
          <td>${sparkline(D.hist.get(p.id) || [])}</td>
          <td>${p.inStock === false ? '<span class="chip up">Out</span>' : p.inStock === true ? '<span class="chip ok">In stock</span>' : '<span class="muted">—</span>'}</td>
          <td>${statusCell(p)}</td>
        </tr>`;
      }).join('') || `<tr><td colspan="9" class="empty">${UI.list ? 'No products here yet. Select products in the list and use <b>Add to category</b>, or click the ★ on a product.' : 'Nothing matches these filters.'}</td></tr>`}</tbody>
    </table></div>`;

  $$('[data-f]').forEach((b) => b.onclick = () => { UI.filter = b.dataset.f; renderProducts(); });
  $('#q').oninput = (e) => { UI.q = e.target.value; const pos = e.target.selectionStart; renderProducts(); const q = $('#q'); q.focus(); q.setSelectionRange(pos, pos); };
  $('#fStore').onchange = (e) => { UI.store = e.target.value; renderProducts(); };
  if ($('#fCat')) $('#fCat').onchange = (e) => { UI.cat = e.target.value; renderProducts(); };
  $('#fList').onchange = (e) => showList(e.target.value);
  $$('[data-star]').forEach((b) => b.onclick = async (e) => {
    e.stopPropagation();
    const p = D.products.find((x) => x.id === b.dataset.star);
    await setFavorite([b.dataset.star], !(p && p.favorite));
    await load();
    renderProducts();
  });
  $$('[data-cam]').forEach((b) => b.onclick = async (e) => {
    e.stopPropagation();
    const p = D.products.find((x) => x.id === b.dataset.cam);
    if (!p) return;
    const on = !shotsEnabledFor(D.settings, p);
    await setShots([p.id], on);
    toast(on ? 'Screenshots on for this product' : 'Screenshots off for this product');
    await load();
    renderProducts();
  });
  if ($('#lAll')) $('#lAll').onclick = () => showList('');
  if ($('#lExport')) $('#lExport').onclick = () => exportProductsCsv(rows, UI.list === 'fav' ? 'favorites' : (curList ? curList.name : 'products'));
  if (curList) {
    $('#lRename').onclick = async () => {
      const name = (prompt('New name:', curList.name) || '').trim();
      if (!name) return;
      await db.put('lists', { ...curList, name });
      await load();
      renderProducts();
    };
    $('#lColor').onchange = async (e) => { await db.put('lists', { ...curList, color: e.target.value }); await load(); renderProducts(); };
    $('#lDelete').onclick = async () => {
      if (!confirm(`Delete the category "${curList.name}"? Its products stay tracked.`)) return;
      await db.deleteList(curList.id);
      await load();
      showList('');
    };
  }
  $$('th[data-sort]').forEach((th) => {
    th.classList.toggle('sorted', th.dataset.sort === UI.sort);
    th.classList.toggle('asc', th.dataset.sort === UI.sort && UI.asc);
    th.onclick = () => { if (UI.sort === th.dataset.sort) UI.asc = !UI.asc; else { UI.sort = th.dataset.sort; UI.asc = ['title', 'lowest', 'price'].includes(UI.sort); } renderProducts(); };
  });
  $$('tr.click').forEach((tr) => tr.onclick = (e) => { if (e.target.closest('input, button')) return; openProduct(tr.dataset.id); });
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
  const inCur = UI.list && UI.list !== 'fav' ? D.listById.get(UI.list) : null;
  el.innerHTML = `<div class="bulk" style="flex-wrap:wrap"><b>${n} selected</b><span style="flex:1"></span>
    <button class="small" data-b="fav" title="Add to favorites">★ Favorite</button>
    <button class="small" data-b="unfav">☆ Unfavorite</button>
    <select class="small" id="bulkList" aria-label="Add to category"><option value="">Add to category…</option>${D.lists.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join('')}<option value="__new">+ New category…</option></select>
    ${inCur ? `<button class="small" data-b="unlist">Remove from ${esc(inCur.name)}</button>` : ''}
    <button class="small" data-b="shotsOn" title="Save screenshots when the price changes">📷 On</button>
    <button class="small" data-b="shotsOff" title="Don't save screenshots">📷 Off</button>
    <button class="small" data-b="export">Export CSV</button>
    <button class="small" data-b="check">Check now</button>
    <button class="small" data-b="pause">Pause</button>
    <button class="small" data-b="resume">Resume</button>
    <button class="small danger" data-b="delete">Delete</button>
    <button class="small ghost" data-b="clear">Clear</button></div>`;
  $$('[data-b]', el).forEach((b) => b.onclick = () => bulk(b.dataset.b));
  $('#bulkList', el).onchange = async (e) => {
    let id = e.target.value;
    if (!id) return;
    if (id === '__new') { const l = await createList(); if (!l) { e.target.value = ''; return; } id = l.id; }
    const ids = [...UI.selected];
    await setInList(ids, id, true);
    toast(`Added ${ids.length} to ${D.listById.get(id) ? D.listById.get(id).name : 'the category'}`);
    await load();
    renderProducts();
  };
}

async function bulk(action) {
  const ids = [...UI.selected];
  if (action === 'clear') { UI.selected.clear(); renderProducts(); return; }
  if (action === 'check') { await send('runNow', { productIds: ids }); toast(`Checking ${ids.length} products…`); return; }
  if (action === 'export') { exportProductsCsv(D.products.filter((p) => UI.selected.has(p.id)), 'selected'); return; }
  if (action === 'fav' || action === 'unfav') await setFavorite(ids, action === 'fav');
  if (action === 'unlist') await setInList(ids, UI.list, false);
  if (action === 'shotsOn' || action === 'shotsOff') {
    await setShots(ids, action === 'shotsOn');
    toast(`Screenshots ${action === 'shotsOn' ? 'on' : 'off'} for ${ids.length} product${ids.length === 1 ? '' : 's'}`);
  }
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

let shotUrls = [];
function releaseShotUrls() { shotUrls.forEach((u) => URL.revokeObjectURL(u)); shotUrls = []; }

function openDrawer(html) {
  releaseShotUrls();
  $('#drawerPanel').innerHTML = html;
  $('#drawer').classList.remove('hidden');
  $('#drawerPanel').scrollTop = 0;
}
function closeDrawer() {
  closeShotModal();
  $('#drawer').classList.add('hidden');
  releaseShotUrls();
  if (/^#(product|store)=/.test(location.hash)) history.replaceState(null, '', '#' + UI.view);
}
$('#drawer').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeDrawer(); });
document.addEventListener('keydown', (e) => {
  if (!$('#shotModal').classList.contains('hidden')) {
    if (e.key === 'Escape') { e.preventDefault(); closeShotModal(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); stepShot(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); stepShot(1); }
    return;
  }
  if (e.key === 'Escape' && !$('#drawer').classList.contains('hidden')) closeDrawer();
});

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
      <div style="display:flex;gap:2px;align-items:center">
        <button class="star ${p.favorite ? 'on' : ''}" id="pFav" style="font-size:22px" title="${p.favorite ? 'Remove from favorites' : 'Add to favorites'}" aria-pressed="${p.favorite ? 'true' : 'false'}">★</button>
        <button class="ghost close-x" data-close aria-label="Close">×</button>
      </div>
    </div>
    ${(p.listIds || []).length ? `<div style="margin-top:8px">${listChips(p)}</div>` : ''}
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
        <label>My categories</label><div class="picks">
          ${D.lists.map((l) => `<label class="check"><input type="checkbox" data-plist="${l.id}" ${(p.listIds || []).includes(l.id) ? 'checked' : ''}> <i class="dot" style="background:${esc(l.color)}"></i>${esc(l.name)}</label>`).join('')}
          <button class="small ghost" id="pNewList" type="button">+ New category</button></div>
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
    <div class="section"><div style="display:flex;align-items:center;gap:12px;margin-bottom:10px;flex-wrap:wrap"><h2 style="margin:0">Screenshots</h2>
      <label class="switch" title="Save a screenshot of the page when this product's price changes">
        <input type="checkbox" id="pShotsOn" ${shotsEnabledFor(D.settings, p) ? 'checked' : ''}> <span>Save when the price changes</span></label>
      <span class="muted small" id="pShotsWhy">${shotsWhy(p)}</span>
      <span style="flex:1"></span>
      <button class="small" id="pShot">Take screenshot now</button></div>
      ${p.lastShotError ? `<div class="notice" style="margin-bottom:8px">${esc(p.lastShotError)}</div>` : ''}
      <div id="pShotList"><div class="muted small">Loading…</div></div></div>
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
      listIds: $$('[data-plist]').filter((c) => c.checked).map((c) => c.dataset.plist),
    });
    toast('Saved');
    await load();
    openProduct(id);
    renderProducts();
  };
  $('#pCheck').onclick = async () => { await send('runNow', { productIds: [id] }); toast('Checking…'); };
  $('#pFav').onclick = async () => {
    const fav = !$('#pFav').classList.contains('on');
    await setFavorite([id], fav);
    $('#pFav').classList.toggle('on', fav);
    $('#pFav').setAttribute('aria-pressed', String(fav));
    toast(fav ? 'Added to favorites' : 'Removed from favorites');
    await load();
    if (UI.view === 'products') renderProducts();
  };
  $('#pNewList').onclick = async () => {
    const l = await createList();
    if (!l) return;
    await setInList([id], l.id, true);
    openProduct(id);
    if (UI.view === 'products') renderProducts();
  };
  $('#pShot').onclick = async () => {
    const b = $('#pShot');
    b.disabled = true;
    b.textContent = 'Opening the page…';
    try {
      const r = await send('takeShot', { productId: id });
      toast(r.ok ? 'Screenshot saved' : r.error || 'Screenshot failed', 4000);
    } catch (e) { toast(e.message, 4000); }
    await load();
    openProduct(id);
  };
  $('#pShotsOn').onchange = async (e) => {
    await setShots([id], e.target.checked);
    await load();
    const fresh = D.products.find((x) => x.id === id);
    if (fresh) $('#pShotsWhy').innerHTML = shotsWhy(fresh);
    $('#pShotsWhy').querySelector('.link')?.addEventListener('click', resetShots);
    toast(e.target.checked ? 'Screenshots on for this product' : 'Screenshots off for this product');
    if (UI.view === 'products') renderProducts();
  };
  const resetShots = async () => {
    await db.update('products', id, (x) => x && { ...x, screenshots: 'default' });
    await load();
    const fresh = D.products.find((x) => x.id === id);
    $('#pShotsOn').checked = shotsEnabledFor(D.settings, fresh);
    $('#pShotsWhy').innerHTML = shotsWhy(fresh);
    if (UI.view === 'products') renderProducts();
  };
  $('#pShotsWhy').querySelector('.link')?.addEventListener('click', resetShots);
  renderShots(id, $('#pShotList'));
  $('#pDelete').onclick = async () => {
    if (!confirm('Delete this product and its price history?')) return;
    await db.deleteProducts([id]);
    await send('refreshBadge');
    closeDrawer();
    await load();
    renderProducts();
  };
}

function shotsWhy(p) {
  const custom = p.screenshots === 'always' || p.screenshots === 'never';
  if (custom) {
    const def = shotsDefaultFor(D.settings, p);
    return `Set for this product. Settings would turn it ${def ? 'on' : 'off'}. <button class="link" type="button">Use my settings</button>`;
  }
  const mode = D.settings.screenshots.mode;
  return mode === 'off' ? 'From Settings: off for all products.'
    : mode === 'favorites' ? `From Settings: on for favorites${p.favorite ? '' : ' (this one is not a favorite)'}.`
      : 'From Settings: on for all products.';
}

/* ---------------- screenshot timeline ---------------- */

const shotKind = (x) => (x.prevPrice != null && x.price != null && x.price !== x.prevPrice ? (x.price < x.prevPrice ? 'down' : 'up') : '');

async function renderShots(productId, el) {
  const list = ((await db.shots(productId)).filter((x) => x.blob)).reverse(); // oldest first
  if (!el.isConnected) return;
  const product = D.products.find((p) => p.id === productId);
  if (!list.length) {
    el.innerHTML = `<div class="muted small">No screenshots yet. ${product && shotsEnabledFor(D.settings, product)
      ? 'One is saved the next time the price changes.'
      : 'Turn on <b>Save when the price changes</b> above, or click <b>Take screenshot now</b>.'}</div>`;
    return;
  }
  for (const x of list) { x.url = URL.createObjectURL(x.blob); shotUrls.push(x.url); }

  const t0 = list[0].t;
  const t1 = list[list.length - 1].t;
  const pos = (t) => (t1 === t0 ? 50 : ((t - t0) / (t1 - t0)) * 100);
  const priceTxt = (x) => fmtPrice(x.price, x.currency);
  const label = (x) => {
    const pc = x.prevPrice != null && x.price != null ? pctChange(x.prevPrice, x.price) : null;
    return `${fmtDateTime(x.t)}: ${priceTxt(x)}${x.prevPrice != null ? ` (was ${fmtPrice(x.prevPrice, x.currency)}${pc ? `, ${fmtPct(pc, 1)}` : ''})` : ''}${x.reason === 'manual' ? ', taken manually' : ''}`;
  };
  el.innerHTML = `
    <div class="card" style="padding:10px 12px 4px">
      <div class="tl-legend"><span><i class="down"></i>Price went down</span><span><i class="up"></i>Price went up</span><span><i></i>Manual or no change</span>
        <span style="margin-left:auto">${list.length} screenshot${list.length === 1 ? '' : 's'} · click a point to view</span></div>
      <div class="timeline" role="list">
        <div class="axis"></div>
        ${list.map((x, i) => `<button class="pt ${shotKind(x)}" role="listitem" data-i="${i}" style="left:${pos(x.t)}%" title="${esc(label(x))}" aria-label="${esc(label(x))}"></button>
          <span class="lbl above num" data-l="${i}" style="left:${pos(x.t)}%">${esc(priceTxt(x))}</span>
          <span class="lbl below" data-l="${i}" style="left:${pos(x.t)}%">${esc(fmtDate(x.t))}</span>`).join('')}
        ${t1 !== t0 ? `<span class="tick" style="left:0">${esc(fmtDate(t0, true))}</span><span class="tick" style="right:0">${esc(fmtDate(t1, true))}</span>` : ''}
      </div>
    </div>
    <div class="thumbs" aria-label="Screenshots, newest first">${list.map((x, i) => ({ x, i })).reverse().map(({ x, i }) => `
      <button data-i="${i}" title="${esc(label(x))}"><img src="${x.url}" alt="" loading="lazy"><span class="num">${esc(fmtDate(x.t))} · ${esc(priceTxt(x))}</span></button>`).join('')}
    </div>`;

  // Hide labels that would overlap; the point's tooltip still has the details.
  const width = $('.timeline', el).clientWidth || 600;
  let lastX = -Infinity;
  list.forEach((x, i) => {
    const px = (pos(x.t) / 100) * width;
    const show = px - lastX >= 74;
    if (show) lastX = px;
    $$(`[data-l="${i}"]`, el).forEach((l) => { l.hidden = !show; });
  });

  $$('[data-i]', el).forEach((b) => b.onclick = () => openShotModal(list, Number(b.dataset.i), product, () => renderShots(productId, el)));
}

/* ---------------- screenshot modal ---------------- */

const SM = { list: [], i: 0, product: null, onChange: null, returnFocus: null };

function openShotModal(list, i, product, onChange) {
  Object.assign(SM, { list, product, onChange });
  if ($('#shotModal').classList.contains('hidden')) SM.returnFocus = document.activeElement;
  $('#shotModal').classList.remove('hidden');
  showShot(i);
  $('#shotModal .close-x').focus();
}

function closeShotModal() {
  const m = $('#shotModal');
  if (m.classList.contains('hidden')) return;
  m.classList.add('hidden');
  $('#smImg').removeAttribute('src');
  if (SM.returnFocus && SM.returnFocus.isConnected) SM.returnFocus.focus();
}

function showShot(i) {
  const n = SM.list.length;
  SM.i = Math.max(0, Math.min(n - 1, i));
  const x = SM.list[SM.i];
  const pc = x.prevPrice != null && x.price != null ? pctChange(x.prevPrice, x.price) : null;
  $('#smTitle').textContent = (SM.product && SM.product.title) || x.title || 'Screenshot';
  $('#smSub').innerHTML = `${esc(fmtDateTime(x.t))} · ${x.prevPrice != null ? `<span class="muted num">${esc(fmtPrice(x.prevPrice, x.currency))} →</span> ` : ''}<b class="num">${esc(fmtPrice(x.price, x.currency))}</b>${pc ? ` <span class="${pc < 0 ? 'down' : 'up'} num">${esc(fmtPct(pc, 1))}</span>` : ''}${x.reason === 'manual' ? ' <span class="muted">· taken manually</span>' : ''}`;
  $('#smCount').textContent = `${SM.i + 1} of ${n}`;
  $('#smImg').src = x.url;
  $('#smImg').alt = `Screenshot of the product page from ${fmtDateTime(x.t)}`;
  $('#smPrev').disabled = SM.i === 0;
  $('#smNext').disabled = SM.i === n - 1;
  $('#shotModal .modal-body').scrollTop = 0;
}

function stepShot(d) { if (SM.list.length) showShot(SM.i + d); }

$('#shotModal').addEventListener('click', (e) => { if (e.target.closest('[data-mclose]')) closeShotModal(); });
$('#smPrev').onclick = () => stepShot(-1);
$('#smNext').onclick = () => stepShot(1);
$('#smFull').onclick = () => window.open(SM.list[SM.i].url, '_blank');
$('#smDl').onclick = () => { const x = SM.list[SM.i]; downloadBlob(shotFileName(x, SM.product), x.blob); };
$('#smDel').onclick = async () => {
  const x = SM.list[SM.i];
  if (!confirm('Delete this screenshot?')) return;
  await db.del('shots', x.id);
  SM.list.splice(SM.i, 1);
  await load();
  if (SM.onChange) await SM.onChange();
  if (!SM.list.length) closeShotModal(); else showShot(SM.i);
  if (UI.view === 'products') renderProducts();
};

/* ---------------- exports ---------------- */

const stamp = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
const isoLocal = (t) => {
  if (!t) return '';
  const d = new Date(t);
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`;
};
const safeName = (s) => String(s || 'untitled').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 70) || 'untitled';

function shotFileName(x, p) {
  const d = new Date(x.t);
  const z = (n) => String(n).padStart(2, '0');
  const when = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}`;
  const price = x.price != null ? `_${x.price}${x.currency ? x.currency : ''}` : '';
  return `${when}${price}_${safeName((p && p.title) || x.title)}.jpg`;
}

async function csvSep() { return (await getSettings()).csvSeparator === ';' ? ';' : ','; }

function toCsv(rows, sep) {
  const q = (v) => {
    let s = v == null ? '' : String(v);
    if (sep === ';' && typeof v === 'number') s = s.replace('.', ',');
    return /[",;\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '\ufeff' + rows.map((r) => r.map(q).join(sep)).join('\r\n');
}

const listNames = (p) => (p.listIds || []).map((id) => (D.listById.get(id) || {}).name).filter(Boolean).join(' | ');
const storeCatNames = (p) => (p.categoryIds || []).map((id) => (D.categories.find((c) => c.id === id) || {}).name).filter(Boolean).join(' | ');

async function exportProductsCsv(products, label = 'products') {
  if (!products.length) { toast('Nothing to export.'); return; }
  const sep = await csvSep();
  const rows = [['favorite', 'my_categories', 'store', 'title', 'url', 'price', 'currency', 'old_price', 'previous_price', 'last_change',
    'lowest', 'lowest_date', 'highest', 'target', 'in_stock', 'status', 'last_checked', 'added', 'store_categories', 'screenshots', 'notes']];
  for (const p of products) {
    const s = D.storeById.get(p.storeId) || {};
    rows.push([p.favorite ? 'yes' : '', listNames(p), s.name, p.title, p.url, p.price, p.currency, p.oldPrice, p.prevPrice, isoLocal(p.lastChangeAt),
      p.lowest, isoLocal(p.lowestAt), p.highest, p.targetPrice, p.inStock == null ? '' : p.inStock ? 'yes' : 'no', p.paused ? 'paused' : p.status,
      isoLocal(p.lastCheckedAt), isoLocal(p.addedAt), storeCatNames(p), D.shotCounts.get(p.id) || 0, p.notes]);
  }
  downloadBlob(`price-tracker-${safeName(label).replace(/ /g, '-').toLowerCase()}-${stamp()}.csv`, new Blob([toCsv(rows, sep)], { type: 'text/csv' }));
}

async function exportHistoryCsv(products, label = 'all') {
  const sep = await csvSep();
  const rows = [['date', 'store', 'product', 'url', 'price', 'currency', 'old_price', 'in_stock', 'favorite', 'my_categories']];
  for (const p of products) {
    const s = D.storeById.get(p.storeId) || {};
    for (const r of D.hist.get(p.id) || []) {
      rows.push([isoLocal(r.t), s.name, p.title, p.url, r.price, r.currency || p.currency, r.oldPrice,
        r.inStock == null ? '' : r.inStock ? 'yes' : 'no', p.favorite ? 'yes' : '', listNames(p)]);
    }
  }
  if (rows.length === 1) { toast('No price history to export.'); return; }
  downloadBlob(`price-history-${safeName(label).replace(/ /g, '-').toLowerCase()}-${stamp()}.csv`, new Blob([toCsv(rows, sep)], { type: 'text/csv' }));
}

async function exportShotsZip(products, label = 'all') {
  const files = [];
  const index = [['file', 'date', 'store', 'product', 'url', 'previous_price', 'price', 'currency', 'reason']];
  for (const p of products) {
    const list = (await db.shots(p.id)).filter((x) => x.blob);
    const s = D.storeById.get(p.storeId) || {};
    const folder = `${safeName(s.name)}/${safeName(p.title || p.url)}`;
    for (const x of list) {
      const name = `${folder}/${shotFileName(x, p)}`;
      files.push({ name, data: new Uint8Array(await x.blob.arrayBuffer()), date: new Date(x.t) });
      index.push([name, isoLocal(x.t), s.name, p.title, p.url, x.prevPrice, x.price, x.currency, x.reason]);
    }
  }
  if (!files.length) { toast('No screenshots to export.'); return; }
  files.push({ name: 'index.csv', data: toCsv(index, await csvSep()) });
  downloadBlob(`price-tracker-screenshots-${safeName(label).replace(/ /g, '-').toLowerCase()}-${stamp()}.zip`, makeZip(files));
  toast(`Exported ${files.length - 1} screenshots`);
}

function blobToDataUrl(blob) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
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
    if (UI.view === 'stores') renderStores(); else route();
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
  D.server = await send('serverStatus').catch(() => null);
  const n = s.notify;
  const sh = s.screenshots;
  let shotTotal = 0;
  let shotBytes = 0;
  for (const x of await db.getAll('shots')) { shotTotal++; shotBytes += x.size || (x.blob && x.blob.size) || 0; }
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

    <fieldset class="card"><legend>Screenshots</legend><div class="form-grid">
      <label for="shMode">Save a screenshot</label><div><select id="shMode">
          <option value="off" ${sh.mode === 'off' ? 'selected' : ''}>Off</option>
          <option value="favorites" ${sh.mode === 'favorites' ? 'selected' : ''}>When the price of a favorite changes</option>
          <option value="all" ${sh.mode === 'all' ? 'selected' : ''}>When the price of any product changes</option></select>
        <div class="hint">Saved only when the price changes, never on unchanged checks. You can override this per product, or take one manually from the product view.
          The page opens in a small separate window that doesn't take focus and closes right after. Chrome shows a short "Price Tracker started debugging this browser" bar while it takes the picture.</div></div>
      <label for="shKeep">Keep</label><div class="inline">the newest <input id="shKeep" type="number" min="1" max="200" value="${sh.keep}" style="width:70px"> screenshots per product</div>
      <label for="shW">Page size</label><div class="inline"><input id="shW" type="number" min="320" max="2560" step="10" value="${sh.width}" style="width:80px"> × <input id="shH" type="number" min="320" max="4000" step="10" value="${sh.height}" style="width:80px"> pixels</div>
      <label>Storage</label><div class="muted" style="padding-top:6px">${shotTotal} screenshots, ${(shotBytes / 1048576).toFixed(1)} MB</div>
    </div></fieldset>
    <div style="display:flex;justify-content:flex-end;margin-bottom:22px"><button class="primary" id="saveSettings">Save settings</button></div>

    <fieldset class="card"><legend>Export</legend>
      <div class="form-grid">
        <label for="expScope">Products to export</label><select id="expScope" style="max-width:320px">
          <option value="">All products (${D.products.length})</option>
          <option value="fav">★ Favorites (${D.products.filter((p) => p.favorite).length})</option>
          ${D.lists.map((l) => `<option value="${l.id}">${esc(l.name)} (${D.products.filter((p) => inList(p, l.id)).length})</option>`).join('')}
          ${D.stores.map((st) => `<option value="store:${st.id}">Store: ${esc(st.name)} (${D.products.filter((p) => p.storeId === st.id).length})</option>`).join('')}</select>
        <label for="csvSep">CSV separator</label><div><select id="csvSep" style="max-width:320px">
          <option value="," ${s.csvSeparator !== ';' ? 'selected' : ''}>Comma ( , ), decimal dot</option>
          <option value=";" ${s.csvSeparator === ';' ? 'selected' : ''}>Semicolon ( ; ), decimal comma (Excel in most European locales)</option></select></div>
      </div>
      <div class="export-grid">
        <div class="card"><b>Products</b><p>One row per product: price, lowest, target, stock, favorite, your categories and notes.</p><button id="expProducts">Download CSV</button></div>
        <div class="card"><b>Price history</b><p>Every recorded price for the chosen products.</p><button id="expCsv">Download CSV</button></div>
        <div class="card"><b>Screenshots</b><p>All saved screenshots as a ZIP, in one folder per store and product, plus an index.</p><button id="expShots">Download ZIP</button></div>
      </div>
    </fieldset>

    <fieldset class="card" id="serverCard"><legend>Home server</legend><div class="muted">Loading…</div></fieldset>

    <fieldset class="card"><legend>Backup</legend>
      <p class="muted" style="margin-top:0">${D.server && D.server.config.connected
        ? 'Data is kept in this Chrome profile and synced with your home server, which also makes its own backups.'
        : 'Everything stays in this Chrome profile. Nothing is sent anywhere except the store pages being checked.'}
        A backup holds all stores, products, history, alerts, your categories and settings. Make one before you remove or move the extension.</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <button id="expJson">Download backup (JSON)</button>
        <label class="check"><input type="checkbox" id="expJsonShots"> Include screenshots${shotBytes ? ` (+${(shotBytes * 1.37 / 1048576).toFixed(1)} MB)` : ''}</label>
        <label class="btn" for="impJson">Restore backup…</label><input type="file" id="impJson" accept=".json,application/json" hidden>
        <span style="flex:1"></span><button class="danger" id="wipe">Delete all data</button>
      </div>
    </fieldset>`;

  const scoped = () => {
    const v = $('#expScope').value;
    if (!v) return [D.products, 'all'];
    if (v.startsWith('store:')) { const id = v.slice(6); return [D.products.filter((p) => p.storeId === id), (D.storeById.get(id) || {}).name]; }
    return [D.products.filter((p) => inList(p, v)), v === 'fav' ? 'favorites' : (D.listById.get(v) || {}).name];
  };
  renderServerCard();
  $('#csvSep').onchange = async (e) => { await saveSettings({ csvSeparator: e.target.value }); };
  $('#expProducts').onclick = () => { const [list, label] = scoped(); exportProductsCsv(list, label); };
  $('#expShots').onclick = async (e) => {
    const [list, label] = scoped();
    e.target.disabled = true;
    try { await exportShotsZip(list, label); } finally { e.target.disabled = false; }
  };

  $('#saveSettings').onclick = async () => {
    await saveSettings({
      schedule: { enabled: $('#schOn').checked, mode: $('input[name=mode]:checked').value, time: $('#schTime').value || '08:00', hours: Number($('#schHours').value) },
      notify: {
        drops: $('#nDrops').checked, minDropPct: Math.max(0, parseFloat($('#nMin').value) || 0), target: $('#nTarget').checked,
        stock: $('#nStock').checked, newInCategory: $('#nNew').checked, rises: $('#nRises').checked, outOfStock: $('#nOut').checked, errors: $('#nErr').checked,
      },
      screenshots: {
        mode: $('#shMode').value,
        keep: Math.max(1, Math.min(200, parseInt($('#shKeep').value, 10) || 10)),
        width: Math.max(320, Math.min(2560, parseInt($('#shW').value, 10) || 1280)),
        height: Math.max(320, Math.min(4000, parseInt($('#shH').value, 10) || 1400)),
      },
      defaultDelaySec: Math.max(0.5, parseFloat($('#defDelay').value) || 4),
      maxIndividualNotifications: Math.max(1, parseInt($('#nMax').value, 10) || 3),
    });
    await send('settingsChanged');
    toast('Settings saved');
    renderSide();
  };
  $('#expJson').onclick = async (e) => {
    e.target.disabled = true;
    try {
      const data = { app: 'price-tracker', version: 2, exportedAt: new Date().toISOString(), settings: await getSettings(), ...(await db.exportAll()) };
      if ($('#expJsonShots').checked) {
        data.shots = [];
        for (const x of await db.getAll('shots')) {
          const { blob, remoteImage, _rev, ...rest } = x;
          if (blob) data.shots.push({ ...rest, data: await blobToDataUrl(blob) });
        }
      }
      download(`price-tracker-backup-${stamp()}.json`, JSON.stringify(data), 'application/json');
    } finally { e.target.disabled = false; }
  };
  $('#expCsv').onclick = () => { const [list, label] = scoped(); exportHistoryCsv(list, label); };
  $('#impJson').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (data.app !== 'price-tracker') throw new Error('This is not a Price Tracker backup.');
      if (!confirm(`Replace all current data with this backup (${(data.products || []).length} products)?`)) return;
      await db.importAll(data, { replace: true });
      if (Array.isArray(data.shots) && data.shots.length) {
        const rows = [];
        for (const { data: url, ...rest } of data.shots) {
          if (typeof url !== 'string' || !url.startsWith('data:image/')) continue;
          rows.push({ ...rest, blob: await (await fetch(url)).blob() });
        }
        await db.putMany('shots', rows);
      }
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

/* ---------------- Home server ---------------- */

const SYNC_MODES = [
  ['merge', 'Merge (recommended)', 'Send everything from this browser, then add what is only on the server. Where both have a record, this browser\'s copy is kept.'],
  ['upload', 'Replace the server\'s data', 'The server becomes an exact copy of this browser. Server data that is not in this browser is deleted.'],
  ['download', 'Replace this browser\'s data', 'This browser becomes an exact copy of the server. Data that is only in this browser is deleted. Download a backup first.'],
];

/** Asks Chrome for access to the server's address. Call it first in a click handler (it needs the click). */
function requestServerAccess(url) {
  const origin = serverOrigin(url);
  if (!origin) return Promise.reject(new Error('Enter a valid server address, e.g. https://homelab.your-tailnet.ts.net'));
  return chrome.permissions.request({ origins: [origin] }).then((ok) => {
    if (!ok) throw new Error('Chrome access to the server was not allowed.');
  });
}

function syncSummary(st) {
  if (st.syncing || st.running) return '<b>Syncing…</b>';
  const parts = [];
  if (st.lastError) parts.push(`<span class="err">Last sync failed ${esc(timeAgo(st.lastErrorAt))}: ${esc(st.lastError)}</span>`);
  if (st.lastOkAt) {
    const r = st.lastResult || {};
    const what = [r.pushed ? `${r.pushed} sent` : '', r.pulled ? `${r.pulled} received` : '', r.batches ? `${r.batches} check run${r.batches > 1 ? 's' : ''} reported` : '']
      .filter(Boolean).join(', ');
    parts.push(`Last synced <b>${esc(timeAgo(st.lastOkAt))}</b>${what ? ` (${esc(what)})` : ''}.`);
  } else if (!st.lastError) parts.push('Not synced yet.');
  parts.push(st.pending ? `${st.pending} change${st.pending > 1 ? 's' : ''} waiting to be sent.` : 'Nothing waiting to be sent.');
  if (st.batchesWaiting) parts.push(`${st.batchesWaiting} finished check run${st.batchesWaiting > 1 ? 's' : ''} waiting to be reported.`);
  return parts.join(' ');
}

async function renderServerCard() {
  const el = $('#serverCard');
  if (!el) return;
  const st = await send('serverStatus').catch((e) => ({ error: e.message }));
  D.server = st;
  if (st.error) { el.innerHTML = `<legend>Home server</legend><div class="err">${esc(st.error)}</div>`; return; }
  const c = st.config;
  const saved = !!(c.url && c.hasToken);
  const editing = el.dataset.editing === '1' || !saved;
  const conflicts = st.conflicts || [];

  const form = `<div class="form-grid">
      <label for="srvUrl">Server address</label><div><input id="srvUrl" type="url" value="${esc(c.url)}" placeholder="https://homelab.your-tailnet.ts.net" style="max-width:420px">
        <div class="hint">The address from <code>tailscale serve status</code> on your server. See server/README.md.</div></div>
      <label for="srvToken">Token</label><div><input id="srvToken" type="password" autocomplete="off" placeholder="${c.hasToken ? 'Saved. Enter a new token to replace it.' : 'pt_…'}" style="max-width:420px">
        <div class="hint">Make one on the server: <code>docker compose exec api node src/cli.js token create laptop</code></div></div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
      <button id="srvTest">Test connection</button><button class="primary" id="srvSave">Save</button>
      ${c.connected ? '<button id="srvCancel">Cancel</button>' : ''}
      <span id="srvMsg" class="muted" style="align-self:center"></span>
    </div>`;

  const connectForm = `<div style="margin-top:14px"><b>Start syncing</b>
      <p class="muted" style="margin:4px 0 8px">How should this browser and the server start? This is asked once.</p>
      ${SYNC_MODES.map(([v, label, hint], i) => `<label class="check" style="align-items:flex-start;margin-bottom:6px"><input type="radio" name="srvMode" value="${v}" ${i === 0 ? 'checked' : ''}>
        <span><b>${label}</b><br><span class="muted small">${hint}</span></span></label>`).join('')}
      <button class="primary" id="srvConnect">Connect and sync</button></div>`;

  const connected = `<div style="display:flex;flex-direction:column;gap:6px">
      <div>Connected to <b>${esc(c.url)}</b>${c.enabled ? '' : ' (paused)'}</div>
      <div id="srvStatus">${syncSummary(st)}</div>
      ${conflicts.length ? `<div class="err">${conflicts.length} record${conflicts.length > 1 ? 's' : ''} could not be synced:
        <ul style="margin:4px 0">${conflicts.slice(-8).reverse().map((x) => `<li>${esc(x.table)} ${esc(String(x.id).slice(0, 8))}: ${
          x.reason === 'url' ? 'the same product link exists with another id' : esc(x.reason || x.error || 'conflict')}</li>`).join('')}</ul>
        <button class="small" id="srvClearConflicts">Clear this list</button></div>` : ''}
      <div class="hint">Syncs after every check run and every few minutes while Chrome is open. The server makes a backup after each check run.</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px">
        <button class="primary" id="srvSync">Sync now</button><button id="srvEdit">Change server…</button>
        <span style="flex:1"></span><button class="danger" id="srvDisconnect">Disconnect</button></div>
    </div>`;

  // Connected: status. Otherwise the address/token form, plus the start choices once they are saved.
  el.innerHTML = `<legend>Home server</legend>${c.connected && !editing ? connected : form + (!c.connected && saved && !editing ? connectForm : '')}`;

  const msg = (t, err) => { const m = $('#srvMsg'); if (m) { m.textContent = t; m.className = err ? 'err' : 'muted'; } };
  const busy = (b, on, label) => { if (!b) return; b.disabled = on; if (label) b.textContent = label; };
  const fields = () => ({ url: normalizeServerUrl($('#srvUrl').value), token: $('#srvToken').value.trim() });

  if ($('#srvTest')) $('#srvTest').onclick = async (e) => {
    const f = fields();
    const access = requestServerAccess(f.url);
    busy(e.target, true);
    try {
      await access;
      if (!f.token && !c.hasToken) throw new Error('Enter the token.');
      const r = await send('serverTest', f); // without a token, the saved one is used
      msg(`Connected. The server has ${r.summary.products} products from ${r.summary.stores} stores.`);
    } catch (err) { msg(err.message, true); } finally { busy(e.target, false); }
  };
  if ($('#srvSave')) $('#srvSave').onclick = async (e) => {
    const f = fields();
    const access = requestServerAccess(f.url);
    busy(e.target, true);
    try {
      await access;
      if (!f.token && !c.hasToken) throw new Error('Enter the token.');
      await send('serverTest', f);
      await send('serverSave', f);
      delete el.dataset.editing;
      toast('Server saved');
      renderServerCard();
    } catch (err) { msg(err.message, true); busy(e.target, false); }
  };
  if ($('#srvCancel')) $('#srvCancel').onclick = () => { delete el.dataset.editing; renderServerCard(); };
  if ($('#srvEdit')) $('#srvEdit').onclick = () => { el.dataset.editing = '1'; renderServerCard(); };
  if ($('#srvConnect')) $('#srvConnect').onclick = async (e) => {
    const mode = ($('input[name=srvMode]:checked') || {}).value;
    const label = (SYNC_MODES.find((m) => m[0] === mode) || [])[1];
    if (mode !== 'merge' && !confirm(`${label}?\n\n${SYNC_MODES.find((m) => m[0] === mode)[2]}`)) return;
    busy(e.target, true, 'Syncing… (the first sync can take a while)');
    try {
      const r = await send('serverConnect', { mode });
      if (!r.ok) throw new Error(r.error || 'Sync failed.');
      toast(`Synced: ${r.pushed} sent, ${r.pulled} received.`);
      await load();
      renderSettings();
    } catch (err) { toast('Could not connect: ' + err.message, 6000); renderServerCard(); }
  };
  if ($('#srvSync')) $('#srvSync').onclick = async (e) => {
    busy(e.target, true, 'Syncing…');
    const r = await send('syncNow').catch((err) => ({ ok: false, error: err.message }));
    if (r && r.ok === false && r.error) toast('Sync failed: ' + r.error, 6000);
    renderServerCard();
  };
  if ($('#srvDisconnect')) $('#srvDisconnect').onclick = async () => {
    if (!confirm('Stop syncing with the home server? Data in this browser and on the server stays. Connecting again asks how to start.')) return;
    await send('serverDisconnect');
    renderSettings();
  };
  if ($('#srvClearConflicts')) $('#srvClearConflicts').onclick = async () => { await send('clearSyncConflicts'); renderServerCard(); };
}

function download(name, text, type) {
  downloadBlob(name, new Blob([text], { type }));
}

function downloadBlob(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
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
  if (changes.syncStatus) {
    const a = changes.syncStatus.newValue || {};
    const b = changes.syncStatus.oldValue || {};
    if (UI.view === 'settings' && a.syncing !== b.syncing) renderServerCard();
    // A finished sync that brought changes: show them.
    if (b.syncing && !a.syncing && a.lastResult && (a.lastResult.pulled || a.lastResult.replaced) && a.lastOkAt !== b.lastOkAt) softReload();
  }
  if (changes.runStatus || changes.lastRun) {
    renderSide();
    const a = changes.runStatus && changes.runStatus.newValue;
    const b = changes.runStatus && changes.runStatus.oldValue;
    if (!a || !b || a.done !== b.done) softReload();
  }
});

const VIEWS = { products: renderProducts, categories: renderCategories, stores: renderStores, activity: renderActivity, settings: renderSettings };

route().then(renderSide);
