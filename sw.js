/* Arias Office offline cache: the whole app is stored on the phone. */
const V = 'arias-f2ce553cd0';
const FILES = ['./', './assets/apple-touch-icon.png', './assets/arias-mark.png', './assets/icon-192.png', './assets/icon-512.png', './assets/icon-maskable-512.png', './assets/logo-black.png', './assets/logo-booths.png', './fonts/2fed1d1b2e19.woff2', './fonts/4343087d9905.woff2', './fonts/45a8e0bd69f0.woff2', './fonts/907682048706.woff2', './fonts/a7a16049f40e.woff2', './fonts/af8d40374f3a.woff2', './fonts/ccd96bf80fa6.woff2', './fonts/db42b45f1ef4.woff2', './fonts/e56e84e54009.woff2', './fonts/fonts.css', './index.html', './libs/html2canvas.min.js', './libs/jspdf.umd.min.js', './manifest.webmanifest', './runtime.css', './runtime.js'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return; // the sheet connection always goes to the network
  e.respondWith(caches.match(e.request, {ignoreSearch: true}).then(hit => hit || fetch(e.request).catch(() => caches.match('./'))));
});
