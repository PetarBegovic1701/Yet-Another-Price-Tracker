// API against a real PostgreSQL. Runs only when TEST_DATABASE_URL is set,
// because it DROPS AND RECREATES the public schema of that database.
//   docker run -d --name pt-test-pg -e POSTGRES_PASSWORD=test -p 55432:5432 postgres:17-alpine
//   TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const url = process.env.TEST_DATABASE_URL;
const skip = !url && 'set TEST_DATABASE_URL to run';

// A 1x1 JPEG-ish payload; the importer only stores the bytes.
const IMG = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg').toString('base64');
const backup = {
  app: 'price-tracker', version: 2, exportedAt: '2026-12-01T08:00:00Z',
  settings: { schedule: { enabled: true, mode: 'daily', time: '08:00' }, notify: { drops: true } },
  stores: [{ id: 's1', name: 'Shop', domain: 'shop.example', currency: 'EUR' }],
  products: [
    { id: 'p1', storeId: 's1', url: 'https://shop.example/p1', title: 'Laptop', price: 90, favorite: true, listIds: ['l1'], categoryIds: ['c1'], targetPrice: 85 },
    { id: 'p2', storeId: 's1', url: 'https://shop.example/p2', title: 'Mouse', price: 20, favorite: false, listIds: [], categoryIds: [] },
  ],
  history: [
    { id: 1, productId: 'p1', t: 1000, price: 100, inStock: true },
    { id: 2, productId: 'p1', t: 2000, price: 90, inStock: true },
    { id: 3, productId: 'p2', t: 2000, price: 20, inStock: null },
  ],
  categories: [{ id: 'c1', storeId: 's1', url: 'https://shop.example/c/laptops', name: 'Laptops' }],
  events: [{ id: 1, t: 2000, type: 'drop', productId: 'p1', read: 0 }, { id: 2, t: 2100, type: 'rise', productId: 'p2', read: 1 }],
  lists: [{ id: 'l1', name: 'Gift ideas', color: '#2b5fb8' }],
  shots: [{ id: 1, productId: 'p1', t: 2000, type: 'image/jpeg', size: 9, data: IMG }],
};

