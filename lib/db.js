// IndexedDB storage shared by the background worker, popup and dashboard.
// All extension pages share one origin, so they all see the same database.
//
// Every write also records the changed key (and which fields changed) in the
// `outbox` store, in the same transaction. The home-server sync (lib/sync.js) reads
// the outbox, sends the current version of each record (or a delete when it is gone)
// and then clears the entries it sent. Records pulled from the server carry `_rev`,
// the server version they are based on.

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

/** Stores that sync with the home server. */
export const SYNC_STORES = ['stores', 'products', 'history', 'categories', 'events', 'lists', 'shots'];

/** Union of two field lists; '*' (whole record) absorbs everything. */
function mergeFields(a, b) {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (a === '*' || b === '*') return '*';
  return [...new Set([...a, ...b])];
}

/** Top-level fields that differ between two versions of a record ('*' for a new record). */
function diff(cur, next) {
  if (!cur) return '*';
  const out = [];
  for (const k of new Set([...Object.keys(cur), ...Object.keys(next)])) {
    if (k === '_rev') continue;
    const a = cur[k];
    const b = next[k];
    if (a === b) continue;
    if (a instanceof Blob || b instanceof Blob) { out.push(k); continue; }
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push(k);
  }
  return out;
}

// Per transaction: outbox key -> { f: fields, entry: written entry or null }.
const pendingMarks = new WeakMap();

function writeMark(os, st) {
  st.entry = { k: st.k, store: st.store, key: st.key, t: Date.now(), w: uid(), f: st.f };
  os.put(st.entry);
}

/**
 * Records in the outbox that `store`/`key` changed (`fields`: list of changed fields, or '*').
 * Call inside a transaction that includes OUTBOX. Fields add up until the entry is sent.
 * `w` is unique per write, so ackPushed() can tell a newer change from the one it sent,
 * even within the same millisecond.
 */
function mark(tx, store, key, fields = '*') {
  if (Array.isArray(fields) && !fields.length) return;
  let m = pendingMarks.get(tx);
  if (!m) { m = new Map(); pendingMarks.set(tx, m); }
  const k = `${store}|${key}`;
  const os = tx.objectStore(OUTBOX);
  let st = m.get(k);
  if (st) {
    st.f = mergeFields(st.f, fields);
    if (st.entry) writeMark(os, st);
    return;
  }
  st = { k, store, key, f: fields, entry: null };
  m.set(k, st);
  const r = os.get(k);
  r.onsuccess = () => {
    st.f = mergeFields(r.result ? r.result.f || '*' : undefined, st.f);
    writeMark(os, st);
  };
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
  const os = tx.objectStore(store);
  const cur = await reqP(os.get(v.id));
  os.put(v);
  mark(tx, store, v.id, diff(cur, v));
  await done(tx);
  return v;
}

