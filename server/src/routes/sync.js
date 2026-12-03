// Sync routes for the extension, and screenshot image upload.

import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { sql } from '../db.js';
import { pull, push, replaceFinish, replaceStart } from '../sync.js';

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const safe = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '_');

export default async function syncRoutes(app) {
  // Screenshot uploads arrive as raw image bytes.
  app.addContentTypeParser(/^image\/(jpeg|png|webp)$/, { parseAs: 'buffer', bodyLimit: 25 * 1024 * 1024 }, (req, body, done) => done(null, body));

  // ?since=<rev>&limit=
  app.get('/api/sync', async (req) => {
    const since = Number.parseInt(req.query.since, 10) || 0;
    const limit = Number.parseInt(req.query.limit, 10) || 1000;
    return pull(since, limit);
  });

  // Body: { changes: [{ table, id, rev, fields, data }], force? }
  app.post('/api/sync', async (req) => {
    const b = req.body || {};
    const r = await push(b.changes, { force: !!b.force });
    const counts = {};
    for (const x of r.results) counts[x.status] = (counts[x.status] || 0) + 1;
    req.log.info({ device: req.device && req.device.name, ...counts }, 'Sync push');
    return r;
  });

  app.post('/api/sync/replace/start', async (req) => {
    req.log.warn({ device: req.device && req.device.name }, 'Replace from device started');
    return replaceStart();
  });

  app.post('/api/sync/replace/finish', async (req) => {
    const r = await replaceFinish(Number((req.body || {}).since));
    req.log.warn({ device: req.device && req.device.name, ...r }, 'Replace from device finished');
    return r;
  });

  // Body: the image (Content-Type image/jpeg|png|webp). The shot's record must be pushed first.
  app.put('/api/shots/:id/image', async (req, reply) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return reply.code(400).send({ error: 'Send the image bytes with an image/* Content-Type.' });
    const [row] = await sql`SELECT data FROM shots WHERE id = ${req.params.id} AND NOT deleted`;
    if (!row) return reply.code(404).send({ error: 'Push the screenshot record before its image.' });
    const type = req.headers['content-type'].split(';')[0];
    const rel = path.posix.join(safe(row.data.productId), `${safe(req.params.id)}.${EXT[type] || 'bin'}`);
    const abs = path.join(config.shotsDir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs + '.part', req.body);
    await rename(abs + '.part', abs);
    // The update trigger gives the row a new rev, so other devices pull it again with hasImage = true.
    await sql`UPDATE shots SET file = ${rel} WHERE id = ${req.params.id}`;
    return { ok: true, file: rel };
  });
}
