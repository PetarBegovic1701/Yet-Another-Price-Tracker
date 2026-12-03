// Backup service (its own container, same image as the API).
//
// Every BACKUP_POLL_SEC it:
//   1. runs manual backups asked for with POST /api/backups,
//   2. takes a "batch" dump when check batches finished since the last one
//      (at most one per BACKUP_MIN_INTERVAL_MIN, so a burst of batches shares a dump),
//   3. takes the daily dump at BACKUP_DAILY_AT (local time, set TZ), plus a hard-linked
//      snapshot of the screenshot files,
//   4. deletes the oldest dumps beyond BACKUP_KEEP_BATCH / BACKUP_KEEP_DAILY.
//
// Restore: see server/README.md (pg_restore). Restoring is never done automatically.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { config } from './config.js';
import { migrate, sql } from './db.js';

const run = promisify(execFile);
const cfg = config.backup;
const log = (...a) => console.log(new Date().toISOString(), ...a);

const pad = (n) => String(n).padStart(2, '0');
const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const stamp = (d) => `${localDate(d).replace(/-/g, '')}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

/** Runs pg_dump (custom format) into BACKUP_DIR/<kind>/. Returns { file, size }. */
export async function dump(kind) {
  const dir = path.join(config.backupDir, kind);
  await mkdir(dir, { recursive: true });
  const name = `price-tracker-${stamp(new Date())}.dump`;
  const tmp = path.join(dir, `.${name}.part`);
  try {
    await run('pg_dump', ['--format=custom', '--compress=6', '--no-owner', `--file=${tmp}`, `--dbname=${config.databaseUrl}`],
      { maxBuffer: 16 * 1024 * 1024 });
    await rename(tmp, path.join(dir, name));
  } catch (e) {
    await rm(tmp, { force: true });
    throw new Error(`pg_dump failed: ${(e.stderr || e.message || '').toString().trim().split('\n').slice(-3).join(' ')}`);
  }
  const { size } = await stat(path.join(dir, name));
  return { file: path.posix.join(kind, name), size };
}

/** Takes one backup and records it in the backups table. Returns the row. */
async function backup(kind, existingId = null) {
  const [row] = existingId
    ? await sql`UPDATE backups SET started_at = now() WHERE id = ${existingId} RETURNING *`
    : await sql`INSERT INTO backups (kind) VALUES (${kind}) RETURNING *`;
  try {
    const { file, size } = await dump(kind);
    const [done] = await sql`UPDATE backups SET finished_at = now(), ok = true, file = ${file}, size_bytes = ${size} WHERE id = ${row.id} RETURNING *`;
    log(`Backup ${kind} ok: ${file} (${Math.round(size / 1024)} KB)`);
    return done;
  } catch (e) {
    const [failed] = await sql`UPDATE backups SET finished_at = now(), ok = false, error = ${e.message} WHERE id = ${row.id} RETURNING *`;
    log(`Backup ${kind} FAILED: ${e.message}`);
    return failed;
  }
}

/** Hard-linked copy of the screenshot folder: unchanged files take no extra space. */
async function snapshotShots(day) {
  if (!existsSync(config.shotsDir)) return;
  const root = path.join(config.backupDir, 'shots');
  await mkdir(root, { recursive: true });
  const prev = (await readdir(root)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d !== day).sort().pop();
  const args = ['-a', '--delete'];
  if (prev) args.push(`--link-dest=${path.resolve(root, prev)}`);
  args.push(path.resolve(config.shotsDir) + '/', path.join(root, day) + '/');
  try {
    await run('rsync', args);
    log(`Screenshot snapshot ok: shots/${day}`);
  } catch (e) {
    log(`Screenshot snapshot FAILED: ${(e.stderr || e.message || '').toString().trim()}`);
  }
}

async function manualRequests() {
  const rows = await sql`SELECT id FROM backups WHERE kind = 'manual' AND finished_at IS NULL ORDER BY id`;
  for (const r of rows) await backup('manual', r.id);
}

async function batchBackup() {
  const pending = await sql`SELECT id FROM batches WHERE backup_status = 'pending'`;
  if (!pending.length) return;
  const [last] = await sql`SELECT started_at FROM backups WHERE kind = 'batch' ORDER BY started_at DESC LIMIT 1`;
  if (last && Date.now() - last.started_at.getTime() < cfg.minIntervalMin * 60_000) return;
  const b = await backup('batch');
  // Only the batches seen before the dump started are covered by it.
  if (b.ok) await sql`UPDATE batches SET backup_status = 'done', backup_id = ${b.id} WHERE id IN ${sql(pending.map((p) => p.id))}`;
}

async function dailyBackup() {
  const now = new Date();
  const [h, m] = cfg.dailyAt.split(':').map(Number);
  if (now.getHours() * 60 + now.getMinutes() < h * 60 + (m || 0)) return;
  const day = localDate(now);
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const rows = await sql`SELECT ok, started_at FROM backups WHERE kind = 'daily' AND started_at >= ${startOfDay} ORDER BY started_at DESC`;
  if (rows.some((r) => r.ok)) return;
  // A failed attempt is retried after an hour.
  if (rows[0] && now - rows[0].started_at < 3600_000) return;
  const b = await backup('daily');
  if (b.ok) await snapshotShots(day);
}

/** Deletes the oldest successful dumps beyond the keep count of each kind. */
async function prune() {
  for (const [kind, keep] of [['batch', cfg.keepBatch], ['manual', cfg.keepBatch], ['daily', cfg.keepDaily]]) {
    const old = await sql`
      SELECT id, file FROM backups WHERE kind = ${kind} AND ok AND removed_at IS NULL
      ORDER BY started_at DESC OFFSET ${Math.max(1, keep)}`;
    for (const r of old) {
      await rm(path.join(config.backupDir, r.file), { force: true });
      await sql`UPDATE backups SET removed_at = now() WHERE id = ${r.id}`;
      log(`Removed old backup ${r.file}`);
    }
  }
  const root = path.join(config.backupDir, 'shots');
  if (existsSync(root)) {
    const days = (await readdir(root)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    for (const d of days.slice(0, Math.max(0, days.length - Math.max(1, cfg.keepDaily)))) {
      await rm(path.join(root, d), { recursive: true, force: true });
      log(`Removed old screenshot snapshot shots/${d}`);
    }
  }
}

export async function cycle() {
  await manualRequests();
  await batchBackup();
  await dailyBackup();
  await prune();
}

// Started directly (not imported by a test): run the loop.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  log(`Backup service: daily at ${cfg.dailyAt}, batch dumps at most every ${cfg.minIntervalMin} min, keep ${cfg.keepBatch} batch / ${cfg.keepDaily} daily.`);
  for (;;) {
    try {
      await migrate({ info: log });
      break;
    } catch (e) {
      log(`Waiting for the database: ${e.message}`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; log(`${sig}: stopping after this cycle`); });
  while (!stopping) {
    try { await cycle(); } catch (e) { log(`Backup cycle error: ${e.message}`); }
    for (let i = 0; i < cfg.pollSec && !stopping; i++) await new Promise((r) => setTimeout(r, 1000));
  }
  await sql.end({ timeout: 5 });
}
