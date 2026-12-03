import test from 'node:test';
import assert from 'node:assert/strict';
import * as rules from '../../lib/rules.js';
import { DAY } from '../../lib/util.js';

const NOW = Date.UTC(2026, 11, 3, 8, 0, 0);
const store = { id: 's1', name: 'Shop', currency: 'EUR' };
const product = (over = {}) => ({ id: 'p1', storeId: 's1', url: 'https://shop/p1', title: 'Laptop', price: 100, inStock: true, flags: {}, ...over });
const reading = (p, data, { window30 = [], histSpanDays = 0, last = null } = {}) =>
  rules.onReading({ product: p, store, data, via: 'fetch', now: NOW, window30, histSpanDays, last });

test('a price drop raises a drop event and updates the product', () => {
  const r = reading(product(), { price: 90, inStock: true, title: 'Laptop' });
  assert.deepEqual(r.events.map((e) => e.type), ['drop']);
  assert.equal(r.events[0].from, 100);
  assert.equal(r.events[0].to, 90);
  assert.equal(r.events[0].fake, false);
  const p = r.update(product());
  assert.equal(p.price, 90);
  assert.equal(p.prevPrice, 100);
  assert.equal(p.lastChangeAt, NOW);
  assert.equal(p.status, 'ok');
  assert.equal(p.via, 'fetch');
  assert.deepEqual(r.result, { ok: true, changed: true, priceChanged: true, from: 100, to: 90 });
});

test('a drop that is not below the 30-day low is a fake drop', () => {
  const window30 = [{ t: NOW - 20 * DAY, price: 85 }, { t: NOW - 5 * DAY, price: 100 }];
  const r = reading(product(), { price: 90 }, { window30, histSpanDays: 25 });
  assert.equal(r.events[0].fake, true);
  assert.equal(r.events[0].priorLow, 85);
  assert.equal(r.update(product()).flags.fakeDrop, true);
});

test('tiny changes below 0.1% are ignored', () => {
  const r = reading(product({ price: 1000 }), { price: 999.5 });
  assert.equal(r.events.length, 0);
});

test('a rise raises a quiet rise event', () => {
  const r = reading(product(), { price: 120 });
  assert.deepEqual(r.events.map((e) => e.type), ['rise']);
  assert.equal(rules.newEvent(r.events[0], false, NOW).read, 1);
  assert.equal(rules.newEvent(r.events[0], true, NOW).read, 0);
});

test('stock changes and target price', () => {
  const back = reading(product({ inStock: false }), { price: 100, inStock: true });
  assert.deepEqual(back.events.map((e) => e.type), ['instock']);

  const p = product({ targetPrice: 95 });
  const hit = reading(p, { price: 94, inStock: true });
  assert.deepEqual(hit.events.map((e) => e.type), ['drop', 'target']);
  assert.equal(hit.update(p).targetHitAt, NOW);

  // Already hit: no second target event. Back above target: reset.
  const again = reading(product({ price: 94, targetPrice: 95, targetHitAt: NOW - DAY }), { price: 93 });
  assert.deepEqual(again.events.map((e) => e.type), ['drop']);
  const above = reading(product({ price: 94, targetPrice: 95, targetHitAt: NOW - DAY }), { price: 99 });
  assert.equal(above.update(product()).targetHitAt, null);
});

test('inflated "was" price needs 14 days of history', () => {
  const window30 = [{ t: NOW - 20 * DAY, price: 100 }];
  const r = reading(product(), { price: 100, oldPrice: 150 }, { window30, histSpanDays: 20 });
  const f = r.update(product()).flags;
  assert.equal(f.inflatedWas, true);
  assert.equal(f.wasMax30, 100);
  const short = reading(product(), { price: 100, oldPrice: 150 }, { window30, histSpanDays: 5 });
  assert.equal(short.update(product()).flags.inflatedWas, false);
});

test('history: same reading on the same day touches the last row, otherwise adds one', () => {
  const last = { id: 'h1', productId: 'p1', t: NOW - 3600e3, price: 100, oldPrice: null, inStock: true };
  const same = reading(product(), { price: 100, inStock: true }, { last });
  assert.equal(same.history.op, 'touch');
  assert.equal(same.history.row.id, 'h1');
  assert.equal(same.history.row.seen, NOW);

  const changed = reading(product(), { price: 90, inStock: true }, { last });
  assert.equal(changed.history.op, 'add');
  assert.deepEqual(changed.history.row, { productId: 'p1', t: NOW, price: 90, oldPrice: null, inStock: true, currency: 'EUR' });

  const nextDay = reading(product(), { price: 100, inStock: true }, { last: { ...last, t: NOW - 2 * DAY } });
  assert.equal(nextDay.history.op, 'add');
});

test('priceWindow keeps the price in force 30 days ago', () => {
  const older = [{ t: NOW - 60 * DAY, price: 80 }, { t: NOW - 40 * DAY, price: 90 }];
  const hist30 = [{ t: NOW - 10 * DAY, price: null }, { t: NOW - 5 * DAY, price: 95 }];
  const { window30, histSpanDays } = rules.priceWindow(hist30, older, NOW);
  assert.deepEqual(window30.map((h) => h.price), [90, 95]);
  assert.equal(Math.round(histSpanDays), 60);
});

test('gone and failure handling', () => {
  const g = rules.onGone(product(), store, 404, NOW);
  assert.equal(g.event.type, 'gone');
  assert.equal(g.update(product()).status, 'gone');
  assert.equal(rules.onGone(product({ status: 'gone' }), store, 404, NOW).event, null);

  const f = rules.onFailure({ error: 'Blocked', code: 'access' }, NOW);
  const p = f.update(product({ errorCount: 2 }));
  assert.equal(p.status, 'access');
  assert.equal(p.errorCount, 3);
  assert.equal(rules.failureEvent(p, store, f.error).type, 'error');
  assert.equal(rules.failureEvent({ ...p, errorCount: 4 }, store, f.error), null);
});

test('shouldNotify follows settings and the product choice', () => {
  const settings = { notify: { drops: true, minDropPct: 5, rises: false, target: true, stock: true, outOfStock: false } };
  assert.equal(rules.shouldNotify({ type: 'drop', pct: -10 }, settings, product()), true);
  assert.equal(rules.shouldNotify({ type: 'drop', pct: -2 }, settings, product()), false);
  assert.equal(rules.shouldNotify({ type: 'drop', pct: -10 }, settings, product({ notify: 'none' })), false);
  assert.equal(rules.shouldNotify({ type: 'rise' }, settings, product()), false);
});
