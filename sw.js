/* ============================================================
   FlowDesk Service Worker — offline-first PWA caching
   ============================================================
   How it makes the app work offline:
   1. install  → every app file is pre-cached (HTML + CSS + JS +
                 icons + manifest), so the app can load with zero network.
   2. activate → old cache versions are removed.
   3. fetch    → request routing:
        • same-origin assets   → stale-while-revalidate
          (served instantly from cache, quietly refreshed when online)
        • page navigations     → network-first, cache fallback
          (online you get fresh copies; offline the cached app still loads)
        • Google Fonts         → cache-first (fonts rarely change)
        • other cross-origin   → untouched; those API responses are
          already cached in localStorage by the app's own modules.

   ⚠️ Bump CACHE_VERSION whenever you ship changed files —
      that triggers re-caching of everything on the next visit.
   ============================================================ */
const CACHE_VERSION = 'flowdesk-v2.0.0';
const RUNTIME_CACHE = 'flowdesk-runtime';

// Max wait for a live network response on page loads. If the device is
// "connected" but data-less (exhausted mobile pack, captive portal, dead
// DNS), fetch() can hang — this cap switches to the cached app fast.
const NAV_TIMEOUT = 3000; // ms

const PRECACHE_URLS = [
    './',
    './index.html',
    './style.css',
    './calc.js',
    './enhance.js',
    './manifest.json',
    './favicon.svg',
    './js/main.js',
    './js/store.js',
    './js/utils.js',
    './js/pwa.js',
    './js/modules/todo.js',
    './js/modules/todo-reminders.js',
    './js/modules/notes.js',
    './js/modules/timer.js',
    './js/modules/bmi.js',
    './js/modules/weather.js',
    './js/modules/calendar.js',
    './js/modules/goals.js',
    './icons/icon-192.png',
    './icons/icon-512.png',
    './icons/icon-maskable-512.png',
    './icons/apple-touch-icon.png'
];

/* ── install: pre-cache the whole app shell ── */
self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_VERSION)
            .then((cache) => cache.addAll(PRECACHE_URLS))
            .then(() => self.skipWaiting()) // activate immediately, no waiting tab
    );
});

/* ── activate: clean up caches from older versions ── */
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(
                keys
                    .filter((key) => key !== CACHE_VERSION && key !== RUNTIME_CACHE)
                    .map((key) => caches.delete(key))
            ))
            .then(() => self.clients.claim()) // take control of already-open tabs
    );
});

/* ── fetch: route each request to a caching strategy ── */
self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);

    // Google Fonts (CSS + woff2) — cache-first, they almost never change
    if (url.origin === 'https://fonts.googleapis.com' || url.origin === 'https://fonts.gstatic.com') {
        event.respondWith(cacheFirst(req, RUNTIME_CACHE));
        return;
    }

    // Leave all other cross-origin traffic (weather/prayer/currency APIs)
    // alone — those are already handled by localStorage fallbacks in the app.
    if (url.origin !== self.location.origin) return;

    // Page navigations — try the network first so updates arrive promptly,
    // fall back to the cached app when offline. The cached index.html is
    // also the offline "fallback page".
    //
    // ⏱ The network attempt is raced against a short timeout: a device can
    // report "online" (navigator.onLine) yet have *no usable data* — e.g.
    // cellular data pack exhausted while the radio stays connected. In that
    // state fetch() doesn't fail, it HANGS for a long time, and a plain
    // network-first strategy would spin/error instead of serving the cache.
    if (req.mode === 'navigate') {
        event.respondWith(
            fetchWithTimeout(req, NAV_TIMEOUT)
                .then((res) => cachePut(req, res, CACHE_VERSION))
                .catch(() =>
                    caches.match(req).then((hit) =>
                        hit || caches.match('./index.html')
                    )
                )
        );
        return;
    }

    // Everything else same-origin — stale-while-revalidate
    event.respondWith(staleWhileRevalidate(req, CACHE_VERSION));
});

/* ── helpers ── */

// Race a fetch against a timer. Winner of the race decides the path:
// network wins → fresh page from the server; timeout/failure → cache.
function fetchWithTimeout(req, ms) {
    return Promise.race([
        fetch(req),
        new Promise((_, reject) => setTimeout(() => reject(new Error('network-timeout')), ms))
    ]);
}

// Serve from cache if we have it; fetch in the background and refresh the copy.
function staleWhileRevalidate(req, cacheName) {
    return caches.open(cacheName).then((cache) =>
        cache.match(req).then((cached) => {
            const refresh = fetch(req)
                .then((res) => cachePut(req, res, cacheName))
                .catch(() => { });
            return cached || refresh;
        })
    );
}

// Serve from cache if present; otherwise fetch once and store the result.
function cacheFirst(req, cacheName) {
    return caches.match(req).then((cached) =>
        cached ||
        fetch(req).then((res) => cachePut(req, res, cacheName))
    );
}

// Fetch, respond with the live result, and keep a copy for offline use.
// Opaque responses (Google Fonts are cross-origin no-cors) are also stored —
// they can't be inspected, but they render and cache fine.
function cachePut(req, res, cacheName) {
    if (!res || !(res.ok || res.type === 'opaque')) return res;
    const copy = res.clone();
    caches.open(cacheName).then((cache) => cache.put(req, copy));
    return res;
}
