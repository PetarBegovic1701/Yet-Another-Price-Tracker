// Price Tracker - background service worker.
// Runs the daily check, keeps the job queue alive across worker restarts,
// detects price and stock changes, and sends notifications.

import * as db from './lib/db.js';
import * as rules from './lib/rules.js';
import * as sync from './lib/sync.js';
import {
  DAY, getSettings, uid, normalizeUrl, normDomain, originPattern, hasAccess, hostMatches,
  fmtPrice, fmtPct, isDue, nextRunAt, shotsEnabledFor,
} from './lib/util.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Run state                                                           */
/* ------------------------------------------------------------------ */
// The in-memory `run` is the source of truth while the worker is alive.
// It is saved after every change so a restarted worker can resume.

let run = null;
let runLoad = null;
let processing = false;
const lastHit = new Map(); // storeId -> time of last request
const backoff = new Map(); // storeId -> delay multiplier (this run)

function loadRun() {
  if (!runLoad) {
    runLoad = chrome.storage.local.get('run').then(({ run: r }) => { run = r || null; return run; });
  }
  return runLoad;
}

function runStatus() {
  if (!run) return null;
  const { queue, pendingNotes, ...rest } = run;
  return { ...rest, remaining: queue ? queue.length : 0 };
}

function saveRun() {
  return chrome.storage.local.set({ run, runStatus: runStatus() });
}

/* ------------------------------------------------------------------ */
/* Lifecycle and schedule                                              */
/* ------------------------------------------------------------------ */

chrome.runtime.onInstalled.addListener(async (details) => {
  await ensureAlarms();
  await refreshBadge();
  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html#welcome') });
  }
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarms();
  tick();
  serverSync('startup');
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'tick') tick();
  else if (a.name === 'resume') resume();
});

async function ensureAlarms() {
  const a = await chrome.alarms.get('tick');
  if (!a) await chrome.alarms.create('tick', { delayInMinutes: 1, periodInMinutes: 5 });
}

// Every time the worker wakes up, pick up an unfinished run.
loadRun().then((r) => { if (r && r.active) resume(); });

async function tick() {
  await loadRun();
  serverSyncIfDue('tick');
  if (run && run.active) { resume(); return; }
  const settings = await getSettings();
  const { lastFullRunAt } = await chrome.storage.local.get('lastFullRunAt');
  if (isDue(settings.schedule, lastFullRunAt)) {
    const n = await db.count('products');
    const c = await db.count('categories');
    if (n || c) startRun({ reason: 'scheduled', full: true });
  }
}

/* ------------------------------------------------------------------ */
/* Queue                                                               */
/* ------------------------------------------------------------------ */

function interleave(jobs) {
  // Round-robin across stores so the per-store delay rarely makes us wait.
  const by = new Map();
  for (const j of jobs) {
    if (!by.has(j.storeId)) by.set(j.storeId, []);
    by.get(j.storeId).push(j);
  }
  const lists = [...by.values()];
  const out = [];
  for (let i = 0; out.length < jobs.length; i++) for (const l of lists) if (l[i]) out.push(l[i]);
  return out;
}

async function startRun({ reason = 'manual', full = false, productIds = null, categoryIds = null } = {}) {
  await loadRun();
  const now = Date.now();
  const stores = new Map((await db.getAll('stores')).map((s) => [s.id, s]));
  const usable = (storeId) => { const s = stores.get(storeId); return s && s.enabled !== false; };
  const jobs = [];

  if (full || categoryIds) {
    for (const c of await db.getAll('categories')) {
      const wanted = categoryIds ? categoryIds.includes(c.id) : c.enabled !== false;
      if (wanted && usable(c.storeId)) jobs.push({ type: 'category', id: c.id, storeId: c.storeId });
    }
  }
  if (full || productIds) {
    const pj = [];
    for (const p of await db.getAll('products')) {
      if (!usable(p.storeId)) continue;
      if (productIds) { if (productIds.includes(p.id)) pj.push({ type: 'product', id: p.id, storeId: p.storeId }); continue; }
      if (p.paused) continue;
      if (reason === 'scheduled' && p.lastCheckedAt && now - p.lastCheckedAt < 3 * 3600e3) continue;
      pj.push({ type: 'product', id: p.id, storeId: p.storeId });
    }
    jobs.push(...interleave(pj));
  }

  if (full) await chrome.storage.local.set({ lastFullRunAt: now });

  if (run && run.active) {
    const queued = new Set(run.queue.map((j) => j.type + j.id));
    for (const j of jobs) if (!queued.has(j.type + j.id)) { run.queue.push(j); run.total++; }
    if (full) run.full = true;
    await saveRun();
    resume();
    return runStatus();
  }

  run = {
    id: uid(), reason, full, active: true, startedAt: now, queue: jobs, total: jobs.length,
    done: 0, ok: 0, errors: 0, changes: 0, drops: 0, rises: 0, added: 0, notified: 0, pendingNotes: [], current: null,
  };
  backoff.clear();
  await saveRun();
  if (!jobs.length) { await finishRun(); return null; }
  chrome.alarms.create('resume', { periodInMinutes: 0.5 });
  resume();
  return runStatus();
}

