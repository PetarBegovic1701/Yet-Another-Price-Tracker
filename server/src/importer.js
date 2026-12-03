// Imports a backup made with the extension (Dashboard → Settings → Backup → Download backup).

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { legacyId, UUID_STORES } from '../../lib/util.js';
import { config } from './config.js';
import { sql, upsert, SYNCED } from './db.js';

const TABLES = ['stores', 'products', 'history', 'categories', 'events', 'lists'];
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** Same id rule as the extension's IndexedDB upgrade (lib/db.js), so both sides agree. */
function withId(table, row) {
  if (UUID_STORES.has(table) && typeof row.id === 'number') return { ...row, id: legacyId(table, row) };
  return row;
}

/** Writes a data: URL to SHOTS_DIR/<productId>/<id>.<ext>. Returns the relative path, or null. */
async function saveShotImage(shot, dataUrl) {
  const m = /^data:(image\/[a-z+.-]+);base64,(.*)$/s.exec(dataUrl || '');
  if (!m) return null;
  const safe = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '_');
  const rel = path.posix.join(safe(shot.productId), `${safe(shot.id)}.${EXT[m[1]] || 'bin'}`);
  const abs = path.join(config.shotsDir, rel);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, Buffer.from(m[2], 'base64'));
  return rel;
}

export function validateBackup(data) {
  if (!data || typeof data !== 'object' || data.app !== 'price-tracker') {
    throw Object.assign(new Error('This is not a Price Tracker backup.'), { statusCode: 400 });
  }
}

/**
 * mode 'replace': the server's data becomes exactly the backup (rows not in it are deleted for good).
 * mode 'merge': records in the backup are added or replaced; everything else stays.
 */
export async function importBackup(data, { mode = 'merge' } = {}) {
  validateBackup(data);
  if (!['merge', 'replace'].includes(mode)) throw Object.assign(new Error('mode must be merge or replace'), { statusCode: 400 });

  // Screenshot files go to disk first: a failed file write should not leave rows without images.
  const shots = [];
  for (const s of Array.isArray(data.shots) ? data.shots : []) {
    const { data: dataUrl, blob, ...rest } = s;
    const row = withId('shots', rest);
    const file = await saveShotImage(row, dataUrl);
    if (file) shots.push({ ...row, file });
  }

  const counts = {};
  await sql.begin(async (tx) => {
    if (mode === 'replace') {
      for (const t of SYNCED) await tx`DELETE FROM ${tx(t)}`;
    }
    for (const t of TABLES) {
      const rows = (Array.isArray(data[t]) ? data[t] : []).filter((r) => r && r.id != null).map((r) => withId(t, r));
      counts[t] = await upsert(tx, t, rows);
    }
    counts.shots = await upsert(tx, 'shots', shots);
    if (data.settings && typeof data.settings === 'object') {
      await upsert(tx, 'settings', [{ ...data.settings, id: 'settings' }]);
      counts.settings = 1;
    }
  });
  return { mode, counts };
}
