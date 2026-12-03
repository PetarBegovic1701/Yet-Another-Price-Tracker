// The HTTP API (Fastify). Started by index.js; tests build it without listening.

import Fastify from 'fastify';
import { requireToken } from './auth.js';
import { sql } from './db.js';
import readRoutes from './routes/read.js';
import adminRoutes from './routes/admin.js';
import syncRoutes from './routes/sync.js';

export async function buildApp(opts = {}) {
  const app = Fastify({
    logger: opts.logger ?? { level: process.env.LOG_LEVEL || 'info' },
    // Tailscale serve proxies from localhost; trust it for client IPs in logs.
    trustProxy: true,
    bodyLimit: 10 * 1024 * 1024,
  });

  app.addHook('onRequest', requireToken);

  app.get('/api/health', async () => {
    await sql`SELECT 1`;
    return { ok: true, service: 'price-tracker', time: new Date().toISOString() };
  });

  await app.register(readRoutes);
  await app.register(adminRoutes);
  await app.register(syncRoutes);

  // The mobile app is served from / in phase 3.
  app.get('/', async (req, reply) => reply.type('text/plain').send('Price Tracker server is running. The mobile app comes in a later version.\n'));

  app.setErrorHandler((err, req, reply) => {
    const code = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (code >= 500) req.log.error(err);
    reply.code(code).send({ error: code >= 500 ? 'Server error.' : err.message });
  });

  return app;
}