async function resume() {
  await loadRun();
  if (!run || !run.active || processing) return;
  processing = true;
  try {
    while (run && run.active && run.queue.length) {
      const job = run.queue[0];
      const store = await db.get('stores', job.storeId);
      run.current = { type: job.type, id: job.id, storeName: store ? store.name : '' };
      await saveRun();
      if (store) await politeWait(store);
      let res;
      try {
        res = job.type === 'category' ? await checkCategory(job.id) : await checkProduct(job.id);
      } catch (e) {
        console.error('Job failed', job, e);
        res = { ok: false, error: String(e && e.message) };
      }
      if (store) lastHit.set(store.id, Date.now());
      if (!run || !run.active) break;
      if (res && res.retry && (job.attempt || 0) < 2) {
        run.queue.push({ ...job, attempt: (job.attempt || 0) + 1 });
        backoff.set(job.storeId, Math.min(8, (backoff.get(job.storeId) || 1) * 2));
      } else {
        run.done++;
        if (res && res.ok) run.ok++; else run.errors++;
      }
      run.queue.shift();
      await saveRun();
    }
    if (run && run.active) await finishRun();
  } finally {
    processing = false;
  }
}

async function politeWait(store) {
  const base = Math.max(0.5, Number(store.delaySec != null ? store.delaySec : 4)) * 1000 * (backoff.get(store.id) || 1);
  const last = lastHit.get(store.id) || 0;
  const wait = last + base * (0.8 + Math.random() * 0.5) - Date.now();
  if (wait > 0) await sleep(Math.min(wait, 60000));
}

async function finishRun({ stopped = false } = {}) {
  if (!run) return;
  const r = run;
  r.active = false;
  r.finishedAt = Date.now();
  r.current = null;
  r.stopped = stopped;
  const notes = r.pendingNotes || [];
  const { queue, pendingNotes, ...summary } = r;
  run = null;
  await chrome.storage.local.set({ run: null, runStatus: null, lastRun: summary });
  // The home server takes a backup after each run, once this run's data is pushed.
  await sync.queueBatch(summary).catch((e) => console.warn('Batch not queued', e));
  chrome.alarms.clear('resume');
  backoff.clear();
  if (notes.length) {
    notifyRaw('summary:' + r.id, {
      title: `${notes.length} more price change${notes.length > 1 ? 's' : ''}`,
      message: notes.slice(0, 4).join('\n') + (notes.length > 4 ? `\n…and ${notes.length - 4} more` : ''),
    });
  }
  await closeWorkerWindow();
  await closeOffscreen();
  await db.pruneEvents(Date.now() - 400 * DAY).catch(() => {});
  await refreshBadge();
  serverSync('run');
}

/* ------------------------------------------------------------------ */
/* Home server sync (lib/sync.js)                                      */
/* ------------------------------------------------------------------ */

async function afterSync(r) {
  if (r && r.ok && (r.pulled || r.replaced)) await refreshBadge();
  return r;
}

/** Not during a check run: the run's writes would keep the outbox busy. The run syncs when it ends. */
function serverSync(reason) {
  if (run && run.active) return Promise.resolve(null);
  return sync.syncNow(reason).then(afterSync);
}

function serverSyncIfDue(reason) {
  if (run && run.active) return Promise.resolve(null);
  return sync.syncIfDue(reason).then(afterSync).catch((e) => console.warn('Sync', e));
}

/* ------------------------------------------------------------------ */
/* Fetching and parsing                                                */
/* ------------------------------------------------------------------ */

function decode(buf, contentType) {
  let cs = (/charset=["']?([\w-]+)/i.exec(contentType || '') || [])[1];
  if (!cs) {
    const head = new TextDecoder('windows-1252').decode(buf.slice(0, 4096));
    cs = (/<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1];
  }
  try { return new TextDecoder(cs || 'utf-8').decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
}

async function fetchHtml(url, store) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(url, {
      credentials: store.credentials === 'omit' ? 'omit' : 'include',
      cache: 'no-store',
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' },
    });
    const buf = await res.arrayBuffer();
    return { status: res.status, ok: res.ok, html: decode(buf, res.headers.get('content-type')), finalUrl: res.url || url };
  } catch (e) {
    return { status: 0, ok: false, error: e.name === 'AbortError' ? 'Timed out after 30 seconds' : `Could not load the page (${e.message})` };
  } finally {
    clearTimeout(timer);
  }
}

let creatingOffscreen = null;
async function ensureOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (ctx.length) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: 'offscreen/offscreen.html',
      reasons: ['DOM_PARSER'],
      justification: 'Read product prices from store pages fetched in the background.',
    }).catch((e) => { if (!/single offscreen/i.test(String(e))) throw e; })
      .finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

