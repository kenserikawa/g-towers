import { OPENCELLID_API_KEY, OPERATORS } from './config.js';
import { getMap, towerIcon, showMapPopup, closeMapPopup } from './map.js';
import { showToast } from './ui.js';
import { getAllCachedPins } from './cache.js';
import { haversineDistance } from './geolocation.js';

let scanning = false;
let suggestionMarkers = []; // maplibregl.Marker[]
let onConfirmCallback = null;

// Scan cache — avoid re-querying same area within 1 hour
const SCAN_CACHE_KEY = '5g_scan_cache';
const SCAN_TTL_MS = 60 * 60 * 1000;

// Appended to status/toast text when the viewport was larger than the API limit
const CLAMPED_NOTE = ' Only the central ~2\u00D72 km of this view was scanned \u2014 zoom in to cover the rest.';

export function initScan(confirmCallback) {
  onConfirmCallback = confirmCallback;
  // Clear stale scan cache from previous broken API URL
  try { localStorage.removeItem(SCAN_CACHE_KEY); } catch (e) { /* ignore */ }
}

export function isScanning() { return scanning; }

// --- Bounds helpers (plain { south, west, north, east } objects) ---
function boundsFromMap(map) {
  var b = map.getBounds();
  return { south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() };
}

// --- Cache helpers ---
function getScanCacheKey(bounds) {
  var round = function (n) { return Math.round(n * 100) / 100; };
  return round(bounds.south) + ',' + round(bounds.west) + ',' +
         round(bounds.north) + ',' + round(bounds.east);
}

function getCachedScan(key) {
  try {
    var cache = JSON.parse(localStorage.getItem(SCAN_CACHE_KEY) || '{}');
    if (cache[key] && Date.now() - cache[key].ts < SCAN_TTL_MS) {
      return cache[key].data;
    }
  } catch (e) { /* ignore parse errors */ }
  return null;
}

function setCachedScan(key, data) {
  try {
    var cache = JSON.parse(localStorage.getItem(SCAN_CACHE_KEY) || '{}');
    // Prune old entries to avoid localStorage bloat
    var keys = Object.keys(cache);
    if (keys.length > 50) {
      var oldest = keys.sort(function (a, b) { return cache[a].ts - cache[b].ts; });
      for (var i = 0; i < 10; i++) delete cache[oldest[i]];
    }
    cache[key] = { data: data, ts: Date.now() };
    localStorage.setItem(SCAN_CACHE_KEY, JSON.stringify(cache));
  } catch (e) { /* ignore storage errors */ }
}

// --- Operator lookup ---
function resolveOperator(mcc, mnc) {
  return OPERATORS[mcc + '-' + mnc] || ('MCC:' + mcc + ' MNC:' + mnc);
}

// --- Radio type to cell_type mapping ---
function radioToCellType(radio) {
  if (!radio) return null;
  var r = radio.toUpperCase();
  if (r === 'NR') return 'macro';       // 5G NR — typically macro
  if (r === 'LTE') return 'macro';      // LTE — typically macro
  if (r === 'UMTS') return 'macro';     // 3G
  if (r === 'GSM') return 'macro';      // 2G
  if (r === 'CDMA') return 'macro';
  return null;
}

// --- Radio type to frequency band guess ---
function radioToFrequency(radio) {
  if (!radio) return null;
  var r = radio.toUpperCase();
  if (r === 'NR') return 3.5;    // 5G NR — n78 most common in Spain
  if (r === 'LTE') return 0.7;   // LTE — 700 MHz common
  return null;
}

// --- Clamp bounds to OpenCelliD's 4 km² BBOX limit ---
// Returns { bounds, clamped }: bounds centred on the original, shrunk if needed.
function clampBounds(bounds) {
  var MAX_AREA_M2 = 4000000; // 4 km²
  var centerLat = (bounds.south + bounds.north) / 2;
  var centerLng = (bounds.west + bounds.east) / 2;

  // Approximate metres per degree at this latitude
  var latLen = 111320; // m per degree latitude (roughly constant)
  var lngLen = 111320 * Math.cos(centerLat * Math.PI / 180);

  var height = (bounds.north - bounds.south) * latLen;
  var width = (bounds.east - bounds.west) * lngLen;
  var area = height * width;

  if (area <= MAX_AREA_M2) return { bounds: bounds, clamped: false };

  // Shrink proportionally so area = MAX_AREA_M2
  var scale = Math.sqrt(MAX_AREA_M2 / area);
  var halfLat = ((bounds.north - bounds.south) * scale) / 2;
  var halfLng = ((bounds.east - bounds.west) * scale) / 2;

  return {
    bounds: {
      south: centerLat - halfLat,
      west: centerLng - halfLng,
      north: centerLat + halfLat,
      east: centerLng + halfLng,
    },
    clamped: true,
  };
}

