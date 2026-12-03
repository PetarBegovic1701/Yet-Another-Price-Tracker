// The extension's IndexedDB layer (lib/db.js): version 2 → 3 upgrade and the outbox.
// fake-indexeddb provides indexedDB/IDBKeyRange in Node.
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { legacyId } from '../../lib/util.js';

const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

/** Builds a database exactly as IndexedDB version 2 of the extension created it, with some rows. */
async function makeV2() {
  const open = indexedDB.open('price-tracker', 2);
  open.onupgradeneeded = () => {
    const db = open.result;
    db.createObjectStore('stores', { keyPath: 'id' });
    const products = db.createObjectStore('products', { keyPath: 'id' });
    products.createIndex('storeId', 'storeId');
    products.createIndex('url', 'url', { unique: true });
    products.createIndex('categoryIds', 'categoryIds', { multiEntry: true });
    products.createIndex('listIds', 'listIds', { multiEntry: true });
    const history = db.createObjectStore('history', { keyPath: 'id', autoIncrement: true });
    history.createIndex('productId', 'productId');
    history.createIndex('product_t', ['productId', 't']);
    const cats = db.createObjectStore('categories', { keyPath: 'id' });
    cats.createIndex('storeId', 'storeId');
    const ev = db.createObjectStore('events', { keyPath: 'id', autoIncrement: true });
    ev.createIndex('t', 't');
    ev.createIndex('productId', 'productId');
    ev.createIndex('read', 'read');
    db.createObjectStore('lists', { keyPath: 'id' });
    const shots = db.createObjectStore('shots', { keyPath: 'id', autoIncrement: true });
    shots.createIndex('productId', 'productId');
    shots.createIndex('product_t', ['productId', 't']);
  };
  const db = await req(open);
  const tx = db.transaction(['stores', 'products', 'history', 'events', 'shots'], 'readwrite');
  tx.objectStore('stores').put({ id: 's1', name: 'Shop', domain: 'shop.example' });
  tx.objectStore('products').put({ id: 'p1', storeId: 's1', url: 'https://shop.example/p1', price: 90, listIds: [] });
  tx.objectStore('history').add({ productId: 'p1', t: 1000, price: 100 });
  tx.objectStore('history').add({ productId: 'p1', t: 2000, price: 90 });
  tx.objectStore('events').add({ t: 2000, type: 'drop', productId: 'p1', read: 0 });
  tx.objectStore('shots').add({ productId: 'p1', t: 2000, type: 'image/jpeg', size: 3 });
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  db.close();
}

await makeV2();
const db = await import('../../lib/db.js');

test('upgrade to v3 gives old rows stable UUID keys and keeps indexes', async () => {
  const conn = await db.open();
  assert.equal(conn.version, 3);
  assert.deepEqual([...conn.objectStoreNames].sort(),
    ['categories', 'events', 'history', 'lists', 'outbox', 'products', 'shots', 'stores']);

  const hist = await db.history('p1');
  assert.deepEqual(hist.map((h) => h.price), [100, 90]);
  assert.equal(hist[0].id, legacyId('history', { id: 1, t: 1000 }));
  assert.equal(hist[1].id, legacyId('history', { id: 2, t: 2000 }));
  assert.equal((await db.lastHistory('p1')).price, 90);

  const [ev] = await db.getAll('events', 'productId', 'p1');
  assert.equal(ev.id, legacyId('events', { id: 1, t: 2000 }));
  assert.equal(await db.count('events', 'read', 0), 1);
  assert.equal((await db.shots('p1'))[0].id, legacyId('shots', { id: 1, t: 2000 }));
  assert.equal(await db.outboxCount(), 0, 'the upgrade itself is not a change to sync');
});

test('new rows get random UUIDs; numeric ids from old backups get the stable one', async () => {
  const id = await db.add('history', { productId: 'p1', t: 3000, price: 80 });
  assert.match(id, /^[0-9a-f-]{36}$/);
  await db.putMany('shots', [{ id: 7, productId: 'p1', t: 4000 }]);
  assert.ok(await db.get('shots', legacyId('shots', { id: 7, t: 4000 })));
});