async function closeOffscreen() {
  try {
    const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (ctx.length) await chrome.offscreen.closeDocument();
  } catch { /* already closed */ }
}

async function parseHtml(kind, html, opts) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ensureOffscreen();
      const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: kind, html, opts });
      if (r) return r;
    } catch (e) {
      if (attempt) return { ok: false, error: `The page parser failed (${e.message}).` };
    }
  }
  return { ok: false, error: 'The page parser did not answer.' };
}

const busy = () => !!(run && run.active);

async function viaFetch(url, kind, opts, store) {
  const r = await fetchHtml(url, store);
  if (r.html == null) return { ok: false, status: r.status, error: r.error, via: 'fetch' };
  const parsed = await parseHtml(kind, r.html, { ...opts, url: r.finalUrl });
  if (!parsed.ok) return { ok: false, status: r.status, error: parsed.error, via: 'fetch' };
  return { ok: r.ok, status: r.status, data: parsed.result, blocked: !!parsed.result.blocked, via: 'fetch', error: r.ok ? null : `The store answered HTTP ${r.status}` };
}

/* Tab mode: a real browser tab in a minimized window, for stores that
   build their pages with JavaScript or block plain requests. */

let workerWin = null;
async function workerWindowId() {
  const alive = async (id) => { try { await chrome.windows.get(id); return true; } catch { return false; } };
  if (workerWin != null && (await alive(workerWin))) return workerWin;
  const { workerWindowId: saved } = await chrome.storage.session.get('workerWindowId');
  if (saved != null && (await alive(saved))) { workerWin = saved; return saved; }
  let w;
  try { w = await chrome.windows.create({ url: 'about:blank', state: 'minimized' }); } catch {
    w = await chrome.windows.create({ url: 'about:blank', focused: false, width: 400, height: 300 });
  }
  workerWin = w.id;
  await chrome.storage.session.set({ workerWindowId: w.id });
  return w.id;
}

async function closeWorkerWindow() {
  const { workerWindowId: saved } = await chrome.storage.session.get('workerWindowId');
  const id = workerWin != null ? workerWin : saved;
  workerWin = null;
  await chrome.storage.session.remove('workerWindowId');
  if (id != null) await chrome.windows.remove(id).catch(() => {});
}

function waitTabLoaded(tabId, timeout) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = (v) => {
      if (finished) return;
      finished = true;
      chrome.tabs.onUpdated.removeListener(onUpd);
      clearTimeout(timer);
      resolve(v);
    };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') finish('complete'); };
    chrome.tabs.onUpdated.addListener(onUpd);
    const timer = setTimeout(() => finish('timeout'), timeout);
    chrome.tabs.get(tabId).then((t) => { if (t.status === 'complete' && !t.pendingUrl && t.url && t.url !== 'about:blank') finish('complete'); })
      .catch(() => finish('closed'));
  });
}

async function viaTab(url, kind, opts, store) {
  let tabId = null;
  try {
    const windowId = await workerWindowId();
    const tab = await chrome.tabs.create({ windowId, url, active: false });
    tabId = tab.id;
    const state = await waitTabLoaded(tabId, 45000);
    if (state === 'closed') return { ok: false, error: 'The tab was closed while loading.', via: 'tab' };
    await sleep(Math.max(0, Number(store.tabWaitSec != null ? store.tabWaitSec : 3)) * 1000);
    await chrome.scripting.executeScript({ target: { tabId }, files: ['lib/extract.js'] });
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: async (k, o) => {
        const X = self.PriceTrackerExtract;
        if (k === 'links' && o.scroll) await X.autoLoadMore({});
        const out = k === 'product' ? X.extractProduct(document, o) : k === 'links' ? X.findProductLinks(document, o) : X.pageInfo(document, o);
        out.blocked = X.looksBlocked(document);
        out.pageTitle = document.title;
        return out;
      },
      args: [kind, { ...opts, live: true, url: undefined }],
    });
    const data = res && res.result;
    if (!data) return { ok: false, error: 'Could not read the page in a tab.', via: 'tab' };
    return { ok: true, status: 200, data, blocked: !!data.blocked, via: 'tab' };
  } catch (e) {
    return { ok: false, error: `Tab mode failed: ${e.message}`, via: 'tab' };
  } finally {
    if (tabId != null) chrome.tabs.remove(tabId).catch(() => {});
  }
}

function extractOpts(store, product) {
  return {
    decimal: store.decimal || 'auto',
    selectors: store.selectors || {},
    currency: store.currency || null,
    inStockPattern: store.inStockPattern || '',
    outOfStockPattern: store.outOfStockPattern || '',
    stockPresence: !!store.stockPresence,
    productUrlPattern: store.productUrlPattern || '',
    domain: normDomain(store.domain),
    variantSku: (product && product.variantSku) || null,
  };
}