// --- Query OpenCelliD (bounds must already be within the 4 km² limit) ---
async function queryOpenCelliD(bounds) {
  // BBOX format: latmin,lonmin,latmax,lonmax (raw commas, no encoding)
  var bbox = bounds.south + ',' + bounds.west + ',' +
             bounds.north + ',' + bounds.east;

  // Max limit is 50 per OpenCelliD API docs
  // Never log this URL: it carries the API key.
  var url = 'https://www.opencellid.org/cell/getInArea' +
    '?key=' + encodeURIComponent(OPENCELLID_API_KEY) +
    '&BBOX=' + bbox +
    '&format=json&limit=50';

  var res = await fetch(url);
  if (!res.ok) {
    var errText = await res.text().catch(function () { return ''; });
    errText = String(errText).slice(0, 200);
    console.error('[scan] OpenCelliD response:', res.status, errText);
    throw new Error('OpenCelliD error (' + res.status + ')' + (errText ? ': ' + errText : ''));
  }

  var data = await res.json();

  // OpenCelliD reports failures (bad key, quota, bad BBOX) as a 200 with an
  // { error, code } body. That is a failed scan, not "no towers here".
  if (!data || typeof data !== 'object') {
    throw new Error('OpenCelliD returned an unexpected response.');
  }
  if (!Array.isArray(data.cells)) {
    if (data.error != null || data.code != null) {
      var detail = data.error != null ? String(data.error) : 'code ' + data.code;
      console.error('[scan] OpenCelliD error:', detail, data.code != null ? '(code ' + data.code + ')' : '');
      throw new Error('OpenCelliD error: ' + detail.slice(0, 200));
    }
    throw new Error('OpenCelliD returned an unexpected response.');
  }

  var raw = data.cells;
  console.log('[scan] OpenCelliD returned', raw.length, 'cells');

  // Normalize OpenCelliD "lon" → "lng" at ingest so downstream code is consistent
  return raw.map(function (cell) {
    return Object.assign({}, cell, {
      lat: parseFloat(cell.lat),
      lng: parseFloat(cell.lon)
    });
  }).filter(function (cell) {
    return isFinite(cell.lat) && isFinite(cell.lng);
  });
}

// --- Query OSM Overpass for tower metadata ---
async function queryOSMTower(lat, lng, radiusM) {
  var query = '[out:json][timeout:10];(' +
    'node["man_made"="mast"](around:' + radiusM + ',' + lat + ',' + lng + ');' +
    'node["tower:type"="communication"](around:' + radiusM + ',' + lat + ',' + lng + ');' +
    'way["man_made"="mast"](around:' + radiusM + ',' + lat + ',' + lng + ');' +
    ');out body 1;';

  try {
    var res = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      body: query,
    });
    if (!res.ok) return null;
    var data = await res.json();
    return (data.elements && data.elements[0] && data.elements[0].tags) ? data.elements[0].tags : null;
  } catch (e) {
    console.warn('[scan] OSM Overpass query failed:', e);
    return null;
  }
}

// --- Deduplicate against existing pins ---
async function filterAlreadyPinned(cells) {
  var existing;
  try {
    existing = await getAllCachedPins();
  } catch (e) {
    existing = [];
  }

  return cells.filter(function (cell) {
    return !existing.some(function (pin) {
      return haversineDistance(cell.lat, cell.lng, pin.lat, pin.lng) < 25;
    });
  });
}

