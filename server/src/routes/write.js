// Edits from the web app. Each one changes the record on the server; the extension
// pulls it on its next sync (and merges it with its own changes field by field).

import { uid } from '../../../lib/util.js';
import { sql } from '../db.js';
import { deleteProductRows } from '../sync.js';

const LIST_COLORS = ['#2b5fb8', '#1f7a4d', '#b42318', '#9a5b00', '#7a3fb8', '#0f7c8c', '#c2410c', '#6b6b63'];

function bad(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const str = (v, max) => typeof v === 'string' && v.length <= max;

/** Product fields the app may change, with their checks. */
const PRODUCT_FIELDS = {
  targetPrice: (v) => v === null || isNum(v),
  favorite: (v) => typeof v === 'boolean',
  listIds: (v) => Array.isArray(v) && v.length <= 100 && v.every((x) => str(x, 100)),
  notes: (v) => str(v, 5000),
  paused: (v) => typeof v === 'boolean',
  notify: (v) => v === 'default' || v === 'none',
  screenshots: (v) => v === 'default' || v === 'always' || v === 'never',
  title: (v) => str(v, 500) && v.trim().length > 0,
};

export function productPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Send a JSON object.');
  const patch = {};
  for (const [k, v] of Object.entries(body)) {
    const check = PRODUCT_FIELDS[k];
    if (!check) throw bad(`This field can't be changed here: ${k}`);
    if (!check(v)) throw bad(`Invalid value for ${k}.`);
    patch[k] = k === 'title' ? v.trim() : k === 'listIds' ? [...new Set(v)] : v;
  }
  if (!Object.keys(patch).length) throw bad('Nothing to change.');
  // Same as the extension: a new target can be reached again; a title typed by hand is kept on later checks.
  if ('targetPrice' in patch) patch.targetHitAt = null;
  if ('title' in patch) patch.titleLocked = true;
  return patch;
}

export default async function writeRoutes(app) {
  // Body: any of targetPrice, favorite, listIds, notes, paused, notify, screenshots, title.
  app.patch('/api/products/:id', async (req, reply) => {
    const patch = productPatch(req.body);
    const [row] = await sql`
      UPDATE products SET data = data || ${sql.json(patch)}
      WHERE id = ${req.params.id} AND NOT deleted RETURNING data`;
    return row ? row.data : reply.code(404).send({ error: 'Product not found.' });
  });

  // Several products at once. Body: { ids: [...], patch: {...} }
  app.post('/api/products/bulk', async (req) => {
    const { ids, patch: body } = req.body || {};
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000) throw bad('ids must be a list of 1 to 1000 product ids.');
    const patch = productPatch(body);
    const rows = await sql`
      UPDATE products SET data = data || ${sql.json(patch)}
      WHERE id IN ${sql(ids.map(String))} AND NOT deleted RETURNING id`;
    return { updated: rows.length };
  });

  // Adds or removes one of "My categories" on products. Body: { ids, listId, add: true|false }
  app.post('/api/products/lists', async (req) => {
    const { ids, listId, add } = req.body || {};
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || !str(listId, 100)) throw bad('Send ids and listId.');
    const rows = add
      ? await sql`
          UPDATE products SET data = jsonb_set(data, '{listIds}', COALESCE(data->'listIds', '[]'::jsonb) || ${sql.json([listId])})
          WHERE id IN ${sql(ids.map(String))} AND NOT deleted AND NOT COALESCE(data->'listIds', '[]'::jsonb) ? ${listId}
          RETURNING id`
      : await sql`
          UPDATE products SET data = jsonb_set(data, '{listIds}', (data->'listIds') - ${listId})
          WHERE id IN ${sql(ids.map(String))} AND NOT deleted AND data->'listIds' ? ${listId}
          RETURNING id`;
    return { updated: rows.length };
  });

  // Deletes a product with its history, alerts and screenshots (on every device after sync).
  app.delete('/api/products/:id', async (req, reply) => {
    const found = await sql.begin(async (tx) => {
      const rows = await tx`UPDATE products SET deleted = true WHERE id = ${req.params.id} AND NOT deleted RETURNING id`;
      if (rows.length) await deleteProductRows(tx, req.params.id);
      return rows.length > 0;
    });
    return found ? { ok: true } : reply.code(404).send({ error: 'Product not found.' });
  });

  // Body: { ids: [...] } or { all: true }
  app.post('/api/events/read', async (req) => {
    const { ids, all } = req.body || {};
    let rows;
    if (all === true) {
      rows = await sql`UPDATE events SET data = data || '{"read": 1}' WHERE NOT deleted AND NOT read RETURNING id`;
    } else if (Array.isArray(ids) && ids.length && ids.length <= 2000) {
      rows = await sql`UPDATE events SET data = data || '{"read": 1}' WHERE id IN ${sql(ids.map(String))} AND NOT deleted AND NOT read RETURNING id`;
    } else {
      throw bad('Send { ids: [...] } or { all: true }.');
    }
    return { updated: rows.length };
  });

  /* ---------------- My categories ---------------- */

  app.post('/api/lists', async (req) => {
    const name = String((req.body || {}).name || '').trim();
    if (!name || name.length > 100) throw bad('Give the category a name (up to 100 characters).');
    const [dup] = await sql`SELECT data FROM lists WHERE NOT deleted AND lower(data->>'name') = lower(${name})`;
    if (dup) return dup.data;
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM lists WHERE NOT deleted`;
    const color = LIST_COLORS.includes(req.body.color) ? req.body.color : LIST_COLORS[n % LIST_COLORS.length];
    const list = { id: uid(), name, color, createdAt: Date.now() };
    await sql`INSERT INTO lists (id, data) VALUES (${list.id}, ${sql.json(list)})`;
    return list;
  });

  app.patch('/api/lists/:id', async (req, reply) => {
    const b = req.body || {};
    const patch = {};
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name || name.length > 100) throw bad('Give the category a name (up to 100 characters).');
      patch.name = name;
    }
    if (b.color !== undefined) {
      if (!LIST_COLORS.includes(b.color)) throw bad('Unknown color.');
      patch.color = b.color;
    }
    if (!Object.keys(patch).length) throw bad('Nothing to change.');
    const [row] = await sql`UPDATE lists SET data = data || ${sql.json(patch)} WHERE id = ${req.params.id} AND NOT deleted RETURNING data`;
    return row ? row.data : reply.code(404).send({ error: 'Category not found.' });
  });

  // Removes the category and takes it off every product (like the extension's deleteList).
  app.delete('/api/lists/:id', async (req, reply) => {
    const id = req.params.id;
    const found = await sql.begin(async (tx) => {
      const rows = await tx`UPDATE lists SET deleted = true WHERE id = ${id} AND NOT deleted RETURNING id`;
      if (!rows.length) return false;
      await tx`UPDATE products SET data = jsonb_set(data, '{listIds}', (data->'listIds') - ${id}) WHERE NOT deleted AND data->'listIds' ? ${id}`;
      return true;
    });
    return found ? { ok: true } : reply.code(404).send({ error: 'Category not found.' });
  });
}