/** Reads one product page with the store's settings. */
async function readProduct(url, store, product) {
  if (!(await hasAccess(store.domain))) {
    return { ok: false, code: 'access', error: `No access to ${store.domain} yet. Open the dashboard, go to Stores and click "Grant access".` };
  }
  const opts = extractOpts(store, product);
  const mode = store.mode || 'auto';
  let first = null;
  if (mode !== 'tab') {
    first = await viaFetch(url, 'product', opts, store);
    if (first.status === 404 || first.status === 410) return { ok: false, gone: true, status: first.status, via: 'fetch' };
    if (first.status === 429) return { ok: false, retry: true, error: 'The store asked us to slow down (HTTP 429).', via: 'fetch' };
    const d = first.data;
    if (first.ok && d && (d.price != null || d.inStock === false)) return first;
    if (mode === 'fetch') {
      if (first.status === 503 && !first.blocked) return { ...first, ok: false, retry: true };
      return { ...first, ok: false, error: first.error || (first.blocked ? 'The store showed a bot check.' : 'No price found on the page.') };
    }
  }
  const t = await viaTab(url, 'product', opts, store);
  if (t.ok && t.data && (t.data.price != null || t.data.inStock === false)) return t;
  return {
    ...t,
    ok: false,
    data: t.data || (first && first.data),
    error: t.error || (t.blocked || (first && first.blocked) ? 'The store showed a bot check, even in a tab.' : 'No price found on the page.'),
  };
}

/** Reads one category page: product links + next page. */
async function readLinks(url, store, scroll) {
  const opts = extractOpts(store);
  const mode = store.mode || 'auto';
  if (mode !== 'tab' && !scroll) {
    const r = await viaFetch(url, 'links', opts, store);
    if (r.ok && r.data && r.data.links.length) return r;
    if (mode === 'fetch') return { ...r, ok: false, error: r.error || 'No product links found.' };
  }
  const t = await viaTab(url, 'links', { ...opts, scroll }, store);
  if (t.ok && t.data && t.data.links.length) return t;
  return { ...t, ok: false, error: t.error || 'No product links found on the page.' };
}

async function scanPages({ store, url, maxPages = 5, scroll = false, first = null, onProgress }) {
  const map = new Map();
  const seen = new Set();
  let next = url;
  let pages = 0;
  let complete = false;
  let error = null;
  if (first) {
    for (const l of first.links || []) map.set(l.url, l);
    seen.add(normalizeUrl(url));
    pages = 1;
    next = first.nextUrl || null;
    if (!next) complete = true;
  }
  while (next && pages < maxPages) {
    const key = normalizeUrl(next);
    if (seen.has(key)) { complete = true; break; }
    seen.add(key);
    if (pages > 0) await politeWait(store);
    const r = await readLinks(next, store, scroll && pages === 0);
    lastHit.set(store.id, Date.now());
    pages++;
    if (!r.ok) { error = r.error; break; }
    const before = map.size;
    for (const l of r.data.links) if (!map.has(l.url)) map.set(l.url, l);
    if (onProgress) await onProgress({ pages, found: map.size, url: next });
    if (pages > 1 && map.size === before) { complete = true; break; }
    next = r.data.nextUrl || null;
    if (!next) complete = true;
  }
  return { ok: map.size > 0, error: map.size ? null : error || 'No product links found.', links: [...map.values()], pages, complete: complete && !error };
}

/* ------------------------------------------------------------------ */
/* Products                                                            */
/* ------------------------------------------------------------------ */

async function checkProduct(id) {
  const p = await db.get('products', id);
  if (!p) return { ok: true };
  const store = await db.get('stores', p.storeId);
  if (!store) return { ok: false };
  const res = await readProduct(p.url, store, p);
  const out = await applyResult(p, store, res);
  if (out && out.priceChanged) {
    const settings = await getSettings();
    const fresh = await db.get('products', id);
    if (fresh && wantsShot(settings, fresh)) {
      lastHit.set(store.id, Date.now());
      await politeWait(store);
      await captureShot(fresh, store, { from: out.from, to: out.to, reason: 'change' });
    }
  }
  return out;
}

