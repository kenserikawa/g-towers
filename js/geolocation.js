// --- User Geolocation Layer ---
// Non-blocking, permission-based live position indicator

import { GEOLOCATED_ZOOM } from './config.js';
import { onMapStyleReady, showMapPopup, circlePolygon } from './map.js';

const ACCURACY_SOURCE = 'user-accuracy';
const ACCURACY_FILL = 'user-accuracy-fill';
const ACCURACY_LINE = 'user-accuracy-line';
const ACCURACY_COLOR = '#3b82f6';
const EMPTY_COLLECTION = { type: 'FeatureCollection', features: [] };

let map = null;
let userMarker = null;
let accuracyData = EMPTY_COLLECTION;
let watchId = null;
let userLatLng = null;
let geoStatus = 'pending'; // 'pending' | 'active' | 'unavailable'
let onStatusChange = null;
let userInteracted = false;
let firstFixHandled = false;

export function getUserLatLng() { return userLatLng; }
export function getGeoStatus() { return geoStatus; }

export function initGeolocation(mapInstance, statusCallback) {
  map = mapInstance;
  onStatusChange = statusCallback || null;

  // Remember whether the user has already moved the map themselves, so the
  // first fix does not yank the camera away from where they were looking.
  function markInteracted(e) {
    if (e && e.originalEvent) userInteracted = true;
  }
  map.on('dragstart', markInteracted);
  map.on('zoomstart', markInteracted);

  // Accuracy circle lives in the style, so it has to be re-added after every
  // base-style switch.
  onMapStyleReady(ensureAccuracyLayers);

  if (!navigator.geolocation) {
    setStatus('unavailable');
    return;
  }

  navigator.geolocation.getCurrentPosition(
    onPositionSuccess,
    onPositionError,
    { enableHighAccuracy: true, timeout: 10000 }
  );
}

function setStatus(status) {
  geoStatus = status;
  if (onStatusChange) onStatusChange(status, userLatLng);
}

function urlTargetsAPlace() {
  try {
    var params = new URLSearchParams(window.location.search);
    return params.has('pin') || params.has('bbox');
  } catch (e) {
    return false;
  }
}

function onPositionSuccess(position) {
  var lat = position.coords.latitude;
  var lng = position.coords.longitude;
  var accuracy = position.coords.accuracy;

  // Centre the map on the first fix, unless the user is already looking at
  // something (they moved the map, or the link pointed at a pin or an area).
  if (!firstFixHandled) {
    firstFixHandled = true;
    if (!userInteracted && !urlTargetsAPlace()) {
      map.easeTo({ center: [lng, lat], zoom: GEOLOCATED_ZOOM - 1 });
    }
  }

  renderUserPosition(lat, lng, accuracy);
  setStatus('active');

  // Start watching for movement
  if (watchId == null) {
    watchId = navigator.geolocation.watchPosition(
      function (pos) {
        renderUserPosition(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy);
        setStatus('active');
      },
      function () {
        // Watch error — keep last known position, don't change status to unavailable
        console.warn('[geo] watchPosition error, keeping last known position');
      },
      { enableHighAccuracy: true, maximumAge: 5000 }
    );
  }
}

function onPositionError(err) {
  console.warn('Geolocation unavailable:', err.message);
  setStatus('unavailable');
}

// --- Accuracy circle (GeoJSON source + fill + outline) ---
function ensureAccuracyLayers(m) {
  var target = m || map;
  if (!target) return;

  if (!target.getSource(ACCURACY_SOURCE)) {
    target.addSource(ACCURACY_SOURCE, { type: 'geojson', data: accuracyData });
  }
  if (!target.getLayer(ACCURACY_FILL)) {
    target.addLayer({
      id: ACCURACY_FILL,
      type: 'fill',
      source: ACCURACY_SOURCE,
      paint: { 'fill-color': ACCURACY_COLOR, 'fill-opacity': 0.08 },
    });
  }
  if (!target.getLayer(ACCURACY_LINE)) {
    target.addLayer({
      id: ACCURACY_LINE,
      type: 'line',
      source: ACCURACY_SOURCE,
      paint: {
        'line-color': ACCURACY_COLOR,
        'line-opacity': 0.5,
        'line-width': 1,
        'line-dasharray': [3, 3],
      },
    });
  }
}

function updateAccuracyCircle(lat, lng, accuracy) {
  var radius = Number(accuracy);
  accuracyData = (isFinite(radius) && radius > 0)
    ? circlePolygon(lng, lat, Math.max(radius, 1))
    : EMPTY_COLLECTION;

  var source = map.getSource(ACCURACY_SOURCE);
  if (source) source.setData(accuracyData);
  // If the style is not ready yet, ensureAccuracyLayers() picks up
  // accuracyData when onMapStyleReady fires.
}

// --- "You are here" card ---
function buildUserPopup() {
  var popupEl = document.createElement('div');
  popupEl.className = 'user-popup';

  var title = document.createElement('div');
  title.className = 'user-popup-title';
  title.textContent = 'You are here';
  popupEl.appendChild(title);

  var grid = document.createElement('div');
  grid.className = 'user-popup-grid';

  function addRow(label, value) {
    var lbl = document.createElement('span');
    lbl.textContent = label;
    grid.appendChild(lbl);
    var val = document.createElement('span');
    val.textContent = value;
    grid.appendChild(val);
  }

  addRow('Latitude', userLatLng.lat.toFixed(6));
  addRow('Longitude', userLatLng.lng.toFixed(6));
  if (isFinite(userLatLng.accuracy)) {
    addRow('Accuracy', '\u00B1' + Math.round(userLatLng.accuracy) + ' m');
  }

  popupEl.appendChild(grid);
  return popupEl;
}

function openUserPopup(ev) {
  // Keep the click from reaching the map (it would close the popup again or
  // trigger other map click handlers).
  if (ev) ev.stopPropagation();
  if (!userLatLng) return;
  var popup = showMapPopup([userLatLng.lng, userLatLng.lat], buildUserPopup(), { maxWidth: '240px' });
  if (popup && typeof popup.setOffset === 'function') popup.setOffset(12);
}

function createUserDot() {
  var el = document.createElement('div');
  el.className = 'user-dot';
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  el.setAttribute('aria-label', 'Your location');

  var inner = document.createElement('div');
  inner.className = 'user-dot-inner';
  el.appendChild(inner);

  var pulse = document.createElement('div');
  pulse.className = 'user-dot-pulse';
  el.appendChild(pulse);

  el.addEventListener('click', openUserPopup);
  el.addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      openUserPopup(ev);
    }
  });
  return el;
}

function renderUserPosition(lat, lng, accuracy) {
  userLatLng = { lat: lat, lng: lng, accuracy: accuracy };

  updateAccuracyCircle(lat, lng, accuracy);

  // The dot is created once and then only moved.
  if (!userMarker) {
    userMarker = new maplibregl.Marker({ element: createUserDot(), anchor: 'center' })
      .setLngLat([lng, lat])
      .addTo(map);
  } else {
    userMarker.setLngLat([lng, lat]);
  }
}

export function snapToLocation() {
  if (map && userLatLng) {
    map.flyTo({ center: [userLatLng.lng, userLatLng.lat], zoom: 15 });
  }
}

// Haversine distance in meters
export function haversineDistance(lat1, lng1, lat2, lng2) {
  var R = 6371000;
  var dLat = (lat2 - lat1) * Math.PI / 180;
  var dLng = (lng2 - lng1) * Math.PI / 180;
  var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export function formatDistance(meters) {
  if (meters < 1000) return Math.round(meters) + 'm';
  return (meters / 1000).toFixed(1) + 'km';
}
