import { getMap } from './map.js';
import { getPinsCache } from './modal.js';

let heatLayer = null;
let emfVisible = false;
let worker = null;
let disclaimerEl = null;
let onMapClickHandler = null;

const GRADIENT = {
  0.0: '#0a0a0a',
  0.2: '#003300',
  0.4: '#00ff88',
  0.6: '#ffaa00',
  0.8: '#ff5500',
  1.0: '#ff0000',
};

// --- Physics helpers (for point inspection on main thread) ---
function dBmToWatts(dBm) {
  return Math.pow(10, (dBm - 30) / 10);
}

function getAttenuation(ghz) {
  if (ghz <= 1) return 0.85;
  if (ghz <= 6) return 1.0;
  if (ghz <= 30) return 1.6;
  return 2.1;
}

function haversineDistance(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// --- Get all pins and split into active (with signal data) vs incomplete ---
function getActiveTowers() {
  const cache = getPinsCache();
  const active = [];
  const incomplete = [];
  Object.keys(cache).forEach(function (id) {
    const p = cache[id];
    if (p.power_dbm && p.frequency_ghz) {
      active.push({
        id: p.id,
        lat: p.lat,
        lng: p.lng,
        power_dbm: p.power_dbm,
        frequency_ghz: p.frequency_ghz,
        radius_m: p.radius_m || 1000,
        name: p.name,
      });
    } else {
      incomplete.push(p);
    }
  });
  return { active: active, incomplete: incomplete };
}

// --- Build heatmap from tower data (no viewport dependency) ---
function renderHeatmap() {
  if (!emfVisible) return;

  const map = getMap();
  const { active, incomplete } = getActiveTowers();
  const totalPins = active.length + incomplete.length;

  if (!active.length) {
    if (heatLayer) { map.removeLayer(heatLayer); heatLayer = null; }
    updateDisclaimer(0, totalPins);
    return;
  }

  if (!worker) {
    worker = new Worker('./emf-worker.js');
    worker.onmessage = function (e) {
      const data = e.data;
      if (!data.points.length || !emfVisible) return;

      const maxScore = data.maxScore || 1;
      const normalized = data.points.map(function (p) {
        return [p[0], p[1], p[2] / maxScore];
      });

      if (heatLayer) map.removeLayer(heatLayer);
      heatLayer = L.heatLayer(normalized, {
        radius: getRadiusForZoom(map.getZoom()),
        blur: getBlurForZoom(map.getZoom()),
        maxZoom: 18,
        max: 1.0,
        minOpacity: 0.15,
        gradient: GRADIENT,
      }).addTo(map);
    };
  }

  // Send only tower data — no viewport bounds
  worker.postMessage({ towers: active });
  updateDisclaimer(active.length, totalPins);
}

// --- Zoom-aware visual radius (purely cosmetic, no data recalc) ---
function getRadiusForZoom(zoom) {
  return Math.max(12, Math.min(60, zoom * 3));
}

function getBlurForZoom(zoom) {
  return Math.max(10, Math.min(45, zoom * 2.25));
}

function onZoomEnd() {
  if (!heatLayer || !emfVisible) return;
  const zoom = getMap().getZoom();
  heatLayer.setOptions({ radius: getRadiusForZoom(zoom), blur: getBlurForZoom(zoom) });
}

// --- Point inspection on click ---
function handleMapClick(e) {
  if (!emfVisible) return;
  const map = getMap();
  const lat = e.latlng.lat;
  const lng = e.latlng.lng;
  const { active } = getActiveTowers();

  let totalScore = 0;
  const contributions = [];

  active.forEach(function (t) {
    const d = haversineDistance(lat, lng, t.lat, t.lng);
    if (d < 1 || d > (t.radius_m || 1000)) return;
    const watts = dBmToWatts(t.power_dbm);
    const atten = getAttenuation(t.frequency_ghz);
    const score = (watts * atten) / (4 * Math.PI * d * d);
    totalScore += score;
    contributions.push({ name: t.name, distance: Math.round(d), score: score });
  });

  if (totalScore === 0) return;

  // Normalize to 0-100
  const maxPossible = active.reduce(function (acc, t) {
    const w = dBmToWatts(t.power_dbm);
    return acc + (w * getAttenuation(t.frequency_ghz)) / (4 * Math.PI);
  }, 0);
  const normalized = Math.min(100, Math.round((totalScore / (maxPossible || 1)) * 100));

  // Level
  let level = 'LOW';
  let levelClass = 'emf-low';
  if (normalized > 80) { level = 'CRITICAL'; levelClass = 'emf-critical'; }
  else if (normalized > 60) { level = 'HIGH'; levelClass = 'emf-high'; }
  else if (normalized > 40) { level = 'MODERATE'; levelClass = 'emf-moderate'; }

  // Sort contributions by score desc
  contributions.sort(function (a, b) { return b.score - a.score; });
  const topContrib = contributions.slice(0, 4);

  // Build popup content
  const container = document.createElement('div');
  container.className = 'pin-popup emf-popup';

  const header = document.createElement('div');
  header.className = 'popup-header';
  const title = document.createElement('span');
  title.className = 'popup-header-title';
  title.textContent = '> EMF SCORE AT POINT';
  header.appendChild(title);
  container.appendChild(header);

  const grid = document.createElement('div');
  grid.className = 'data-grid';

  function addRow(label, value) {
    const lbl = document.createElement('span');
    lbl.className = 'data-label';
    lbl.textContent = label;
    grid.appendChild(lbl);
    const val = document.createElement('span');
    val.className = 'data-value';
    val.textContent = ': ' + value;
    grid.appendChild(val);
  }

  addRow('COORDS', lat.toFixed(5) + ', ' + lng.toFixed(5));
  addRow('RAW', totalScore.toExponential(2) + ' W/m\u00B2');
  addRow('INDEX', normalized + ' / 100');

  // Level with color
  const levelLbl = document.createElement('span');
  levelLbl.className = 'data-label';
  levelLbl.textContent = 'LEVEL';
  grid.appendChild(levelLbl);
  const levelVal = document.createElement('span');
  levelVal.className = 'data-value ' + levelClass;
  levelVal.textContent = ': [' + level + ']';
  grid.appendChild(levelVal);

  addRow('TOWERS', contributions.length + ' IN RANGE');

  container.appendChild(grid);

  // Top contributors
  if (topContrib.length) {
    const contribSection = document.createElement('div');
    contribSection.className = 'emf-contributors';
    topContrib.forEach(function (c) {
      const pct = Math.round((c.score / totalScore) * 100);
      const row = document.createElement('div');
      row.className = 'emf-contrib-row';
      row.textContent = c.name + ' \u2014 ' + c.distance + 'm \u2014 ' + pct + '%';
      contribSection.appendChild(row);
    });
    container.appendChild(contribSection);
  }

  L.popup({ maxWidth: 320, minWidth: 260, className: 'terminal-popup' })
    .setLatLng(e.latlng)
    .setContent(container)
    .openOn(map);
}

// --- Disclaimer with coverage info ---
function updateDisclaimer(activeCount, totalCount) {
  if (!disclaimerEl) return;
  const missing = totalCount - activeCount;
  let text = '> EMF INDEX: ' + activeCount + '/' + totalCount + ' TOWERS';
  if (missing > 0) {
    text += ' | ' + missing + ' MISSING SIGNAL DATA';
  }
  text += ' | ESTIMATE ONLY';
  disclaimerEl.textContent = text;
}

function showDisclaimer() {
  if (disclaimerEl) return;
  disclaimerEl = document.createElement('div');
  disclaimerEl.className = 'emf-disclaimer';
  disclaimerEl.textContent = '> EMF INDEX: LOADING...';
  document.body.appendChild(disclaimerEl);
}

function hideDisclaimer() {
  if (disclaimerEl) {
    disclaimerEl.remove();
    disclaimerEl = null;
  }
}

// --- Public API ---
export function toggleEMF() {
  const map = getMap();
  emfVisible = !emfVisible;

  if (emfVisible) {
    renderHeatmap();
    // Only zoom visual adjustment — no data recalc on moveend
    map.on('zoomend', onZoomEnd);
    onMapClickHandler = handleMapClick;
    map.on('click', onMapClickHandler);
    showDisclaimer();
    // Update disclaimer after render
    const { active, incomplete } = getActiveTowers();
    updateDisclaimer(active.length, active.length + incomplete.length);
  } else {
    map.off('zoomend', onZoomEnd);
    if (onMapClickHandler) {
      map.off('click', onMapClickHandler);
      onMapClickHandler = null;
    }
    if (heatLayer) { map.removeLayer(heatLayer); heatLayer = null; }
    hideDisclaimer();
  }

  return emfVisible;
}

export function isEMFVisible() { return emfVisible; }

// Force refresh (called after pin save/delete)
export function refreshEMF() {
  if (emfVisible) renderHeatmap();
}
