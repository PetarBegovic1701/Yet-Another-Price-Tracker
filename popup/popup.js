import * as db from '../lib/db.js';
import {
  storeForUrl, hostOf, normDomain, originPattern, hasAccess, fmtPrice, fmtDate, fmtDateTime, timeAgo,
  historyStats, esc, send, uid, COMMON_CURRENCIES, normalizeUrl, nextRunAt, getSettings,
} from '../lib/util.js';
import { sparkline } from '../ui/chart.js';

const $ = (s, el = document) => el.querySelector(s);
const main = $('#main');

const S = {
  tab: null,
  store: null,
  access: false,
  info: null,
  error: null,
  tracked: new Map(), // url -> product
  scan: null, // { links, nextUrl, pages, status, ... }
  selected: new Set(),
  scanKey: null,
  lists: [], // "My categories"
};

$('#openDash').addEventListener('click', () => openDash());
function openDash(hash = '') {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html' + hash) });
  window.close();
}

function toast(msg, ms = 2600) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

async function targetTab() {
  const override = new URLSearchParams(location.search).get('tab');
  if (override) return chrome.tabs.get(Number(override));
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function storeOpts(store) {
  if (!store) return {};
  return {
    decimal: store.decimal || 'auto', selectors: store.selectors || {}, currency: store.currency || null,
    inStockPattern: store.inStockPattern || '', outOfStockPattern: store.outOfStockPattern || '',
    stockPresence: !!store.stockPresence, productUrlPattern: store.productUrlPattern || '', domain: store.domain,
  };
}

async function analyze(scroll = false) {
  const tabId = S.tab.id;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['lib/extract.js'] });
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (opts, doScroll) => {
      const X = self.PriceTrackerExtract;
      if (doScroll) await X.autoLoadMore({});
      return X.pageInfo(document, opts);
    },
    args: [{ ...storeOpts(S.store), live: true }, scroll],
  });
  return res.result;
}

async function loadTracked() {
  const all = S.store ? await db.getAll('products', 'storeId', S.store.id) : [];
  S.tracked = new Map(all.map((p) => [p.url, p]));
}

async function init() {
  S.tab = await targetTab();
  const url = S.tab && S.tab.url;
  if (!url || !/^https?:/.test(url)) {
    main.innerHTML = `<section class="card"><p style="margin:0">Open a store's product or category page, then click this icon to track prices.</p></section>`;
    renderRunbar();
    return;
  }
  const stores = await db.getAll('stores');
  S.store = storeForUrl(stores, url);
  S.access = S.store ? await hasAccess(S.store.domain) : false;
  S.lists = (await db.getAll('lists')).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  await loadTracked();
  try {
    S.info = await analyze();
  } catch (e) {
    S.error = 'This page can\'t be read (' + e.message + '). Try reloading the page.';
  }
  S.scanKey = 'scan:' + S.tab.id + ':' + normalizeUrl(url);
  const saved = (await chrome.storage.session.get(S.scanKey))[S.scanKey];
  S.scan = saved && saved.links ? saved : { links: S.info ? S.info.links : [], nextUrl: S.info && S.info.nextUrl, pages: 1, status: 'page' };
  if (saved && saved.status === 'running') S.scan = { ...S.scan, links: S.info ? S.info.links : [], running: saved };
  resetSelection();
  render();
  renderRunbar();
}

function resetSelection() {
  S.selected = new Set((S.scan.links || []).filter((l) => !S.tracked.has(l.url)).map((l) => l.url));
}

/* ------------------------------------------------------------------ */

function render() {
  const parts = [storeSection()];
  if (S.error) parts.push(`<div class="notice">${esc(S.error)}</div>`);
  if (S.info && S.info.blocked) parts.push(`<div class="notice">This page looks like a bot check. Finish it in the page, then reopen the extension.</div>`);
  const p = S.info && S.info.product;
  const showProduct = p && p.isProductPage && (p.confidence === 'high' || (S.info.links || []).length < 8);
  if (showProduct) parts.push(productSection(p));
  if (S.info) parts.push(scanSection(showProduct));
  if (S.store && S.info) parts.push(toolsSection(showProduct));
  main.innerHTML = parts.join('');
  bind();
  if (showProduct) drawTrackedStats(p);
}

