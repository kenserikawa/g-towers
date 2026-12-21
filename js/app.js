import { UI, showLoading, hideLoading, showToast } from './ui.js';
import { fetchAllPins, fetchPinsSince, fetchAllPinIds, clearCachedProfile } from './db.js';
import {
  initMap, onTowerSelect, onMapTap, selectTower, clearSelection, getSelectedTowerId,
  toggleTilt, isTilted, startOrbit, stopOrbit, onMapStyleError, closeMapPopup, startedFromKnownView, reloadBaseMap,
} from './map.js';
import { initAuth } from './auth.js';
import { initDropdowns, openModal, closeModal, handleSave, handleDelete, cacheAndRenderPin, removePinFromCache, getPinsCache, isSaving } from './modal.js';
import { processNewFiles } from './photos.js';
import { closeLightbox, navLightbox, isLightboxOpen } from './lightbox.js';
import { startRealtime, stopRealtime } from './realtime.js';
import { initTileSwitcher, updateGeoStatusUI } from './providers.js';
import { initGeolocation, snapToLocation, getUserLatLng } from './geolocation.js';
import { getAllCachedPins, putCachedPins, clearCachedPins, getLastSync, setLastSync, clearLastSync, deleteCachedPin } from './cache.js';
import { initScan, scanViewport, isScanning, clearSuggestions } from './scan.js';
import { initSearch } from './search.js';
import { initGraph, showGraph, hideGraph, isGraphVisible } from './graph.js';
import { initLeaderboard, closeLeaderboard, isLeaderboardOpen, togglePanel as toggleLeaderboard } from './leaderboard.js';
import { refreshWeather } from './weather.js';

const $ = function (id) { return document.getElementById(id); };
const mobileQuery = window.matchMedia('(max-width: 767px)');
const coarsePointer = window.matchMedia('(pointer: coarse)');
function isMobile() { return mobileQuery.matches; }

let signedInUserId = null;

// --- Init ---
initDropdowns();
const map = initMap();
initSearch();
initTileSwitcher(map);
onMapStyleError(function () {
  showToast('The map background could not load. Towers still work; reload to try again.', 'warning', 7000);
});

const desktopSnapBtn = $('desktopSnapBtn');
initGeolocation(map, function (status, userLatLng) {
  updateGeoStatusUI(status, userLatLng);
  const active = status === 'active';
  UI.mobileSnapBtn.hidden = !active;
  desktopSnapBtn.hidden = !active;
});
UI.mobileSnapBtn.addEventListener('click', function () { snapToLocation(); });
desktopSnapBtn.addEventListener('click', function () { snapToLocation(); });

// --- 3D / flat ---
const tiltBtn = $('tiltBtn');
function syncTiltBtn() { tiltBtn.setAttribute('aria-pressed', isTilted() ? 'true' : 'false'); }
tiltBtn.addEventListener('click', function () { toggleTilt(); });
map.on('pitchend', syncTiltBtn);
map.on('load', syncTiltBtn);

// --- Layers panel (a popover on desktop, a sheet on mobile) ---
const desktopMenuBtn = $('desktopMenuBtn');
function layersPanel() { return document.querySelector('.tile-switcher-panel'); }
function isLayersOpen() { const p = layersPanel(); return !!p && p.classList.contains('open'); }
function setLayersOpen(open) {
  const panel = layersPanel();
  if (!panel) return;
  panel.classList.toggle('open', open);
  UI.bottomSheetOverlay.classList.toggle('open', open);
  desktopMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  UI.mobileMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) closeLeaderboard();
}
desktopMenuBtn.addEventListener('click', function () { setLayersOpen(!isLayersOpen()); });
UI.mobileMenuBtn.addEventListener('click', function () { setLayersOpen(!isLayersOpen()); });
UI.bottomSheetOverlay.addEventListener('click', function () { setLayersOpen(false); });

// --- Ranking ---
initLeaderboard();
function openRanking() {
  setLayersOpen(false);
  toggleLeaderboard();
}
$('rankBtn').addEventListener('click', openRanking);
$('navRank').addEventListener('click', openRanking);

// --- Tower details: side panel on desktop, bottom sheet on mobile ---
const towerPanel = $('towerPanel');
const towerPanelBody = $('towerPanelBody');
const towerPanelGrab = $('towerPanelGrab');
const SHEET_ORDER = ['peek', 'half', 'full'];
let sheetSnap = 'half';

