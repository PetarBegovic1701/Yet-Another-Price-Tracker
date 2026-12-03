// Read API: the same records the extension keeps in IndexedDB, as JSON.

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { sql } from '../db.js';

const int = (v, d, max = Infinity) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : d;
};
const notFound = (reply, what) => reply.code(404).send({ error: `${what} not found.` });

export default async function readRoutes(app) {
  app.get('/api/summary', async () => {
    const [counts] = await sql`
      SELECT
        (SELECT count(*) FROM stores WHERE NOT deleted)::int AS stores,
        (SELECT count(*) FROM products WHERE NOT deleted)::int AS products,
        (SELECT count(*) FROM products WHERE NOT deleted AND favorite)::int AS favorites,
        (SELECT count(*) FROM categories WHERE NOT deleted)::int AS categories,
        (SELECT count(*) FROM events WHERE NOT deleted AND NOT read)::int AS unread`;
    const [lastBatch] = await sql`SELECT * FROM batches ORDER BY started_at DESC LIMIT 1`;
    const [lastBackup] = await sql`SELECT * FROM backups WHERE ok ORDER BY finished_at DESC LIMIT 1`;
    return { ...counts, lastBatch: lastBatch || null, lastBackup: lastBackup || null };
  });

  app.get('/api/stores', async () => (await sql`SELECT data FROM stores WHERE NOT deleted ORDER BY data->>'name'`).map((r) => r.data));

  app.get('/api/categories', async (req) => {
    const { store } = req.query;
    const rows = store
      ? await sql`SELECT data FROM categories WHERE NOT deleted AND store_id = ${store} ORDER BY data->>'name'`
      : await sql`SELECT data FROM categories WHERE NOT deleted ORDER BY data->>'name'`;
    return rows.map((r) => r.data);
  });

  app.get('/api/lists', async () => (await sql`SELECT data FROM lists WHERE NOT deleted ORDER BY data->>'name'`).map((r) => r.data));

  app.get('/api/settings', async () => {
    const [row] = await sql`SELECT data FROM settings WHERE id = 'settings' AND NOT deleted`;
    if (!row) return {};
    const { id, ...settings } = row.data;
    return settings;
  });

  // ?store=&list=&category=&favorite=1&status=&q=&limit=&offset=
  app.get('/api/products', async (req) => {
    const q = req.query;
    const limit = int(q.limit, 500, 5000);
    const offset = int(q.offset, 0);
    const rows = await sql`
      SELECT data FROM products
      WHERE NOT deleted
        ${q.store ? sql`AND store_id = ${q.store}` : sql``}
        ${q.list ? sql`AND data->'listIds' ? ${q.list}` : sql``}
        ${q.category ? sql`AND data->'categoryIds' ? ${q.category}` : sql``}
        ${q.favorite === '1' ? sql`AND favorite` : sql``}
        ${q.status ? sql`AND status = ${q.status}` : sql``}
        ${q.q ? sql`AND (title ILIKE ${'%' + q.q + '%'} OR url ILIKE ${'%' + q.q + '%'})` : sql``}
      ORDER BY title NULLS LAST, id
      LIMIT ${limit} OFFSET ${offset}`;
    const products = rows.map((r) => r.data);
    // ?history=<days>: each product gets `recent`, its price points of the last N days
    // plus the one in force at the start (enough for a sparkline).
    const days = int(q.history, 0, 365);
    if (days && products.length) {
      const since = Date.now() - days * 864e5;
      const ids = products.map((p) => p.id);
      const pts = await sql`
        SELECT product_id, json_agg(json_build_object('t', t, 'price', price) ORDER BY t) AS pts
        FROM (
          (SELECT product_id, t, price FROM history WHERE NOT deleted AND product_id IN ${sql(ids)} AND t >= ${since})
          UNION ALL
          (SELECT DISTINCT ON (product_id) product_id, t, price FROM history
           WHERE NOT deleted AND product_id IN ${sql(ids)} AND t < ${since} AND price IS NOT NULL
           ORDER BY product_id, t DESC)
        ) h
        GROUP BY product_id`;
      const by = new Map(pts.map((r) => [r.product_id, r.pts.map((x) => ({ t: Number(x.t), price: x.price == null ? null : Number(x.price) }))]));
      for (const p of products) p.recent = by.get(p.id) || [];
    }
    return products;
  });

  app.get('/api/products/:id', async (req, reply) => {
    const [row] = await sql`SELECT data FROM products WHERE id = ${req.params.id} AND NOT deleted`;
    return row ? row.data : notFound(reply, 'Product');
  });

  // ?from=&to= (ms since epoch). Oldest first, like lib/db.js history().
  app.get('/api/products/:id/history', async (req) => {
    const from = int(req.query.from, 0);
    const to = int(req.query.to, Number.MAX_SAFE_INTEGER);
    const rows = await sql`
      SELECT data FROM history
      WHERE product_id = ${req.params.id} AND NOT deleted AND t BETWEEN ${from} AND ${to}
      ORDER BY t`;
    return rows.map((r) => r.data);
  });

  // ?product=&unread=1&before=<t>&limit=. Newest first.
  app.get('/api/events', async (req) => {
    const q = req.query;
    const limit = int(q.limit, 200, 2000);
    const rows = await sql`
      SELECT data FROM events
      WHERE NOT deleted
        ${q.product ? sql`AND product_id = ${q.product}` : sql``}
        ${q.unread === '1' ? sql`AND NOT read` : sql``}
        ${q.before ? sql`AND t < ${int(q.before, 0)}` : sql``}
      ORDER BY t DESC
      LIMIT ${limit}`;
    return rows.map((r) => r.data);
  });

  // ?product=. Newest first. Each record gets `image`: the URL of its file.
  app.get('/api/shots', async (req) => {
    const rows = await sql`
      SELECT id, data, file FROM shots
      WHERE NOT deleted ${req.query.product ? sql`AND product_id = ${req.query.product}` : sql``}
      ORDER BY t DESC LIMIT 500`;
    return rows.map((r) => ({ ...r.data, image: r.file ? `/api/shots/${encodeURIComponent(r.id)}/image` : null }));
  });

  app.get('/api/shots/:id/image', async (req, reply) => {
    const [row] = await sql`SELECT data, file FROM shots WHERE id = ${req.params.id} AND NOT deleted`;
    if (!row || !row.file) return notFound(reply, 'Screenshot');
    const root = path.resolve(config.shotsDir);
    const abs = path.resolve(root, row.file);
    if (!abs.startsWith(root + path.sep)) return notFound(reply, 'Screenshot');
    try { await stat(abs); } catch { return notFound(reply, 'Screenshot file'); }
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    reply.type(row.data.type || 'image/jpeg');
    return reply.send(createReadStream(abs));
  });
}
