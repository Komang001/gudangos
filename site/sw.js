// Service worker GudangOS — cache app shell + seluruh aset build, jangan pernah cache respons API.
// Daftar file di bawah disuntik otomatis saat `npm run build` (lihat vite.config.ts),
// sehingga reload dalam keadaan offline tetap membuka aplikasi lengkap, bukan halaman kosong.
const SHELL = ["/","/index.html","/manifest.webmanifest","/icon.svg","/assets/index-5m1Z6cpT.css","/assets/index-BgeIJ5Mq.js"];
const CACHE = 'gudangos-shell-v1';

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
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // API: selalu ke jaringan. Data stok tidak boleh basi.
  if (url.pathname.startsWith('/api/') || url.pathname === '/health') return;

  // Navigasi: jaringan dulu, jatuh ke shell tersimpan saat offline.
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => caches.match('/index.html').then((r) => r ?? Response.error())));
    return;
  }

  // Aset: cache-first.
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return res;
      });
    }),
  );
});