function sheetOffsets() {
  const h = towerPanel.offsetHeight;
  return { full: 0, half: Math.round(h * 0.5), peek: Math.max(0, h - 156) };
}
function setSheet(name) {
  sheetSnap = name;
  towerPanel.dataset.snap = name;
  if (isMobile()) towerPanel.style.setProperty('--sheet-y', sheetOffsets()[name] + 'px');
  else towerPanel.style.removeProperty('--sheet-y');
}

onTowerSelect(function (pin, detailFactory, info) {
  if (!pin || !detailFactory) {
    towerPanel.hidden = true;
    towerPanelBody.replaceChildren();
    return;
  }
  const refresh = !!(info && info.refresh);
  const scrollTop = refresh ? towerPanelBody.scrollTop : 0;
  towerPanelBody.replaceChildren(detailFactory());
  towerPanel.hidden = false;
  towerPanelBody.scrollTop = scrollTop;
  if (!refresh) {
    setLayersOpen(false);
    closeLeaderboard();
    closeMapPopup();
    setSheet('half');
  }
});

$('towerPanelClose').addEventListener('click', function () { clearSelection(); });
mobileQuery.addEventListener('change', function () { setSheet(sheetSnap); });
window.addEventListener('resize', function () { if (!towerPanel.hidden) setSheet(sheetSnap); });

// Dragging the sheet by its handle
let drag = null;
towerPanelGrab.addEventListener('pointerdown', function (e) {
  if (!isMobile()) return;
  drag = { startY: e.clientY, startOffset: sheetOffsets()[sheetSnap], offset: sheetOffsets()[sheetSnap], moved: false, lastY: e.clientY, lastT: e.timeStamp, velocity: 0 };
  towerPanelGrab.setPointerCapture(e.pointerId);
  towerPanel.classList.add('dragging');
});
towerPanelGrab.addEventListener('pointermove', function (e) {
  if (!drag) return;
  const dy = e.clientY - drag.startY;
  if (Math.abs(dy) > 5) drag.moved = true;
  drag.offset = Math.min(towerPanel.offsetHeight, Math.max(0, drag.startOffset + dy));
  towerPanel.style.setProperty('--sheet-y', drag.offset + 'px');
  const dt = Math.max(1, e.timeStamp - drag.lastT);
  drag.velocity = (e.clientY - drag.lastY) / dt;
  drag.lastY = e.clientY;
  drag.lastT = e.timeStamp;
});
function endDrag() {
  if (!drag) return;
  const d = drag;
  drag = null;
  towerPanel.classList.remove('dragging');
  const offsets = sheetOffsets();
  if (!d.moved) {
    // A tap on the handle switches between half and full
    setSheet(sheetSnap === 'full' ? 'half' : 'full');
    return;
  }
  if (d.offset > offsets.peek + 70) { clearSelection(); return; }
  let target;
  const index = SHEET_ORDER.indexOf(sheetSnap);
  if (d.velocity > 0.55) target = SHEET_ORDER[Math.max(0, index - 1)];
  else if (d.velocity < -0.55) target = SHEET_ORDER[Math.min(SHEET_ORDER.length - 1, index + 1)];
  else {
    target = SHEET_ORDER.reduce(function (best, name) {
      return Math.abs(offsets[name] - d.offset) < Math.abs(offsets[best] - d.offset) ? name : best;
    }, 'half');
  }
  setSheet(target);
}
towerPanelGrab.addEventListener('pointerup', endDrag);
towerPanelGrab.addEventListener('pointercancel', endDrag);

// --- Adding a tower: an explicit mode, never a stray tap ---
const addBar = $('addBar');
const addBarText = $('addBarText');
const addHereBtn = $('addHereBtn');
function isAdding() { return document.body.classList.contains('is-adding'); }
function startAdd() {
  if (!signedInUserId || isGraphVisible()) return;
  clearSelection();
  setLayersOpen(false);
  closeLeaderboard();
  closeMapPopup();
  addBarText.textContent = coarsePointer.matches
    ? 'Move the map until the marker sits on the tower.'
    : 'Click the tower on the map, or move the map until the marker sits on it.';
  addHereBtn.hidden = !getUserLatLng();
  document.body.classList.add('is-adding');
  addBar.hidden = false;
  $('addPlaceBtn').focus();
}
function stopAdd() {
  document.body.classList.remove('is-adding');
  addBar.hidden = true;
}
function placeTower(lat, lng) {
  stopAdd();
  openModal(null, lat, lng);
}
$('addTowerBtn').addEventListener('click', startAdd);
$('navAdd').addEventListener('click', startAdd);
$('addCancelBtn').addEventListener('click', stopAdd);
$('addPlaceBtn').addEventListener('click', function () {
  // The marker's tip is at the centre of the screen
  const box = map.getContainer();
  const spot = map.unproject([box.clientWidth / 2, box.clientHeight / 2]);
  placeTower(spot.lat, spot.lng);
});
addHereBtn.addEventListener('click', function () {
  const me = getUserLatLng();
  if (me) placeTower(me.lat, me.lng);
});

