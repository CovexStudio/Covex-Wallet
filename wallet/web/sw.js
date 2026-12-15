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
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Only same-origin GETs are ours. Anything cross-origin (the Kaspa API) or any non-GET (a
  // broadcast) goes straight to the network, always, and is never cached.
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;

  e.respondWith(
    fetch(e.request)
      .then((res) => {
        // Only a real, complete same-origin response is worth keeping. An opaque or error
        // response cached here would be served as the shell on the next offline load.
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(SHELL).then((c) => c.put(e.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() =>
        // Offline: the cached shell is the whole point. A navigation that was never cached
        // under its own URL still resolves, because index.html is what the app shell is.
        caches.match(e.request).then((hit) => hit || caches.match('./index.html')),
      ),
  );
});
