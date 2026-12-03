// IndexedDB storage shared by the background worker, popup and dashboard.
// All extension pages share one origin, so they all see the same database.
//
// Every write also records the changed key in the `outbox` store, in the same
// transaction. The home-server sync reads the outbox, sends the current version
// of each record (or a delete when it is gone) and then clears the entries it sent.

import { uid, legacyId, UUID_STORES } from './util.js';

const DB_NAME = 'price-tracker';
const DB_VERSION = 3;
let dbp = null;

const OUTBOX = 'outbox';
/** Key of the outbox entry that tells the sync to replace the server's data with a full upload. */
export const OUTBOX_RESET = '*reset';

/** Indexes of the stores that are rebuilt with UUID keys in version 3. */
const UUID_STORE_INDEXES = {
  history: [['productId', 'productId'], ['product_t', ['productId', 't']]],
  events: [['t', 't'], ['productId', 'productId'], ['read', 'read']],
  shots: [['productId', 'productId'], ['product_t', ['productId', 't']]],
};

/**
 * Moves an auto-increment store to keyPath 'id' with UUID keys. Old numeric ids get a
 * stable UUID (legacyId), the same one the server gives them when it imports a backup.
 */
function rekeyStore(db, tx, name) {
  const oldName = name + '_v2';
  const old = tx.objectStore(name);
  old.name = oldName;
  const fresh = db.createObjectStore(name, { keyPath: 'id' });
  for (const [index, path] of UUID_STORE_INDEXES[name]) fresh.createIndex(index, path);
  const cur = old.openCursor();
  cur.onsuccess = () => {
    const c = cur.result;
    if (!c) { db.deleteObjectStore(oldName); return; }
    fresh.put({ ...c.value, id: legacyId(name, c.value) });
    c.continue();
  };
}

export function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = req.result;
      const tx = req.transaction;
      // Each step only adds or rebuilds stores, so existing data is kept on upgrade.
      if (e.oldVersion < 1) {
        db.createObjectStore('stores', { keyPath: 'id' });
        const products = db.createObjectStore('products', { keyPath: 'id' });
        products.createIndex('storeId', 'storeId');
        products.createIndex('url', 'url', { unique: true });
        products.createIndex('categoryIds', 'categoryIds', { multiEntry: true });
        const cats = db.createObjectStore('categories', { keyPath: 'id' });
        cats.createIndex('storeId', 'storeId');
      }
      if (e.oldVersion < 2) {
        // "My categories": user-made groups of products (product.listIds).
        db.createObjectStore('lists', { keyPath: 'id' });
        tx.objectStore('products').createIndex('listIds', 'listIds', { multiEntry: true });
      }
      if (e.oldVersion < 3) {
        // history, events and shots: UUID keys instead of auto-increment numbers, so
        // records made in the extension and on the server never collide.
        for (const name of Object.keys(UUID_STORE_INDEXES)) {
          if (db.objectStoreNames.contains(name)) rekeyStore(db, tx, name);
          else {
            const os = db.createObjectStore(name, { keyPath: 'id' });
            for (const [index, path] of UUID_STORE_INDEXES[name]) os.createIndex(index, path);
          }
        }
        // Keys changed since the last sync with the home server.
        db.createObjectStore(OUTBOX, { keyPath: 'k' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); dbp = null; };
      db.onclose = () => { dbp = null; };
      resolve(db);
    };
    req.onerror = () => { dbp = null; reject(req.error); };
  });
  return dbp;
}

const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = (tx) => new Promise((res, rej) => {
  tx.oncomplete = () => res();
  tx.onerror = () => rej(tx.error);
  tx.onabort = () => rej(tx.error || new Error('Transaction aborted'));
});

/** Gives rows of the UUID stores an id: a new one, or the stable one for an old numeric id. */
function withId(store, value) {
  if (!UUID_STORES.has(store) || !value) return value;
  if (value.id == null) return { ...value, id: uid() };
  if (typeof value.id === 'number') return { ...value, id: legacyId(store, value) };
  return value;
}

/**
 * Records in the outbox that `store`/`key` changed. Call inside a transaction that includes OUTBOX.
 * `w` is unique per write, so ackOutbox() can tell a newer change from the one it sent,
 * even within the same millisecond.
 */
