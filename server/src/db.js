// PostgreSQL connection, migrations and helpers for the synced tables.

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { config } from './config.js';

export const sql = postgres(config.databaseUrl, {
  max: 10,
  onnotice: () => {},
  // bigint (rev, t) as JS numbers: all values stay well below 2^53.
  types: { bigint: { to: 20, from: [20], serialize: (x) => String(x), parse: (x) => Number(x) } },
});

/** Tables that mirror the extension's IndexedDB stores. */
export const SYNCED = ['stores', 'products', 'history', 'categories', 'lists', 'events', 'shots', 'settings'];

const MIGRATIONS = fileURLToPath(new URL('../migrations/', import.meta.url));

/** Applies migrations/NNN_*.sql that have not run yet, in one transaction (all or nothing). */
export async function migrate(log = console) {
  // Two services may start together; the advisory lock makes one of them wait.
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(472911)`;
    await tx`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
    const done = new Set((await tx`SELECT name FROM schema_migrations`).map((r) => r.name));
    for (const name of readdirSync(MIGRATIONS).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()) {
      if (done.has(name)) continue;
      log.info(`Applying migration ${name}`);
      await tx.unsafe(readFileSync(MIGRATIONS + name, 'utf8'));
      await tx`INSERT INTO schema_migrations (name) VALUES (${name})`;
    }
  });
}

/**
 * Inserts or replaces records of a synced table. Each record needs an `id`.
 * For shots, a `file` property is stored in the shots.file column instead of in `data`.
 */
export async function upsert(db, table, records, { chunk = 1000 } = {}) {
  if (!SYNCED.includes(table)) throw new Error(`Not a synced table: ${table}`);
  let n = 0;
  for (let i = 0; i < records.length; i += chunk) {
    const part = records.slice(i, i + chunk).map((r) => {
      if (table !== 'shots') return { id: String(r.id), data: r };
      const { file, ...data } = r;
      return { id: String(r.id), data, file: file ?? null };
    });
    const json = sql.json(part);
    if (table === 'shots') {
      await db`
        INSERT INTO shots (id, data, file)
        SELECT x->>'id', x->'data', x->>'file' FROM jsonb_array_elements(${json}) x
        ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, file = COALESCE(EXCLUDED.file, shots.file), deleted = false`;
    } else {
      await db`
        INSERT INTO ${db(table)} (id, data)
        SELECT x->>'id', x->'data' FROM jsonb_array_elements(${json}) x
        ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, deleted = false`;
    }
    n += part.length;
  }
  return n;
}

/** Current highest change number (0 when the database is empty). */
export async function currentRev(db = sql) {
  const union = SYNCED.map((t) => `SELECT MAX(rev) AS rev FROM ${t}`).join(' UNION ALL ');
  const [{ rev }] = await db.unsafe(`SELECT COALESCE(MAX(rev), 0)::bigint AS rev FROM (${union}) r`);
  return Number(rev);
}
