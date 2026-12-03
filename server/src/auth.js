// Bearer tokens, one per device. Tokens are random; only their SHA-256 is stored.

import { createHash, randomBytes } from 'node:crypto';
import { sql } from './db.js';

export const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');

export async function createToken(name) {
  const token = 'pt_' + randomBytes(24).toString('base64url');
  const [row] = await sql`INSERT INTO tokens (name, hash) VALUES (${name}, ${hashToken(token)}) RETURNING id, name, created_at`;
  return { ...row, token };
}

export async function listTokens() {
  return sql`SELECT id, name, created_at, last_used_at, revoked_at FROM tokens ORDER BY created_at`;
}

export async function revokeToken(id) {
  const rows = await sql`UPDATE tokens SET revoked_at = now() WHERE id = ${id} AND revoked_at IS NULL RETURNING id`;
  return rows.length > 0;
}

const lastTouch = new Map(); // token id -> time last_used_at was written

/** Fastify onRequest hook: every /api route except /api/health needs a valid token. */
export async function requireToken(req, reply) {
  const url = req.url.split('?')[0];
  if (!url.startsWith('/api/') || url === '/api/health') return;
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  if (!m) return reply.code(401).send({ error: 'Missing token. Send "Authorization: Bearer <token>".' });
  const [tok] = await sql`SELECT id, name FROM tokens WHERE hash = ${hashToken(m[1])} AND revoked_at IS NULL`;
  if (!tok) return reply.code(401).send({ error: 'Unknown or revoked token.' });
  req.device = tok;
  const now = Date.now();
  if (now - (lastTouch.get(tok.id) || 0) > 60_000) {
    lastTouch.set(tok.id, now);
    sql`UPDATE tokens SET last_used_at = now() WHERE id = ${tok.id}`.catch(() => {});
  }
}
