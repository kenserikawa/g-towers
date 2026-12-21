// Runs before the app. If a library or the app itself fails to load (blocked
// CDN, missing configuration, no network), people get an explanation and a
// way to retry instead of a dead page.
(function () {
  function fail(message) {
    var box = document.getElementById('bootError');
    if (!box) return;
    document.getElementById('bootErrorText').textContent = message;
    box.hidden = false;
  }

  var reload = document.getElementById('bootReload');
  if (reload) reload.addEventListener('click', function () { window.location.reload(); });

  if (typeof window.maplibregl === 'undefined' || typeof window.supabase === 'undefined') {
    fail('A library the map needs did not load. Check your connection, and whether a content blocker is stopping cdn.jsdelivr.net, then reload.');
    return;
  }

  var env = window.G_TOWERS_ENV || {};
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
    fail('This copy of the site has no server configured (js/env.js is missing).');
    return;
  }

  // The app sets this flag at the end of its start-up.
  setTimeout(function () {
    if (!window.__towerSurveyStarted) {
      fail('The app did not start. Reload the page; if it keeps happening, the server may be paused.');
    }
  }, 12000);
})();
