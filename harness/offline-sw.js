// Ha offline cache service worker. Scope: /webvm/harness/
// Caches the harness static assets so the UI opens without a network.
const CACHE = 'ha-harness-v1';
const ASSETS = [
  './', './agent.html', './index.html',
  './config.js', './diag.js', './agent.js', './provider.js', './models.js',
  './custom-tools.js', './web.js', './mcp.js', './skills.js', './wasm.js',
  './plugins.js', './zip.js', './editor.js', './context-index.js',
  './browserpod.js', './browser-tools.js', './vm-worker.js', './vm-main.js',
  './xterm/xterm.css', './xterm/xterm.js',
  './vendor/cm6.js', './vendor/fengari/fengari-web.js',
  './vendor/sqljs/sql-wasm.js', './vendor/sqljs/sql-wasm.wasm',
  './vendor/pyodide/pyodide.js', './vendor/pyodide/pyodide.asm.js', './vendor/pyodide/pyodide.asm.wasm'
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await Promise.all(ASSETS.map(u => c.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== CACHE && k.startsWith('ha-harness-')).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return; // leave cross-origin (CDN, APIs) alone
  if (e.request.method !== 'GET') return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(e.request, { ignoreSearch: true });
    // Network first for HTML so updates land; fall back to cache offline.
    if (e.request.mode === 'navigate' || /\.html$/.test(url.pathname)) {
      try {
        const net = await fetch(e.request);
        if (net && net.ok) cache.put(e.request, net.clone());
        return net;
      } catch (e) { return cached || Response.error(); }
    }
    return cached || (await fetch(e.request).then(r => {
      if (r && r.ok) cache.put(e.request, r.clone());
      return r;
    }).catch(() => Response.error()));
  })());
});
