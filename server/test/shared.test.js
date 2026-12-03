// stableId and extract.js running in Node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stableId, legacyId } from '../../lib/util.js';
import { read } from '../src/extract.js';

test('stableId is deterministic and UUID-shaped', () => {
  const a = stableId('history:12:1700000000000');
  assert.equal(a, stableId('history:12:1700000000000'));
  assert.notEqual(a, stableId('history:13:1700000000000'));
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(legacyId('events', { id: 5, t: 1 }), stableId('events:5:1'));
});

test('extract.js reads a schema.org product page in Node', () => {
  const html = `<html><head><title>Phone X</title>
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Phone X",
    "offers":{"@type":"Offer","price":"499.00","priceCurrency":"EUR","availability":"https://schema.org/OutOfStock"}}</script>
    </head><body><h1>Phone X</h1></body></html>`;
  const r = read('product', html, { url: 'https://shop.example.com/phone-x', selectors: {} });
  assert.equal(r.price, 499);
  assert.equal(r.currency, 'EUR');
  assert.equal(r.inStock, false);
  assert.equal(r.source, 'jsonld');
  assert.equal(r.blocked, false);
  assert.equal(r.pageTitle, 'Phone X');
});

test('extract.js finds product links and the next page in Node', () => {
  const cards = [1, 2, 3, 4, 5].map((i) => `<div class="product-card"><a href="/p/${i}">Item ${i}</a><span class="price">${i}9,99 €</span></div>`);
  const html = `<html><body>${cards.join('')}<a rel="next" href="?page=2">Next</a></body></html>`;
  const r = read('links', html, { url: 'https://shop.example.com/c/phones', domain: 'shop.example.com', selectors: {} });
  assert.equal(r.links.length, 5);
  assert.equal(r.links[0].url, 'https://shop.example.com/p/1');
  assert.equal(r.nextUrl, 'https://shop.example.com/c/phones?page=2');
});

test('extract.js flags bot-check pages', () => {
  const r = read('product', '<html><head><title>Just a moment...</title></head><body></body></html>', { url: 'https://x.example/' });
  assert.equal(r.blocked, true);
});