test('API', { skip }, async (t) => {
  const shotsDir = mkdtempSync(path.join(tmpdir(), 'pt-shots-'));
  process.env.DATABASE_URL = url;
  process.env.SHOTS_DIR = shotsDir;
  const { sql, migrate } = await import('../src/db.js');
  const { createToken, revokeToken } = await import('../src/auth.js');
  const { buildApp } = await import('../src/app.js');
  const { legacyId } = await import('../../lib/util.js');

  await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate({ info: () => {} });
  await migrate({ info: () => {} }); // running twice is harmless
  const { token, id: tokenId } = await createToken('test');
  const app = await buildApp({ logger: false });
  const auth = { authorization: `Bearer ${token}` };
  const get = async (u) => { const r = await app.inject({ method: 'GET', url: u, headers: auth }); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const post = (u, payload) => app.inject({ method: 'POST', url: u, headers: auth, payload });

  t.after(async () => { await app.close(); await sql.end(); rmSync(shotsDir, { recursive: true, force: true }); });

  await t.test('health needs no token; other routes do', async () => {
    assert.equal((await app.inject({ url: '/api/health' })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/products' })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/products', headers: { authorization: 'Bearer nope' } })).statusCode, 401);
  });

  await t.test('import a backup', async () => {
    const bad = await post('/api/import', { app: 'other' });
    assert.equal(bad.statusCode, 400);
    const r = await post('/api/import', backup);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().counts, { stores: 1, products: 2, history: 3, categories: 1, events: 2, lists: 1, shots: 1, settings: 1 });
  });

  await t.test('importing again (merge) does not duplicate', async () => {
    assert.equal((await post('/api/import', backup)).statusCode, 200);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM history`;
    assert.equal(n, 3);
  });

  await t.test('replace needs confirmation', async () => {
    assert.equal((await post('/api/import?mode=replace', backup)).statusCode, 400);
    assert.equal((await post('/api/import?mode=replace&confirm=yes', backup)).statusCode, 200);
  });

  await t.test('read routes', async () => {
    assert.equal((await get('/api/stores')).length, 1);
    assert.deepEqual((await get('/api/products')).map((p) => p.id), ['p1', 'p2']);
    assert.deepEqual((await get('/api/products?favorite=1')).map((p) => p.id), ['p1']);
    assert.deepEqual((await get('/api/products?list=l1')).map((p) => p.id), ['p1']);
    assert.deepEqual((await get('/api/products?category=c1')).map((p) => p.id), ['p1']);
    assert.deepEqual((await get('/api/products?q=mou')).map((p) => p.id), ['p2']);
    assert.equal((await get('/api/products/p1')).targetPrice, 85);
    assert.equal((await app.inject({ url: '/api/products/zzz', headers: auth })).statusCode, 404);

    const hist = await get('/api/products/p1/history');
    assert.deepEqual(hist.map((h) => h.price), [100, 90]);
    assert.equal(hist[0].id, legacyId('history', { id: 1, t: 1000 }), 'same id as the extension upgrade');
    assert.deepEqual((await get('/api/products/p1/history?from=1500')).map((h) => h.price), [90]);

    assert.deepEqual((await get('/api/events')).map((e) => e.type), ['rise', 'drop']);
    assert.deepEqual((await get('/api/events?unread=1')).map((e) => e.type), ['drop']);
    assert.equal((await get('/api/settings')).schedule.time, '08:00');
    assert.equal((await get('/api/lists'))[0].name, 'Gift ideas');
    assert.equal((await get('/api/categories?store=s1')).length, 1);

    const s = await get('/api/summary');
    assert.equal(s.products, 2);
    assert.equal(s.favorites, 1);
    assert.equal(s.unread, 1);
  });

  await t.test('screenshot image is served from disk', async () => {
    const [shot] = await get('/api/shots?product=p1');
    assert.ok(shot.image);
    assert.equal(shot.data, undefined, 'the data URL is not stored');
    const img = await app.inject({ url: shot.image, headers: auth });
    assert.equal(img.statusCode, 200);
    assert.equal(img.headers['content-type'], 'image/jpeg');
    assert.equal(img.body, 'fake-jpeg');
  });

  await t.test('batches: start, finish → pending backup', async () => {
    const start = await post('/api/batches', { id: 'run-1', source: 'extension', reason: 'scheduled', startedAt: 5000 });
    assert.equal(start.statusCode, 200, start.body);
    assert.equal(start.json().backup_status, 'waiting');
    const fin = await post('/api/batches/run-1/finish', { finishedAt: 9000, summary: { done: 3, ok: 3 } });
    assert.equal(fin.json().backup_status, 'pending');
    assert.equal(fin.json().summary.done, 3);
    // Finish without a start creates the batch.
    assert.equal((await post('/api/batches/run-2/finish', {})).json().backup_status, 'pending');
    assert.equal((await post('/api/batches', { source: 'phone' })).statusCode, 400);
    const { pendingBatches } = await get('/api/backups');
    assert.equal(pendingBatches, 2);
  });

  await t.test('rev increases on every change', async () => {
    const { currentRev } = await import('../src/db.js');
    const before = await currentRev();
    await sql`UPDATE products SET data = data || '{"notes":"x"}' WHERE id = 'p2'`;
    const [p2] = await sql`SELECT rev FROM products WHERE id = 'p2'`;
    assert.ok(p2.rev > before);
    assert.equal(await currentRev(), p2.rev);
  });

  await t.test('revoked token stops working', async () => {
    await revokeToken(tokenId);
    assert.equal((await app.inject({ url: '/api/stores', headers: auth })).statusCode, 401);
  });
});