onMapTap(function (tap) {
  if (isGraphVisible()) return;
  if (isAdding()) {
    // On touch screens a tap only moves the marker there; the button confirms.
    if (coarsePointer.matches) map.easeTo({ center: [tap.lng, tap.lat], padding: { top: 0, bottom: 0, left: 0, right: 0 } });
    else placeTower(tap.lat, tap.lng);
    return;
  }
  if (tap.longPress) {
    if (signedInUserId) placeTower(tap.lat, tap.lng);
    return;
  }
  if (getSelectedTowerId()) clearSelection();
});

// --- Network view (its library loads the first time it is opened) ---
let d3Promise = null;
function loadD3() {
  if (window.d3) return Promise.resolve();
  if (!d3Promise) {
    d3Promise = new Promise(function (resolve, reject) {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/d3@7.9.2/dist/d3.min.js';
      script.crossOrigin = 'anonymous';
      script.onload = resolve;
      script.onerror = function () { d3Promise = null; reject(new Error('d3 did not load')); };
      document.head.appendChild(script);
    });
  }
  return d3Promise;
}
function setViewButtons(graph) {
  UI.btnGraphView.classList.toggle('active', graph);
  UI.btnMapView.classList.toggle('active', !graph);
  UI.btnGraphView.setAttribute('aria-pressed', graph ? 'true' : 'false');
  UI.btnMapView.setAttribute('aria-pressed', graph ? 'false' : 'true');
  document.body.classList.toggle('is-graph', graph);
}
function backToMap() {
  if (!isGraphVisible()) return;
  hideGraph();
  setViewButtons(false);
  map.resize();
}
initGraph(function onOpenPin(pinId) {
  backToMap();
  selectTower(pinId, { zoom: 15.5 });
});
UI.btnMapView.addEventListener('click', backToMap);
UI.btnGraphView.addEventListener('click', function () {
  if (isGraphVisible()) return;
  stopAdd();
  clearSelection();
  loadD3().then(function () {
    showGraph();
    setViewButtons(true);
  }).catch(function () {
    showToast('The network view could not load. Check your connection and try again.', 'error');
  });
});

// --- Service worker: the app opens offline with what was seen last time ---
if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('./sw.js').then(function () {
      return navigator.serviceWorker.ready;
    }).then(function (registration) {
      // The first visit loaded before the worker took control: hand it the
      // list of files this page used, so they are there next time.
      const wanted = performance.getEntriesByType('resource').map(function (entry) { return entry.name; }).filter(function (url) {
        return url.indexOf(window.location.origin) === 0 || url.indexOf('//cdn.jsdelivr.net/') !== -1 || url.indexOf('//fonts.g') !== -1;
      });
      wanted.push(window.location.origin + window.location.pathname);
      if (registration.active) registration.active.postMessage({ type: 'warm', urls: wanted });
    }).catch(function (err) {
      console.warn('SW registration failed:', err);
    });
  });
}

// --- Connection changes ---
window.addEventListener('offline', function () {
  showToast('You are offline. The map shows what is saved on this device.', 'warning', 6000);
});
window.addEventListener('online', function () {
  reloadBaseMap();
  if (signedInUserId) loadAllPins();
});

// --- Scan: a confirmed suggestion opens the form already filled in ---
initScan(function onScanConfirm(detection) {
  closeMapPopup();
  openModal(null, detection.lat, detection.lng, {
    lat: detection.lat,
    lng: detection.lng,
    name: detection.name || 'Detected tower',
    detection_source: detection.detection_source || 'opencellid_scan',
    detection_confidence: detection.detection_confidence ?? null,
    detection_model: detection.detection_model || 'opencellid',
    cell_type: detection.type || null,
    cell_id: detection.cell_id || null,
    measured_rssi_dbm: detection.measured_rssi_dbm ?? null,
    measurement_device: detection.measurement_device || null,
    frequency_ghz: detection.frequency_ghz ?? null,
  });
});

let scanStatusTimer = null;
function runScan() {
  if (isScanning() || isGraphVisible()) return;
  setLayersOpen(false);
  scanViewport(function (state, msg) {
    clearTimeout(scanStatusTimer);
    UI.scanStatus.textContent = msg;
    if (state === 'done' || state === 'error') {
      scanStatusTimer = setTimeout(function () { UI.scanStatus.textContent = ''; }, 6000);
    }
  });
}
UI.scanBtn.addEventListener('click', runScan);
$('navScan').addEventListener('click', runScan);

