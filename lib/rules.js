// Price Tracker - what a check result means.
//
// Pure functions shared by the extension (background.js) and the home server's checker,
// so both raise the same alerts and write the same history from the same reading.
// Nothing here touches storage: callers load the inputs and save the outputs.

import { DAY, pctChange, sameDay, fmtPrice, fmtPct } from './util.js';

/** Event types that are saved as already read unless they also notify. */
export const QUIET_EVENTS = new Set(['rise', 'outofstock', 'removed']);

/** Errors in a row before an "error" event is raised for a product. */
export const PRODUCT_ERROR_EVENT_AT = 3;

/**
 * The 30-day price window used for fake-drop and inflated-"was" signals.
 * hist30: history rows in [now - 30 days, now - 1]. older: rows before now - 30 days (oldest first).
 */
export function priceWindow(hist30, older, now) {
  const recent = hist30.filter((h) => h.price != null);
  const inForce = older.filter((h) => h.price != null).pop();
  const window30 = inForce ? [inForce, ...recent] : recent;
  const oldestT = (older[0] && older[0].t) || (recent[0] && recent[0].t) || now;
  return { window30, histSpanDays: (now - oldestT) / DAY };
}

/** The product page answered 404/410. */
export function onGone(p0, store, status, now) {
  return {
    update: (p) => p && {
      ...p, status: 'gone', lastCheckedAt: now, errorCount: (p.errorCount || 0) + 1,
      lastError: `The product page is gone (HTTP ${status}).`,
    },
    event: p0.status !== 'gone' ? { type: 'gone', productId: p0.id, storeId: store.id, title: p0.title, url: p0.url } : null,
  };
}

/** The page could not be read, or had no price. */
export function onFailure(res, now) {
  const error = res.error || 'No price found on the page.';
  return {
    error,
    update: (x) => x && {
      ...x, status: res.code === 'access' ? 'access' : 'error', lastCheckedAt: now, lastError: error,
      errorCount: (x.errorCount || 0) + 1,
      title: x.title || (res.data && res.data.title) || null,
      image: x.image || (res.data && res.data.image) || null,
    },
  };
}

/** The "can't read a price" event, raised once when a product reaches the error limit. */
export function failureEvent(p, store, error) {
  if (!p || p.errorCount !== PRODUCT_ERROR_EVENT_AT) return null;
  return { type: 'error', productId: p.id, storeId: store.id, title: p.title, url: p.url, note: error };
}

/**
 * A successful reading.
 * Returns the events to raise (without product/store details), the history write, and the product update.
 * last: the newest history row of the product (or null).
 */
export function onReading({ product: p0, store, data: d, via = null, now, window30, histSpanDays, last }) {
  const price = d.price != null ? d.price : null;
  const inStock = d.inStock != null ? d.inStock : null;
  const oldPrice = d.oldPrice != null ? d.oldPrice : null;
  const currency = d.currency || p0.currency || store.currency || null;
  const prev = p0.price != null ? p0.price : null;
  const prevStock = p0.inStock != null ? p0.inStock : null;

  const events = [];
  const flags = { ...(p0.flags || {}) };

  if (price != null && prev != null && Math.abs(price - prev) >= Math.max(0.01, prev * 0.001)) {
    const pct = pctChange(prev, price);
    if (price < prev) {
      const low = window30.length ? window30.reduce((a, b) => (b.price < a.price ? b : a)) : null;
      const fake = !!low && window30.length >= 2 && price >= low.price - 0.005;
      events.push({ type: 'drop', from: prev, to: price, pct, fake, priorLow: low ? low.price : null, priorLowAt: low ? low.t : null });
      flags.fakeDrop = fake;
    } else {
      events.push({ type: 'rise', from: prev, to: price, pct });
      flags.fakeDrop = false;
    }
  }

  // A crossed-out "was" price higher than anything we saw in 30 days.
  if (price != null && oldPrice != null && histSpanDays >= 14 && window30.length) {
    const max30 = Math.max(...window30.map((h) => h.price), price);
    flags.inflatedWas = oldPrice > max30 * 1.02;
    flags.wasMax30 = max30;
  } else {
    flags.inflatedWas = false;
  }

  if (prevStock === false && inStock === true) events.push({ type: 'instock', to: price });
  if (prevStock === true && inStock === false) events.push({ type: 'outofstock', to: price });

  let targetHitAt = p0.targetHitAt || null;
  if (p0.targetPrice != null && price != null) {
    if (price <= p0.targetPrice && !targetHitAt) {
      events.push({ type: 'target', to: price, target: p0.targetPrice, from: prev });
      targetHitAt = now;
    } else if (price > p0.targetPrice) targetHitAt = null;
  }

  // History: one row per day unless something changed.
  const unchanged = last && last.price === price && last.inStock === inStock && (last.oldPrice != null ? last.oldPrice : null) === oldPrice;
  const history = unchanged && sameDay(last.t, now)
    ? { op: 'touch', row: { ...last, seen: now } }
    : { op: 'add', row: { productId: p0.id, t: now, price, oldPrice, inStock, currency } };

  const update = (p) => {
    if (!p) return p;
    const n = {
      ...p, status: 'ok', errorCount: 0, lastError: null, lastCheckedAt: now, lastOkAt: now,
      inStock, oldPrice, currency, source: d.source, via,
      title: p.titleLocked ? p.title : d.title || p.title,
      image: d.image || p.image, sku: d.sku || p.sku || null, gtin: d.gtin || p.gtin || null, brand: d.brand || p.brand || null,
      variants: d.variants ? d.variants.length : 0, targetHitAt, flags,
      firstSeenAt: p.firstSeenAt || now,
    };
    if (price != null) {
      if (p.price != null && Math.abs(price - p.price) >= 0.005) { n.prevPrice = p.price; n.lastChangeAt = now; }
      n.price = price;
      if (p.lowest == null || price < p.lowest) { n.lowest = price; n.lowestAt = now; }
      if (p.highest == null || price > p.highest) { n.highest = price; n.highestAt = now; }
    }
    return n;
  };

  const priceEv = events.find((e) => e.type === 'drop' || e.type === 'rise');
  return {
    events, history, update, currency,
    result: { ok: true, changed: events.length > 0, priceChanged: !!priceEv, from: priceEv ? priceEv.from : null, to: priceEv ? priceEv.to : null },
  };
}

/** Full event record for a reading event, with the product and store details. */
export function readingEvent(e, product, store, currency) {
  return { ...e, productId: product.id, storeId: store.id, storeName: store.name, title: product.title, url: product.url, currency };
}

/** Whether an event should become a notification, from the settings and the product's own choice. */
export function shouldNotify(e, settings, p) {
  if (p && p.notify === 'none') return false;
  const n = settings.notify;
  switch (e.type) {
    case 'drop': return n.drops && Math.abs(e.pct || 0) >= (Number(n.minDropPct) || 0);
    case 'rise': return !!n.rises;
    case 'target': return !!n.target;
    case 'instock': return !!n.stock;
    case 'outofstock': return !!n.outOfStock;
    default: return false;
  }
}

/** A new event record as it is stored (read flag set for quiet types). */
export function newEvent(e, notify, now = Date.now()) {
  return { t: now, read: QUIET_EVENTS.has(e.type) && !notify ? 1 : 0, ...e };
}

/** Title, message and context line for an event (notifications, the web app). */
export function eventText(ev) {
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