function storeSection() {
  const host = hostOf(S.tab.url);
  if (S.store) {
    return `<section class="card">
      <div class="site">
        <span class="host">${esc(S.store.name)}</span>
        <span class="chip ${S.access ? 'ok' : 'warn'}">${S.access ? 'Store set up' : 'No access yet'}</span>
        <span class="grow"></span>
        <span class="muted small">${S.tracked.size} tracked</span>
      </div>
      ${S.access ? '' : `<div class="notice" style="margin-top:8px">Chrome needs your permission before the extension can check prices on ${esc(S.store.domain)} in the background.
        <div class="row" style="margin-top:6px"><button class="primary small" data-act="grant">Grant access</button></div></div>`}
    </section>`;
  }
  const site = (S.info && S.info.siteName) || host.replace(/^www\./, '');
  const cur = (S.info && S.info.product && S.info.product.currency) || '';
  const curOpts = [...new Set([cur, ...COMMON_CURRENCIES].filter(Boolean))].map((c) => `<option ${c === cur ? 'selected' : ''}>${c}</option>`).join('');
  return `<section class="card">
    <div class="sect-title">New store</div>
    <div>This site is not one of your stores yet. Add it to track its prices.</div>
    <div class="form">
      <label for="stName">Name</label><input id="stName" value="${esc(site)}">
      <label for="stDomain">Domain</label><input id="stDomain" value="${esc(normDomain(host))}" title="Every page on this domain and its subdomains belongs to the store">
      <label for="stCur">Currency</label><select id="stCur"><option value="">Detect from page</option>${curOpts}</select>
    </div>
    <div class="row end" style="margin-top:8px"><button class="primary" data-act="addStore">Add store</button></div>
  </section>`;
}

function stockChip(v) {
  if (v === true) return '<span class="chip ok">In stock</span>';
  if (v === false) return '<span class="chip up">Out of stock</span>';
  return '';
}

const SOURCE_LABEL = {
  jsonld: 'structured data (JSON-LD)', microdata: 'structured data (microdata)', meta: 'page meta tags',
  selector: 'your picked selector', heuristic: 'a best guess',
};