// --- Add / edit form ---
function requestCloseModal() {
  if (isSaving()) return; // never drop the form in the middle of a save
  closeModal();
}
UI.modal.addEventListener('click', function (e) {
  if (e.target === UI.modal) requestCloseModal();
});
$('modalClose').addEventListener('click', requestCloseModal);
$('pinForm').addEventListener('submit', handleSave);
UI.deleteBtn.addEventListener('click', handleDelete);

function onPhotosPicked(input) {
  const files = Array.from(input.files || []);
  if (files.length) processNewFiles(files);
  input.value = ''; // so the same photo can be picked again after removing it
}
UI.pinPhotos.addEventListener('change', function () { onPhotosPicked(this); });
$('pinPhotosCamera').addEventListener('change', function () { onPhotosPicked(this); });

UI.signalToggle.addEventListener('click', function () {
  // modal.js toggles the fields; this only mirrors the state for assistive tech
  setTimeout(function () {
    UI.signalToggle.setAttribute('aria-expanded', UI.signalFields.classList.contains('open') ? 'true' : 'false');
  }, 0);
});

// --- Photo viewer ---
document.querySelector('.lb-prev').addEventListener('click', function () { navLightbox(-1); });
document.querySelector('.lb-next').addEventListener('click', function () { navLightbox(1); });
document.querySelector('.lb-close').addEventListener('click', closeLightbox);

// --- Sign-in form: Enter in the email field moves on to the password ---
UI.authEmail.addEventListener('keydown', function (e) {
  if (e.key === 'Enter') { e.preventDefault(); UI.authPassword.focus(); }
});

// --- Keyboard: Escape closes whatever is on top ---
document.addEventListener('keydown', function (e) {
  if (isLightboxOpen()) {
    if (e.key === 'Escape') closeLightbox();
    if (e.key === 'ArrowLeft') navLightbox(-1);
    if (e.key === 'ArrowRight') navLightbox(1);
    return;
  }
  if (e.key !== 'Escape') return;
  if (UI.confirmOverlay.classList.contains('active')) { UI.confirmNo.click(); return; }
  if (UI.measureGuideModal.classList.contains('active')) {
    localStorage.setItem('5g_measurement_guide_seen', 'true');
    UI.measureGuideModal.classList.remove('active');
    return;
  }
  if (UI.modal.classList.contains('active')) { requestCloseModal(); return; }
  if (isLeaderboardOpen()) { closeLeaderboard(); return; }
  if (isLayersOpen()) { setLayersOpen(false); return; }
  if (isAdding()) { stopAdd(); return; }
  if (getSelectedTowerId()) clearSelection();
});

// --- Loading towers: saved copy first, then what changed on the server ---
let loadInFlight = null;

async function loadAllPinsOnce() {
  showLoading('Loading towers\u2026');
  let renderedFromCache = false;

  try {
    // Step 1: draw the copy saved on this device straight away
    let cachedPins = [];
    try {
      cachedPins = await getAllCachedPins();
    } catch (cacheErr) {
      console.warn('Saved towers could not be read:', cacheErr);
    }
    if (cachedPins.length) {
      cachedPins.forEach(cacheAndRenderPin);
      renderedFromCache = true;
      showLoading('Updating\u2026');
    }

    // Step 2: only what changed since the last visit, or everything the first time
    const lastSync = getLastSync();
    const syncStartedAt = new Date(Date.now() - 60000).toISOString(); // one minute of overlap

    if (lastSync && cachedPins.length) {
      const freshPins = await fetchPinsSince(lastSync);
      if (freshPins.length) {
        freshPins.forEach(cacheAndRenderPin);
        putCachedPins(freshPins).catch(function (err) { console.warn('Could not save towers on this device:', err); });
      }

      // Towers deleted on the server. A list of exactly 1000 ids may have been
      // cut short by the API's row limit: never delete on the strength of it.
      const serverIds = await fetchAllPinIds();
      if (serverIds.length > 0 && serverIds.length % 1000 !== 0) {
        const serverIdSet = new Set(serverIds);
        Object.keys(getPinsCache()).forEach(function (id) {
          if (!serverIdSet.has(id)) {
            removePinFromCache(id);
            deleteCachedPin(id);
          }
        });
      }
    } else {
      const freshPins = await fetchAllPins();
      if (renderedFromCache) {
        const freshIds = new Set(freshPins.map(function (p) { return p.id; }));
        Object.keys(getPinsCache()).forEach(function (id) {
          if (!freshIds.has(id)) removePinFromCache(id);
        });
      }
      freshPins.forEach(cacheAndRenderPin);
      clearCachedPins()
        .then(function () { return putCachedPins(freshPins); })
        .catch(function (err) { console.warn('Could not save towers on this device:', err); });
    }

    setLastSync(syncStartedAt);
  } catch (err) {
    console.error('Failed to load pins:', err);
    if (renderedFromCache) {
      showToast('Showing the towers saved on this device. The server could not be reached.', 'warning', 6000);
    } else {
      showToast('The towers could not be loaded. Check your connection and reload.', 'error', 7000);
    }
  } finally {
    hideLoading();
  }
}

