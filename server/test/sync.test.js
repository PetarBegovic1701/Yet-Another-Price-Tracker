// Sync routes against a real PostgreSQL. Runs only when TEST_DATABASE_URL is set
// (it DROPS AND RECREATES the public schema). See api.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const url = process.env.TEST_DATABASE_URL;
const skip = !url && 'set TEST_DATABASE_URL to run';

test('sync', { skip }, async (t) => {
  const shotsDir = mkdtempSync(path.join(tmpdir(), 'pt-sync-'));
  process.env.DATABASE_URL = url;
  process.env.SHOTS_DIR = shotsDir;
  const { sql, migrate } = await import('../src/db.js');
  const { createToken } = await import('../src/auth.js');
  const { buildApp } = await import('../src/app.js');

  await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate({ info: () => {} });
  const { token } = await createToken('sync-test');
  const app = await buildApp({ logger: false });
  const headers = { authorization: `Bearer ${token}` };
  const req = async (method, u, payload, extra = {}) => {
    const r = await app.inject({ method, url: u, headers: { ...headers, ...extra }, payload });
    assert.ok(r.statusCode < 300, `${method} ${u}: ${r.statusCode} ${r.body}`);
    return r.json();
  };
  const pushOne = async (c, force) => (await req('POST', '/api/sync', { changes: [c], force })).results[0];
  const pullAll = async (since = 0) => {
    const out = [];
    for (let s = since, more = true; more;) {
      const r = await req('GET', `/api/sync?since=${s}&limit=2`);
      out.push(...r.changes);
      ({ more } = r);
      s = r.rev;
    }
    return out;
  };

  t.after(async () => { await app.close(); await sql.end(); rmSync(shotsDir, { recursive: true, force: true }); });

  let p1rev;
  await t.test('push new records, parents first, and pull them back in rev order', async () => {
    const r = await req('POST', '/api/sync', {
      changes: [
        { table: 'history', id: 'h1', rev: null, fields: '*', data: { id: 'h1', productId: 'p1', t: 1, price: 10 } },
        { table: 'products', id: 'p1', rev: null, fields: '*', data: { id: 'p1', storeId: 's1', url: 'https://x/p1', price: 10, targetPrice: null, _rev: 99 } },
        { table: 'stores', id: 's1', rev: null, fields: '*', data: { id: 's1', name: 'Shop' } },
        { table: 'settings', id: 'settings', rev: null, fields: '*', data: { notify: { drops: true } } },
      ],
    });
    assert.deepEqual(r.results.map((x) => [x.table, x.status]), [['history', 'ok'], ['products', 'ok'], ['stores', 'ok'], ['settings', 'ok']]);
    const revs = Object.fromEntries(r.results.map((x) => [x.table, x.rev]));
    assert.ok(revs.settings < revs.stores && revs.stores < revs.products && revs.products < revs.history, 'applied in parent order');
    p1rev = revs.products;

    const changes = await pullAll();
    assert.deepEqual(changes.map((c) => c.table), ['settings', 'stores', 'products', 'history']);
    const p = changes.find((c) => c.id === 'p1');
    assert.equal(p.data._rev, undefined, '_rev is never stored');
    assert.equal(p.rev, p1rev);
  });

  await t.test('no conflict: the client record replaces the server row', async () => {
    const r = await pushOne({ table: 'products', id: 'p1', rev: p1rev, fields: ['price'], data: { id: 'p1', storeId: 's1', url: 'https://x/p1', price: 9 } });
    assert.equal(r.status, 'ok');
    p1rev = r.rev;
  });

  await t.test('conflict: only the client fields are applied over a newer server row', async () => {
    // The phone sets a target price (server-side change, newer than the extension's copy).
    await sql`UPDATE products SET data = data || '{"targetPrice": 8, "favorite": true}' WHERE id = 'p1'`;
    // The extension, still based on p1rev, pushes a new price and status.
    const r = await pushOne({
      table: 'products', id: 'p1', rev: p1rev, fields: ['price', 'status', 'oldNote'],
      data: { id: 'p1', storeId: 's1', url: 'https://x/p1', price: 7, status: 'ok', targetPrice: null },
    });
    assert.equal(r.status, 'merged');
    assert.equal(r.data.price, 7);
    assert.equal(r.data.status, 'ok');
    assert.equal(r.data.targetPrice, 8, 'the phone edit survives');
    assert.equal(r.data.favorite, true);
    assert.equal('oldNote' in r.data, false, 'a field missing from the client record is removed');
    p1rev = r.rev;
  });

  await t.test('conflict with a whole-record change: the client wins', async () => {
    await sql`UPDATE products SET data = data || '{"notes": "server"}' WHERE id = 'p1'`;
    const r = await pushOne({ table: 'products', id: 'p1', rev: p1rev, fields: '*', data: { id: 'p1', storeId: 's1', url: 'https://x/p1', price: 7 } });
    assert.equal(r.status, 'ok');
    const [row] = await sql`SELECT data FROM products WHERE id = 'p1'`;
    assert.equal(row.data.notes, undefined);
    p1rev = r.rev;
  });

  await t.test('url conflict with another product is reported, not applied', async () => {
    const r = await pushOne({ table: 'products', id: 'p9', rev: null, fields: '*', data: { id: 'p9', storeId: 's1', url: 'https://x/p1' } });
    assert.equal(r.status, 'conflict');
    assert.equal(r.reason, 'url');
    assert.equal(r.existingId, 'p1');
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM products WHERE id = 'p9'`;
    assert.equal(n, 0);
  });

  await t.test('deletes win; children of a deleted product are refused', async () => {
    const del = await pushOne({ table: 'products', id: 'p1', rev: p1rev, fields: '*', data: null });
    assert.equal(del.status, 'ok');
    const [row] = await sql`SELECT deleted FROM products WHERE id = 'p1'`;
    assert.equal(row.deleted, true);

    const edit = await pushOne({ table: 'products', id: 'p1', rev: p1rev, fields: ['price'], data: { id: 'p1', url: 'https://x/p1', price: 1 } });
    assert.equal(edit.status, 'deleted', 'the client is told to delete its copy');
    const child = await pushOne({ table: 'history', id: 'h2', rev: null, fields: '*', data: { id: 'h2', productId: 'p1', t: 2, price: 1 } });
    assert.equal(child.status, 'deleted');

    const pulled = (await pullAll(p1rev)).find((c) => c.id === 'p1');
    assert.equal(pulled.deleted, true);
    assert.equal(pulled.data, null);

    // The url is free again for a new product.
    assert.equal((await pushOne({ table: 'products', id: 'p9', rev: null, fields: '*', data: { id: 'p9', storeId: 's1', url: 'https://x/p1' } })).status, 'ok');
  });

  await t.test('force brings a deleted row back (replace flow)', async () => {
    const r = await pushOne({ table: 'products', id: 'p1', rev: null, fields: '*', data: { id: 'p1', storeId: 's1', url: 'https://x/p1-new' } }, true);
    assert.equal(r.status, 'ok');
    const [row] = await sql`SELECT deleted FROM products WHERE id = 'p1'`;
    assert.equal(row.deleted, false);
  });

  await t.test('replace: rows not uploaded after start are deleted', async () => {
    const { since } = await req('POST', '/api/sync/replace/start', {});
    await req('POST', '/api/sync', { force: true, changes: [{ table: 'products', id: 'p1', rev: null, fields: '*', data: { id: 'p1', storeId: 's1', url: 'https://x/p1-new' } }] });
    const r = await req('POST', '/api/sync/replace/finish', { since });
    assert.equal(r.deleted.products, 1, 'p9 was not uploaded');
    assert.equal(r.deleted.stores, 1);
    const live = await sql`SELECT id FROM products WHERE NOT deleted`;
    assert.deepEqual(live.map((x) => x.id), ['p1']);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM settings WHERE NOT deleted`;
    assert.equal(n, 1, 'settings are kept');
  });

  await t.test('screenshot image upload', async () => {
    const r = await pushOne({ table: 'shots', id: 'sh1', rev: null, fields: '*', data: { id: 'sh1', productId: 'p1', t: 5, type: 'image/jpeg' } });
    assert.equal(r.hasImage, false);
    const missing = await app.inject({ method: 'PUT', url: '/api/shots/nope/image', headers: { ...headers, 'content-type': 'image/jpeg' }, payload: Buffer.from('x') });
    assert.equal(missing.statusCode, 404);
    await req('PUT', '/api/shots/sh1/image', Buffer.from('jpeg-bytes'), { 'content-type': 'image/jpeg' });
    const pulled = (await pullAll(r.rev - 1)).filter((c) => c.id === 'sh1').pop();
    assert.equal(pulled.hasImage, true);
    const img = await app.inject({ url: '/api/shots/sh1/image', headers });
    assert.equal(img.body, 'jpeg-bytes');
  });

  await t.test('revs are commit-ordered: a second writer waits for the first', async () => {
    let release;
    const hold = new Promise((r) => { release = r; });
    let aRev;
    const a = sql.begin(async (tx) => {
      [{ rev: aRev }] = await tx`INSERT INTO lists (id, data) VALUES ('la', '{"id":"la"}') RETURNING rev`;
      await hold;
    });
    await new Promise((r) => setTimeout(r, 50));
    const started = Date.now();
    const b = sql`INSERT INTO lists (id, data) VALUES ('lb', '{"id":"lb"}') RETURNING rev`;
    // While A is open, a reader must not see anything above what is committed.
    await new Promise((r) => setTimeout(r, 150));
    const mid = await req('GET', '/api/sync?since=0&limit=2000');
    assert.equal(mid.changes.some((c) => c.id === 'la' || c.id === 'lb'), false);
    release();
    await a;
    const [{ rev: bRev }] = await b;
    assert.ok(Date.now() - started >= 140, 'B waited for A to commit');
    assert.ok(bRev > aRev);
  });

  await t.test('bad pushes are refused', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/sync', headers, payload: { changes: [{ table: 'tokens', id: 'x', data: {} }] } });
    assert.equal(r.statusCode, 400);
  });
});