function mark(tx, store, key) {
  tx.objectStore(OUTBOX).put({ k: `${store}|${key}`, store, key, t: Date.now(), w: uid() });
}

/** Opens a read-write transaction on the stores plus the outbox. */
async function writeTx(stores) {
  const db = await open();
  return db.transaction([...[].concat(stores), OUTBOX], 'readwrite');
}

export async function get(store, key) {
  const db = await open();
  return reqP(db.transaction(store).objectStore(store).get(key));
}

export async function getAll(store, index, query) {
  const db = await open();
  const os = db.transaction(store).objectStore(store);
  return reqP((index ? os.index(index) : os).getAll(query));
}

export async function getByIndex(store, index, key) {
  const db = await open();
  return reqP(db.transaction(store).objectStore(store).index(index).get(key));
}

export async function count(store, index, query) {
  const db = await open();
  const os = db.transaction(store).objectStore(store);
  return reqP((index ? os.index(index) : os).count(query));
}

export async function put(store, value) {
  const v = withId(store, value);
  const tx = await writeTx(store);
  tx.objectStore(store).put(v);
  mark(tx, store, v.id);
  await done(tx);
  return v;
}

export async function putMany(store, values) {
  const tx = await writeTx(store);
  const os = tx.objectStore(store);
  for (const value of values) {
    const v = withId(store, value);
    os.put(v);
    mark(tx, store, v.id);
  }
  await done(tx);
}

export async function add(store, value) {
  const v = withId(store, value);
  const tx = await writeTx(store);
  const key = await reqP(tx.objectStore(store).add(v));
  mark(tx, store, key);
  await done(tx);
  return key;
}

export async function del(store, key) {
  const tx = await writeTx(store);
  tx.objectStore(store).delete(key);
  mark(tx, store, key);
  await done(tx);
}

/** Atomic read-modify-write. fn gets the current record and returns the new one. */
export async function update(store, key, fn) {
  const tx = await writeTx(store);
  const os = tx.objectStore(store);
  const cur = await reqP(os.get(key));
  const next = fn(cur);
  if (next) { os.put(next); mark(tx, store, key); }
  await done(tx);
  return next;
}

/** Price observations for one product, oldest first. */
export async function history(productId, from = 0, to = Number.MAX_SAFE_INTEGER) {
  const db = await open();
  const idx = db.transaction('history').objectStore('history').index('product_t');
  return reqP(idx.getAll(IDBKeyRange.bound([productId, from], [productId, to])));
}

export async function lastHistory(productId) {
  const db = await open();
  const idx = db.transaction('history').objectStore('history').index('product_t');
  const cur = await reqP(idx.openCursor(IDBKeyRange.bound([productId, 0], [productId, Number.MAX_SAFE_INTEGER]), 'prev'));
  return cur ? cur.value : null;
}

async function deleteByIndex(tx, store, index, key) {
  const idx = tx.objectStore(store).index(index);
  const keys = await reqP(idx.getAllKeys(key));
  const os = tx.objectStore(store);
  for (const k of keys) { os.delete(k); mark(tx, store, k); }
}

export async function deleteProducts(ids) {
  const tx = await writeTx(['products', 'history', 'events', 'shots']);
  for (const id of ids) {
    tx.objectStore('products').delete(id);
    mark(tx, 'products', id);
    await deleteByIndex(tx, 'history', 'productId', id);
    await deleteByIndex(tx, 'events', 'productId', id);
    await deleteByIndex(tx, 'shots', 'productId', id);
  }
  await done(tx);
}

export async function deleteStore(storeId) {
  const products = await getAll('products', 'storeId', storeId);
  await deleteProducts(products.map((p) => p.id));
  const cats = await getAll('categories', 'storeId', storeId);
  const tx = await writeTx(['stores', 'categories']);
  tx.objectStore('stores').delete(storeId);
  mark(tx, 'stores', storeId);
  for (const c of cats) { tx.objectStore('categories').delete(c.id); mark(tx, 'categories', c.id); }
  await done(tx);
}

export async function markAllRead() {
  const tx = await writeTx('events');
  const os = tx.objectStore('events');
  const unread = await reqP(os.index('read').getAll(0));
  for (const e of unread) { os.put({ ...e, read: 1 }); mark(tx, 'events', e.id); }
  await done(tx);
}

