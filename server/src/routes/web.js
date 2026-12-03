// Serves the web app (web/) and the few extension files it reuses.
// No data is served here: the app loads everything from /api with its token.

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// Extension code the app imports (chart.js imports ../lib/util.js, so the paths keep their shape).
const SHARED = new Set(['lib/util.js', 'lib/rules.js', 'ui/chart.js', 'ui/base.css']);

// Product images come from the stores (https). Screenshots are shown as blob: URLs.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data: blob:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

async function sendFile(reply, abs, rel) {
  let body;
  try {
    if (!(await stat(abs)).isFile()) return false;
    body = await readFile(abs);
  } catch { return false; }
  const ext = path.extname(abs);
  reply.type(TYPES[ext] || 'application/octet-stream');
  // The service worker and the page must always be fresh; the service worker caches the rest.
  reply.header('Cache-Control', ext === '.html' || rel === 'sw.js' ? 'no-cache' : 'public, max-age=300');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'no-referrer');
  if (ext === '.html') {
    reply.header('Content-Security-Policy', CSP);
    reply.header('X-Frame-Options', 'DENY');
  }
  if (rel === 'sw.js') reply.header('Service-Worker-Allowed', '/');
  reply.send(body);
  return true;
}

/** Resolves a path inside root, or null if it would leave it. */
function inside(root, rel) {
  const abs = path.resolve(root, rel);
  return abs === root || abs.startsWith(root + path.sep) ? abs : null;
}

export default async function webRoutes(app) {
  const webRoot = path.resolve(config.webDir);
  const sharedRoot = path.resolve(config.sharedDir);

  app.get('/shared/*', async (req, reply) => {
    const rel = req.params['*'];
    if (!SHARED.has(rel)) return reply.code(404).send({ error: 'Not found.' });
    if (!(await sendFile(reply, path.join(sharedRoot, rel), rel))) reply.code(404).send({ error: 'Not found.' });
  });

  app.get('/*', async (req, reply) => {
    const rel = req.params['*'] || 'index.html';
    if (rel.startsWith('api/')) return reply.code(404).send({ error: 'Not found.' });
    const abs = inside(webRoot, rel);
    if (abs && (await sendFile(reply, abs, rel))) return;
    // App routes (#/... are hash routes, but a reload of /something should still open the app).
    if (!path.extname(rel) && (await sendFile(reply, path.join(webRoot, 'index.html'), 'index.html'))) return;
    reply.code(404).send({ error: 'Not found.' });
  });
}