async function applyResult(p0, store, res) {
  const now = Date.now();
  const settings = await getSettings();
  if (res.retry) return { retry: true };

  if (res.gone) {
    const r = rules.onGone(p0, store, res.status, now);
    await db.update('products', p0.id, r.update);
    if (r.event) await addEvent(r.event, settings.notify.errors);
    return { ok: false };
  }

  const d = res.ok ? res.data : null;
  if (!d) {
    const r = rules.onFailure(res, now);
    const p = await db.update('products', p0.id, r.update);
    const ev = rules.failureEvent(p, store, r.error);
    if (ev) await addEvent(ev, settings.notify.errors);
    return { ok: false };
  }

  // Look back 30 days (before this check) for fake-sale signals.
  const { window30, histSpanDays } = rules.priceWindow(
    await db.history(p0.id, now - 30 * DAY, now - 1), await db.history(p0.id, 0, now - 30 * DAY), now);
  const r = rules.onReading({
    product: p0, store, data: d, via: res.via || null, now, window30, histSpanDays, last: await db.lastHistory(p0.id),
  });

  if (r.history.op === 'touch') await db.put('history', r.history.row);
  else await db.add('history', r.history.row);
  const updated = (await db.update('products', p0.id, r.update)) || p0;

  for (const e of r.events) {
    if (run && run.active) {
      if (e.type === 'drop' || e.type === 'rise') run.changes++;
      if (e.type === 'drop') run.drops++;
      if (e.type === 'rise') run.rises++;
    }
    await addEvent(rules.readingEvent(e, updated, store, r.currency), rules.shouldNotify(e, settings, updated));
  }
  return r.result;
}

async function addProducts({ storeId, items, categoryId = null, initial = null, check = true, favorite = false, listIds = [] }) {
  const store = await db.get('stores', storeId);
  if (!store) throw new Error('Store not found. Add the store first.');
  const now = Date.now();
  const added = [];
  let existing = 0;
  for (const it of items || []) {
    const url = normalizeUrl(it.url);
    if (!url) continue;
    const ex = await db.getByIndex('products', 'url', url);
    if (ex) {
      existing++;
      if (categoryId && !(ex.categoryIds || []).includes(categoryId)) {
        await db.update('products', ex.id, (p) => p && { ...p, categoryIds: [...(p.categoryIds || []), categoryId] });
      }
      if (it.targetPrice != null) await db.update('products', ex.id, (p) => p && { ...p, targetPrice: it.targetPrice, targetHitAt: null });
      if (favorite || (listIds && listIds.length)) {
        await db.update('products', ex.id, (p) => p && {
          ...p, favorite: p.favorite || !!favorite, listIds: [...new Set([...(p.listIds || []), ...(listIds || [])])],
        });
      }
      continue;
    }
    const p = {
      id: uid(), url, storeId, title: it.title || null, image: it.image || null,
      currency: it.currency || store.currency || null,
      price: null, prevPrice: null, oldPrice: null, inStock: null, lowest: null, highest: null,
      status: 'new', addedAt: now, lastCheckedAt: null, lastChangeAt: null, errorCount: 0,
      categoryIds: categoryId ? [categoryId] : [], targetPrice: it.targetPrice != null ? it.targetPrice : null,
      paused: false, notes: '', notify: 'default', flags: {},
      favorite: !!favorite, listIds: [...new Set(listIds || [])], screenshots: 'default',
    };
    try { await db.add('products', p); added.push(p); } catch { existing++; }
  }
  if (run && run.active) run.added += added.length;
  if (initial && added.length === 1 && (initial.price != null || initial.inStock === false)) {
    await applyResult(added[0], store, { ok: true, data: initial, via: 'page' });
  } else if (check && added.length) {
    await startRun({ reason: 'new', productIds: added.map((p) => p.id) });
  }
  return { added: added.length, existing, ids: added.map((p) => p.id) };
}

/* ------------------------------------------------------------------ */
/* Categories                                                          */
/* ------------------------------------------------------------------ */

async function checkCategory(id) {
  const c = await db.get('categories', id);
  if (!c) return { ok: true };
  const store = await db.get('stores', c.storeId);
  if (!store) return { ok: false };
  const settings = await getSettings();
  const now = Date.now();
  if (!(await hasAccess(store.domain))) {
    await db.update('categories', id, (x) => x && { ...x, lastScanAt: now, lastError: `No access to ${store.domain}.` });
    return { ok: false };
  }
  const res = await scanPages({ store, url: c.url, maxPages: c.maxPages || 5, scroll: !!c.scroll });
  if (!res.ok) {
    const cat = await db.update('categories', id, (x) => x && { ...x, lastScanAt: now, lastError: res.error, errorCount: (x.errorCount || 0) + 1 });
    if (cat && cat.errorCount === 2) {
      await addEvent({ type: 'error', categoryId: id, storeId: store.id, title: c.name, url: c.url, note: res.error }, settings.notify.errors);
    }
    return { ok: false };
  }

  const urls = new Set(res.links.map((l) => l.url));
  const known = new Set(c.knownUrls || []);
  const fresh = res.links.filter((l) => !known.has(l.url));
  const removed = res.complete ? [...known].filter((u) => !urls.has(u)) : [];

  let added = 0;
  if (c.autoAdd !== false && fresh.length) {
    const r = await addProducts({ storeId: store.id, items: fresh, categoryId: id });
    added = r.added;
  }

  for (const u of removed) {
    const p = await db.getByIndex('products', 'url', u);
    if (p && !p.missingSince) {
      await db.update('products', p.id, (x) => x && { ...x, missingSince: now });
      await addEvent({ type: 'removed', productId: p.id, categoryId: id, storeId: store.id, title: p.title, url: p.url, note: c.name });
    }
  }
  for (const u of urls) {
    const p = await db.getByIndex('products', 'url', u);
    if (p && p.missingSince) await db.update('products', p.id, (x) => x && { ...x, missingSince: null });
  }

  await db.update('categories', id, (x) => x && {
    ...x,
    knownUrls: res.complete ? [...urls] : [...new Set([...known, ...urls])],
    lastScanAt: now, lastCount: urls.size, lastNew: fresh.length, lastRemoved: removed.length,
    lastPages: res.pages, lastComplete: res.complete, lastError: null, errorCount: 0,
  });

  if (fresh.length) {
    await addEvent({
      type: 'new-in-category', categoryId: id, storeId: store.id, storeName: store.name, title: c.name, url: c.url,
      count: fresh.length, added, titles: fresh.slice(0, 5).map((l) => l.title || l.url),
    }, settings.notify.newInCategory && c.notifyNew !== false);
  }
  return { ok: true };
}

