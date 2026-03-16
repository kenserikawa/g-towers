import { UI, showLoading, hideLoading, showToast } from './ui.js';
import { fetchAllPins, fetchPinsSince, fetchPinsInBounds, fetchAllPinIds, sb, clearCachedProfile } from './db.js';
import { initMap, isDragging, getMap, getMarkers } from './map.js';
import { initAuth } from './auth.js';
import { initDropdowns, openModal, closeModal, handleSave, handleDelete, cacheAndRenderPin, removePinFromCache, getPinsCache } from './modal.js';
import { processNewFiles } from './photos.js';
import { openLightbox, closeLightbox, navLightbox, isLightboxOpen } from './lightbox.js';
import { startRealtime, stopRealtime } from './realtime.js';
import { initTileSwitcher, updateGeoStatusUI } from './providers.js';
import { initGeolocation, snapToLocation, getGeoStatus } from './geolocation.js';
import { getAllCachedPins, putCachedPins, clearCachedPins, getLastSync, setLastSync, clearLastSync, deleteCachedPin } from './cache.js';
import { initScan, scanViewport, isScanning, clearSuggestions } from './scan.js';
import { FREQUENCY_BANDS } from './config.js';
import { initSearch } from './search.js';
import { initGraph, showGraph, hideGraph, isGraphVisible } from './graph.js';
import { initLeaderboard, closeLeaderboard, isLeaderboardOpen } from './leaderboard.js';
import { refreshWeather } from './weather.js';

// --- Init ---
initDropdowns();
const map = initMap();
initSearch();
initTileSwitcher(map);
initGeolocation(map, function (status, userLatLng) {
  updateGeoStatusUI(status, userLatLng);
  // Show/hide snap buttons based on geo status
  if (UI.mobileSnapBtn) {
    UI.mobileSnapBtn.style.display = status === 'active' ? '' : 'none';
  }
  var desktopSnap = document.getElementById('desktopSnapBtn');
  if (desktopSnap) {
    desktopSnap.style.display = status === 'active' ? '' : 'none';
  }
});

// --- Mobile bottom sheet toggle ---
// On mobile, the tile-switcher-panel is restyled as a bottom sheet via CSS
function isMobile() { return window.innerWidth < 768; }

UI.mobileMenuBtn.addEventListener('click', function () {
  if (!isMobile()) return;
  var panel = document.querySelector('.tile-switcher-panel');
  if (panel) panel.classList.toggle('open');
  UI.bottomSheetOverlay.classList.toggle('open');
});
UI.bottomSheetOverlay.addEventListener('click', function () {
  var panel = document.querySelector('.tile-switcher-panel');
  if (panel) panel.classList.remove('open');
  UI.bottomSheetOverlay.classList.remove('open');
});
UI.mobileSnapBtn.addEventListener('click', function () {
  snapToLocation();
});
// Desktop top bar buttons
var desktopSnapBtn = document.getElementById('desktopSnapBtn');
if (desktopSnapBtn) desktopSnapBtn.addEventListener('click', function () { snapToLocation(); });
var desktopMenuBtn = document.getElementById('desktopMenuBtn');
if (desktopMenuBtn) desktopMenuBtn.addEventListener('click', function () {
  var panel = document.querySelector('.tile-switcher-panel');
  if (panel) panel.classList.toggle('open');
});

// --- Graph view toggle ---
initGraph(function onOpenPin(pinId) {
  hideGraph();
  UI.btnMapView.classList.add('active');
  UI.btnGraphView.classList.remove('active');
  const m = getMarkers();
  if (m[pinId]) {
    map.setView(m[pinId].getLatLng(), 16);
    setTimeout(function () { m[pinId].openPopup(); }, 300);
  }
});

initLeaderboard();

UI.btnMapView.addEventListener('click', function () {
  if (!isGraphVisible()) return;
  hideGraph();
  UI.btnMapView.classList.add('active');
  UI.btnGraphView.classList.remove('active');
  UI.scanBtn.style.display = 'block';
});

