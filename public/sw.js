// Offline shell cache for the static build.
// Rules in plain words:
// - /api/ requests are never touched here. The server always answers them fresh.
// - Page loads go to the network first. If the network is down, the saved index.html is used.
// - Only the shell files, the static icons and /assets/ (files with a hash in the name) are served from the cache first.
// - Only good answers are saved: status OK, same origin, and not marked "no-store".
const CACHE = 'ynbb-v2';
const SHELL = ['/', '/index.html', '/manifest.json'];
// Small public files the shell shows (logo, icons). Cached the same way, so they show offline.
const STATIC = ['/logo.svg', '/favicon.svg', '/icons/icon-192.svg', '/icons/icon-512.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll([...SHELL, ...STATIC])));
  self.skipWaiting();
});

// Delete every cache with another name. This removes ynbb-v1, which holds old API answers.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return; // other sites: not ours
  if (url.pathname.startsWith('/api/')) return; // API answers always come from the server
  if (url.pathname === '/config.js') return; // runtime settings: always fetch fresh
  if (event.request.method !== 'GET') return; // only GET can be cached

  if (event.request.mode === 'navigate') {
    // Network first. Offline, show the saved app shell.
    event.respondWith(fetch(event.request).catch(() => caches.match('/index.html')));
    return;
  }

  // Cache first, only for the shell, the static icons and the hashed build files.
  const cacheable = SHELL.includes(url.pathname) || STATIC.includes(url.pathname) || url.pathname.startsWith('/assets/');
  if (!cacheable) return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        if (isSaveable(response)) {
          const clone = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, clone));
        }
        return response;
      });
    })
  );
});

// True only for a plain, OK, same-origin answer that does not ask to be kept private.
function isSaveable(response) {
  if (!response.ok || response.type !== 'basic') return false;
  const cacheControl = response.headers.get('Cache-Control') || '';
  return !/no-store/i.test(cacheControl);
}