function productSection(p) {
  const tracked = S.tracked.get(normalizeUrl(p.url)) || S.tracked.get(normalizeUrl(S.tab.url));
  const cur = p.currency || (S.store && S.store.currency);
  const img = p.image ? `<img src="${esc(p.image)}" alt="">` : '<div class="ph"></div>';
  return `<section class="card">
    <div class="sect-title">This product</div>
    <div class="product">
      ${img}
      <div>
        <div class="name" title="${esc(p.title)}">${esc(p.title || 'Untitled product')}</div>
        <div class="row" style="margin-top:4px">
          <span class="price-big num">${esc(fmtPrice(p.price, cur))}</span>
          ${p.oldPrice ? `<span class="was num">${esc(fmtPrice(p.oldPrice, cur))}</span>` : ''}
          ${stockChip(p.inStock)}
        </div>
        <div class="muted small">Read from ${SOURCE_LABEL[p.source] || p.source}${p.variants ? ` · ${p.variants.length} variants, showing the lowest` : ''}</div>
      </div>
    </div>
    ${p.confidence === 'low' ? `<div class="notice" style="margin-top:8px">The price is a guess. If it's wrong, use <b>Pick price</b> below to show the extension where it is.</div>` : ''}
    ${(p.warnings || []).map((w) => `<div class="notice" style="margin-top:8px">${esc(w)}</div>`).join('')}
    <div id="trackedStats"></div>
    ${tracked ? trackedControls(tracked) : `
      <div class="row" style="margin-top:10px">
        <input id="target" type="number" min="0" step="any" placeholder="Alert below… (optional)" style="flex:1">
        <button class="primary" data-act="trackOne" ${S.store ? '' : 'disabled title="Add the store first"'}>Track price</button>
      </div>
      ${organizeRow('one')}`}
  </section>`;
}

function organizeRow(prefix) {
  return `<div class="row" style="margin-top:8px">
    <label class="check"><input type="checkbox" id="${prefix}Fav"> <span class="fav">★</span> Favorite</label>
    ${S.lists.length ? `<select id="${prefix}List" style="flex:1;min-width:0"><option value="">No category</option>${S.lists.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join('')}</select>`
      : '<span class="muted small" style="flex:1">Make your own categories in the dashboard.</span>'}
  </div>`;
}

function organizeValues(prefix) {
  const fav = $('#' + prefix + 'Fav');
  const list = $('#' + prefix + 'List');
  return { favorite: !!(fav && fav.checked), listIds: list && list.value ? [list.value] : [] };
}

function trackedControls(t) {
  return `<div class="row" style="margin-top:10px">
      <input id="target" type="number" min="0" step="any" placeholder="Alert below…" value="${t.targetPrice != null ? t.targetPrice : ''}" style="flex:1">
      <button data-act="saveTarget" data-id="${t.id}">Save target</button>
      <button class="ghost" data-act="openProduct" data-id="${t.id}" title="Open in dashboard">History ↗</button>
    </div>
    <div class="row" style="margin-top:8px">
      <button class="star ${t.favorite ? 'on' : ''}" data-act="toggleFav" data-id="${t.id}" aria-pressed="${t.favorite ? 'true' : 'false'}" title="${t.favorite ? 'Remove from favorites' : 'Add to favorites'}">★</button>
      ${S.lists.map((l) => {
        const on = (t.listIds || []).includes(l.id);
        return `<button class="lpick ${on ? 'on' : ''}" data-act="toggleList" data-id="${t.id}" data-list="${l.id}" aria-pressed="${on}" style="--c:${esc(l.color)}"><i></i>${esc(l.name)}</button>`;
      }).join('')}
      ${S.lists.length ? '' : '<span class="muted small">Favorite it, or make your own categories in the dashboard.</span>'}
    </div>`;
}

async function drawTrackedStats(p) {
  const t = S.tracked.get(normalizeUrl(p.url)) || S.tracked.get(normalizeUrl(S.tab.url));
  const el = $('#trackedStats');
  if (!t || !el) return;
  const rows = await db.history(t.id);
  const st = historyStats(rows);
  const cur = t.currency || p.currency;
  const flags = t.flags || {};
  let warn = '';
  if (flags.inflatedWas) warn = `<div class="notice" style="margin-top:8px">The crossed-out price is higher than anything this product cost in the last 30 days (max ${esc(fmtPrice(flags.wasMax30, cur))}).</div>`;
  else if (flags.fakeDrop) warn = `<div class="notice" style="margin-top:8px">The latest "drop" is not lower than the 30-day low.</div>`;
  if (st && p.price != null && st.low30 && p.price > st.low30.price) {
    warn += `<div class="notice info" style="margin-top:8px">It was ${esc(fmtPrice(st.low30.price, cur))} on ${esc(fmtDate(st.low30.t))}.</div>`;
  }
  el.innerHTML = `
    <div class="row" style="margin-top:10px;justify-content:space-between">
      <span class="chip ok">Tracked since ${esc(fmtDate(t.addedAt))}</span>
      ${sparkline(rows, { width: 150, height: 28 })}
    </div>
    ${st ? `<div class="stats">
      <div><b class="num">${esc(fmtPrice(st.low.price, cur))}</b><span>Lowest · ${esc(fmtDate(st.low.t))}</span></div>
      <div><b class="num">${esc(fmtPrice(st.low30 ? st.low30.price : null, cur))}</b><span>30-day low</span></div>
      <div><b class="num">${esc(fmtPrice(st.high.price, cur))}</b><span>Highest</span></div>
    </div>` : ''}
    ${warn}`;
}

function scanSection(productShown) {
  const sc = S.scan || { links: [] };
  const links = sc.links || [];
  const running = sc.running && sc.running.status === 'running';
  const newCount = links.filter((l) => !S.tracked.has(l.url)).length;
  const head = links.length
    ? `<b>${links.length}</b> products found${sc.pages > 1 ? ` on ${sc.pages} pages` : ' on this page'}${newCount < links.length ? ` · ${links.length - newCount} already tracked` : ''}`
    : 'No product list found on this page.';
  if (productShown && links.length < 3) return '';
  const list = links.map((l) => {
    const tr = S.tracked.has(l.url);
    return `<label class="item ${tr ? 'tracked' : ''}" title="${esc(l.url)}">
      <input type="checkbox" data-url="${esc(l.url)}" ${S.selected.has(l.url) ? 'checked' : ''} ${tr ? 'disabled' : ''}>
      <span class="t">${esc(l.title || l.url.replace(/^https?:\/\/[^/]+/, ''))}</span>
      <span class="p num">${tr ? 'tracked' : l.price != null ? esc(fmtPrice(l.price, S.store && S.store.currency)) : ''}</span>
    </label>`;
  }).join('');
  const heading = (S.info && S.info.heading) || (S.info && S.info.title) || '';
  return `<section class="card">
    <div class="sect-title">${productShown ? 'Other products on this page' : 'Category scan'}<span class="grow"></span>
      ${links.length ? `<button class="ghost small" data-act="selAll">All</button><button class="ghost small" data-act="selNone">None</button>` : ''}</div>
    <div>${head}</div>
    ${running ? `<div style="margin-top:8px"><div class="muted small">Scanning page ${sc.running.pages || 1}… ${sc.running.found || 0} products so far</div><div class="progress" style="margin-top:4px"><i style="width:60%"></i></div></div>` : ''}
    ${links.length ? `<div class="list">${list}</div>` : ''}
    <div class="row" style="margin-top:8px">
      <button class="small" data-act="scroll" title="Scroll down and press 'load more' until no new products appear">Load more by scrolling</button>
      ${sc.nextUrl && !running ? `<span class="row" style="gap:4px"><button class="small" data-act="pages" ${S.store && S.access ? '' : 'disabled'}>Scan next pages</button>
        <span class="muted small">up to</span><input id="maxPages" type="number" min="2" max="50" value="5" style="width:52px;padding:3px 6px"></span>` : ''}
    </div>
    ${links.length && !productShown ? `
      <div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--line)">
        <label class="check"><input type="checkbox" id="watch" checked> Watch this category daily</label>
        <div class="muted small" style="margin:2px 0 6px 22px">New products get tracked automatically and you get an alert.</div>
        <div class="row" style="margin-left:22px"><input id="catName" value="${esc(heading)}" placeholder="Category name" style="flex:1"></div>
      </div>` : ''}
    ${links.length ? `${organizeRow('many')}<div class="row end" style="margin-top:10px">
      <button class="primary" data-act="trackMany" ${S.store ? '' : 'disabled title="Add the store first"'}>Track ${S.selected.size} product${S.selected.size === 1 ? '' : 's'}</button>
    </div>` : ''}
  </section>`;
}

function toolsSection(productShown) {
  const sel = S.store.selectors || {};
  const b = (field, label) => `<button data-pick="${field}">${sel[field] ? '<span class="set">✓</span> ' : ''}${label}</button>`;
  const tools = productShown
    ? [b('price', 'Pick price'), b('oldPrice', 'Pick old price'), b('stock', 'Pick stock'), b('title', 'Pick title')]
    : [b('productLink', 'Pick product links'), b('nextPage', 'Pick next page')];
  const anySet = Object.values(sel).some(Boolean);
  return `<section class="card">
    <details ${anySet || (S.info.product && S.info.product.confidence === 'low') ? 'open' : ''}>
      <summary>Detection wrong? Show the extension where things are</summary>
      <div class="tools">${tools.join('')}</div>
      <div class="muted small" style="margin-top:6px">Click a button, then click the element on the page. It is saved for every page of ${esc(S.store.name)}. ✓ = custom selector in use (edit in Dashboard → Stores).</div>
    </details>
  </section>`;
}

/* ------------------------------------------------------------------ */

function bind() {
  main.querySelectorAll('[data-act]').forEach((el) => el.addEventListener('click', () => actions[el.dataset.act](el)));
  main.querySelectorAll('[data-pick]').forEach((el) => el.addEventListener('click', () => startPicker(el.dataset.pick)));
  main.querySelectorAll('.item input[type=checkbox]').forEach((cb) => cb.addEventListener('change', () => {
    if (cb.checked) S.selected.add(cb.dataset.url); else S.selected.delete(cb.dataset.url);
    const btn = main.querySelector('[data-act="trackMany"]');
    if (btn) btn.textContent = `Track ${S.selected.size} product${S.selected.size === 1 ? '' : 's'}`;
  }));
}

async function requestAccess(domain) {
  try { return await chrome.permissions.request({ origins: [originPattern(domain)] }); } catch (e) { toast(e.message); return false; }
}

const actions = {
  async grant() {
    S.access = await requestAccess(S.store.domain);
    render();
  },

  async addStore() {
    const name = $('#stName').value.trim() || hostOf(S.tab.url);
    const domain = normDomain($('#stDomain').value) || normDomain(hostOf(S.tab.url));
    const currency = $('#stCur').value || null;
    const settings = await getSettings();
    const store = {
      id: uid(), name, domain, currency, mode: 'auto', delaySec: settings.defaultDelaySec, tabWaitSec: 3, decimal: 'auto',
      credentials: 'include', selectors: {}, inStockPattern: '', outOfStockPattern: '', stockPresence: false,
      productUrlPattern: '', enabled: true, createdAt: Date.now(),
    };
    // Save first: the permission prompt can close the popup.
    await db.put('stores', store);
    S.store = store;
    S.access = await requestAccess(domain);
    await loadTracked();
    render();
  },

  async trackOne() {
    const p = S.info.product;
    const target = parseFloat($('#target').value);
    const r = await send('addProducts', {
      storeId: S.store.id,
      items: [{ url: S.tab.url, title: p.title, image: p.image, currency: p.currency, targetPrice: isFinite(target) ? target : null }],
      initial: p,
      ...organizeValues('one'),
    });
    await loadTracked();
    render();
    toast(r.added ? 'Tracking this product. Prices are checked daily.' : 'Already tracked.');
  },

  async saveTarget(el) {
    const v = parseFloat($('#target').value);
    await db.update('products', el.dataset.id, (x) => x && { ...x, targetPrice: isFinite(v) ? v : null, targetHitAt: null });
    toast(isFinite(v) ? `You'll get an alert at ${fmtPrice(v, S.store.currency)} or less.` : 'Target removed.');
  },

  openProduct(el) { openDash('#product=' + el.dataset.id); },

  async toggleFav(el) {
    const p = await db.update('products', el.dataset.id, (x) => x && { ...x, favorite: !x.favorite });
    await loadTracked();
    render();
    toast(p && p.favorite ? 'Added to favorites' : 'Removed from favorites');
  },

  async toggleList(el) {
    const id = el.dataset.list;
    await db.update('products', el.dataset.id, (x) => {
      if (!x) return x;
      const cur = new Set(x.listIds || []);
      if (cur.has(id)) cur.delete(id); else cur.add(id);
      return { ...x, listIds: [...cur] };
    });
    await loadTracked();
    render();
  },

  selAll() { S.scan.links.forEach((l) => { if (!S.tracked.has(l.url)) S.selected.add(l.url); }); render(); },
  selNone() { S.selected.clear(); render(); },

  async scroll(el) {
    el.disabled = true;
    el.textContent = 'Scrolling…';
    try {
      S.info = await analyze(true);
      const known = new Map((S.scan.links || []).map((l) => [l.url, l]));
      for (const l of S.info.links) if (!known.has(l.url)) { known.set(l.url, l); if (!S.tracked.has(l.url)) S.selected.add(l.url); }
      S.scan = { ...S.scan, links: [...known.values()], nextUrl: S.info.nextUrl, scrolled: true };
      await chrome.storage.session.set({ [S.scanKey]: S.scan });
    } catch (e) { toast('Could not scroll this page: ' + e.message); }
    render();
  },

  async pages() {
    const maxPages = Math.max(2, Math.min(50, parseInt($('#maxPages').value, 10) || 5));
    S.maxPages = maxPages;
    const jobKey = S.scanKey + ':job';
    await send('scanPages', { key: jobKey, storeId: S.store.id, url: S.tab.url, maxPages, first: { links: S.scan.links, nextUrl: S.scan.nextUrl } });
    S.scan.running = { status: 'running', pages: 1, found: S.scan.links.length };
    render();
  },

  async trackMany() {
    const items = S.scan.links.filter((l) => S.selected.has(l.url));
    if (!items.length) { toast('Select at least one product.'); return; }
    const watch = $('#watch') && $('#watch').checked;
    let categoryId = null;
    if (watch) {
      const r = await send('addCategory', {
        storeId: S.store.id, url: S.tab.url, name: ($('#catName').value || '').trim() || S.info.title,
        maxPages: S.scan.pages > 1 ? Math.max(S.scan.pages, S.maxPages || 0) : 1, scroll: !!S.scan.scrolled, autoAdd: true,
        knownUrls: S.scan.links.map((l) => l.url),
      });
      categoryId = r.id;
    }
    const r = await send('addProducts', { storeId: S.store.id, items, categoryId, ...organizeValues('many') });
    await loadTracked();
    resetSelection();
    render();
    toast(`Added ${r.added} product${r.added === 1 ? '' : 's'}${r.existing ? ` (${r.existing} already tracked)` : ''}. Checking prices now.`, 3500);
  },
};

