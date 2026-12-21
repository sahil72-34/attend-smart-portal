const CACHE_NAME = 'attendx-pro-v36';
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/style.css?v=36',
  '/script.js?v=36',
  '/ai-workspace.js?v=36',
  '/gps-portal.js?v=36',
  '/manifest.json?v=22',
  '/icons/company-logo.jpg?v=17',
  '/icons/tejaskp-180.png',
  '/icons/tejaskp-192.png',
  '/icons/tejaskp-512.png',
  '/icons/tejaskp-maskable-512.png'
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
  // Never intercept API calls, SSE streams, or APK file downloads
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/downloads/') || event.request.method !== 'GET') {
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
