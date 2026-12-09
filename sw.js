// Uygulama kabuğunu önbelleğe alır: bağlantı zayıfken de uygulama açılır.
// Önce ağ denenir, olmazsa önbellek kullanılır; böylece güncellemeler hemen yansır.

const CACHE = 'livespeaking-v1';
const SHELL = [
  './',
  'index.html',
  'styles.css',
  'pcm-worklet.js',
  'manifest.webmanifest',
  'js/app.js',
  'js/audio.js',
  'js/config.js',
  'js/dev.js',
  'js/live-session.js',
  'js/store.js',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request, { ignoreSearch: true }).then((hit) => hit || caches.match('index.html'))),
  );
});