async function addCategory({ storeId, url, name, maxPages = 5, autoAdd = true, scroll = false, notifyNew = true, knownUrls = [] }) {
  const u = normalizeUrl(url);
  const existing = (await db.getAll('categories')).find((c) => c.url === u);
  if (existing) {
    const next = await db.update('categories', existing.id, (c) => c && {
      ...c, name: name || c.name, maxPages, autoAdd, scroll, notifyNew,
      knownUrls: [...new Set([...(c.knownUrls || []), ...knownUrls])],
    });
    return { id: next.id, existed: true };
  }
  const c = {
    id: uid(), storeId, url: u, name: name || u, maxPages, autoAdd, scroll, notifyNew, enabled: true,
    knownUrls: [...new Set(knownUrls)], createdAt: Date.now(), lastScanAt: Date.now(), lastCount: knownUrls.length,
    lastNew: 0, lastRemoved: 0,
  };
  await db.put('categories', c);
  return { id: c.id, existed: false };
}

/* ------------------------------------------------------------------ */
/* Screenshots                                                         */
/* ------------------------------------------------------------------ */
// Saved only when a price changes (or on request). The page opens in its own
// small, unfocused window (see openShotWindow) and is captured through the
// debugger API. Chrome shows a short "started debugging this browser" bar
// while it runs.

const wantsShot = shotsEnabledFor;

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(message)), ms); })])
    .finally(() => clearTimeout(timer));
}

function b64ToBlob(b64, type) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

async function captureShot(p, store, info = {}) {
  const cfg = (await getSettings()).screenshots;
  const now = Date.now();
  const fail = async (error) => {
    await db.update('products', p.id, (x) => x && { ...x, lastShotError: error, lastShotTryAt: now });
    return { ok: false, error };
  };
  if (!chrome.debugger) return fail('Screenshots need the "debugger" permission. Reload the extension.');
  if (!(await hasAccess(store.domain))) return fail(`No access to ${store.domain}.`);
  let tabId = null;
  let winId = null;
  let attached = false;
  const width = Math.max(320, Math.min(2560, Number(cfg.width) || 1280));
  const height = Math.max(320, Math.min(4000, Number(cfg.height) || 1400));
  try {
    const win = await openShotWindow(p.url);
    winId = win.id;
    tabId = win.tabs[0].id;
    const state = await waitTabLoaded(tabId, 45000);
    if (state === 'closed') return fail('The tab was closed while loading.');
    const target = { tabId };
    await chrome.debugger.attach(target, '1.3');
    attached = true;
    const cmd = (method, params) => chrome.debugger.sendCommand(target, method, params);
    await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await sleep(Math.max(1.5, Number(store.tabWaitSec != null ? store.tabWaitSec : 3)) * 1000);
    const sel = store.selectors && store.selectors.price;
    if (sel) {
      // Bring the price into view when the store has a picked price element.
      await cmd('Runtime.evaluate', {
        expression: `(() => { try { const el = document.querySelector(${JSON.stringify(sel)}); if (el) el.scrollIntoView({ block: 'center' }); } catch (e) {} })()`,
      }).catch(() => {});
      await sleep(400);
    }
    const shot = await withTimeout(cmd('Page.captureScreenshot', { format: 'jpeg', quality: 75 }), 20000,
      'The screenshot timed out. Chrome did not draw the page (is the screenshot window minimized?).');
    if (!shot || !shot.data) return fail('Chrome returned no image.');
    const blob = b64ToBlob(shot.data, 'image/jpeg');
    const id = await db.add('shots', {
      productId: p.id, t: Date.now(), blob, type: 'image/jpeg', width, height, size: blob.size,
      url: p.url, title: p.title || null, currency: p.currency || null,
      price: info.to != null ? info.to : p.price, prevPrice: info.from != null ? info.from : null, reason: info.reason || 'change',
    });
    await db.pruneShots(p.id, Number(cfg.keep) || 10);
    await db.update('products', p.id, (x) => x && { ...x, lastShotAt: Date.now(), lastShotError: null, lastShotTryAt: now });
    return { ok: true, id };
  } catch (e) {
    return fail(`Screenshot failed: ${e.message}`);
  } finally {
    if (attached) await chrome.debugger.detach({ tabId }).catch(() => {});
    if (winId != null) chrome.windows.remove(winId).catch(() => {});
    else if (tabId != null) chrome.tabs.remove(tabId).catch(() => {});
  }
}

