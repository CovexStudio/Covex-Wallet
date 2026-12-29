// sw.js - the Covex Wallet service worker. Its ONLY job is the PWA app shell: keep the static
// files available so the wallet opens instantly and still opens if the network blips. It
// deliberately does NOT cache or intercept anything that touches money: requests to the Kaspa
// API (balances, UTXOs, broadcasts) always go to the network, never a stale cache, because a
// wallet acting on stale balance data is a bug.
//
// ── WHY THIS IS NETWORK-FIRST, AND WHY THE CACHE NAME IS STAMPED ────────────────────────────
// The first version of this file was cache-first against a FIXED cache name ('...-shell-v1').
// Both halves of that were wrong, and together they were a trap:
//
//   * the name never changed, so the activate handler - which deletes every cache whose key is
//     not the current one - had nothing to delete, ever;
//   * cache-first meant a visitor who had opened the wallet once was served that first copy of
//     app.js and style.css forever, with no request ever reaching the server to notice.
//
// The result was a wallet that could not be updated for exactly the people who had used it.
// That was survivable while the wallet was only a wallet. It stopped being survivable when the
// site began opening this page to CONNECT to it: a stale shell answers no protocol, so connect
// would have failed, permanently, and only for returning users - the worst possible shape for a
// bug, because it is invisible to whoever tests it in a fresh browser.
//
// So: the cache name carries a build stamp (build.mjs rewrites the placeholder below on every
// build), which makes activate actually purge the previous shell; and the shell is served
// network-first, with the cache as the OFFLINE FALLBACK rather than the default answer. The
// cost is one conditional request per asset on load. For a wallet, being current beats being
// instant.

// Rewritten at build time by wallet/web/build.mjs. The literal below is what runs if this file
// is ever served unbuilt, and it is deliberately not a plausible-looking version number.
const BUILD_STAMP = '__COVEX_WALLET_BUILD__';
const SHELL = `covex-wallet-shell-${BUILD_STAMP}`;

const ASSETS = [
  './',
  './index.html',
  './app.js',
  './style.css',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/wordmark.png',
];

self.addEventListener('install', (e) => {
  // Prewarm from the NETWORK (cache: 'reload'), so an install triggered while an older shell is
  // still cached cannot populate the new cache from the old one.
  e.waitUntil(
    caches
      .open(SHELL)
      .then((c) => c.addAll(ASSETS.map((a) => new Request(a, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('covex-wallet-shell-') && k !== SHELL).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', event => {
  if (event.data?.type === 'covex-wallet-build') {
    event.ports?.[0]?.postMessage({ shell_hash: BUILD_STAMP });
  }
});

// Never cache metadata, API calls, approval URLs or arbitrary same-origin
// responses. A navigation may use the current shell offline, but its URL
// (including a possible return path) is never written to Cache Storage.
const shellPath = name => new URL(name, self.location.href).href;
const cacheable = new Set(ASSETS.map(shellPath));
self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  const canonical = shellPath('./index.html');
  const navigation = request.mode === 'navigate' &&
    [shellPath('./'), canonical].includes(url.origin + url.pathname);
  if (!navigation && !cacheable.has(url.href)) return;
  event.respondWith((async () => {
    try {
      const response = await fetch(request);
      if (!navigation && response.status === 200 && response.type === 'basic' && !response.redirected) {
        try {
          const cache = await caches.open(SHELL);
          await cache.put(request, response.clone());
        } catch { /* A full cache must not suppress a live response. */ }
      }
      return response;
    } catch {
      const cache = await caches.open(SHELL);
      return (await cache.match(navigation ? canonical : request)) || Response.error();
    }
  })());
});
