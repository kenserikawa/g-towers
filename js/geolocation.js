// --- User Geolocation Layer ---
// Non-blocking, permission-based live position indicator

import { GEOLOCATED_ZOOM } from './config.js';

let map = null;
let userMarker = null;
let userAccuracyCircle = null;
let watchId = null;
let userLatLng = null;
let geoStatus = 'pending'; // 'pending' | 'active' | 'unavailable'
let onStatusChange = null;

export function getUserLatLng() { return userLatLng; }
export function getGeoStatus() { return geoStatus; }

export function initGeolocation(mapInstance, statusCallback) {
  map = mapInstance;
  onStatusChange = statusCallback || null;

  if (!navigator.geolocation) {
    setStatus('unavailable');
    return;
  }

  navigator.geolocation.getCurrentPosition(
    onPositionSuccess,
    onPositionError,
    { enableHighAccuracy: true, timeout: 10000 }
  );

  // Clean up watcher on page unload
  window.addEventListener('beforeunload', function () {
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
  });
}

function setStatus(status) {
  geoStatus = status;
  if (onStatusChange) onStatusChange(status, userLatLng);
}

function onPositionSuccess(position) {
  var lat = position.coords.latitude;
  var lng = position.coords.longitude;
  var accuracy = position.coords.accuracy;

  // Center map on first fix
  map.setView([lat, lng], GEOLOCATED_ZOOM);

  renderUserPosition(lat, lng, accuracy);
  setStatus('active');

  // Start watching for movement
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

function onPositionError(err) {
  console.warn('Geolocation unavailable:', err.message);
  setStatus('unavailable');
}

function renderUserPosition(lat, lng, accuracy) {
  userLatLng = { lat: lat, lng: lng, accuracy: accuracy };

  // Remove previous layers
  if (userMarker) map.removeLayer(userMarker);
  if (userAccuracyCircle) map.removeLayer(userAccuracyCircle);

  // Accuracy radius circle
  userAccuracyCircle = L.circle([lat, lng], {
    radius: accuracy,
    color: '#00ff88',
    fillColor: '#00ff88',
    fillOpacity: 0.04,
    weight: 1,
    dashArray: '3 3',
    interactive: false,
  }).addTo(map);

  // User position dot — square brutalist marker
  userMarker = L.marker([lat, lng], {
    icon: L.divIcon({
      className: '',
      html: '<div class="user-dot"><div class="user-dot-inner"></div><div class="user-dot-pulse"></div></div>',
      iconSize: [16, 16],
      iconAnchor: [8, 8],
    }),
    zIndexOffset: 1000,
    interactive: true,
  }).addTo(map);

  // Build popup with DOM methods (no innerHTML with user data)
  var popupEl = document.createElement('div');
  popupEl.className = 'user-popup';

  var title = document.createElement('div');
  title.className = 'user-popup-title';
  title.textContent = '> YOU ARE HERE';
  popupEl.appendChild(title);

  var grid = document.createElement('div');
  grid.className = 'user-popup-grid';

  function addRow(label, value) {
    var lbl = document.createElement('span');
    lbl.textContent = label;
    grid.appendChild(lbl);
    var val = document.createElement('span');
    val.textContent = ': ' + value;
    grid.appendChild(val);
  }

  addRow('LAT', lat.toFixed(6));
  addRow('LNG', lng.toFixed(6));
  addRow('ACCURACY', '\u00B1' + Math.round(accuracy) + 'm');

  popupEl.appendChild(grid);

  userMarker.bindPopup(popupEl, {
    className: 'terminal-popup',
    minWidth: 180,
    maxWidth: 240,
  });
}

export function snapToLocation() {
  if (userMarker) {
    map.setView(userMarker.getLatLng(), 16);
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