// Chrome does not draw pages in a minimized window, so Page.captureScreenshot
// waits forever there (this is why the shared worker window, which is
// minimized, cannot be used). A normal window works even when it is small,
// covered by other windows, or off-screen, and the image still has the full
// emulated size. So each screenshot gets its own small, unfocused window,
// placed off-screen when Chrome allows it, and closed right after.
async function openShotWindow(url) {
  const base = { url, type: 'popup', focused: false, state: 'normal', width: 420, height: 300 };
  try {
    return await chrome.windows.create({ ...base, left: -4000, top: -4000 });
  } catch {
    // Some setups refuse bounds that are off every screen.
    return chrome.windows.create(base);
  }
}

/* ------------------------------------------------------------------ */
/* Events, notifications, badge                                        */
/* ------------------------------------------------------------------ */

async function addEvent(e, notify = false) {
  const ev = rules.newEvent(e, notify);
  ev.id = await db.add('events', ev);
  if (notify) await notifyEvent(ev);
  await refreshBadge();
  return ev;
}

function eventText(ev) {
  const P = (v) => fmtPrice(v, ev.currency);
  switch (ev.type) {
    case 'drop': return {
      title: `Price drop ${fmtPct(ev.pct)}: ${P(ev.to)}`,
      message: ev.title || ev.url,
      context: `was ${P(ev.from)}` + (ev.storeName ? ` · ${ev.storeName}` : '') + (ev.fake ? ' · not lower than its 30-day low' : ''),
    };
    case 'rise': return { title: `Price up ${fmtPct(ev.pct)}: ${P(ev.to)}`, message: ev.title || ev.url, context: `was ${P(ev.from)}` };
    case 'target': return { title: `Target reached: ${P(ev.to)}`, message: ev.title || ev.url, context: `Your target: ${P(ev.target)}` };
    case 'instock': return { title: 'Back in stock', message: ev.title || ev.url, context: ev.to != null ? P(ev.to) : '' };
    case 'outofstock': return { title: 'Out of stock', message: ev.title || ev.url, context: ev.storeName || '' };
    case 'new-in-category': return {
      title: `${ev.count} new product${ev.count > 1 ? 's' : ''} in ${ev.title}`,
      message: (ev.titles || []).slice(0, 3).join('\n'),
      context: ev.added ? `${ev.added} added to tracking` : '',
    };
    case 'gone': return { title: 'Product page removed', message: ev.title || ev.url, context: 'The store returns "not found".' };
    case 'error': return { title: 'Can\'t read a price', message: ev.title || ev.url, context: ev.note || '' };
    default: return { title: 'Price Tracker', message: ev.title || '' };
  }
}

async function notifyEvent(ev) {
  const txt = eventText(ev);
  const s = await getSettings();
  if (run && run.active) {
    if (run.notified >= s.maxIndividualNotifications) {
      run.pendingNotes.push(`${txt.title} — ${(txt.message || '').slice(0, 60)}`);
      return;
    }
    run.notified++;
  }
  notifyRaw('ev:' + ev.id, txt);
}

function notifyRaw(id, { title, message, context }) {
  chrome.notifications.create(id, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: String(title || '').slice(0, 120),
    message: String(message || '').slice(0, 300),
    contextMessage: context ? String(context).slice(0, 120) : undefined,
    priority: 1,
  }).catch((e) => console.warn('Notification failed', e));
}

chrome.notifications.onClicked.addListener(async (nid) => {
  chrome.notifications.clear(nid);
  if (nid.startsWith('ev:')) {
    const ev = await db.get('events', nid.slice(3));
    if (ev) {
      await db.put('events', { ...ev, read: 1 });
      await refreshBadge();
      if (ev.url) { chrome.tabs.create({ url: ev.url }); return; }
    }
  }
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html#activity') });
});

