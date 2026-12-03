// Settings from environment variables (see .env.example at the repository root).

import { fileURLToPath } from 'node:url';

const num = (v, d) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

export const config = {
  databaseUrl: process.env.DATABASE_URL || 'postgres://price_tracker:price_tracker@localhost:5432/price_tracker',
  host: process.env.HOST || '0.0.0.0',
  port: num(process.env.PORT, 8787),
  shotsDir: process.env.SHOTS_DIR || './data/shots',
  backupDir: process.env.BACKUP_DIR || './backups',
  importLimitMb: num(process.env.IMPORT_LIMIT_MB, 512),
  // The web app, and the folder that holds the extension's lib/ and ui/ (shared files).
  webDir: process.env.WEB_DIR || fileURLToPath(new URL('../../web/', import.meta.url)),
  sharedDir: process.env.SHARED_DIR || fileURLToPath(new URL('../../', import.meta.url)),
  backup: {
    // At most one batch backup per this many minutes. Batches that finish in between share the next one.
    minIntervalMin: num(process.env.BACKUP_MIN_INTERVAL_MIN, 30),
    dailyAt: process.env.BACKUP_DAILY_AT || '03:00',
    keepBatch: num(process.env.BACKUP_KEEP_BATCH, 20),
    keepDaily: num(process.env.BACKUP_KEEP_DAILY, 30),
    pollSec: num(process.env.BACKUP_POLL_SEC, 60),
  },
};