UI.btnGraphView.addEventListener('click', function () {
  if (isGraphVisible()) return;
  showGraph();
  UI.btnGraphView.classList.add('active');
  UI.btnMapView.classList.remove('active');
  UI.scanBtn.style.display = 'none';
});

// --- Register Service Worker for photo caching (Layer 2) ---
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(function (err) {
    console.warn('SW registration failed:', err);
  });
}

// --- Scan: confirm callback pre-fills pin modal ---
initScan(function onScanConfirm(detection) {
  map.closePopup();
  // Pre-fill modal with enriched detection data
  var prefill = {
    lat: detection.lat,
    lng: detection.lng,
    name: detection.name || 'Detected Tower',
    detection_source: detection.detection_source || 'opencellid_scan',
    detection_confidence: detection.detection_confidence || null,
    detection_model: detection.detection_model || 'opencellid',
    cell_type: detection.type || null,
    cell_id: detection.cell_id || null,
    measured_rssi_dbm: detection.measured_rssi_dbm || null,
    measurement_device: detection.measurement_device || null,
    frequency_ghz: detection.frequency_ghz || null,
  };
  openModal(null, detection.lat, detection.lng, prefill);
});

// Scan button
UI.scanBtn.addEventListener('click', function () {
  if (isScanning()) return;
  scanViewport(function (state, msg) {
    UI.scanStatus.textContent = msg;
    if (state === 'done' || state === 'error') {
      setTimeout(function () { UI.scanStatus.textContent = ''; }, 5000);
    }
  });
});

// --- Map click → new pin (with drag guard) ---
map.on('click', function (e) {
  if (isDragging() || isGraphVisible()) return;
  openModal(null, e.latlng.lat, e.latlng.lng);
});

// --- Modal events ---
UI.modal.addEventListener('click', function (e) {
  if (e.target === UI.modal) closeModal();
});

document.getElementById('pinForm').addEventListener('submit', handleSave);
UI.deleteBtn.addEventListener('click', handleDelete);

// --- Photo file input ---
UI.pinPhotos.addEventListener('change', function () {
  const files = Array.from(this.files);
  if (files.length) processNewFiles(files);
});

// --- Lightbox nav buttons ---
document.querySelector('.lb-prev').addEventListener('click', function () { navLightbox(-1); });
document.querySelector('.lb-next').addEventListener('click', function () { navLightbox(1); });
document.querySelector('.lb-close').addEventListener('click', closeLightbox);

// --- Keyboard ---
document.addEventListener('keydown', function (e) {
  if (isLightboxOpen()) {
    if (e.key === 'Escape') closeLightbox();
    if (e.key === 'ArrowLeft') navLightbox(-1);
    if (e.key === 'ArrowRight') navLightbox(1);
    return;
  }
  if (e.key === 'Escape' && UI.bottomSheetOverlay.classList.contains('open')) {
    var panel = document.querySelector('.tile-switcher-panel');
    if (panel) panel.classList.remove('open');
    UI.bottomSheetOverlay.classList.remove('open');
    return;
  }
  if (e.key === 'Escape' && isLeaderboardOpen()) {
    closeLeaderboard();
    return;
  }
  if (e.key === 'Escape' && UI.measureGuideModal.classList.contains('active')) {
    localStorage.setItem('5g_measurement_guide_seen', 'true');
    UI.measureGuideModal.classList.remove('active');
    return;
  }
  if (e.key === 'Escape' && UI.modal.classList.contains('active')) {
    closeModal();
  }
});