async function refreshBadge() {
  const n = await db.count('events', 'read', 0).catch(() => 0);
  await chrome.action.setBadgeBackgroundColor({ color: '#1f7a4d' });
  await chrome.action.setBadgeText({ text: n ? (n > 99 ? '99+' : String(n)) : '' });
}

/* ------------------------------------------------------------------ */
/* Messages from the popup, dashboard and picker                       */
/* ------------------------------------------------------------------ */

const handlers = {
  async status() {
    await loadRun();
    const settings = await getSettings();
    const { lastRun, lastFullRunAt } = await chrome.storage.local.get(['lastRun', 'lastFullRunAt']);
    return {
      run: runStatus(), lastRun: lastRun || null, lastFullRunAt: lastFullRunAt || null,
      nextRunAt: nextRunAt(settings.schedule, lastFullRunAt),
      unread: await db.count('events', 'read', 0),
    };
  },

  async runNow({ productIds = null, categoryIds = null }) {
    const full = !productIds && !categoryIds;
    return { run: await startRun({ reason: 'manual', full, productIds, categoryIds }) };
  },

  async stopRun() {
    await loadRun();
    if (run && run.active) await finishRun({ stopped: true });
    return { ok: true };
  },

  async addProducts(m) { return addProducts(m); },

  async addCategory(m) { return addCategory(m); },

  async scanPages({ key, storeId, url, maxPages = 5, first = null }) {
    const store = await db.get('stores', storeId);
    if (!store) throw new Error('Add this store first.');
    if (!(await hasAccess(store.domain))) throw new Error(`Grant access to ${store.domain} first.`);
    const write = (v) => chrome.storage.session.set({ [key]: v });
    const startedAt = Date.now();
    await write({ status: 'running', pages: first ? 1 : 0, found: first ? first.links.length : 0, startedAt });
    scanPages({
      store, url, maxPages, first,
      onProgress: (p) => write({ status: 'running', ...p, startedAt }),
    }).then((r) => write({ status: 'done', ...r, startedAt, finishedAt: Date.now() }))
      .catch((e) => write({ status: 'error', error: e.message, startedAt }));
    return { started: true };
  },

  async saveSelector({ storeId, field, selector }) {
    const allowed = ['productLink', 'nextPage', 'price', 'oldPrice', 'title', 'stock'];
    if (!allowed.includes(field)) throw new Error('Unknown field');
    const s = await db.update('stores', storeId, (x) => x && { ...x, selectors: { ...(x.selectors || {}), [field]: selector || '' } });
    if (!s) throw new Error('Store not found');
    return { ok: true, storeName: s.name };
  },

  async testUrl({ store, url, kind = 'product' }) {
    const t0 = Date.now();
    if (!(await hasAccess(store.domain))) return { ok: false, error: `No access to ${store.domain} yet. Click "Grant access" first.` };
    if (!hostMatches(new URL(url).hostname, store.domain)) return { ok: false, error: `That link is not on ${store.domain}.` };
    const r = kind === 'product' ? await readProduct(url, store, null) : await readLinks(url, store, false);
    if (!busy()) { await closeOffscreen(); await closeWorkerWindow(); }
    return { ok: !!r.ok, error: r.ok ? null : r.error || (r.gone ? 'Page not found (HTTP 404).' : null), data: r.data || null, via: r.via, ms: Date.now() - t0 };
  },

  async refreshBadge() { await refreshBadge(); return { ok: true }; },

  async takeShot({ productId }) {
    const p = await db.get('products', productId);
    if (!p) throw new Error('Product not found.');
    const store = await db.get('stores', p.storeId);
    if (!store) throw new Error('Store not found.');
    return captureShot(p, store, { reason: 'manual' });
  },

  async settingsChanged() { tick(); return { ok: true }; },

  /* Home server */
  async serverStatus() { return sync.status(); },
  async serverTest({ url, token }) { return sync.test(url, token || (await sync.getConfig()).token); },
  async serverSave({ url, token }) {
    const cur = await sync.getConfig();
    const changed = sync.normalizeServerUrl(url) !== cur.url || (token && token !== cur.token);
    // Another server (or token) is a new connection: the user chooses again how to start.
    const patch = { url, ...(token ? { token } : {}) };
    if (changed && cur.connected) await sync.disconnect();
    await sync.saveConfig(patch);
    return sync.status();
  },
  async serverConnect({ mode }) { return afterSync(await sync.connect(mode)); },
  async serverDisconnect() { await sync.disconnect(); return sync.status(); },
  async syncNow() { return afterSync(await sync.syncNow('manual')); },
  async clearSyncConflicts() { await sync.clearConflicts(); return sync.status(); },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return undefined;
  const h = handlers[msg.type];
  if (!h) return undefined;
  h(msg, sender).then((r) => sendResponse(r === undefined ? { ok: true } : r), (e) => {
    console.error(msg.type, e);
    sendResponse({ error: String((e && e.message) || e) });
  });
  return true;
});
