// Mobile-app routes: edits, lists, alerts, static files. Runs only when TEST_DATABASE_URL is set
// (it DROPS AND RECREATES the public schema).
import test from 'node:test';
import assert from 'node:assert/strict';

const url = process.env.TEST_DATABASE_URL;
const skip = !url && 'set TEST_DATABASE_URL to run';

test('web app routes', { skip }, async (t) => {
  process.env.DATABASE_URL = url;
  const { sql, migrate } = await import('../src/db.js');
  const { createToken } = await import('../src/auth.js');
  const { buildApp } = await import('../src/app.js');

  await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate({ info: () => {} });
  const { token } = await createToken('phone-test');
  const app = await buildApp({ logger: false });
  const headers = { authorization: `Bearer ${token}` };
  const call = (method, u, payload) => app.inject({ method, url: u, headers, payload });
  const ok = async (method, u, payload) => {
    const r = await call(method, u, payload);
    assert.ok(r.statusCode < 300, `${method} ${u}: ${r.statusCode} ${r.body}`);
    return r.json();
  };
  t.after(async () => { await app.close(); await sql.end(); });

  const now = Date.now();
  await ok('POST', '/api/import', {
    app: 'price-tracker',
    stores: [{ id: 's1', name: 'Shop' }],
    products: [
      { id: 'p1', storeId: 's1', url: 'https://x/p1', title: 'Laptop', price: 90, targetPrice: 95, targetHitAt: now, listIds: ['l1'] },
      { id: 'p2', storeId: 's1', url: 'https://x/p2', title: 'Mouse', price: 20, listIds: [] },
    ],
    history: [
      { id: 'h0', productId: 'p1', t: now - 100 * 864e5, price: 120 },
      { id: 'h1', productId: 'p1', t: now - 10 * 864e5, price: 100 },
      { id: 'h2', productId: 'p1', t: now - 864e5, price: 90 },
    ],
    events: [{ id: 'e1', t: now, type: 'drop', productId: 'p1', read: 0 }, { id: 'e2', t: now, type: 'target', productId: 'p1', read: 0 }],
    lists: [{ id: 'l1', name: 'Gifts', color: '#2b5fb8' }],
    categories: [],
  });

  await t.test('edit a product: allowed fields only, target resets its hit time', async () => {
    const p = await ok('PATCH', '/api/products/p1', { targetPrice: 80, favorite: true, notes: 'wait for sale' });
    assert.equal(p.targetPrice, 80);
    assert.equal(p.targetHitAt, null);
    assert.equal(p.favorite, true);
    assert.equal(p.price, 90, 'other fields stay');
    const titled = await ok('PATCH', '/api/products/p1', { title: '  My laptop ' });
    assert.equal(titled.title, 'My laptop');
    assert.equal(titled.titleLocked, true);
    assert.equal((await call('PATCH', '/api/products/p1', { price: 1 })).statusCode, 400);
    assert.equal((await call('PATCH', '/api/products/p1', { targetPrice: -5 })).statusCode, 400);
    assert.equal((await call('PATCH', '/api/products/p1', { notify: 'loud' })).statusCode, 400);
    assert.equal((await call('PATCH', '/api/products/p1', {})).statusCode, 400);
    assert.equal((await call('PATCH', '/api/products/nope', { favorite: true })).statusCode, 404);
  });

  await t.test('a phone edit is a new rev the extension pulls', async () => {
    const before = await ok('GET', '/api/sync?since=0&limit=2000');
    await ok('PATCH', '/api/products/p2', { paused: true });
    const after = await ok('GET', `/api/sync?since=${before.rev}`);
    assert.deepEqual(after.changes.map((c) => c.id), ['p2']);
    assert.equal(after.changes[0].data.paused, true);
  });

  await t.test('bulk edit and list membership', async () => {
    assert.equal((await ok('POST', '/api/products/bulk', { ids: ['p1', 'p2'], patch: { favorite: false } })).updated, 2);
    assert.equal((await ok('POST', '/api/products/lists', { ids: ['p1', 'p2'], listId: 'l1', add: true })).updated, 1, 'p1 already had it');
    assert.deepEqual((await ok('GET', '/api/products/p2')).listIds, ['l1']);
    assert.equal((await ok('POST', '/api/products/lists', { ids: ['p2'], listId: 'l1', add: false })).updated, 1);
    assert.deepEqual((await ok('GET', '/api/products/p2')).listIds, []);
  });

  await t.test('lists: create (no duplicates), rename, delete takes it off products', async () => {
    const l = await ok('POST', '/api/lists', { name: 'New PC' });
    assert.ok(l.id);
    assert.equal(l.color, '#1f7a4d', 'next color in the palette');
    assert.equal((await ok('POST', '/api/lists', { name: 'new pc' })).id, l.id);
    assert.equal((await ok('PATCH', `/api/lists/${l.id}`, { name: 'Gaming PC' })).name, 'Gaming PC');
    assert.equal((await call('PATCH', `/api/lists/${l.id}`, { color: 'pink' })).statusCode, 400);
    await ok('DELETE', '/api/lists/l1');
    assert.deepEqual((await ok('GET', '/api/products/p1')).listIds, []);
    assert.deepEqual((await ok('GET', '/api/lists')).map((x) => x.name), ['Gaming PC']);
  });

  await t.test('mark alerts read', async () => {
    assert.equal((await ok('POST', '/api/events/read', { ids: ['e1'] })).updated, 1);
    assert.equal((await ok('GET', '/api/summary')).unread, 1);
    assert.equal((await ok('POST', '/api/events/read', { all: true })).updated, 1);
    assert.equal((await ok('GET', '/api/summary')).unread, 0);
    assert.equal((await call('POST', '/api/events/read', {})).statusCode, 400);
  });

  await t.test('products with recent history for sparklines', async () => {
    const [p1] = (await ok('GET', '/api/products?history=30')).filter((p) => p.id === 'p1');
    assert.deepEqual(p1.recent.map((h) => h.price), [120, 100, 90], 'the price in force 30 days ago comes first');
  });

  await t.test('delete a product with its rows', async () => {
    await ok('DELETE', '/api/products/p1');
    assert.equal((await call('GET', '/api/products/p1')).statusCode, 404);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM history WHERE product_id = 'p1' AND NOT deleted`;
    assert.equal(n, 0);
    const [{ e }] = await sql`SELECT count(*)::int AS e FROM events WHERE product_id = 'p1' AND NOT deleted`;
    assert.equal(e, 0);
    assert.equal((await call('DELETE', '/api/products/p1')).statusCode, 404);
  });

  await t.test('the app is served without a token, with a strict CSP', async () => {
    const page = await app.inject({ url: '/' });
    assert.equal(page.statusCode, 200);
    assert.match(page.headers['content-type'], /text\/html/);
    assert.match(page.headers['content-security-policy'], /script-src 'self'/);
    assert.match(page.body, /app\.js/);
    assert.equal((await app.inject({ url: '/app.js' })).statusCode, 200);
    assert.equal((await app.inject({ url: '/manifest.webmanifest' })).headers['content-type'], 'application/manifest+json');
    assert.equal((await app.inject({ url: '/sw.js' })).headers['cache-control'], 'no-cache');
    // Hash routes reload fine; unknown files are 404.
    assert.equal((await app.inject({ url: '/products' })).statusCode, 200);
    assert.equal((await app.inject({ url: '/nope.js' })).statusCode, 404);
  });

  await t.test('only the listed shared files are served, and no path escapes', async () => {
    assert.equal((await app.inject({ url: '/shared/ui/chart.js' })).statusCode, 200);
    assert.equal((await app.inject({ url: '/shared/lib/rules.js' })).statusCode, 200);
    assert.equal((await app.inject({ url: '/shared/lib/db.js' })).statusCode, 404);
    assert.equal((await app.inject({ url: '/shared/server/src/config.js' })).statusCode, 404);
    assert.equal((await app.inject({ url: '/..%2Fserver%2Fsrc%2Fconfig.js' })).statusCode, 404);
    assert.equal((await app.inject({ url: '/../package.json' })).statusCode, 404);
  });

  await t.test('unknown API paths are API errors, not the app', async () => {
    const r = await call('GET', '/api/nothing-here');
    assert.equal(r.statusCode, 404);
    assert.doesNotMatch(r.body, /<html/i);
    assert.equal((await app.inject({ url: '/api/products' })).statusCode, 401);
  });
});
