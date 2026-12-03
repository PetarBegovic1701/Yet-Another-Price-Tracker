// Service worker: the app opens without a connection and shows the last data it loaded.
//   App files: cache first, refreshed in the background.
//   GET /api/*: network first, the cached copy when offline (only on this phone).
//   Writes (PATCH/POST/DELETE) always go to the network.

const VERSION = 'v1';
const APP = `app-${VERSION}`;
const DATA = 'data-v1';
const SHELL = [
  '/', '/index.html', '/app.js', '/app.css', '/manifest.webmanifest',
  '/shared/lib/util.js', '/shared/lib/rules.js', '/shared/ui/chart.js', '/shared/ui/base.css',
  '/icons/icon-192.png', '/icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(APP).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== APP && k !== DATA) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => {
  // Sent on logout: the cached data belongs to the old token.
  if (e.data === 'clear-data') e.waitUntil(caches.delete(DATA));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return;

  if (url.pathname.startsWith('/api/')) {
    if (url.pathname === '/api/health') return;
    e.respondWith((async () => {
      const cache = await caches.open(DATA);
      try {
        const res = await fetch(e.request);
        if (res.ok) cache.put(e.request, res.clone());
        return res;
      } catch (err) {
        const hit = await cache.match(e.request);
        if (hit) {
          const h = new Headers(hit.headers);
          h.set('X-From-Cache', '1');
          return new Response(hit.body, { status: hit.status, headers: h });
        }
        throw err;
      }
    })());
    return;
  }

  e.respondWith((async () => {
    const cache = await caches.open(APP);
    const key = url.pathname === '/' ? '/index.html' : url.pathname;
    const hit = await cache.match(key);
    const fresh = fetch(e.request).then((res) => {
      if (res.ok && (SHELL.includes(url.pathname) || url.pathname.startsWith('/icons/'))) cache.put(key, res.clone());
      return res;
    });
    if (hit) { fresh.catch(() => {}); return hit; }
    try { return await fresh; } catch { return (await cache.match('/index.html')) || Response.error(); }
  })());
});