export async function pruneEvents(olderThan) {
  const tx = await writeTx('events');
  const keys = await reqP(tx.objectStore('events').index('t').getAllKeys(IDBKeyRange.upperBound(olderThan)));
  for (const k of keys) { tx.objectStore('events').delete(k); mark(tx, 'events', k); }
  await done(tx);
}

// Stores included in a backup. Screenshots are exported separately (they are large).
const ALL = ['stores', 'products', 'history', 'categories', 'events', 'lists'];

export async function exportAll() {
  const out = {};
  for (const s of ALL) out[s] = await getAll(s);
  return out;
}

/** Replaces the outbox with one reset entry: the next sync uploads everything. */
function markReset(tx) {
  const os = tx.objectStore(OUTBOX);
  os.clear();
  os.put({ k: OUTBOX_RESET, store: null, key: null, t: Date.now(), w: uid() });
}

export async function importAll(data, { replace = false } = {}) {
  const stores = replace ? [...ALL, 'shots'] : ALL;
  const tx = await writeTx(stores);
  for (const s of stores) {
    const os = tx.objectStore(s);
    if (replace) os.clear();
    if (s === 'shots') continue;
    for (const value of data[s] || []) {
      const v = withId(s, value);
      os.put(v);
      if (!replace) mark(tx, s, v.id);
    }
  }
  if (replace) markReset(tx);
  await done(tx);
}

export async function clearAll() {
  const tx = await writeTx([...ALL, 'shots']);
  for (const s of [...ALL, 'shots']) tx.objectStore(s).clear();
  markReset(tx);
  await done(tx);
}

/* ---------------- Outbox (home-server sync) ---------------- */

/** Up to `limit` outbox entries, oldest key order. */
export async function outbox(limit = 500) {
  const db = await open();
  return reqP(db.transaction(OUTBOX).objectStore(OUTBOX).getAll(null, limit));
}

export async function outboxCount() {
  return count(OUTBOX);
}

/**
 * Removes sent entries. An entry that changed again after it was read (different `w`)
 * is kept, so that change is sent next time.
 */
export async function ackOutbox(entries) {
  const db = await open();
  const tx = db.transaction(OUTBOX, 'readwrite');
  const os = tx.objectStore(OUTBOX);
  for (const e of entries) {
    const cur = await reqP(os.get(e.k));
    if (cur && cur.w === e.w) os.delete(e.k);
  }
  await done(tx);
}

/* ---------------- My categories ---------------- */

/** Removes a custom category and takes it off every product. */
export async function deleteList(listId) {
  const tx = await writeTx(['lists', 'products']);
  tx.objectStore('lists').delete(listId);
  mark(tx, 'lists', listId);
  const os = tx.objectStore('products');
  const items = await reqP(os.index('listIds').getAll(listId));
  for (const p of items) {
    os.put({ ...p, listIds: (p.listIds || []).filter((x) => x !== listId) });
    mark(tx, 'products', p.id);
  }
  await done(tx);
}

/* ---------------- Screenshots ---------------- */

/** Screenshots of one product, newest first. */
export async function shots(productId) {
  const db = await open();
  const idx = db.transaction('shots').objectStore('shots').index('product_t');
  const rows = await reqP(idx.getAll(IDBKeyRange.bound([productId, 0], [productId, Number.MAX_SAFE_INTEGER])));
  return rows.reverse();
}

/** Keeps the newest `keep` screenshots of a product and deletes the rest. */
export async function pruneShots(productId, keep) {
  const tx = await writeTx('shots');
  const idx = tx.objectStore('shots').index('product_t');
  const keys = await reqP(idx.getAllKeys(IDBKeyRange.bound([productId, 0], [productId, Number.MAX_SAFE_INTEGER])));
  const extra = keys.length - Math.max(1, keep);
  for (let i = 0; i < extra; i++) { tx.objectStore('shots').delete(keys[i]); mark(tx, 'shots', keys[i]); }
  await done(tx);
}

/** Number of screenshots per product id. */
export async function shotCounts() {
  const db = await open();
  const out = new Map();
  await new Promise((res, rej) => {
    const r = db.transaction('shots').objectStore('shots').index('productId').openKeyCursor();
    r.onsuccess = () => {
      const c = r.result;
      if (!c) { res(); return; }
      out.set(c.key, (out.get(c.key) || 0) + 1);
      c.continue();
    };
    r.onerror = () => rej(r.error);
  });
  return out;
}