// --- Main scan flow ---
export async function scanViewport(statusCallback) {
  if (scanning) return;
  scanning = true;

  var map = getMap();
  // OpenCelliD only answers for areas up to 4 km², so a wide view is scanned
  // at its centre only. The cache key and the messages reflect what was
  // actually scanned.
  var clampedResult = clampBounds(boundsFromMap(map));
  var bounds = clampedResult.bounds;
  var areaNote = clampedResult.clamped ? CLAMPED_NOTE : '';
  var cacheKey = getScanCacheKey(bounds);

  statusCallback('scanning', 'Searching tower databases\u2026');

  try {
    // Check cache first
    var cached = getCachedScan(cacheKey);
    var cells;

    if (cached) {
      cells = cached;
      statusCallback('scanning', 'Using saved results (' + cells.length + ' cells)\u2026');
    } else {
      cells = await queryOpenCelliD(bounds);
      setCachedScan(cacheKey, cells);
    }

    if (!cells.length) {
      statusCallback('done', 'No towers in the database for this area.' + areaNote);
      showToast('No cell towers found in OpenCelliD for this area.' + areaNote, 'warning');
      return;
    }

    statusCallback('scanning', 'Found ' + cells.length + ' cells, checking against the map\u2026');

    // Deduplicate against existing pins
    var newCells = await filterAlreadyPinned(cells);

    if (!newCells.length) {
      statusCallback('done', 'All ' + cells.length + ' known towers here are already on the map.' + areaNote);
      showToast('All known towers in this area are already on the map.' + areaNote, 'success');
      return;
    }

    // Clear previous suggestions
    clearSuggestions();

    // Enrich top results with OSM data (limit to first 10 to avoid rate limiting)
    var toEnrich = newCells.slice(0, 10);
    statusCallback('scanning', 'Looking up ' + toEnrich.length +
      (toEnrich.length === 1 ? ' tower' : ' towers') + ' in OpenStreetMap\u2026');

    for (var i = 0; i < toEnrich.length; i++) {
      var cell = toEnrich[i];
      var osmTags = await queryOSMTower(cell.lat, cell.lng, 100);
      addSuggestionMarker(cell, osmTags);
    }

    // Add remaining without OSM enrichment
    for (var j = 10; j < newCells.length; j++) {
      addSuggestionMarker(newCells[j], null);
    }

    var total = newCells.length;
    var found = total + (total === 1 ? ' new tower found.' : ' new towers found.');
    statusCallback('done', found + areaNote);
    showToast(found + ' Select a marker to review it.' + areaNote, 'success');

  } catch (err) {
    console.error('[scan] Failed:', err);
    statusCallback('error', 'Scan failed');
    showToast(err.message || 'Scan failed. Please try again.', 'error');
  } finally {
    scanning = false;
  }
}

// --- Suggestion markers (distinct "suggested, not yet saved" tower glyph) ---
function removeSuggestionMarker(marker) {
  marker.remove();
  var idx = suggestionMarkers.indexOf(marker);
  if (idx !== -1) suggestionMarkers.splice(idx, 1);
}

function addSuggestionMarker(cell, osmTags) {
  var map = getMap();
  var el = towerIcon({ suggestion: true });
  el.style.cursor = 'pointer';
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  el.setAttribute('aria-label', 'Suggested tower: ' + resolveOperator(cell.mcc, cell.mnc) +
    (cell.radio ? ' ' + String(cell.radio).toUpperCase() : ''));

  var marker = new maplibregl.Marker({ element: el, anchor: 'bottom' })
    .setLngLat([cell.lng, cell.lat])
    .addTo(map);

  function openCard(ev) {
    // Keep the click from reaching the map (it would close the popup again
    // or trigger other map click handlers).
    if (ev) ev.stopPropagation();
    var popup = showMapPopup(
      [cell.lng, cell.lat],
      buildSuggestionPopup(cell, osmTags, marker),
      { maxWidth: Math.min(window.innerWidth - 32, 320) + 'px' }
    );
    // Lift the card above the glyph (the marker is anchored at its bottom).
    if (popup && typeof popup.setOffset === 'function') popup.setOffset([0, -36]);
  }

  el.addEventListener('click', openCard);
  el.addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      openCard(ev);
    }
  });

  suggestionMarkers.push(marker);
}

