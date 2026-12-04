/* Slurry Log service worker — makes the app open with no network.
   Cache-first for the app's own files. Bump VERSION whenever any file in the
   list changes (app.js has the same number); the publish script checks they match. */
const VERSION = '1.4.0';
const CACHE = 'slurrylog-' + VERSION;
const ASSETS = ['./', 'index.html', 'app.js', 'codec.js', 'style.css', 'manifest.webmanifest',
  'vendor/jsQR.js', 'icons/icon-180.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('slurrylog-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(caches.match(req, { ignoreSearch: true }).then(hit => hit || fetch(req).then(res => {
    if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
    return res;
  }).catch(() => caches.match('index.html'))));
});