function loadAllPins() {
  if (!loadInFlight) {
    loadInFlight = loadAllPinsOnce().finally(function () { loadInFlight = null; });
  }
  return loadInFlight;
}

// On a first visit (no remembered position, no link to a place) the camera
// goes to where the towers are, instead of showing an empty city.
let cameraPlaced = startedFromKnownView();
function focusOnTowers() {
  if (cameraPlaced) return;
  const all = Object.values(getPinsCache()).filter(function (p) { return isFinite(p.lat) && isFinite(p.lng); });
  if (!all.length) return;
  cameraPlaced = true;
  // The median keeps one far-away tower from dragging the view into the sea.
  const mid = function (key) {
    const sorted = all.map(function (p) { return p[key]; }).sort(function (a, b) { return a - b; });
    return sorted[Math.floor(sorted.length / 2)];
  };
  map.jumpTo({ center: [mid('lng'), mid('lat')], zoom: 14.8, pitch: 60, bearing: -22 });
}

// Before sign-in the towers that are shared publicly light up the city behind
// the sign-in card. Only positions are drawn; nothing can be opened.
let previewToken = 0;
function previewTowers() {
  const token = ++previewToken;
  fetchAllPins().then(function (publicPins) {
    if (token !== previewToken || signedInUserId) return;
    publicPins.forEach(cacheAndRenderPin);
    focusOnTowers();
  }).catch(function (err) {
    console.warn('Tower preview not available:', err);
  });
}

// --- Links that point at a tower or an area ---
function handleInboundParams() {
  const params = new URLSearchParams(window.location.search);
  const pinId = params.get('pin');
  const bbox = params.get('bbox');
  if (!pinId && !bbox) return;

  if (pinId) {
    if (!selectTower(pinId, { zoom: 16.5, fromLink: true })) {
      showToast('That tower is not on the map any more.', 'warning');
    }
  } else {
    const parts = bbox.split(',').map(Number); // south, west, north, east
    if (parts.length === 4 && parts.every(isFinite)) {
      map.fitBounds([[parts[1], parts[0]], [parts[3], parts[2]]], { padding: 60, duration: 0 });
    }
  }
  window.history.replaceState({}, '', window.location.pathname);
}

// --- The city turns slowly behind the sign-in card ---
function syncOrbit() {
  if (UI.authOverlay.classList.contains('active')) startOrbit();
  else stopOrbit();
}
new MutationObserver(syncOrbit).observe(UI.authOverlay, { attributes: true, attributeFilter: ['class'] });
syncOrbit();

// --- Sign in / out ---
initAuth(
  function onAuthenticated(session) {
    const userId = (session && session.user && session.user.id) || 'signed-in';
    document.body.classList.add('is-signed-in');
    // The auth library announces the same session again whenever the tab
    // regains focus: that must not wipe and reload the map.
    if (userId === signedInUserId) return;
    signedInUserId = userId;
    previewToken++;
    Object.keys(getPinsCache()).forEach(removePinFromCache);
    loadAllPins().then(function () { focusOnTowers(); handleInboundParams(); });
    startRealtime();
    refreshWeather();
  },
  function onSignedOut() {
    signedInUserId = null;
    document.body.classList.remove('is-signed-in');
    stopRealtime();
    stopAdd();
    clearSelection();
    clearSuggestions();
    closeMapPopup();
    setLayersOpen(false);
    Object.keys(getPinsCache()).forEach(removePinFromCache);
    clearCachedPins();
    clearLastSync();
    backToMap();
    closeLeaderboard();
    clearCachedProfile();
    previewTowers();
  }
).then(function () {
  // No session after start-up: show the public preview behind the sign-in card.
  if (!signedInUserId) previewTowers();
}).catch(function (err) {
  console.error('Sign-in could not start:', err);
  showToast('Sign-in could not start. Check your connection and reload.', 'error', 8000);
});

window.__towerSurveyStarted = true;
