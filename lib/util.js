// Helpers shared by the background worker, popup and dashboard.

export const DAY = 864e5;

export const DEFAULT_SETTINGS = {
  schedule: { enabled: true, mode: 'daily', time: '08:00', hours: 12 },
  notify: {
    drops: true,
    minDropPct: 1,
    rises: false,
    target: true,
    stock: true,
    outOfStock: false,
    newInCategory: true,
    errors: true,
  },
  // Page screenshots on price change. mode: 'off' | 'favorites' | 'all'.
  screenshots: { mode: 'off', keep: 10, width: 1280, height: 1400 },
  defaultDelaySec: 4,
  maxIndividualNotifications: 3,
};

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = settings || {};
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    schedule: { ...DEFAULT_SETTINGS.schedule, ...(s.schedule || {}) },
    notify: { ...DEFAULT_SETTINGS.notify, ...(s.notify || {}) },
    screenshots: { ...DEFAULT_SETTINGS.screenshots, ...(s.screenshots || {}) },
  };
}

export async function saveSettings(patch) {
  const cur = await getSettings();
  const next = {
    ...cur,
    ...patch,
    schedule: { ...cur.schedule, ...(patch.schedule || {}) },
    notify: { ...cur.notify, ...(patch.notify || {}) },
    screenshots: { ...cur.screenshots, ...(patch.screenshots || {}) },
  };
  await chrome.storage.local.set({ settings: next });
  return next;
}

export const uid = () => crypto.randomUUID();

/**
 * Deterministic UUID-shaped id from a string (128-bit cyrb128 hash, not cryptographic).
 * Used to give old auto-increment rows (history, events, shots) the same id in the
 * extension's IndexedDB upgrade and in the server's backup import.
 */
