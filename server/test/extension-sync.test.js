// The extension's sync (lib/sync.js + lib/db.js) against a running server.
// chrome.storage is mocked, IndexedDB is fake-indexeddb, HTTP is real.
// Runs only when TEST_DATABASE_URL is set (it DROPS AND RECREATES the public schema).
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const url = process.env.TEST_DATABASE_URL;
const skip = !url && 'set TEST_DATABASE_URL to run';

/** chrome.storage.local in memory (get: key, list of keys, or nothing). */
function mockChrome() {
  const data = {};
  const clone = (v) => (v === undefined ? undefined : structuredClone(v));
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const list = keys == null ? Object.keys(data) : [].concat(keys);
          return Object.fromEntries(list.filter((k) => k in data).map((k) => [k, clone(data[k])]));
        },
        async set(obj) { for (const [k, v] of Object.entries(obj)) data[k] = clone(v); },
      },
    },
  };
  return data;
}

test('extension sync', { skip }, async (t) => {
  const shotsDir = mkdtempSync(path.join(tmpdir(), 'pt-ext-'));
  process.env.DATABASE_URL = url;
  process.env.SHOTS_DIR = shotsDir;
  const store = mockChrome();
  const { sql, migrate } = await import('../src/db.js');
  const { createToken } = await import('../src/auth.js');
  const { buildApp } = await import('../src/app.js');

  await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate({ info: () => {} });
  const { token } = await createToken('ext-test');
  const app = await buildApp({ logger: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); await sql.end(); rmSync(shotsDir, { recursive: true, force: true }); });

  const db = await import('../../lib/db.js');
  const sync = await import('../../lib/sync.js');
  const serverRow = async (table, id) => (await sql`SELECT data, deleted, rev FROM ${sql(table)} WHERE id = ${id}`)[0];
  /** Another device writing to the server (the phone app later). */
  const otherDevice = async (changes) => {
    const r = await fetch(`${base}/api/sync`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ changes }),
    });
    return (await r.json()).results;
  };

  // Data that existed before the server.
  await db.put('stores', { id: 's1', name: 'Shop', domain: 'shop.example' });
  await db.add('products', { id: 'p1', storeId: 's1', url: 'https://shop.example/p1', title: 'Laptop', price: 100, listIds: [], categoryIds: [] });
  const h1 = await db.add('history', { productId: 'p1', t: 1000, price: 100 });
  const shotId = await db.add('shots', { productId: 'p1', t: 1000, type: 'image/jpeg', blob: new Blob(['jpeg!'], { type: 'image/jpeg' }) });
  await chrome.storage.local.set({ settings: { notify: { drops: true, minDropPct: 1 } } });

  await t.test('connect (merge) uploads everything, with the screenshot image', async () => {
    await sync.saveConfig({ url: base, token });
    const r = await sync.connect('merge');
    assert.equal(r.ok, true, r.error);
    assert.equal(r.pushed, 4);
    assert.equal(await db.outboxCount(), 0);
    assert.equal((await serverRow('products', 'p1')).data.title, 'Laptop');
    assert.equal((await serverRow('history', h1)).data.price, 100);
    const [shot] = await sql`SELECT file FROM shots WHERE id = ${shotId}`;
    assert.ok(shot.file, 'image uploaded');
    assert.equal((await serverRow('settings', 'settings')).data.notify.minDropPct, 1);
    const p1 = await db.get('products', 'p1');
    assert.equal(p1._rev, (await serverRow('products', 'p1')).rev, 'local copy knows its server rev');
    assert.equal(store.syncStatus.lastError, null);
  });

  await t.test('a phone edit and a price check at the same time both survive', async () => {
    await sql`UPDATE products SET data = data || '{"targetPrice": 80}' WHERE id = 'p1'`;
    await db.update('products', 'p1', (p) => ({ ...p, price: 90, prevPrice: 100 }));
    const r = await sync.syncNow('test');
    assert.equal(r.ok, true, r.error);
    const local = await db.get('products', 'p1');
    const remote = (await serverRow('products', 'p1')).data;
    assert.equal(local.price, 90);
    assert.equal(local.targetPrice, 80, 'the phone edit reached the extension');
    assert.equal(remote.price, 90);
    assert.equal(remote.targetPrice, 80);
    assert.equal(local._rev, (await serverRow('products', 'p1')).rev);
  });

  await t.test('records made on another device are pulled', async () => {
    await otherDevice([
      { table: 'products', id: 'p2', rev: null, fields: '*', data: { id: 'p2', storeId: 's1', url: 'https://shop.example/p2', title: 'Mouse', listIds: [], categoryIds: [] } },
      { table: 'lists', id: 'l1', rev: null, fields: '*', data: { id: 'l1', name: 'Gifts' } },
    ]);
    const r = await sync.syncNow('test');
    assert.equal(r.pulled >= 2, true);
    assert.equal((await db.get('products', 'p2')).title, 'Mouse');
    assert.equal((await db.get('lists', 'l1')).name, 'Gifts');
    assert.equal(await db.outboxCount(), 0, 'pulled records are not sent back');
  });

  await t.test('a delete on another device removes the product and its rows here', async () => {
    await db.add('history', { productId: 'p2', t: 5, price: 1 });
    await sync.syncNow('test');
    const p2 = await serverRow('products', 'p2');
    await otherDevice([{ table: 'products', id: 'p2', rev: p2.rev, fields: '*', data: null }]);
    await sync.syncNow('test');
    assert.equal(await db.get('products', 'p2'), undefined);
    assert.equal((await db.history('p2')).length, 0, 'history follows the product (server cascade)');
  });

  await t.test('editing a product that was deleted elsewhere: the delete wins', async () => {
    await db.add('products', { id: 'p3', storeId: 's1', url: 'https://shop.example/p3', listIds: [] });
    await sync.syncNow('test');
    const p3 = await serverRow('products', 'p3');
    await otherDevice([{ table: 'products', id: 'p3', rev: p3.rev, fields: '*', data: null }]);
    await db.update('products', 'p3', (p) => ({ ...p, favorite: true }));
    await sync.syncNow('test');
    assert.equal(await db.get('products', 'p3'), undefined);
    assert.equal((await serverRow('products', 'p3')).deleted, true);
  });

  await t.test('a finished check run is reported after its data → backup pending', async () => {
    await db.update('products', 'p1', (p) => ({ ...p, price: 85 }));
    await sync.queueBatch({ id: 'run-42', reason: 'scheduled', startedAt: Date.now() - 5000, finishedAt: Date.now(), total: 1, done: 1, ok: 1 });
    const r = await sync.syncNow('run');
    assert.equal(r.batches, 1);
    const [b] = await sql`SELECT backup_status, summary FROM batches WHERE id = 'run-42'`;
    assert.equal(b.backup_status, 'pending');
    assert.equal(b.summary.done, 1);
    assert.equal((await serverRow('products', 'p1')).data.price, 85);
    assert.deepEqual(store.sync.batches, []);
  });

  await t.test('settings: local changes go up, server changes come down', async () => {
    await chrome.storage.local.set({ settings: { notify: { drops: true, minDropPct: 5 } } });
    await sync.syncNow('test');
    assert.equal((await serverRow('settings', 'settings')).data.notify.minDropPct, 5);
    await sql`UPDATE settings SET data = jsonb_set(data, '{notify,minDropPct}', '7') WHERE id = 'settings'`;
    await sync.syncNow('test');
    assert.equal(store.settings.notify.minDropPct, 7);
  });

  await t.test('same link with another id on both sides is reported as a conflict', async () => {
    await otherDevice([{ table: 'products', id: 'srv-dup', rev: null, fields: '*', data: { id: 'srv-dup', storeId: 's1', url: 'https://shop.example/dup' } }]);
    await db.add('products', { id: 'loc-dup', storeId: 's1', url: 'https://shop.example/dup', listIds: [] });
    const r = await sync.syncNow('test');
    assert.equal(r.ok, true, r.error);
    const st = await sync.status();
    assert.ok(st.conflicts.some((c) => c.id === 'loc-dup' && c.reason === 'url'));
    assert.equal(st.pending, 0, 'a conflict is not retried forever');
    await sync.clearConflicts();
  });

  await t.test('restoring a backup locally replaces the server data', async () => {
    await db.importAll({ stores: [{ id: 'only', name: 'Only store' }], products: [], history: [] }, { replace: true });
    const r = await sync.syncNow('test');
    assert.equal(r.ok, true, r.error);
    assert.equal(r.replaced, true);
    const live = await sql`SELECT id FROM stores WHERE NOT deleted`;
    assert.deepEqual(live.map((x) => x.id), ['only']);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM products WHERE NOT deleted`;
    assert.equal(n, 0);
  });

  await t.test('connect (download) makes this browser a copy of the server', async () => {
    await otherDevice([{ table: 'stores', id: 'srv-store', rev: null, fields: '*', data: { id: 'srv-store', name: 'From server' } }]);
    await db.put('stores', { id: 'local-only', name: 'Local' });
    const r = await sync.connect('download');
    assert.equal(r.ok, true, r.error);
    const ids = (await db.getAll('stores')).map((s) => s.id).sort();
    assert.deepEqual(ids, ['only', 'srv-store']);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM stores WHERE id = 'local-only'`;
    assert.equal(n, 0, 'the local-only store was not uploaded');
  });

  await t.test('an unreachable server is reported, and the outbox waits', async () => {
    await sync.saveConfig({ url: 'http://127.0.0.1:1' });
    await db.put('stores', { id: 'later', name: 'Later' });
    const r = await sync.syncNow('test');
    assert.equal(r.ok, false);
    assert.match(store.syncStatus.lastError, /reach the server/);
    assert.ok((await sync.status()).pending >= 1);
    await sync.saveConfig({ url: base });
    assert.equal((await sync.syncNow('test')).ok, true);
    assert.equal((await serverRow('stores', 'later')).data.name, 'Later');
  });
});
