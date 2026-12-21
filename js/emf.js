import { getMap, onMapStyleReady, showMapPopup, closeMapPopup } from './map.js';
import { getPinsCache } from './modal.js';

const SOURCE_ID = 'emf';
const LAYER_ID = 'emf-heat';

let emfVisible = false;
let disclaimerEl = null;
let onMapClickHandler = null;
let styleHookRegistered = false;
let emfPopup = null;

// --- Physics helpers ---
function dBmToWatts(dBm) {
  return Math.pow(10, (dBm - 30) / 10);
}

// ICNIRP (2020) general-public reference level for power density, in W/m².
function referenceLevel(ghz) {
  if (ghz < 0.4) return 2;
  if (ghz <= 2) return (ghz * 1000) / 200;
  return 10;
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

// Number, or null when the field is missing/blank/not numeric.
// `!= null` rather than truthiness so a valid 0 dBm is kept.
function toNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return isFinite(n) ? n : null;
}

// --- Get all pins and split into active (with signal data) vs incomplete ---
function getActiveTowers() {
  const cache = getPinsCache() || {};
  const active = [];
  const incomplete = [];
  Object.keys(cache).forEach(function (id) {
    const p = cache[id];
    if (!p) return;
    const power = toNumber(p.power_dbm);
    const freq = toNumber(p.frequency_ghz);
    const lat = toNumber(p.lat);
    const lng = toNumber(p.lng);
    if (power != null && freq != null && freq > 0 && lat != null && lng != null) {
      active.push({
        id: p.id,
        lat: lat,
        lng: lng,
        power_dbm: power,
        frequency_ghz: freq,
        radius_m: toNumber(p.radius_m) || 1000,
        name: p.name,
      });
    } else {
      incomplete.push(p);
    }
  });
  return { active: active, incomplete: incomplete };
}

function buildFeatureCollection(active) {
  return {
    type: 'FeatureCollection',
    features: active.map(function (t) {
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [t.lng, t.lat] },
        properties: {
          power: dBmToWatts(t.power_dbm), // watts
          radius_m: t.radius_m,
        },
      };
    }),
  };
}

// --- Heatmap layer (one point per tower, styled by zoom expressions) ---
function firstSymbolLayerId(map) {
  const style = map.getStyle();
  const layers = (style && style.layers) || [];
  for (let i = 0; i < layers.length; i++) {
    if (layers[i].type === 'symbol') return layers[i].id;
  }
  return undefined;
}

function ensureHeatLayer(map) {
  if (!emfVisible || !map) return;
  const data = buildFeatureCollection(getActiveTowers().active);

  if (!map.getSource(SOURCE_ID)) {
    map.addSource(SOURCE_ID, { type: 'geojson', data: data });
  } else {
    map.getSource(SOURCE_ID).setData(data);
  }

  if (!map.getLayer(LAYER_ID)) {
    map.addLayer({
      id: LAYER_ID,
      type: 'heatmap',
      source: SOURCE_ID,
      paint: {
        'heatmap-weight': [
          'interpolate', ['linear'], ['get', 'power'],
          0, 0,
          20, 0.5,
          200, 1,
        ],
        'heatmap-radius': [
          'interpolate', ['linear'], ['zoom'],
          10, 8,
          14, 40,
          17, 120,
        ],
        'heatmap-intensity': [
          'interpolate', ['linear'], ['zoom'],
          8, 0.6,
          14, 1,
          17, 1.6,
        ],
        'heatmap-color': [
          'interpolate', ['linear'], ['heatmap-density'],
          0, 'rgba(59, 15, 112, 0)',
          0.15, '#3b0f70',
          0.4, '#b5367a',
          0.7, '#fb8861',
          1, '#fcfdbf',
        ],
        'heatmap-opacity': 0.75,
      },
    }, firstSymbolLayerId(map)); // keep map labels readable above the heat
  }
}

function removeHeatLayer(map) {
  try {
    if (map.getLayer(LAYER_ID)) map.removeLayer(LAYER_ID);
    if (map.getSource(SOURCE_ID)) map.removeSource(SOURCE_ID);
  } catch (e) {
    // Style is mid-switch: the layer and source are gone with the old style.
  }
}

function renderHeatmap() {
  if (!emfVisible) return;
  const map = getMap();
  const { active, incomplete } = getActiveTowers();

  try {
    ensureHeatLayer(map);
  } catch (e) {
    // Style not loaded yet — the onMapStyleReady hook adds the layer later.
  }
  updateDisclaimer(active.length, active.length + incomplete.length);
}

// --- Formatting ---
function formatDensity(s) {
  if (s >= 1) return s.toFixed(2) + ' W/m\u00B2';
  if (s >= 1e-3) return (s * 1e3).toFixed(2) + ' mW/m\u00B2';
  if (s >= 1e-6) return (s * 1e6).toFixed(2) + ' \u00B5W/m\u00B2';
  return (s * 1e9).toFixed(2) + ' nW/m\u00B2';
}

function formatPercent(p) {
  if (p >= 100) return Math.round(p) + ' %';
  if (p >= 10) return p.toFixed(1) + ' %';
  if (p >= 0.01) return p.toFixed(2) + ' %';
  return 'under 0.01 %';
}