export function stableId(str) {
  let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
  for (let i = 0; i < str.length; i++) {
    const k = str.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4; h2 ^= h1; h3 ^= h1; h4 ^= h1;
  const hex = [h1, h2, h3, h4].map((h) => (h >>> 0).toString(16).padStart(8, '0')).join('');
  // Version 8 (custom) and RFC 4122 variant bits, so it looks like a normal UUID.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Id for a row that still has an old numeric auto-increment id. */
export const legacyId = (store, row) => stableId(`${store}:${row.id}:${row.t}`);

/** Stores whose rows used auto-increment ids before IndexedDB version 3. */
export const UUID_STORES = new Set(['history', 'events', 'shots']);

export function normDomain(host) {
  return String(host || '').trim().toLowerCase()
    .replace(/^[a-z]+:\/\//, '').replace(/[/:?#].*$/, '').replace(/^www\./, '');
}

export function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

export function hostMatches(host, domain) {
  host = String(host || '').toLowerCase();
  domain = normDomain(domain);
  return !!domain && (host === domain || host.endsWith('.' + domain));
}

export function storeForUrl(stores, url) {
  const h = hostOf(url);
  // The most specific domain wins (shop.example.com before example.com).
  return stores.filter((s) => hostMatches(h, s.domain)).sort((a, b) => b.domain.length - a.domain.length)[0] || null;
}

export const originPattern = (domain) => `*://*.${normDomain(domain)}/*`;

export async function hasAccess(domain) {
  try { return await chrome.permissions.contains({ origins: [originPattern(domain)] }); } catch { return false; }
}

const TRACKING_PARAM = /^(utm_[a-z_]+|gclid|gbraid|wbraid|fbclid|msclkid|yclid|srsltid|_ga|_gl|mc_cid|mc_eid|spm|scm|_hsenc|_hsmi|trk)$/i;

export function normalizeUrl(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    for (const k of [...x.searchParams.keys()]) if (TRACKING_PARAM.test(k)) x.searchParams.delete(k);
    let s = x.href;
    if (s.endsWith('?')) s = s.slice(0, -1);
    return s;
  } catch { return null; }
}

const nfCache = new Map();
export function fmtPrice(v, currency) {
  if (v == null || !isFinite(v)) return '—';
  const frac = Math.round(v * 100) % 100 === 0 ? 0 : 2;
  const key = (currency || '') + frac;
  let nf = nfCache.get(key);
  if (!nf) {
    try {
      nf = new Intl.NumberFormat(undefined, currency
        ? { style: 'currency', currency, minimumFractionDigits: frac, maximumFractionDigits: frac }
        : { minimumFractionDigits: frac, maximumFractionDigits: frac });
    } catch {
      nf = new Intl.NumberFormat(undefined, { minimumFractionDigits: frac, maximumFractionDigits: frac });
      nf.suffix = currency ? ' ' + currency : '';
    }
    nfCache.set(key, nf);
  }
  return nf.format(v) + (nf.suffix || '');
}

export function pctChange(from, to) {
  if (from == null || to == null || !from) return null;
  return ((to - from) / from) * 100;
}

export function fmtPct(p, digits = 0) {
  if (p == null || !isFinite(p)) return '';
  const r = Math.abs(p) < 1 && p !== 0 ? 1 : digits;
  return (p > 0 ? '+' : p < 0 ? '−' : '') + Math.abs(p).toFixed(r) + '%';
}

export function sameDay(a, b) {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

export function timeAgo(t) {
  if (!t) return 'never';
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  if (s < 86400 * 2) return 'yesterday';
  if (s < 86400 * 30) return Math.round(s / 86400) + ' days ago';
  return fmtDate(t);
}

export function fmtDate(t, withYear) {
  if (!t) return '—';
  const d = new Date(t);
  const y = withYear || d.getFullYear() !== new Date().getFullYear();
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(y ? { year: 'numeric' } : {}) });
}

export function fmtDateTime(t) {
  if (!t) return '—';
  const d = new Date(t);
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (sameDay(t, Date.now())) return 'today ' + time;
  if (sameDay(t, Date.now() - DAY)) return 'yesterday ' + time;
  return fmtDate(t) + ' ' + time;
}

/** Most recent scheduled slot at or before `now`. */
export function lastSlot(schedule, now = Date.now()) {
  const [hh, mm] = String(schedule.time || '08:00').split(':').map(Number);
  const d = new Date(now);
  d.setHours(hh || 0, mm || 0, 0, 0);
  if (d.getTime() > now) d.setDate(d.getDate() - 1);
  return d.getTime();
}

export function isDue(schedule, lastFullRunAt, now = Date.now()) {
  if (schedule.enabled === false) return false;
  if (!lastFullRunAt) return true;
  if (schedule.mode === 'interval') return now - lastFullRunAt >= Math.max(1, schedule.hours || 12) * 3600e3 - 60e3;
  return lastFullRunAt < lastSlot(schedule, now);
}

export function nextRunAt(schedule, lastFullRunAt, now = Date.now()) {
  if (schedule.enabled === false) return null;
  if (isDue(schedule, lastFullRunAt, now)) return now;
  if (schedule.mode === 'interval') return lastFullRunAt + Math.max(1, schedule.hours || 12) * 3600e3;
  return lastSlot(schedule, now) + DAY;
}

/** Simple stats over a price history (rows: {t, price}). */
export function historyStats(rows, now = Date.now()) {
  const priced = rows.filter((r) => r.price != null);
  if (!priced.length) return null;
  let low = priced[0];
  let high = priced[0];
  let sum = 0;
  // Time-weighted average: each price counts for as long as it lasted.
  let weighted = 0;
  let span = 0;
  for (let i = 0; i < priced.length; i++) {
    const r = priced[i];
    if (r.price < low.price) low = r;
    if (r.price > high.price) high = r;
    sum += r.price;
    const until = i + 1 < priced.length ? priced[i + 1].t : now;
    const dt = Math.max(0, until - r.t);
    weighted += r.price * dt;
    span += dt;
  }
  const since30 = now - 30 * DAY;
  const in30 = priced.filter((r) => r.t >= since30);
  const before30 = priced.filter((r) => r.t < since30);
  // The price that was in force at the start of the window counts too.
  const window30 = before30.length ? [before30[before30.length - 1], ...in30] : in30;
  const low30 = window30.length ? window30.reduce((a, b) => (b.price < a.price ? b : a)) : null;
  return {
    low, high,
    avg: span > 0 ? weighted / span : sum / priced.length,
    low30,
    first: priced[0],
    last: priced[priced.length - 1],
    count: priced.length,
  };
}

export const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Default screenshot behaviour from Settings, ignoring the product's own toggle. */
export function shotsDefaultFor(settings, p) {
  const mode = settings.screenshots.mode;
  return mode === 'all' || (mode === 'favorites' && !!(p && p.favorite));
}

/** Whether a screenshot is saved when this product's price changes. */
export function shotsEnabledFor(settings, p) {
  if (p && p.screenshots === 'never') return false;
  if (p && p.screenshots === 'always') return true;
  return shotsDefaultFor(settings, p);
}

/** Colors offered for "My categories". */
export const LIST_COLORS = ['#2b5fb8', '#1f7a4d', '#b42318', '#9a5b00', '#7a3fb8', '#0f7c8c', '#c2410c', '#6b6b63'];

export const COMMON_CURRENCIES = ['RSD', 'EUR', 'USD', 'GBP', 'BAM', 'MKD', 'HUF', 'RON', 'BGN', 'PLN', 'CZK', 'CHF', 'SEK', 'NOK', 'DKK', 'TRY'];

export function send(type, payload = {}) {
  return chrome.runtime.sendMessage({ type, ...payload }).then((r) => {
    if (r && r.error) throw new Error(r.error);
    return r;
  });
}
