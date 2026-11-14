// IndexedDB storage shared by the background worker, popup and dashboard.
// All extension pages share one origin, so they all see the same database.

const DB_NAME = 'price-tracker';
const DB_VERSION = 2;
let dbp = null;

export function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = req.result;
      const tx = req.transaction;
      // Each step only adds stores, so existing data is kept on upgrade.
      if (e.oldVersion < 1) {
        db.createObjectStore('stores', { keyPath: 'id' });
        const products = db.createObjectStore('products', { keyPath: 'id' });
        products.createIndex('storeId', 'storeId');
        products.createIndex('url', 'url', { unique: true });
        products.createIndex('categoryIds', 'categoryIds', { multiEntry: true });
        const history = db.createObjectStore('history', { keyPath: 'id', autoIncrement: true });
        history.createIndex('productId', 'productId');
        history.createIndex('product_t', ['productId', 't']);
        const cats = db.createObjectStore('categories', { keyPath: 'id' });
        cats.createIndex('storeId', 'storeId');
        const ev = db.createObjectStore('events', { keyPath: 'id', autoIncrement: true });
        ev.createIndex('t', 't');
        ev.createIndex('productId', 'productId');
        ev.createIndex('read', 'read');
      }
      if (e.oldVersion < 2) {
        // "My categories": user-made groups of products (product.listIds).
        db.createObjectStore('lists', { keyPath: 'id' });
        tx.objectStore('products').createIndex('listIds', 'listIds', { multiEntry: true });
        // Page screenshots, saved when a price changes.
        const shots = db.createObjectStore('shots', { keyPath: 'id', autoIncrement: true });
        shots.createIndex('productId', 'productId');
        shots.createIndex('product_t', ['productId', 't']);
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
  const db = await open();
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).put(value);
  await done(tx);
  return value;
}

export async function putMany(store, values) {
  const db = await open();
  const tx = db.transaction(store, 'readwrite');
  const os = tx.objectStore(store);
  for (const v of values) os.put(v);
  await done(tx);
}

export async function add(store, value) {
  const db = await open();
  const tx = db.transaction(store, 'readwrite');
  const key = await reqP(tx.objectStore(store).add(value));
  await done(tx);
  return key;
}

export async function del(store, key) {
  const db = await open();
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).delete(key);
  await done(tx);
}

/** Atomic read-modify-write. fn gets the current record and returns the new one. */
export async function update(store, key, fn) {
  const db = await open();
  const tx = db.transaction(store, 'readwrite');
  const os = tx.objectStore(store);
  const cur = await reqP(os.get(key));
  const next = fn(cur);
  if (next) os.put(next);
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
  for (const k of keys) os.delete(k);
}

export async function deleteProducts(ids) {
  const db = await open();
  const tx = db.transaction(['products', 'history', 'events', 'shots'], 'readwrite');
  for (const id of ids) {
    tx.objectStore('products').delete(id);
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
  const db = await open();
  const tx = db.transaction(['stores', 'categories'], 'readwrite');
  tx.objectStore('stores').delete(storeId);
  for (const c of cats) tx.objectStore('categories').delete(c.id);
  await done(tx);
}

export async function markAllRead() {
  const db = await open();
  const tx = db.transaction('events', 'readwrite');
  const os = tx.objectStore('events');
  const unread = await reqP(os.index('read').getAll(0));
  for (const e of unread) os.put({ ...e, read: 1 });
  await done(tx);
}

export async function pruneEvents(olderThan) {
  const db = await open();
  const tx = db.transaction('events', 'readwrite');
  const keys = await reqP(tx.objectStore('events').index('t').getAllKeys(IDBKeyRange.upperBound(olderThan)));
  for (const k of keys) tx.objectStore('events').delete(k);
  await done(tx);
}

// Stores included in a backup. Screenshots are exported separately (they are large).
const ALL = ['stores', 'products', 'history', 'categories', 'events', 'lists'];

export async function exportAll() {
  const out = {};
  for (const s of ALL) out[s] = await getAll(s);
  return out;
}

export async function importAll(data, { replace = false } = {}) {
  const db = await open();
  const stores = replace ? [...ALL, 'shots'] : ALL;
  const tx = db.transaction(stores, 'readwrite');
  for (const s of stores) {
    const os = tx.objectStore(s);
    if (replace) os.clear();
    if (s !== 'shots') for (const v of data[s] || []) os.put(v);
  }
  await done(tx);
}

export async function clearAll() {
  const db = await open();
  const tx = db.transaction([...ALL, 'shots'], 'readwrite');
  for (const s of [...ALL, 'shots']) tx.objectStore(s).clear();
  await done(tx);
}

/* ---------------- My categories ---------------- */

/** Removes a custom category and takes it off every product. */
export async function deleteList(listId) {
  const db = await open();
  const tx = db.transaction(['lists', 'products'], 'readwrite');
  tx.objectStore('lists').delete(listId);
  const os = tx.objectStore('products');
  const items = await reqP(os.index('listIds').getAll(listId));
  for (const p of items) os.put({ ...p, listIds: (p.listIds || []).filter((x) => x !== listId) });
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
  const db = await open();
  const tx = db.transaction('shots', 'readwrite');
  const idx = tx.objectStore('shots').index('product_t');
  const keys = await reqP(idx.getAllKeys(IDBKeyRange.bound([productId, 0], [productId, Number.MAX_SAFE_INTEGER])));
  const extra = keys.length - Math.max(1, keep);
  for (let i = 0; i < extra; i++) tx.objectStore('shots').delete(keys[i]);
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
