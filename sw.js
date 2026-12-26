const CACHE_NAME = 'nbs-static-v3';

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './vendor/xlsx.full.min.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
  './js/config.js',
  './js/db.js',
  './js/image-pipeline.js',
  './js/accounting-engine.js',
  './js/gemini-client.js',
  './js/ocrRouter.js',
  './js/queue-manager.js',
  './js/excel-exporter.js',
  './js/camera.js',
  './js/feedback.js',
  './js/test-simulator.js',
  './js/app.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      // Cache each asset individually with reload to ensure fresh precache
      await Promise.all(
        PRECACHE_ASSETS.map(async (url) => {
          const response = await fetch(new Request(url, { cache: 'reload' }));
          if (!response.ok) {
            throw new Error(`Precache failed for ${url}: HTTP ${response.status}`);
          }
          await cache.put(url, response);
        })
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Network-only for non-GET requests
  if (request.method !== 'GET') {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Strictly network-only for external OCR API providers (never cache responses or keys)
  const ocrHosts = [
    'generativelanguage.googleapis.com',
    'api.mistral.ai',
    'models.inference.ai.azure.com',
    'openrouter.ai',
  ];
  if (ocrHosts.includes(url.hostname)) {
    event.respondWith(fetch(request));
    return;
  }

  // Only handle same-origin GET requests with cache-first strategy
  if (url.origin !== self.location.origin) {
    return;
  }

  event.respondWith(
    caches.match(request, { ignoreSearch: false }).then((cachedResponse) => {
      if (cachedResponse) {
        return cachedResponse;
      }

      return fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
            const responseClone = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(request, responseClone).catch(() => {});
            });
          }
          return networkResponse;
        })
        .catch(() => {
          // Offline navigation fallback to cached app shell
          if (request.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return new Response('Offline', {
            status: 503,
            statusText: 'Service Unavailable',
            headers: { 'Content-Type': 'text/plain' },
          });
        });
    })
  );
});
