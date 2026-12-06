// Ha offline cache service worker. Scope: /webvm/harness/
// Caches harness static assets so the UI opens without a network.
// Strategy: NETWORK-FIRST for code (always fresh), cache fallback offline.
// Bump CACHE_VERSION whenever assets change; old caches are purged on activate.
const CACHE_VERSION = 'v5';
const CACHE = 'ha-harness-' + CACHE_VERSION;
const ASSETS = [
  './', './agent.html', './index.html',
  './config.js', './diag.js', './agent.js', './provider.js', './models.js', './fallback.js',
  './custom-tools.js', './web.js', './mcp.js', './skills.js', './wasm.js',
  './plugins.js', './zip.js', './editor.js', './context-index.js',
  './browserpod.js', './browser-tools.js', './js-exec.js', './js-worker.js', './vscode.js', './libs.js', './tscheck.js', './offline-sw.js',
  './vm-worker.js', './vm-main.js',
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
    await Promise.all(keys.filter(k => k.startsWith('ha-harness-') && k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => {
  if (e.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return; // leave cross-origin (CDN, APIs) alone
  if (e.request.method !== 'GET') return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const net = await fetch(e.request);
      if (net && net.ok) cache.put(e.request, net.clone());
      return net;
    } catch (err) {
      const cached = await cache.match(e.request, { ignoreSearch: true });
      return cached || Response.error();
    }
  })());
});
