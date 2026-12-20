const CACHE_NAME = 'jarvis-cosmic-v5.0';
const SHELL_ASSETS = [
  '/', '/index.html', '/style.css?v=5.0', '/script.js?v=5.0', '/galaxy-orb.js?v=5.0',
  '/viewer.html', '/manifest.json', '/icon.svg',
  '/fonts/doto.woff2', '/fonts/martian-mono.woff2'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(SHELL_ASSETS)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  if (/^\/(chat|tasks|stt|tts|health|voices|mail|caller|intel|auth|sync|security)/.test(url.pathname)) return;
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.status === 200 && url.origin === self.location.origin) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
