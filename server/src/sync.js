// Two-way sync with the extension.
//
// Pull: rows with rev > since, in rev order (revs are commit-ordered, see migration 002).
// Push: the client sends records from its outbox. Each has:
//   table, id, rev   the server rev the client's copy is based on (null if never synced)
//   fields           the fields the client changed since then, or '*' (whole record)
//   data             the record, or null when the client deleted it
// Rules:
//   - no server row                         → insert
//   - server row not changed since `rev`    → client record replaces it
//   - server row changed since (conflict)   → only the client's changed fields are applied
//                                             ('*' means the client record wins as a whole)
//   - client delete                         → tombstone (a delete wins)
//   - server row deleted, client changed it → stays deleted; the client is told to delete
//   - history/events/shots of a deleted product are refused the same way
//   - `force` (replace flow)                → client record wins, even over a tombstone

import { SYNCED, sql } from './db.js';

/** Order in which pushed records are applied, so parents come before children. */
const ORDER = ['settings', 'stores', 'lists', 'categories', 'products', 'history', 'events', 'shots'];
const CHILD_TABLES = new Set(['history', 'events', 'shots']);
const PULL_MAX = 2000;

const strip = ({ _rev, ...rest }) => rest;

/** Changes after `since`, oldest first. `more` tells the client to ask again from `rev`. */
export async function pull(since = 0, limit = 1000) {
  const lim = Math.max(1, Math.min(PULL_MAX, limit));
  const union = SYNCED.map((t) => `
    SELECT '${t}' AS t, id, rev, deleted, ${t === 'shots' ? 'data, (file IS NOT NULL) AS has_image' : 'data, NULL::boolean AS has_image'}
    FROM ${t} WHERE rev > $1`).join(' UNION ALL ');
  const rows = await sql.unsafe(`${union} ORDER BY rev LIMIT $2`, [since, lim + 1]);
  const more = rows.length > lim;
  const page = more ? rows.slice(0, lim) : rows;
  return {
    rev: page.length ? page[page.length - 1].rev : since,
    more,
    changes: page.map((r) => ({
      table: r.t, id: r.id, rev: r.rev, deleted: r.deleted,
      data: r.deleted ? null : r.data,
      ...(r.t === 'shots' ? { hasImage: r.has_image } : {}),
    })),
  };
}

function bad(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function validate(changes) {
  if (!Array.isArray(changes)) throw bad('changes must be an array');
  if (changes.length > 2000) throw bad('At most 2000 changes per request.');
  for (const c of changes) {
    if (!c || !SYNCED.includes(c.table)) throw bad(`Unknown table: ${c && c.table}`);
    if (c.id == null || String(c.id).length > 200) throw bad('Every change needs an id.');
    if (c.data != null && (typeof c.data !== 'object' || Array.isArray(c.data))) throw bad('data must be an object or null');
    if (c.fields !== '*' && c.fields != null && !Array.isArray(c.fields)) throw bad('fields must be "*" or a list');
  }
}

/** A deleted product takes its history, alerts and screenshots with it (as tombstones every device pulls). */
export async function deleteProductRows(tx, productId) {
  for (const t of CHILD_TABLES) {
    await tx`UPDATE ${tx(t)} SET deleted = true WHERE product_id = ${productId} AND NOT deleted`;
  }
}

/** Applies one change inside a transaction. Returns the result for the client. */
async function applyOne(tx, c, force) {
  const id = String(c.id);
  const t = c.table;
  const [cur] = await tx`SELECT data, rev, deleted FROM ${tx(t)} WHERE id = ${id} FOR UPDATE`;

  // Client delete: tombstone (nothing to do if the server never had it).
  if (c.data == null) {
    if (!cur) return { table: t, id, status: 'ok', rev: null };
    if (cur.deleted) return { table: t, id, status: 'ok', rev: cur.rev };
    const [row] = await tx`UPDATE ${tx(t)} SET deleted = true WHERE id = ${id} RETURNING rev`;
    if (t === 'products') await deleteProductRows(tx, id);
    return { table: t, id, status: 'ok', rev: row.rev };
  }

  const data = { ...strip(c.data), id };

  if (!force) {
    if (cur && cur.deleted) return { table: t, id, status: 'deleted', rev: cur.rev };
    if (CHILD_TABLES.has(t) && data.productId != null) {
      const [p] = await tx`SELECT deleted FROM products WHERE id = ${String(data.productId)}`;
      if (p && p.deleted) return { table: t, id, status: 'deleted', rev: null };
    }
  }

  let next = data;
  let status = 'ok';
  const base = Number.isFinite(c.rev) ? c.rev : null;
  if (cur && !cur.deleted && !force && (base == null || cur.rev > base) && Array.isArray(c.fields)) {
    // Conflict: someone else changed the row since the client's copy. Apply only the client's fields.
    next = { ...cur.data, id };
    for (const f of c.fields) {
      if (f === '_rev' || f === 'id') continue;
      if (Object.prototype.hasOwnProperty.call(data, f)) next[f] = data[f];
      else delete next[f];
    }
    status = 'merged';
  }

  const json = sql.json(next);
  const [row] = cur
    ? await tx`UPDATE ${tx(t)} SET data = ${json}, deleted = false WHERE id = ${id} RETURNING rev, data`
    : await tx`INSERT INTO ${tx(t)} (id, data) VALUES (${id}, ${json}) RETURNING rev, data`;
  const out = { table: t, id, status, rev: row.rev };
  if (status === 'merged') out.data = row.data;
  if (t === 'shots') {
    const [f] = await tx`SELECT file IS NOT NULL AS has FROM shots WHERE id = ${id}`;
    out.hasImage = f.has;
  }
  return out;
}

/** Applies pushed changes in one transaction. Each change gets a result, in the order sent. */
export async function push(changes, { force = false } = {}) {
  validate(changes);
  const indexed = changes.map((c, i) => ({ c, i })).sort((a, b) => ORDER.indexOf(a.c.table) - ORDER.indexOf(b.c.table));
  const results = new Array(changes.length);
  await sql.begin(async (tx) => {
    for (const { c, i } of indexed) {
      try {
        results[i] = await tx.savepoint((sp) => applyOne(sp, c, force));
      } catch (e) {
        if (e.code !== '23505') throw e; // unique violation: products.url used by another product
        const [other] = c.table === 'products' && c.data && c.data.url
          ? await tx`SELECT id FROM products WHERE url = ${c.data.url} AND NOT deleted`
          : [];
        results[i] = { table: c.table, id: String(c.id), status: 'conflict', reason: 'url', existingId: other ? other.id : null };
      }
    }
  });
  return { results };
}

/** Start of "replace the server with this browser": remember the current rev. */
export async function replaceStart() {
  const [{ rev }] = await sql`SELECT last_value AS rev FROM change_rev`;
  return { since: Number(rev) };
}

/**
 * End of the replace flow: every live row the client did not upload since `since` is deleted.
 * Settings are kept (the client uploads its own anyway).
 */
export async function replaceFinish(since) {
  if (!Number.isFinite(since)) throw bad('since must be a number');
  const counts = {};
  await sql.begin(async (tx) => {
    for (const t of SYNCED) {
      if (t === 'settings') continue;
      const rows = await tx`UPDATE ${tx(t)} SET deleted = true WHERE NOT deleted AND rev <= ${since} RETURNING id`;
      counts[t] = rows.length;
    }
  });
  return { deleted: counts };
}
