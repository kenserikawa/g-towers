// Service worker: lets the app open without a connection, with the map area and
// the tower photos seen last time.
//
//   This site's own files   network first, saved copy when offline (never stale online)
//   Exact-version CDN files  saved copy first (the URL changes when the version does)
//   Map style/fonts/tiles    saved copy at once, refreshed in the background, capped
//   Tower photos             saved copy first (file names never repeat), capped
//
// Calls to the database, the auth server and the other APIs are not touched.

const VERSION = 'v3';
const SHELL = 'g-towers-shell-' + VERSION;
const LIBS = 'g-towers-libs-' + VERSION;
const TILES = 'g-towers-tiles-' + VERSION;
const PHOTOS = 'g-towers-photos-v2';
const KEEP = [SHELL, LIBS, TILES, PHOTOS];

const MAX_TILES = 350;
const MAX_PHOTOS = 150;

const PHOTO_PATTERN = /\.supabase\.co\/storage\/v1\/object\/public\/pin-photos\//;
const LIB_HOSTS = ['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const TILE_HOST = 'tiles.openfreemap.org';

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (names) {
      return Promise.all(names.filter(function (name) {
        return name.indexOf('g-towers-') === 0 && KEEP.indexOf(name) === -1;
      }).map(function (name) { return caches.delete(name); }));
    }).then(function () { return self.clients.claim(); })
  );
});

// Oldest entries go first once a cache is over its cap. Checked every so often,
// not on every write.
const writes = {};
function trimLater(cacheName, max) {
  writes[cacheName] = (writes[cacheName] || 0) + 1;
  if (writes[cacheName] % 25 !== 0) return Promise.resolve();
  return caches.open(cacheName).then(function (cache) {
    return cache.keys().then(function (keys) {
      const extra = keys.length - max;
      if (extra <= 0) return null;
      return Promise.all(keys.slice(0, extra).map(function (key) { return cache.delete(key); }));
    });
  }).catch(function () { /* trimming is best effort */ });
}

function save(cacheName, key, response, max) {
  return caches.open(cacheName)
    .then(function (cache) { return cache.put(key, response); })
    .then(function () { return max ? trimLater(cacheName, max) : null; })
    .catch(function () { /* storage full or blocked: carry on without the copy */ });
}

// This site's own files: the network wins while there is one.
function networkFirst(event) {
  const request = event.request;
  return fetch(request).then(function (response) {
    if (response && response.ok) event.waitUntil(save(SHELL, request.url.split('?')[0], response.clone()));
    return response;
  }).catch(function (err) {
    return caches.open(SHELL).then(function (cache) {
      return cache.match(request.url.split('?')[0]).then(function (cached) {
        if (cached) return cached;
        if (request.mode !== 'navigate') throw err;
        // Any page of the app falls back to the saved start page
        return cache.match(self.registration.scope).then(function (start) {
          return start || cache.match(self.registration.scope + 'index.html');
        }).then(function (start) {
          if (start) return start;
          throw err;
        });
      });
    });
  });
}

// Files that never change under their URL: the saved copy wins.
function cacheFirst(event, cacheName, max) {
  const url = event.request.url;
  return caches.open(cacheName).then(function (cache) {
    return cache.match(url).then(function (cached) {
      if (cached) return cached;
      // A CORS request gives a response that can be stored and checked; if the
      // host refuses it, fall back to the request as the page made it.
      return fetch(url, { mode: 'cors', credentials: 'omit' }).then(function (response) {
        if (response.ok) event.waitUntil(save(cacheName, url, response.clone(), max));
        return response;
      }).catch(function () { return fetch(event.request); });
    });
  });
}

// Map data: answer from the saved copy at once and refresh it behind.
function staleWhileRevalidate(event) {
  const request = event.request;
  return caches.open(TILES).then(function (cache) {
    return cache.match(request.url).then(function (cached) {
      const fresh = fetch(request).then(function (response) {
        if (response.ok) event.waitUntil(save(TILES, request.url, response.clone(), MAX_TILES));
        return response;
      });
      if (cached) {
        event.waitUntil(fresh.catch(function () { /* offline: the saved copy is the answer */ }));
        return cached;
      }
      return fresh;
    });
  });
}

self.addEventListener('fetch', function (event) {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try { url = new URL(request.url); } catch (e) { return; }

  if (url.origin === self.location.origin) {
    event.respondWith(networkFirst(event));
  } else if (PHOTO_PATTERN.test(request.url)) {
    event.respondWith(cacheFirst(event, PHOTOS, MAX_PHOTOS));
  } else if (LIB_HOSTS.indexOf(url.hostname) !== -1) {
    event.respondWith(cacheFirst(event, LIBS));
  } else if (url.hostname === TILE_HOST) {
    event.respondWith(staleWhileRevalidate(event));
  }
});

// The first visit loads before this worker is in control, so the page sends
// the list of files it used and they are saved here for the next, offline, visit.
self.addEventListener('message', function (event) {
  const data = event.data || {};
  if (data.type !== 'warm' || !Array.isArray(data.urls)) return;
  event.waitUntil(Promise.all(data.urls.slice(0, 120).map(function (raw) {
    let url;
    try { url = new URL(raw); } catch (e) { return null; }
    const sameOrigin = url.origin === self.location.origin;
    if (!sameOrigin && LIB_HOSTS.indexOf(url.hostname) === -1) return null;
    const cacheName = sameOrigin ? SHELL : LIBS;
    const key = sameOrigin ? raw.split('?')[0] : raw;
    return caches.open(cacheName).then(function (cache) {
      return cache.match(key).then(function (hit) {
        if (hit) return null;
        return fetch(raw, sameOrigin ? {} : { mode: 'cors', credentials: 'omit' }).then(function (response) {
          return response.ok ? cache.put(key, response) : null;
        });
      });
    }).catch(function () { /* one file failing must not stop the rest */ });
  })));
});
