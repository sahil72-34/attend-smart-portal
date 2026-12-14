const CACHE_NAME = 'attendx-pro-v19';
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/style.css?v=19',
  '/script.js?v=19',
  '/manifest.json?v=19',
  '/icons/company-logo.jpg?v=17',
  '/icons/icon-180.png?v=19',
  '/icons/icon-192.png?v=19',
  '/icons/icon-512.png?v=19'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Never cache API calls or SSE streams
  if (url.pathname.startsWith('/api/') || event.request.method !== 'GET') {
    return;
  }

  // Network-first for app shell so updates apply immediately, falling back to cache offline
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          return res;
        })
        .catch(() => caches.match(event.request))
    );
  }
});