test('writes are recorded in the outbox and acknowledged entries are removed', async () => {
  await db.update('products', 'p1', (p) => ({ ...p, favorite: true }));
  await db.markAllRead();
  const entries = await db.outbox();
  const keys = entries.map((e) => e.k);
  assert.ok(keys.includes('products|p1'));
  assert.ok(keys.some((k) => k.startsWith('events|')));
  assert.ok(keys.some((k) => k.startsWith('history|')));

  // A change after reading the outbox survives the ack.
  await db.update('products', 'p1', (p) => ({ ...p, notes: 'later' }));
  await db.ackOutbox(entries);
  assert.deepEqual((await db.outbox()).map((e) => e.k), ['products|p1']);
});

test('deleting a product marks it and its rows for sync', async () => {
  await db.ackOutbox(await db.outbox());
  await db.deleteProducts(['p1']);
  const keys = (await db.outbox()).map((e) => e.k);
  assert.ok(keys.includes('products|p1'));
  assert.equal(keys.filter((k) => k.startsWith('history|')).length, 3);
  assert.equal(keys.filter((k) => k.startsWith('shots|')).length, 2);
  assert.equal(keys.filter((k) => k.startsWith('events|')).length, 1);
});

test('clearAll and a replacing import leave a single reset entry', async () => {
  await db.clearAll();
  assert.deepEqual((await db.outbox()).map((e) => e.k), [db.OUTBOX_RESET]);
  await db.importAll({ stores: [{ id: 's2' }], history: [{ id: 9, productId: 'x', t: 5 }] }, { replace: true });
  assert.deepEqual((await db.outbox()).map((e) => e.k), [db.OUTBOX_RESET]);
  assert.ok(await db.get('history', legacyId('history', { id: 9, t: 5 })));
});

test('the outbox records which fields changed, and adds them up until sent', async () => {
  await db.ackOutbox(await db.outbox());
  await db.put('products', { id: 'f1', storeId: 's2', url: 'https://f/1', price: 1, favorite: false, listIds: [] });
  await db.ackOutbox(await db.outbox());

  await db.update('products', 'f1', (p) => ({ ...p, favorite: true }));
  await db.update('products', 'f1', (p) => ({ ...p, price: 2 }));
  let [e] = (await db.outbox()).filter((x) => x.k === 'products|f1');
  assert.deepEqual([...e.f].sort(), ['favorite', 'price']);

  // A write that changes nothing adds nothing; _rev never counts as a change.
  await db.ackOutbox(await db.outbox());
  await db.update('products', 'f1', (p) => ({ ...p, _rev: 5 }));
  await db.put('products', await db.get('products', 'f1'));
  assert.equal((await db.outbox()).length, 0);

  // Removing a field counts; a delete is the whole record.
  await db.update('products', 'f1', ({ listIds, ...p }) => p);
  [e] = await db.outbox();
  assert.deepEqual(e.f, ['listIds']);
  await db.del('products', 'f1');
  [e] = await db.outbox();
  assert.equal(e.f, '*');
});

test('applyRemote does not mark, skips records with local changes, and survives a duplicate url', async () => {
  await db.ackOutbox(await db.outbox());
  await db.put('products', { id: 'mine', url: 'https://f/mine', listIds: [] }); // pending local change
  const r = await db.applyRemote([
    { table: 'products', id: 'r1', rev: 10, deleted: false, data: { id: 'r1', url: 'https://f/r1', listIds: [] } },
    { table: 'products', id: 'mine', rev: 11, deleted: false, data: { id: 'mine', url: 'https://f/mine', title: 'server' } },
    { table: 'products', id: 'r2', rev: 12, deleted: false, data: { id: 'r2', url: 'https://f/r1', listIds: [] } },
  ]);
  assert.equal(r.applied, 1);
  assert.equal(r.skipped, 1);
  assert.deepEqual(r.failed.map((f) => [f.id, f.error]), [['r2', 'url']]);
  assert.equal((await db.get('products', 'r1'))._rev, 10);
  assert.equal((await db.get('products', 'mine')).title, undefined, 'the local change is kept');
  assert.deepEqual((await db.outbox()).map((x) => x.k), ['products|mine']);
});