async function startPicker(field) {
  const tabId = S.tab.id;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['lib/extract.js', 'content/picker.js'] });
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (f, id, name) => window.__ptPicker.start(f, id, name),
    args: [field, S.store.id, S.store.name],
  });
  window.close();
}

/* Background page scan progress */
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && S.scanKey && changes[S.scanKey + ':job']) {
    const v = changes[S.scanKey + ':job'].newValue;
    if (!v) return;
    if (v.status === 'running') { S.scan.running = v; render(); return; }
    S.scan.running = null;
    if (v.status === 'done' && v.links) {
      const known = new Set(S.scan.links.map((l) => l.url));
      for (const l of v.links) if (!known.has(l.url) && !S.tracked.has(l.url)) S.selected.add(l.url);
      S.scan = { ...S.scan, links: v.links, pages: v.pages, nextUrl: v.complete ? null : S.scan.nextUrl, complete: v.complete };
      chrome.storage.session.set({ [S.scanKey]: S.scan });
      if (v.error) toast(v.error);
    } else if (v.error) toast(v.error);
    render();
  }
  if (area === 'local' && (changes.runStatus || changes.lastRun)) renderRunbar();
});

/* Footer: run status */
async function renderRunbar() {
  const bar = $('#runbar');
  let st;
  try { st = await send('status'); } catch { return; }
  const r = st.run;
  if (r && r.active) {
    const pct = r.total ? Math.round((r.done / r.total) * 100) : 0;
    bar.innerHTML = `<div class="row"><span>Checking ${r.done} of ${r.total}${r.current && r.current.storeName ? ` · ${esc(r.current.storeName)}` : ''}</span>
      <button class="ghost small" id="stopRun">Stop</button></div><div class="progress"><i style="width:${pct}%"></i></div>`;
    $('#stopRun').onclick = async () => { await send('stopRun'); renderRunbar(); };
    return;
  }
  const lr = st.lastRun;
  const total = await db.count('products');
  bar.innerHTML = `<div class="row">
    <span class="muted small">${lr ? `Last check ${esc(fmtDateTime(lr.finishedAt))} · ${lr.done} checked${lr.drops ? ` · <span class="down">${lr.drops} drop${lr.drops > 1 ? 's' : ''}</span>` : ''}` : `${total} products tracked`}
    ${st.nextRunAt && total ? `<br>Next check ${esc(st.nextRunAt <= Date.now() + 60000 ? 'soon' : fmtDateTime(st.nextRunAt))}` : ''}</span>
    ${total ? '<button class="small" id="runAll">Check all now</button>' : ''}
  </div>
  ${st.unread ? `<div class="row"><span class="small">${st.unread} new alert${st.unread > 1 ? 's' : ''}</span><button class="ghost small" id="seeAlerts">See alerts</button></div>` : ''}`;
  const ra = $('#runAll');
  if (ra) ra.onclick = async () => { await send('runNow'); renderRunbar(); };
  const sa = $('#seeAlerts');
  if (sa) sa.onclick = () => openDash('#activity');
}

init().catch((e) => { main.innerHTML = `<div class="notice">${esc(e.message)}</div>`; });
