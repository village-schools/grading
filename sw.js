/*
 * Keeps the app's own files on the phone so it opens with no connection.
 * Files are served from the phone first and refreshed in the background, so a new
 * version shows up the second time the app is opened after it is published.
 * Requests to the grading server are never touched here.
 */
const CACHE = 'wp-shell-v2';
const FILES = ['./', './index.html', './app.js', './manifest.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'no-cache' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(caches.open(CACHE).then(async cache => {
    // One copy per file: "?k=CODE" and other additions to the address are ignored.
    const url = new URL(req.url);
    const key = req.mode === 'navigate' ? './index.html' : url.origin + url.pathname;
    const hit = await cache.match(key);
    // "no-cache" asks the host whether the file changed (a tiny request) instead of trusting an old copy.
    const fresh = fetch(key, { cache: 'no-cache' }).then(res => {
      if (res && res.ok) cache.put(key, res.clone());
      return res;
    });
    if (hit) { fresh.catch(() => {}); return hit; }
    return fresh;
  }));
});
