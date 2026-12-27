const CACHE_NAME = 'nbs-static-v5';

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './vendor/xlsx.full.min.js',
  './vendor/tesseract/tesseract.min.js',
  './vendor/tesseract/worker.min.js',
  './vendor/tesseract/core/tesseract-core-simd-lstm.wasm.js',
  './vendor/tesseract/core/tesseract-core-lstm.wasm.js',
  './vendor/tesseract/tessdata/eng.traineddata.gz',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
  './js/config.js',
  './js/db.js',
  './js/image-pipeline.js',
  './js/accounting-engine.js',
  './js/gemini-client.js',
  './js/ocrRouter.js',
  './js/offlineOcr.js',
  './js/parsePrintedBill.js',
  './js/queue-manager.js',
  './js/excel-exporter.js',
  './js/camera.js',
  './js/feedback.js',
  './js/test-simulator.js',
  './js/app.js',
];

const EXTERNAL_OCR_HOSTS = new Set([
  'generativelanguage.googleapis.com',
  'api.mistral.ai',
  'models.inference.ai.azure.com',
  'openrouter.ai',
]);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        await Promise.all(
          PRECACHE_ASSETS.map(async (url) => {
            const response = await fetch(new Request(url, { cache: 'reload' }));
            if (!response.ok) {
              throw new Error(`Precache failed for ${url}: HTTP ${response.status}`);
            }
            await cache.put(url, response);
          })
        );
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

function isAppShellOrCodeRequest(request, url) {
  if (request.mode === 'navigate') return true;
  const p = url.pathname;
  // Keep heavy static vendor bundles (SheetJS, Tesseract.js worker/WASM/tessdata) cache-first
  if (p.includes('/vendor/')) return false;
  return p.endsWith('/') || /\.(?:html|js|css)$/i.test(p);
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const networkResponse = await fetch(request, { cache: 'no-cache' });
    if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
      await cache.put(request, networkResponse.clone());
    }
    return networkResponse;
  } catch {
    const cached = await cache.match(request, { ignoreSearch: false });
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const shell = await cache.match('./index.html');
      if (shell) return shell;
    }
    return new Response('Offline', {
      status: 503,
      statusText: 'Service Unavailable',
      headers: { 'Content-Type': 'text/plain' },
    });
  }
}

async function cacheFirst(request) {
  const cached = await caches.match(request, { ignoreSearch: false });
  if (cached) return cached;

  const cache = await caches.open(CACHE_NAME);
  try {
    const networkResponse = await fetch(request);
    if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
      await cache.put(request, networkResponse.clone());
    }
    return networkResponse;
  } catch {
    return new Response('Offline', {
      status: 503,
      statusText: 'Service Unavailable',
      headers: { 'Content-Type': 'text/plain' },
    });
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  if (request.method !== 'GET') {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Strictly network-only for external OCR API calls
  if (EXTERNAL_OCR_HOSTS.has(url.hostname) || url.origin !== self.location.origin) {
    return;
  }

  // Network-first for app HTML/JS/CSS so mobile devices pick up new GitHub Pages deploys automatically
  if (isAppShellOrCodeRequest(request, url)) {
    event.respondWith(networkFirst(request));
    return;
  }

  // Cache-first for static vendor assets (SheetJS, Tesseract WASM/worker/tessdata, icons, manifest)
  event.respondWith(cacheFirst(request));
});