// --- Layer 1: Stale-while-revalidate pin loading ---
async function loadAllPins() {
  showLoading('> LOADING PINS...');
  let renderedFromCache = false;

  try {
    // Step 1: Render from IndexedDB instantly
    const cachedPins = await getAllCachedPins();
    if (cachedPins.length) {
      cachedPins.forEach(cacheAndRenderPin);
      renderedFromCache = true;
      hideLoading();
      showLoading('> SYNCING...');
    }

    // Step 2: Delta sync or full sync
    const lastSync = getLastSync();

    if (lastSync && cachedPins.length) {
      // Delta: only fetch changed pins
      const freshPins = await fetchPinsSince(lastSync);
      if (freshPins.length) {
        await putCachedPins(freshPins);
        freshPins.forEach(cacheAndRenderPin);
      }

      // Detect deletions: lightweight ID-only query
      const serverIds = await fetchAllPinIds();
      const serverIdSet = new Set(serverIds);
      const cache = getPinsCache();
      Object.keys(cache).forEach(function (id) {
        if (!serverIdSet.has(id)) {
          removePinFromCache(id);
          deleteCachedPin(id);
        }
      });
    } else {
      // Full sync: first load or cache cleared
      const freshPins = await fetchAllPins();
      await clearCachedPins();
      await putCachedPins(freshPins);

      // Clear stale markers from cached render
      if (renderedFromCache) {
        const cache = getPinsCache();
        Object.keys(cache).forEach(removePinFromCache);
      }
      freshPins.forEach(cacheAndRenderPin);
    }

    setLastSync(new Date().toISOString());

  } catch (err) {
    console.error('Failed to load pins:', err);
    if (!renderedFromCache) {
      showToast('Failed to load pins. Please reload.', 'error');
    }
  } finally {
    hideLoading();
  }
}

// --- Layer 3: Viewport-based refresh (debounced) ---
let viewportTimer = null;

function onViewportChange() {
  clearTimeout(viewportTimer);
  viewportTimer = setTimeout(async function () {
    try {
      const bounds = map.getBounds();
      const pins = await fetchPinsInBounds(
        bounds.getSouth(), bounds.getNorth(),
        bounds.getWest(), bounds.getEast()
      );
      pins.forEach(function (pin) {
        cacheAndRenderPin(pin);
      });
    } catch (err) {
      console.error('Viewport fetch failed:', err);
    }
  }, 500);
}

map.on('moveend', onViewportChange);

// --- Inbound share link params ---
function handleInboundParams() {
  var params = new URLSearchParams(window.location.search);
  var pinId = params.get('pin');
  var bbox = params.get('bbox');

  if (pinId) {
    var cache = getPinsCache();
    var pin = cache[pinId];
    if (pin) {
      var m = getMarkers();
      map.flyTo([pin.lat, pin.lng], 17);
      setTimeout(function () {
        if (m[pinId]) m[pinId].openPopup();
      }, 1300);
    }
    window.history.replaceState({}, '', window.location.pathname);
  } else if (bbox) {
    var parts = bbox.split(',').map(Number);
    if (parts.length === 4) {
      map.fitBounds([[parts[0], parts[1]], [parts[2], parts[3]]]);
    }
    window.history.replaceState({}, '', window.location.pathname);
  }
}

// --- Auth flow ---
initAuth(
  function onAuthenticated() {
    const cache = getPinsCache();
    Object.keys(cache).forEach(removePinFromCache);
    loadAllPins().then(handleInboundParams);
    startRealtime();
    UI.scanBtn.style.display = 'block';
    UI.viewToggleBar.style.display = '';
    // Fetch initial weather data for visible map area
    refreshWeather();
  },
  function onSignedOut() {
    stopRealtime();
    clearTimeout(viewportTimer);
    clearSuggestions();
    const cache = getPinsCache();
    Object.keys(cache).forEach(removePinFromCache);
    clearCachedPins();
    clearLastSync();
    UI.scanBtn.style.display = 'none';
    UI.viewToggleBar.style.display = 'none';
    if (isGraphVisible()) { hideGraph(); UI.btnMapView.classList.add('active'); UI.btnGraphView.classList.remove('active'); }
    closeLeaderboard();
    clearCachedProfile();
  }
);