function levelFor(percent) {
  if (percent >= 100) return { label: 'Above reference level', cls: 'emf-critical' };
  if (percent >= 50) return { label: 'High', cls: 'emf-high' };
  if (percent >= 10) return { label: 'Moderate', cls: 'emf-moderate' };
  if (percent >= 1) return { label: 'Low', cls: 'emf-low' };
  return { label: 'Very low', cls: 'emf-low' };
}

// --- Point inspection on click ---
function handleMapClick(e) {
  if (!emfVisible) return;
  // Another handler (a tower, a marker) already claimed this click.
  if (e.defaultPrevented) return;
  const target = e.originalEvent && e.originalEvent.target;
  if (target && target.closest && target.closest('.maplibregl-marker, .maplibregl-popup')) return;

  const lat = e.lngLat.lat;
  const lng = e.lngLat.lng;
  const { active } = getActiveTowers();

  let totalDensity = 0; // W/m²
  let totalPercent = 0; // % of the ICNIRP general-public reference level
  const contributions = [];

  active.forEach(function (t) {
    const distance = haversineDistance(lat, lng, t.lat, t.lng);
    if (distance > t.radius_m) return;
    const d = Math.max(distance, 1);
    // Free-space power density of an isotropic source: S = P / (4π d²)
    const density = dBmToWatts(t.power_dbm) / (4 * Math.PI * d * d);
    const percent = (density / referenceLevel(t.frequency_ghz)) * 100;
    totalDensity += density;
    totalPercent += percent;
    contributions.push({ name: t.name, distance: Math.round(distance), percent: percent });
  });

  if (!contributions.length) return;

  const level = levelFor(totalPercent);

  contributions.sort(function (a, b) { return b.percent - a.percent; });
  const topContrib = contributions.slice(0, 4);

  // Build popup content
  const container = document.createElement('div');
  container.className = 'pin-popup emf-popup';

  const header = document.createElement('div');
  header.className = 'popup-header';
  const title = document.createElement('span');
  title.className = 'popup-header-title';
  title.textContent = 'Estimated exposure at this point';
  header.appendChild(title);
  container.appendChild(header);

  const grid = document.createElement('div');
  grid.className = 'data-grid';

  function addRow(label, value, valueClass) {
    const lbl = document.createElement('span');
    lbl.className = 'data-label';
    lbl.textContent = label;
    grid.appendChild(lbl);
    const val = document.createElement('span');
    val.className = 'data-value' + (valueClass ? ' ' + valueClass : '');
    val.textContent = value;
    grid.appendChild(val);
  }

  addRow('Location', lat.toFixed(5) + ', ' + lng.toFixed(5));
  addRow('Power density', formatDensity(totalDensity));
  addRow('Share of ICNIRP public limit', formatPercent(totalPercent));
  addRow('Level', level.label, level.cls);
  addRow('Towers in range', String(contributions.length));

  container.appendChild(grid);

  // Top contributors
  if (topContrib.length) {
    const contribSection = document.createElement('div');
    contribSection.className = 'emf-contributors';
    topContrib.forEach(function (c) {
      const share = totalPercent > 0 ? Math.round((c.percent / totalPercent) * 100) : 0;
      const row = document.createElement('div');
      row.className = 'emf-contrib-row';
      row.textContent = (c.name || 'Unnamed tower') + ' \u2014 ' + c.distance + ' m \u2014 ' + share + ' %';
      contribSection.appendChild(row);
    });
    container.appendChild(contribSection);
  }

  const note = document.createElement('p');
  note.className = 'emf-note';
  note.textContent = 'Free-space estimate from each tower\u2019s transmit power. ' +
    'It ignores antenna gain, direction and obstacles, so real exposure can differ a lot.';
  container.appendChild(note);

  emfPopup = showMapPopup([lng, lat], container, { maxWidth: '320px' });
}

// --- Disclaimer with coverage info ---
function updateDisclaimer(activeCount, totalCount) {
  if (!disclaimerEl) return;
  const missing = totalCount - activeCount;
  let text = 'Exposure estimate from ' + activeCount + ' of ' + totalCount +
    (totalCount === 1 ? ' tower.' : ' towers.');
  if (missing > 0) {
    text += ' ' + missing + (missing === 1 ? ' has' : ' have') + ' no power or frequency data.';
  }
  if (activeCount > 0) text += ' Click the map to inspect a point.';
  text += ' Rough estimate only.';
  disclaimerEl.textContent = text;
}

function showDisclaimer() {
  if (disclaimerEl) return;
  disclaimerEl = document.createElement('div');
  disclaimerEl.className = 'emf-disclaimer';
  disclaimerEl.textContent = 'Loading exposure estimate\u2026';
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
    // Re-add the layer after every base-style switch (registered once).
    if (!styleHookRegistered) {
      styleHookRegistered = true;
      onMapStyleReady(function (m) {
        if (emfVisible) ensureHeatLayer(m);
      });
    }
    showDisclaimer();
    renderHeatmap();
    onMapClickHandler = handleMapClick;
    map.on('click', onMapClickHandler);
  } else {
    if (onMapClickHandler) {
      map.off('click', onMapClickHandler);
      onMapClickHandler = null;
    }
    removeHeatLayer(map);
    if (emfPopup && typeof emfPopup.isOpen === 'function' && emfPopup.isOpen()) closeMapPopup();
    emfPopup = null;
    hideDisclaimer();
  }

  return emfVisible;
}

export function isEMFVisible() { return emfVisible; }

// Force refresh (called after pin save/delete)
export function refreshEMF() {
  if (emfVisible) renderHeatmap();
}