export async function putMany(store, values) {
  const tx = await writeTx(store);
  const os = tx.objectStore(store);
  for (const value of values) {
    const v = withId(store, value);
    const cur = await reqP(os.get(v.id));
    os.put(v);
    mark(tx, store, v.id, diff(cur, v));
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
  if (next) { os.put(next); mark(tx, store, key, diff(cur, next)); }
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

async function deleteByIndex(tx, store, index, key, track = true) {
  const idx = tx.objectStore(store).index(index);
  const keys = await reqP(idx.getAllKeys(key));
  const os = tx.objectStore(store);
  for (const k of keys) { os.delete(k); if (track) mark(tx, store, k); }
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
  for (const e of unread) { os.put({ ...e, read: 1 }); mark(tx, 'events', e.id, ['read']); }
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

/** Replaces the outbox with one reset entry: the next sync replaces the server's data with a full upload. */
function markReset(tx) {
  const os = tx.objectStore(OUTBOX);
  os.clear();
  os.put({ k: OUTBOX_RESET, store: null, key: null, t: Date.now(), w: uid(), f: '*' });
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

/* ---------------- Outbox and home-server sync ---------------- */

/** Up to `limit` outbox entries in key order (the reset entry, if any, comes first). */
export async function outbox(limit = 500) {
  const db = await open();
  return reqP(db.transaction(OUTBOX).objectStore(OUTBOX).getAll(null, limit));
}

export async function outboxCount() {
  return count(OUTBOX);
}

/** Removes entries that have not changed since they were read (same `w`). */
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

/** Asks the next sync to replace the server's data with everything in this browser. */
export async function requestFullUpload() {
  const tx = await writeTx([]);
  markReset(tx);
  await done(tx);
}

/** Marks every record of every synced store as changed (whole record), and removes the reset entry. */
export async function markAll() {
  const tx = await writeTx(SYNC_STORES);
  const os = tx.objectStore(OUTBOX);
  os.delete(OUTBOX_RESET);
  let n = 0;
  for (const s of SYNC_STORES) {
    for (const key of await reqP(tx.objectStore(s).getAllKeys())) {
      os.put({ k: `${s}|${key}`, store: s, key, t: Date.now(), w: uid(), f: '*' });
      n++;
    }
  }
  await done(tx);
  return n;
}

/** Empties every store and the outbox, without asking for an upload (used before downloading from the server). */
export async function clearLocal() {
  const tx = await writeTx(SYNC_STORES);
  for (const s of [...SYNC_STORES, OUTBOX]) tx.objectStore(s).clear();
  await done(tx);
}

/** Puts a record, turning a failed request (e.g. a duplicate url) into a returned error instead of an abort. */
function softPut(os, value) {
  return new Promise((resolve) => {
    const r = os.put(value);
    r.onsuccess = () => resolve(null);
    r.onerror = (e) => { e.preventDefault(); e.stopPropagation(); resolve(r.error || new Error('put failed')); };
  });
}

/**
 * Applies records pulled from the server, without marking them for upload.
 * changes: [{ table, id, rev, deleted, data, blob? }]. A record with a pending local change is skipped:
 * the local change is pushed next, and the server merges it.
 * Returns { applied, skipped, failed: [{ table, id, error }] }.
 */
export async function applyRemote(changes) {
  const out = { applied: 0, skipped: 0, failed: [] };
  if (!changes.length) return out;
  const stores = [...new Set(changes.map((c) => c.table))].filter((t) => SYNC_STORES.includes(t));
  if (!stores.length) return out;
  const tx = await writeTx(stores);
  const ob = tx.objectStore(OUTBOX);
  for (const c of changes) {
    if (!stores.includes(c.table)) continue;
    if (await reqP(ob.get(`${c.table}|${c.id}`))) { out.skipped++; continue; }
    const os = tx.objectStore(c.table);
    if (c.deleted || !c.data) {
      os.delete(c.id);
      out.applied++;
      continue;
    }
    let rec = { ...c.data, id: c.id, _rev: c.rev };
    if (c.table === 'shots') {
      const cur = await reqP(os.get(c.id));
      const blob = c.blob || (cur && cur.blob) || null;
      rec = { ...rec, blob, remoteImage: !blob && !!c.hasImage };
    }
    const err = await softPut(os, rec);
    if (err) out.failed.push({ table: c.table, id: c.id, error: err.name === 'ConstraintError' ? 'url' : err.message });
    else out.applied++;
  }
  await done(tx);
  return out;
}

/**
 * Records the server's answer to a push. sent: [{ entry, change }], results in the same order.
 *   ok       the server has our record: remember its rev (the base of later changes)
 *   merged   the server combined our fields with newer ones: take its record, unless we changed it again
 *            (then keep the old base, so the next push merges again)
 *   deleted  the server deleted it: delete our copy (and a product's rows)
 *   conflict not applied (e.g. the url belongs to another product): stop sending it
 * Outbox entries are removed only if they did not change again meanwhile.
 * Returns the conflicts.
 */
export async function ackPushed(sent, results) {
  const stores = [...new Set(sent.map((s) => s.entry.store))];
  if (stores.includes('products')) stores.push('history', 'events', 'shots');
  const tx = await writeTx([...new Set(stores)]);
  const ob = tx.objectStore(OUTBOX);
  const conflicts = [];
  for (let i = 0; i < sent.length; i++) {
    const { entry } = sent[i];
    const r = results[i];
    if (!r) continue;
    const cur = await reqP(ob.get(entry.k));
    const changedAgain = !cur || cur.w !== entry.w;
    const os = tx.objectStore(entry.store);
    if (r.status === 'deleted') {
      os.delete(entry.key);
      if (entry.store === 'products') {
        for (const s of ['history', 'events', 'shots']) await deleteByIndex(tx, s, 'productId', entry.key, false);
      }
      if (cur) ob.delete(entry.k);
      continue;
    }
    if (r.status === 'conflict') {
      conflicts.push({ ...r, t: Date.now() });
      if (cur) ob.delete(entry.k);
      continue;
    }
    const rec = await reqP(os.get(entry.key));
    if (rec) {
      if (r.status === 'merged' && !changedAgain) {
        const merged = { ...r.data, id: entry.key, _rev: r.rev };
        if (entry.store === 'shots') merged.blob = rec.blob;
        await softPut(os, merged);
      } else if (r.status === 'ok' || !changedAgain) {
        os.put({ ...rec, _rev: r.rev });
      }
    }
    if (!changedAgain) ob.delete(entry.k);
  }
  await done(tx);
  return conflicts;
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
    mark(tx, 'products', p.id, ['listIds']);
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
