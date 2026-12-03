// Import, check batches and backups.

import { uid } from '../../../lib/util.js';
import { config } from '../config.js';
import { sql } from '../db.js';
import { importBackup } from '../importer.js';

const SOURCES = new Set(['extension', 'server']);
const ms = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? new Date(Number(v)) : new Date());

export default async function adminRoutes(app) {
  // Body: the extension's backup JSON. ?mode=merge (default) or ?mode=replace.
  app.post('/api/import', { bodyLimit: config.importLimitMb * 1024 * 1024 }, async (req) => {
    const mode = req.query.mode || 'merge';
    if (mode === 'replace' && req.query.confirm !== 'yes') {
      const err = new Error('Replacing deletes all server data first. Add &confirm=yes to do it.');
      err.statusCode = 400;
      throw err;
    }
    const r = await importBackup(req.body, { mode });
    req.log.info({ device: req.device && req.device.name, ...r }, 'Backup imported');
    return r;
  });

  /* ---------------- Batches (one per check run) ---------------- */

  // Body: { id?, source: 'extension'|'server', reason?, startedAt? (ms) }. Repeating a start is harmless.
  app.post('/api/batches', async (req, reply) => {
    const b = req.body || {};
    const source = b.source || 'extension';
    if (!SOURCES.has(source)) return reply.code(400).send({ error: 'source must be extension or server' });
    const id = String(b.id || uid());
    const [row] = await sql`
      INSERT INTO batches (id, source, reason, started_at)
      VALUES (${id}, ${source}, ${b.reason || null}, ${ms(b.startedAt)})
      ON CONFLICT (id) DO UPDATE SET reason = COALESCE(EXCLUDED.reason, batches.reason)
      RETURNING *`;
    return row;
  });

  // Body: { finishedAt? (ms), summary? }. Marks the batch for the next backup.
  // A batch that was never started (e.g. the start call failed) is created here.
  app.post('/api/batches/:id/finish', async (req) => {
    const b = req.body || {};
    const source = SOURCES.has(b.source) ? b.source : 'extension';
    const [row] = await sql`
      INSERT INTO batches (id, source, reason, started_at, finished_at, summary, backup_status)
      VALUES (${req.params.id}, ${source}, ${b.reason || null}, ${ms(b.startedAt || b.finishedAt)}, ${ms(b.finishedAt)},
              ${b.summary ? sql.json(b.summary) : null}, 'pending')
      ON CONFLICT (id) DO UPDATE SET
        finished_at = EXCLUDED.finished_at,
        summary = COALESCE(EXCLUDED.summary, batches.summary),
        backup_status = CASE WHEN batches.backup_status = 'done' THEN 'done' ELSE 'pending' END
      RETURNING *`;
    return row;
  });

  app.get('/api/batches', async (req) => {
    const limit = Math.min(200, Number.parseInt(req.query.limit, 10) || 50);
    return sql`SELECT * FROM batches ORDER BY started_at DESC LIMIT ${limit}`;
  });

  /* ---------------- Backups ---------------- */

  app.get('/api/backups', async (req) => {
    const limit = Math.min(500, Number.parseInt(req.query.limit, 10) || 100);
    const rows = await sql`SELECT * FROM backups ORDER BY started_at DESC LIMIT ${limit}`;
    const [{ pending }] = await sql`SELECT count(*)::int AS pending FROM batches WHERE backup_status = 'pending'`;
    return { pendingBatches: pending, backups: rows };
  });

  // Asks the backup service for a dump now (it picks it up within BACKUP_POLL_SEC).
  app.post('/api/backups', async () => {
    const [row] = await sql`INSERT INTO backups (kind) VALUES ('manual') RETURNING *`;
    return row;
  });
}
