import { OPENCELLID_API_KEY, OPERATORS } from './config.js';
import { getMap, towerIcon } from './map.js';
import { showToast } from './ui.js';
import { getAllCachedPins } from './cache.js';
import { haversineDistance } from './geolocation.js';

let scanning = false;
let suggestionMarkers = [];
let suggestionLayer = null;
let onConfirmCallback = null;

// Scan cache — avoid re-querying same area within 1 hour
const SCAN_CACHE_KEY = '5g_scan_cache';
const SCAN_TTL_MS = 60 * 60 * 1000;

export function initScan(confirmCallback) {
  onConfirmCallback = confirmCallback;
  var map = getMap();
  suggestionLayer = L.layerGroup().addTo(map);
  // Clear stale scan cache from previous broken API URL
  try { localStorage.removeItem(SCAN_CACHE_KEY); } catch (e) { /* ignore */ }
}

export function isScanning() { return scanning; }

// --- Cache helpers ---
function getScanCacheKey(bounds) {
  var round = function (n) { return Math.round(n * 100) / 100; };
  return round(bounds.getSouth()) + ',' + round(bounds.getWest()) + ',' +
         round(bounds.getNorth()) + ',' + round(bounds.getEast());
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
// Returns a LatLngBounds centred on the original, shrunk if needed.
function clampBounds(bounds) {
  var MAX_AREA_M2 = 4000000; // 4 km²
  var center = bounds.getCenter();
  var south = bounds.getSouth(), north = bounds.getNorth();
  var west = bounds.getWest(), east = bounds.getEast();

  // Approximate metres per degree at this latitude
  var latLen = 111320; // m per degree latitude (roughly constant)
  var lngLen = 111320 * Math.cos(center.lat * Math.PI / 180);

  var height = (north - south) * latLen;
  var width = (east - west) * lngLen;
  var area = height * width;

  if (area <= MAX_AREA_M2) return bounds;

  // Shrink proportionally so area = MAX_AREA_M2
  var scale = Math.sqrt(MAX_AREA_M2 / area);
  var halfLat = ((north - south) * scale) / 2;
  var halfLng = ((east - west) * scale) / 2;

  return L.latLngBounds(
    [center.lat - halfLat, center.lng - halfLng],
    [center.lat + halfLat, center.lng + halfLng]
  );
}

// --- Query OpenCelliD ---
async function queryOpenCelliD(bounds) {
  // Clamp to API's 4 km² limit
  bounds = clampBounds(bounds);

  // BBOX format: latmin,lonmin,latmax,lonmax (raw commas, no encoding)
  var bbox = bounds.getSouth() + ',' + bounds.getWest() + ',' +
             bounds.getNorth() + ',' + bounds.getEast();

  // Max limit is 50 per OpenCelliD API docs
  var url = 'https://www.opencellid.org/cell/getInArea' +
    '?key=' + encodeURIComponent(OPENCELLID_API_KEY) +
    '&BBOX=' + bbox +
    '&format=json&limit=50';

  console.log('[scan] OpenCelliD request:', url);

  var res = await fetch(url);
  if (!res.ok) {
    var errText = await res.text().catch(function () { return ''; });
    console.error('[scan] OpenCelliD response:', res.status, errText);
    throw new Error('OpenCelliD error (' + res.status + '): ' + errText);
  }

  var data = await res.json();
  var raw = data.cells || [];
  console.log('[scan] OpenCelliD returned', raw.length, 'cells');

  // Normalize OpenCelliD "lon" → "lng" at ingest so downstream code is consistent
  return raw.map(function (cell) {
    return Object.assign({}, cell, {
      lat: parseFloat(cell.lat),
      lng: parseFloat(cell.lon)
    });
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
  var bounds = map.getBounds();
  var cacheKey = getScanCacheKey(bounds);

  statusCallback('scanning', '> QUERYING TOWER DATABASES...');

  try {
    // Check cache first
    var cached = getCachedScan(cacheKey);
    var cells;

    if (cached) {
      cells = cached;
      statusCallback('scanning', '> USING CACHED DATA (' + cells.length + ' CELLS)');
    } else {
      cells = await queryOpenCelliD(bounds);
      setCachedScan(cacheKey, cells);
    }

    if (!cells.length) {
      statusCallback('done', '> NO TOWERS IN DATABASE FOR THIS AREA');
      showToast('No cell towers found in OpenCelliD for this viewport.', 'warning');
      scanning = false;
      return;
    }

    statusCallback('scanning', '> FOUND ' + cells.length + ' CELLS, FILTERING...');

    // Deduplicate against existing pins
    var newCells = await filterAlreadyPinned(cells);

    if (!newCells.length) {
      statusCallback('done', '> ALL ' + cells.length + ' TOWERS ALREADY LOGGED');
      showToast('All known towers in this area are already pinned.', 'success');
      scanning = false;
      return;
    }

    // Clear previous suggestions
    clearSuggestions();

    // Enrich top results with OSM data (limit to first 10 to avoid rate limiting)
    var toEnrich = newCells.slice(0, 10);
    statusCallback('scanning', '> ENRICHING ' + toEnrich.length + ' TOWERS WITH OSM...');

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
    statusCallback('done', '> ' + total + ' UNLOGGED TOWER(S) FOUND');
    showToast(total + ' unlogged tower(s) found. Click markers to review.', 'success');

  } catch (err) {
    console.error('[scan] Failed:', err);
    statusCallback('error', '> SCAN FAILED');
    showToast(err.message || 'Scan failed. Check console for details.', 'error');
  } finally {
    scanning = false;
  }
}

// --- Suggestion marker (uses tower SVG at reduced opacity) ---
function suggestionIcon() {
  return towerIcon({ status: 'Unknown', verified: false, dispute_flag: false });
}

function addSuggestionMarker(cell, osmTags) {
  var marker = L.marker([cell.lat, cell.lng], { icon: suggestionIcon() });

  marker.bindPopup(function () {
    return buildSuggestionPopup(cell, osmTags, marker);
  }, { maxWidth: Math.min(window.innerWidth - 32, 320), minWidth: 260, className: 'terminal-popup' });

  suggestionLayer.addLayer(marker);
  suggestionMarkers.push(marker);
}

function buildSuggestionPopup(cell, osmTags, marker) {
  var container = document.createElement('div');
  container.className = 'pin-popup suggestion-popup';

  // Header
  var header = document.createElement('div');
  header.className = 'popup-header suggestion-header';
  var title = document.createElement('span');
  title.className = 'popup-header-title';
  title.textContent = '> TOWER FOUND IN DATABASE';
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
    val.textContent = ': ' + value;
    grid.appendChild(val);
  }

  addRow('SOURCE', 'OPENCELLID' + (osmTags ? ' + OSM' : ''));
  addRow('OPERATOR', resolveOperator(cell.mcc, cell.mnc));
  addRow('RADIO TYPE', (cell.radio || 'UNKNOWN').toUpperCase());
  addRow('CELL ID', String(cell.cellid || '--'));

  if (cell.averageSignalStrength) {
    addRow('SIGNAL AVG', cell.averageSignalStrength + ' dBm');
  }
  if (cell.samples) {
    addRow('SAMPLES', cell.samples + ' READINGS');
  }
  if (cell.updated) {
    var lastSeen = new Date(cell.updated * 1000).toISOString().slice(0, 10);
    addRow('LAST SEEN', lastSeen);
  }

  addRow('LAT', cell.lat.toFixed(5));
  addRow('LNG', cell.lng.toFixed(5));

  // OSM enrichment
  if (osmTags) {
    var osmParts = [];
    if (osmTags['man_made']) osmParts.push(osmTags['man_made'].toUpperCase());
    if (osmTags['height']) osmParts.push(osmTags['height'] + 'M');
    if (osmTags['material']) osmParts.push(osmTags['material'].toUpperCase());
    if (osmParts.length) addRow('OSM MATCH', osmParts.join(' / '));
    if (osmTags['operator']) addRow('OSM OPERATOR', osmTags['operator'].toUpperCase());
  }

  container.appendChild(grid);

  // Action buttons
  var actions = document.createElement('div');
  actions.className = 'suggestion-actions';

  var confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'suggestion-confirm';
  confirmBtn.textContent = '[ CONFIRM PIN ]';
  confirmBtn.addEventListener('click', function () {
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
    suggestionLayer.removeLayer(marker);
    var idx = suggestionMarkers.indexOf(marker);
    if (idx !== -1) suggestionMarkers.splice(idx, 1);
  });

  var dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'suggestion-dismiss';
  dismissBtn.textContent = '[ DISMISS ]';
  dismissBtn.addEventListener('click', function () {
    suggestionLayer.removeLayer(marker);
    var idx = suggestionMarkers.indexOf(marker);
    if (idx !== -1) suggestionMarkers.splice(idx, 1);
  });

  actions.appendChild(confirmBtn);
  actions.appendChild(dismissBtn);
  container.appendChild(actions);

  return container;
}

export function clearSuggestions() {
  suggestionLayer.clearLayers();
  suggestionMarkers = [];
}