function titleCase(text) {
  var s = String(text).replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function buildSuggestionPopup(cell, osmTags, marker) {
  var container = document.createElement('div');
  container.className = 'pin-popup suggestion-popup';

  // Header
  var header = document.createElement('div');
  header.className = 'popup-header suggestion-header';
  var title = document.createElement('span');
  title.className = 'popup-header-title';
  title.textContent = 'Suggested tower';
  header.appendChild(title);
  container.appendChild(header);

  // Data grid
  var grid = document.createElement('div');
  grid.className = 'data-grid';

  function addRow(label, value) {
    var lbl = document.createElement('span');
    lbl.className = 'data-label';
    lbl.textContent = label;
    grid.appendChild(lbl);
    var val = document.createElement('span');
    val.className = 'data-value';
    val.textContent = value;
    grid.appendChild(val);
  }

  addRow('Source', 'OpenCelliD' + (osmTags ? ' + OpenStreetMap' : ''));
  addRow('Operator', resolveOperator(cell.mcc, cell.mnc));
  addRow('Radio type', cell.radio ? String(cell.radio).toUpperCase() : 'Unknown');
  addRow('Cell ID', String(cell.cellid || '--'));

  if (cell.averageSignalStrength) {
    addRow('Average signal', cell.averageSignalStrength + ' dBm');
  }
  if (cell.samples) {
    addRow('Samples', cell.samples + (Number(cell.samples) === 1 ? ' reading' : ' readings'));
  }
  if (cell.updated) {
    var lastSeen = new Date(cell.updated * 1000).toISOString().slice(0, 10);
    addRow('Last seen', lastSeen);
  }

  addRow('Latitude', cell.lat.toFixed(5));
  addRow('Longitude', cell.lng.toFixed(5));

  // OSM enrichment
  if (osmTags) {
    var osmParts = [];
    if (osmTags['man_made']) osmParts.push(titleCase(osmTags['man_made']));
    if (osmTags['height']) osmParts.push(osmTags['height'] + ' m');
    if (osmTags['material']) osmParts.push(titleCase(osmTags['material']));
    if (osmParts.length) addRow('OpenStreetMap match', osmParts.join(' / '));
    if (osmTags['operator']) addRow('OpenStreetMap operator', osmTags['operator']);
  }

  container.appendChild(grid);

  // Action buttons
  var actions = document.createElement('div');
  actions.className = 'suggestion-actions';

  var confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'suggestion-confirm';
  confirmBtn.textContent = 'Add this tower';
  confirmBtn.addEventListener('click', function () {
    closeMapPopup();
    removeSuggestionMarker(marker);
    if (onConfirmCallback) {
      // Build detection object matching expected shape
      var lng = cell.lng;
      var operatorName = resolveOperator(cell.mcc, cell.mnc);
      var radioUpper = (cell.radio || '').toUpperCase();

      onConfirmCallback({
        lat: cell.lat,
        lng: lng,
        type: radioToCellType(cell.radio) || 'macro',
        confidence: cell.samples ? Math.min(cell.samples / 20, 1) : 0.5,
        cell_id: cell.cellid ? String(cell.cellid) : null,
        measured_rssi_dbm: cell.averageSignalStrength || null,
        measurement_device: 'OpenCelliD crowdsource',
        frequency_ghz: radioToFrequency(cell.radio),
        operator: operatorName,
        radio: radioUpper,
        name: operatorName + ' ' + radioUpper + (cell.cellid ? ' #' + cell.cellid : ''),
        detection_source: 'opencellid_scan',
        detection_confidence: cell.samples ? Math.min(cell.samples / 20, 1) : 0.5,
        detection_model: 'opencellid',
        osm: osmTags || null,
      });
    }
  });

  var dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'suggestion-dismiss';
  dismissBtn.textContent = 'Dismiss';
  dismissBtn.addEventListener('click', function () {
    closeMapPopup();
    removeSuggestionMarker(marker);
  });

  actions.appendChild(confirmBtn);
  actions.appendChild(dismissBtn);
  container.appendChild(actions);

  return container;
}

export function clearSuggestions() {
  suggestionMarkers.forEach(function (marker) { marker.remove(); });
  suggestionMarkers = [];
  closeMapPopup();
}
