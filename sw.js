// Service Worker — Cache First for Supabase Storage photos
// Photos are immutable (filename includes timestamp), so cache indefinitely.

const PHOTO_CACHE = 'g-towers-photos-v1';
const PHOTO_PATTERN = /\.supabase\.co\/storage\/v1\/object\/public\/pin-photos\//;

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (names) {
      return Promise.all(
        names.filter(function (name) {
          return name.startsWith('g-towers-photos-') && name !== PHOTO_CACHE;
        }).map(function (name) {
          return caches.delete(name);
        })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  if (!PHOTO_PATTERN.test(event.request.url)) return;

  event.respondWith(
    caches.open(PHOTO_CACHE).then(function (cache) {
      return cache.match(event.request).then(function (cached) {
        if (cached) return cached;
        return fetch(event.request).then(function (response) {
          if (response.ok) {
            cache.put(event.request, response.clone());
          }
          return response;
        });
      });
    })
  );
});
