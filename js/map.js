import { DEFAULT_CENTER, PIN_STATUSES, FREQUENCY_BANDS } from './config.js';
import { getCurrentUserId, fetchComments, postComment, deleteComment, flagDispute, resolveDispute, verifyPin as dbVerifyPin, getCachedProfile, sb, refreshPin, getViewCount } from './db.js';
import { getUserLatLng, haversineDistance, formatDistance } from './geolocation.js';
import { showToast } from './ui.js';
import { getSignalWeatherCorrelation, buildCorrelationElement, logMeasurementWithWeather } from './weather.js';

// ---------------------------------------------------------------------------
// Map engine: MapLibre GL over OpenFreeMap vector tiles (no API key).
// The city is drawn in 3D and kept monochrome; towers are the only lit things.
// ---------------------------------------------------------------------------

/* global maplibregl */

export const STATUS_COLORS = {
  'Active': '#3DDC97',
  'Damaged': '#FF5C5C',
  'Under Maintenance': '#FFB224',
  'Unknown': '#B8C4DA',
};
const SUGGESTION_COLOR = '#8FB8FF';

export const BASE_STYLES = [
  { id: 'night', label: 'Night', url: 'https://tiles.openfreemap.org/styles/dark' },
  { id: 'day', label: 'Day', url: 'https://tiles.openfreemap.org/styles/positron' },
];
const STYLE_KEY = 'g-towers-tile-provider';
const VIEW_KEY = 'g-towers-view';
const LEGACY_STYLE_IDS = { 'carto-light': 'day', 'carto-dark': 'night', light: 'day', dark: 'night' };

const TOWER_LAYERS = ['tower-dot', 'tower-masts', 'tower-clusters'];
const TILT_PITCH = 58;

let map = null;
let baseStyleId = 'night';
let styleReady = false;
let styleRequest = 0;
const styleReadyCallbacks = [];

const pins = {};        // id -> pin
const factories = {};   // id -> function returning the detail DOM for that pin
let selectedId = null;
let coverageVisible = true;
let dataTimer = null;
let sharedPopup = null;

let onSelectCallback = null;
let onTapCallback = null;
let onStyleErrorCallback = null;
let startedFromKnown = false;

// Data quality label/colour lookup
function dataQualityInfo(score) {
  if (score >= 86) return { label: 'Verified data', color: '#3DDC97' };
  if (score >= 61) return { label: 'Good data', color: '#7FE3B8' };
  if (score >= 31) return { label: 'Partial data', color: '#FFB224' };
  return { label: 'Visual only', color: '#9AA7BF' };
}

export function getMap() { return map; }

const tileTries = new Map();      // "source/z/x/y" -> attempts so far
const tileRetryQueue = new Map(); // tiles waiting for the next attempt
let tileRetryTimer = null;
function retryQueuedTiles() {
  tileRetryTimer = null;
  const bySource = {};
  tileRetryQueue.forEach(function (entry) {
    (bySource[entry.source] = bySource[entry.source] || []).push(entry.id);
  });
  tileRetryQueue.clear();
  Object.keys(bySource).forEach(function (source) {
    try {
      if (map.getSource(source)) {
        console.debug('[map] asking again for ' + bySource[source].length + ' map tile(s)');
        map.refreshTiles(source, bySource[source]);
      }
    } catch (err) { /* the source went away with a style change */ }
  });
}
/** Reload the base map, failed tiles included (the connection came back). */
export function reloadBaseMap() {
  tileTries.clear();
  try {
    if (map && map.getSource('openmaptiles')) map.refreshTiles('openmaptiles');
  } catch (err) { /* style not ready: tiles load with it */ }
}
/** True when this visit started from a remembered position or a link to a place. */
export function startedFromKnownView() { return startedFromKnown; }
export function getBaseStyleId() { return baseStyleId; }
export function isNightStyle() { return baseStyleId === 'night'; }

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function savedStyleId() {
  let saved = null;
  try { saved = localStorage.getItem(STYLE_KEY); } catch (e) { /* storage blocked */ }
  const id = LEGACY_STYLE_IDS[saved] || saved;
  return BASE_STYLES.some(function (s) { return s.id === id; }) ? id : 'night';
}

function savedView() {
  try {
    const v = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null');
    if (v && isFinite(v.lng) && isFinite(v.lat) && isFinite(v.zoom)) return v;
  } catch (e) { /* ignore */ }
  return null;
}

// --- Base style: fetch the OpenFreeMap style and repaint it ---

const NIGHT = {
  bg: '#070B15', land: '#0A101E', water: '#071A38', green: '#0A1821', paved: '#0E1628',
  casing: '#070B15', road: '#18233C', major: '#243354', motorway: '#34487A', rail: '#141C30',
  boundary: '#3A486A', label: '#93A1BC', labelStrong: '#C9D3E6', roadLabel: '#566585',
};

function repaintNight(style) {
  style.layers.forEach(function (layer) {
    const id = layer.id;
    const paint = layer.paint = layer.paint || {};
    if (layer.type === 'background') {
      paint['background-color'] = NIGHT.bg;
    } else if (layer.type === 'fill') {
      if (id.indexOf('water') === 0) paint['fill-color'] = NIGHT.water;
      else if (id.indexOf('park') !== -1 || id.indexOf('wood') !== -1) paint['fill-color'] = NIGHT.green;
      else if (id.indexOf('residential') !== -1) paint['fill-color'] = NIGHT.land;
      else if (id.indexOf('aeroway') === 0 || id.indexOf('pier') !== -1) paint['fill-color'] = NIGHT.paved;
      delete paint['fill-outline-color'];
    } else if (layer.type === 'line') {
      let color = NIGHT.road;
      if (id.indexOf('waterway') === 0) color = NIGHT.water;
      else if (id.indexOf('casing') !== -1) color = NIGHT.casing;
      else if (id.indexOf('motorway') !== -1) color = NIGHT.motorway;
      else if (id.indexOf('major') !== -1) color = NIGHT.major;
      else if (id.indexOf('railway') === 0) color = NIGHT.rail;
      else if (id.indexOf('boundary') === 0) color = NIGHT.boundary;
      else if (id.indexOf('aeroway') === 0) color = NIGHT.major;
      paint['line-color'] = color;
    } else if (layer.type === 'symbol' && layer.layout && layer.layout['text-field']) {
      const strong = id.indexOf('place_city') === 0 || id.indexOf('place_country') === 0 || id === 'place_state';
      const road = layer['source-layer'] === 'transportation_name';
      paint['text-color'] = strong ? NIGHT.labelStrong : (road ? NIGHT.roadLabel : NIGHT.label);
      paint['text-halo-color'] = NIGHT.bg;
      paint['text-halo-width'] = 1.2;
      paint['text-halo-blur'] = 0.4;
    }
  });
  style.sky = {
    'sky-color': '#070B16',
    'horizon-color': '#2B3F78',
    'fog-color': '#0A0F1C',
    'sky-horizon-blend': 0.7,
    'horizon-fog-blend': 0.7,
    'fog-ground-blend': 0.55,
    'atmosphere-blend': 0.6,
  };
  style.light = { anchor: 'viewport', color: '#C7D6FF', intensity: 0.42, position: [1.4, 210, 35] };
}

function prepareStyle(style, id) {
  // The flat building footprints are replaced by the extruded layer below.
  style.layers.forEach(function (layer) {
    if (layer.type === 'fill' && layer['source-layer'] === 'building') {
      layer.layout = Object.assign({}, layer.layout, { visibility: 'none' });
    }
  });
  if (id === 'night') repaintNight(style);
  return style;
}

function fallbackStyle() {
  return {
    version: 8,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {},
    layers: [{ id: 'background', type: 'background', paint: { 'background-color': NIGHT.bg } }],
  };
}

function loadBaseStyle(id) {
  const def = BASE_STYLES.find(function (s) { return s.id === id; }) || BASE_STYLES[0];
  const request = ++styleRequest;
  styleReady = false;
  return fetch(def.url)
    .then(function (res) {
      if (!res.ok) throw new Error('Map style request failed: ' + res.status);
      return res.json();
    })
    .then(function (style) { return prepareStyle(style, def.id); })
    .catch(function (err) {
      console.error('[map] could not load the base style', err);
      if (onStyleErrorCallback) onStyleErrorCallback(err);
      return fallbackStyle();
    })
    .then(function (style) {
      if (request !== styleRequest) return;
      baseStyleId = def.id;
      map.setStyle(style, { diff: false });
    });
}

export function setBaseStyle(id) {
  if (id === baseStyleId && styleReady) return;
  try { localStorage.setItem(STYLE_KEY, id); } catch (e) { /* storage blocked */ }
  document.documentElement.dataset.basemap = id;
  loadBaseStyle(id);
}

/** Runs fn(map) when the style is ready, and again after every base-style switch. */
export function onMapStyleReady(fn) {
  styleReadyCallbacks.push(fn);
  if (styleReady) {
    try { fn(map); } catch (err) { console.error('[map] style callback failed', err); }
  }
}

export function onMapStyleError(fn) { onStyleErrorCallback = fn; }

// --- Geometry helpers ---

export function circlePolygon(lng, lat, radiusMeters, steps) {
  const n = steps || 64;
  const coords = [];
  const latR = radiusMeters / 111320;
  const lngR = radiusMeters / (111320 * Math.max(0.01, Math.cos(lat * Math.PI / 180)));
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    coords.push([lng + lngR * Math.cos(a), lat + latR * Math.sin(a)]);
  }
  return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [coords] } };
}

function mastPolygon(pin, half) {
  // half = half-width in metres: a thin column reads as a line of light when tilted
  const dLat = half / 111320;
  const dLng = half / (111320 * Math.max(0.01, Math.cos(pin.lat * Math.PI / 180)));
  return [[
    [pin.lng - dLng, pin.lat - dLat], [pin.lng + dLng, pin.lat - dLat],
    [pin.lng + dLng, pin.lat + dLat], [pin.lng - dLng, pin.lat + dLat],
    [pin.lng - dLng, pin.lat - dLat],
  ]];
}

function towerProps(pin) {
  return {
    id: pin.id,
    name: pin.name || '',
    status: STATUS_COLORS[pin.status] ? pin.status : 'Unknown',
    verified: pin.verified ? 1 : 0,
    disputed: pin.dispute_flag ? 1 : 0,
  };
}

function collection(features) { return { type: 'FeatureCollection', features: features }; }

function buildData() {
  const towers = [];
  const masts = [];
  const coverage = [];
  Object.keys(pins).forEach(function (id) {
    const pin = pins[id];
    if (!isFinite(pin.lat) || !isFinite(pin.lng)) return;
    const props = towerProps(pin);
    towers.push({ type: 'Feature', properties: props, geometry: { type: 'Point', coordinates: [pin.lng, pin.lat] } });
    masts.push({ type: 'Feature', properties: props, geometry: { type: 'Polygon', coordinates: mastPolygon(pin, 5) } });
    if (pin.radius_m > 0) {
      const ring = circlePolygon(pin.lng, pin.lat, pin.radius_m, 72);
      ring.properties = props;
      coverage.push(ring);
    }
  });
  return { towers: collection(towers), masts: collection(masts), coverage: collection(coverage) };
}

function pushData() {
  dataTimer = null;
  if (!map || !styleReady || !map.getSource('towers')) return;
  const data = buildData();
  map.getSource('towers').setData(data.towers);
  map.getSource('tower-masts').setData(data.masts);
  map.getSource('coverage').setData(data.coverage);
}

function scheduleData() {
  if (dataTimer) return;
  dataTimer = setTimeout(pushData, 40);
}

// --- Custom layers (re-added after every style load) ---

const STATUS_COLOR_EXPR = ['match', ['get', 'status'],
  'Active', STATUS_COLORS['Active'],
  'Damaged', STATUS_COLORS['Damaged'],
  'Under Maintenance', STATUS_COLORS['Under Maintenance'],
  STATUS_COLORS['Unknown']];

function selectedFilter() { return ['==', ['get', 'id'], selectedId || '']; }

function addCustomLayers() {
  const night = baseStyleId === 'night';
  const layers = map.getStyle().layers || [];
  const firstSymbol = layers.find(function (l) { return l.type === 'symbol'; });
  const beforeLabels = firstSymbol ? firstSymbol.id : undefined;

  if (map.getSource('openmaptiles') && !map.getLayer('buildings-3d')) {
    map.addLayer({
      id: 'buildings-3d',
      type: 'fill-extrusion',
      source: 'openmaptiles',
      'source-layer': 'building',
      minzoom: 13,
      filter: ['!=', ['get', 'hide_3d'], true],
      paint: {
        'fill-extrusion-color': night
          ? ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 8], 0, '#17213D', 22, '#1F2C52', 55, '#2B3D6E', 140, '#3D5596']
          : ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 8], 0, '#E4E7EC', 60, '#D2D7E0', 200, '#BEC6D4'],
        'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 13, 0, 14.5, ['coalesce', ['get', 'render_height'], 8]],
        'fill-extrusion-base': ['interpolate', ['linear'], ['zoom'], 13, 0, 14.5, ['coalesce', ['get', 'render_min_height'], 0]],
        'fill-extrusion-opacity': night ? 0.94 : 0.85,
      },
    }, beforeLabels);
  }

  const empty = collection([]);
  if (!map.getSource('coverage')) map.addSource('coverage', { type: 'geojson', data: empty });
  if (!map.getSource('tower-masts')) map.addSource('tower-masts', { type: 'geojson', data: empty });
  if (!map.getSource('towers')) {
    map.addSource('towers', { type: 'geojson', data: empty, cluster: true, clusterRadius: 44, clusterMaxZoom: 12 });
  }

  const coverageVisibility = coverageVisible ? 'visible' : 'none';
  map.addLayer({
    id: 'coverage-fill', type: 'fill', source: 'coverage',
    layout: { visibility: coverageVisibility },
    paint: { 'fill-color': STATUS_COLOR_EXPR, 'fill-opacity': night ? 0.07 : 0.1 },
  }, beforeLabels);
  map.addLayer({
    id: 'coverage-line', type: 'line', source: 'coverage',
    layout: { visibility: coverageVisibility },
    paint: { 'line-color': STATUS_COLOR_EXPR, 'line-opacity': 0.5, 'line-width': 1.2, 'line-dasharray': [2, 2] },
  }, beforeLabels);
  map.addLayer({
    id: 'coverage-selected', type: 'line', source: 'coverage', filter: selectedFilter(),
    paint: { 'line-color': STATUS_COLOR_EXPR, 'line-opacity': 0.95, 'line-width': 2.5 },
  }, beforeLabels);

  const unclustered = ['!', ['has', 'point_count']];
  map.addLayer({
    id: 'tower-glow', type: 'circle', source: 'towers', filter: unclustered,
    paint: {
      'circle-color': STATUS_COLOR_EXPR,
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 7, 14, 18, 17, 30],
      'circle-blur': 1,
      'circle-opacity': night ? 0.6 : 0.4,
      'circle-pitch-alignment': 'map',
    },
  });
  const mastHeight = ['interpolate', ['linear'], ['zoom'], 12.5, 0, 14, 150];
  map.addLayer({
    id: 'tower-masts', type: 'fill-extrusion', source: 'tower-masts', minzoom: 12.5,
    paint: {
      'fill-extrusion-color': STATUS_COLOR_EXPR,
      'fill-extrusion-height': mastHeight,
      'fill-extrusion-base': 0,
      'fill-extrusion-opacity': 0.96,
      'fill-extrusion-vertical-gradient': false,
    },
  });
  map.addLayer({
    id: 'tower-selected', type: 'circle', source: 'towers', filter: ['all', unclustered, selectedFilter()],
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 9, 14, 14, 17, 18],
      'circle-color': 'rgba(0,0,0,0)',
      'circle-stroke-color': night ? '#F4F7FD' : '#0A0F1C',
      'circle-stroke-width': 2,
      'circle-pitch-alignment': 'map',
    },
  });
  map.addLayer({
    id: 'tower-dot', type: 'circle', source: 'towers', filter: unclustered,
    paint: {
      'circle-color': STATUS_COLOR_EXPR,
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 3.5, 14, 6, 17, 8],
      'circle-stroke-color': ['case', ['==', ['get', 'disputed'], 1], '#FF5C5C', night ? '#F4F7FD' : '#0A0F1C'],
      'circle-stroke-width': ['case', ['==', ['get', 'verified'], 1], 2.5, 1],
      'circle-stroke-opacity': ['case', ['==', ['get', 'verified'], 1], 1, 0.55],
    },
  });
  map.addLayer({
    id: 'tower-clusters', type: 'circle', source: 'towers', filter: ['has', 'point_count'],
    paint: {
      'circle-color': night ? '#E8EEF9' : '#0A0F1C',
      'circle-radius': ['step', ['get', 'point_count'], 15, 10, 19, 50, 24, 250, 30],
      'circle-stroke-color': night ? 'rgba(232,238,249,0.22)' : 'rgba(10,15,28,0.2)',
      'circle-stroke-width': 7,
    },
  });
  map.addLayer({
    id: 'tower-cluster-count', type: 'symbol', source: 'towers', filter: ['has', 'point_count'],
    layout: {
      'text-field': ['get', 'point_count_abbreviated'],
      'text-font': ['Noto Sans Regular'],
      'text-size': 13,
      'text-allow-overlap': true,
    },
    paint: { 'text-color': night ? '#0A0F1C' : '#F4F7FD' },
  });
  map.addLayer({
    id: 'tower-label', type: 'symbol', source: 'towers', filter: unclustered, minzoom: 13.5,
    layout: {
      'text-field': ['get', 'name'],
      'text-font': ['Noto Sans Regular'],
      'text-size': 12,
      'text-anchor': 'top',
      'text-offset': [0, 0.9],
      'text-max-width': 9,
      'text-optional': true,
    },
    paint: {
      'text-color': night ? '#E8EEF9' : '#0A0F1C',
      'text-halo-color': night ? '#0A0F1C' : '#FFFFFF',
      'text-halo-width': 1.4,
    },
  });
}

function onStyleLoad() {
  styleReady = true;
  try {
    addCustomLayers();
  } catch (err) {
    console.error('[map] could not add the tower layers', err);
  }
  pushData();
  styleReadyCallbacks.forEach(function (fn) {
    try { fn(map); } catch (err) { console.error('[map] style callback failed', err); }
  });
}

// --- Init ---

export function initMap() {
  baseStyleId = savedStyleId();
  document.documentElement.dataset.basemap = baseStyleId;
  const view = savedView();
  const hasDeepLink = /[?&](pin|bbox)=/.test(window.location.search);
  startedFromKnown = !!view || hasDeepLink;

  map = new maplibregl.Map({
    container: 'map',
    style: fallbackStyle(),
    center: view && !hasDeepLink ? [view.lng, view.lat] : [DEFAULT_CENTER[1] - 0.002, DEFAULT_CENTER[0] + 0.0035],
    zoom: view && !hasDeepLink ? view.zoom : 15.5,
    pitch: view && !hasDeepLink ? (view.pitch || 0) : TILT_PITCH,
    bearing: view && !hasDeepLink ? (view.bearing || 0) : -22,
    maxPitch: 75,
    maxZoom: 19.5,
    attributionControl: false,
    dragRotate: true,
    pitchWithRotate: true,
  });
  map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');

  map.on('style.load', onStyleLoad);
  // A map tile that failed to download is asked for again (three times, a
  // little later each time): a weak connection must not leave holes in the map.
  map.on('error', function (e) {
    const err = e && e.error;
    const tileId = e && e.tile && e.tile.tileID && e.tile.tileID.canonical;
    if (tileId && e.sourceId) {
      const key = e.sourceId + '/' + tileId.z + '/' + tileId.x + '/' + tileId.y;
      const tries = tileTries.get(key) || 0;
      if (tries < 3) {
        tileTries.set(key, tries + 1);
        tileRetryQueue.set(key, { source: e.sourceId, id: { z: tileId.z, x: tileId.x, y: tileId.y } });
        if (!tileRetryTimer) tileRetryTimer = setTimeout(retryQueuedTiles, 1200 * (tries + 1));
        return;
      }
    }
    // One readable line per problem instead of the engine's bare "Error" objects
    console.warn('[map]', (err && (err.message || err.status)) || e, (e && e.sourceId) || '', (err && err.url) || '');
  });
  map.on('idle', function () { tileTries.clear(); });
  loadBaseStyle(baseStyleId);

  map.on('click', function (e) {
    const p = e.point;
    const pad = 8;
    let hits = [];
    if (styleReady && map.getLayer('tower-dot')) {
      hits = map.queryRenderedFeatures([[p.x - pad, p.y - pad], [p.x + pad, p.y + pad]], { layers: TOWER_LAYERS });
    }
    if (hits.length) {
      const feature = hits.find(function (f) { return !f.properties.cluster; }) || hits[0];
      if (feature.properties.cluster) {
        const source = map.getSource('towers');
        Promise.resolve(source.getClusterExpansionZoom(feature.properties.cluster_id)).then(function (zoom) {
          map.easeTo({ center: feature.geometry.coordinates, zoom: Math.min(zoom + 0.5, 17) });
        }).catch(function () { map.easeTo({ center: feature.geometry.coordinates, zoom: map.getZoom() + 2 }); });
        return;
      }
      selectTower(feature.properties.id);
      return;
    }
    if (onTapCallback) onTapCallback({ lng: e.lngLat.lng, lat: e.lngLat.lat, longPress: false });
  });
  // Right click / long press: a deliberate gesture, unlike a plain tap.
  map.on('contextmenu', function (e) {
    if (onTapCallback) onTapCallback({ lng: e.lngLat.lng, lat: e.lngLat.lat, longPress: true });
  });

  ['tower-dot', 'tower-clusters', 'tower-masts'].forEach(function (layerId) {
    map.on('mouseenter', layerId, function () { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', layerId, function () { map.getCanvas().style.cursor = ''; });
  });

  map.on('moveend', function () {
    const c = map.getCenter();
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify({
        lng: +c.lng.toFixed(5), lat: +c.lat.toFixed(5), zoom: +map.getZoom().toFixed(2),
        pitch: Math.round(map.getPitch()), bearing: Math.round(map.getBearing()),
      }));
    } catch (err) { /* storage blocked */ }
  });

  // Any user gesture ends the idle orbit.
  ['mousedown', 'touchstart', 'wheel'].forEach(function (type) {
    map.on(type, stopOrbit);
  });

  return map;
}

// --- Selection, taps, camera ---

/** fn(pin | null, detailFactory | null): called when the selected tower changes or its data changes. */
export function onTowerSelect(fn) { onSelectCallback = fn; }
/** fn({ lng, lat, longPress }): called for taps that do not hit a tower. */
export function onMapTap(fn) { onTapCallback = fn; }

export function getSelectedTowerId() { return selectedId; }
export function getTower(id) { return pins[id] || null; }

function applySelectionFilters() {
  if (!map || !styleReady) return;
  if (map.getLayer('tower-selected')) map.setFilter('tower-selected', ['all', ['!', ['has', 'point_count']], selectedFilter()]);
  if (map.getLayer('coverage-selected')) map.setFilter('coverage-selected', selectedFilter());
}

function towerPadding() {
  if (window.innerWidth < 768) return { top: 80, bottom: Math.round(window.innerHeight * 0.46), left: 0, right: 0 };
  return { top: 80, bottom: 40, left: 420, right: 40 };
}

export function selectTower(id, options) {
  const opts = options || {};
  const pin = id ? pins[id] : null;
  selectedId = pin ? id : null;
  applySelectionFilters();
  if (pin && opts.fly !== false) {
    stopOrbit();
    map.easeTo({
      center: [pin.lng, pin.lat],
      zoom: Math.max(map.getZoom(), opts.zoom || 15.5),
      pitch: Math.max(map.getPitch(), opts.fromLink ? TILT_PITCH : 0),
      padding: towerPadding(),
      duration: prefersReducedMotion() ? 0 : 900,
    });
  }
  if (onSelectCallback) onSelectCallback(pin, pin ? factories[id] : null);
  return !!pin;
}

export function clearSelection() {
  if (!selectedId) return;
  selectedId = null;
  applySelectionFilters();
  if (map) map.easeTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: prefersReducedMotion() ? 0 : 400 });
  if (onSelectCallback) onSelectCallback(null, null);
}

export function isTilted() { return map ? map.getPitch() > 20 : false; }
export function toggleTilt() {
  const tilted = isTilted();
  map.easeTo({ pitch: tilted ? 0 : TILT_PITCH, bearing: tilted ? 0 : map.getBearing(), duration: prefersReducedMotion() ? 0 : 700 });
  return !tilted;
}

let orbitFrame = null;
/** Slow rotation shown behind the sign-in card. Stops on the first gesture. */
export function startOrbit() {
  if (orbitFrame || !map || prefersReducedMotion()) return;
  let last = performance.now();
  function step(now) {
    const dt = Math.min(64, now - last);
    last = now;
    if (!document.hidden) map.setBearing(map.getBearing() + dt * 0.0022);
    orbitFrame = requestAnimationFrame(step);
  }
  orbitFrame = requestAnimationFrame(step);
}
export function stopOrbit() {
  if (!orbitFrame) return;
  cancelAnimationFrame(orbitFrame);
  orbitFrame = null;
}

// --- Shared map popup (scan suggestions, exposure estimate, "you are here") ---

export function showMapPopup(lngLat, node, options) {
  closeMapPopup();
  const opts = options || {};
  sharedPopup = new maplibregl.Popup({
    closeButton: true,
    closeOnClick: true,
    maxWidth: opts.maxWidth || '320px',
    className: 'app-popup' + (opts.className ? ' ' + opts.className : ''),
    offset: opts.offset != null ? opts.offset : 14,
  }).setLngLat(lngLat).setDOMContent(node).addTo(map);
  return sharedPopup;
}

export function closeMapPopup() {
  if (sharedPopup) {
    sharedPopup.remove();
    sharedPopup = null;
  }
}

// --- Tower glyph for HTML markers (scan suggestions) ---
export function towerIcon(pin) {
  const suggestion = !!(pin && pin.suggestion);
  const color = suggestion ? SUGGESTION_COLOR : ((pin && STATUS_COLORS[pin.status]) || STATUS_COLORS['Unknown']);
  const el = document.createElement('div');
  el.className = 'tower-glyph' + (suggestion ? ' tower-glyph-suggestion' : '');
  el.style.color = color;
  el.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 44" width="32" height="36" fill="none" stroke="currentColor" stroke-linecap="round" aria-hidden="true">'
    + '<path d="M14 10 Q8 14 8 20" stroke-width="1.8"/><path d="M26 10 Q32 14 32 20" stroke-width="1.8"/>'
    + '<path d="M12 7 Q4 12 4 20" stroke-width="1.4" opacity=".55"/><path d="M28 7 Q36 12 36 20" stroke-width="1.4" opacity=".55"/>'
    + '<circle cx="20" cy="7" r="3" fill="currentColor" stroke="none"/>'
    + '<path d="M20 9 L7 43 M20 9 L33 43 M11 24 H29 M9 34 H31 M6 43 H34" stroke-width="1.6"' + (suggestion ? ' stroke-dasharray="3 3"' : '') + '/>'
    + '</svg>';
  return el;
}

// --- Status CSS class lookup ---
function statusClass(status) {
  const found = PIN_STATUSES.find(function (s) { return s.value === status; });
  return found ? found.cssClass : 'status-unknown';
}

// --- Tower detail: the content of the side panel (desktop) / bottom sheet (mobile) ---

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// 'small_cell' -> 'Small cell'
function prettyLabel(value) {
  const s = String(value).replace(/_/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function formatDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(d);
  } catch (e) {
    return d.toISOString().slice(0, 10);
  }
}

export function buildPopupElement(pin, onEdit, onLightbox, onRefresh) {
  const container = el('div', 'pin-popup tower-sheet');
  const status = STATUS_COLORS[pin.status] ? pin.status : 'Unknown';

  // Header: name, state, where and when
  const header = el('div', 'popup-header');
  const title = el('h2', 'popup-header-title', pin.name || 'Unnamed tower');
  title.id = 'towerSheetTitle';
  header.appendChild(title);

  const chips = el('div', 'tower-chips');
  chips.appendChild(el('span', 'status-badge ' + statusClass(status), status === 'Unknown' ? 'Status unknown' : status));
  if (pin.verified) chips.appendChild(el('span', 'popup-badge popup-badge-verified', 'Verified'));
  if (pin.dispute_flag) chips.appendChild(el('span', 'popup-badge popup-badge-disputed', 'Disputed'));
  header.appendChild(chips);

  const meta = [];
  const uPos = getUserLatLng();
  if (uPos) meta.push(formatDistance(haversineDistance(uPos.lat, uPos.lng, pin.lat, pin.lng)) + ' from you');
  if (pin.created_at) meta.push('added ' + formatDate(pin.created_at));
  if (meta.length) {
    const line = meta.join(', ');
    header.appendChild(el('p', 'tower-meta', line.charAt(0).toUpperCase() + line.slice(1)));
  }
  container.appendChild(header);

  if (pin.dispute_flag && pin.dispute_reason) {
    container.appendChild(el('p', 'popup-dispute-reason', 'Reported problem: ' + pin.dispute_reason));
  }

  // Headline figures: the numbers people open a tower for
  const stats = el('div', 'tower-stats');
  function addStat(value, unit, label) {
    const stat = el('div', 'tower-stat');
    const figure = el('span', 'tower-stat-value', String(value));
    figure.appendChild(el('span', 'tower-stat-unit', unit));
    stat.appendChild(figure);
    stat.appendChild(el('span', 'tower-stat-label', label));
    stats.appendChild(stat);
  }
  if (pin.frequency_ghz != null) addStat(pin.frequency_ghz, 'GHz', 'Band');
  if (pin.power_dbm != null) addStat(pin.power_dbm, 'dBm', 'Power');
  if (pin.radius_m) {
    if (pin.radius_m >= 1000) addStat((pin.radius_m / 1000).toFixed(1), 'km', 'Reach');
    else addStat(pin.radius_m, 'm', 'Reach');
  }
  if (pin.measured_rssi_dbm != null) addStat(pin.measured_rssi_dbm, 'dBm', 'Measured signal');
  if (stats.children.length) {
    container.appendChild(stats);
  } else {
    container.appendChild(el('p', 'tower-empty', 'No signal data yet. The band, the power or one reading would make this tower more useful.'));
  }

  // Photos
  const photoUrls = (pin.photos || []).map(function (p) { return p.url; });
  if (photoUrls.length) {
    let idx = 0;
    const carousel = el('div', 'carousel');
    const viewer = el('button', 'carousel-viewer');
    viewer.type = 'button';
    viewer.setAttribute('aria-label', 'Open photo full screen');
    const img = document.createElement('img');
    img.src = photoUrls[0];
    img.alt = 'Photo 1 of ' + photoUrls.length;
    img.decoding = 'async';
    viewer.addEventListener('click', function () { onLightbox(photoUrls, idx); });
    viewer.appendChild(img);
    carousel.appendChild(viewer);

    if (photoUrls.length > 1) {
      const nav = el('div', 'carousel-nav');
      const prevBtn = el('button', 'carousel-arrow', '\u2039');
      prevBtn.type = 'button';
      prevBtn.setAttribute('aria-label', 'Previous photo');
      const counter = el('span', 'carousel-counter');
      const nextBtn = el('button', 'carousel-arrow', '\u203A');
      nextBtn.type = 'button';
      nextBtn.setAttribute('aria-label', 'Next photo');

      const updateCarousel = function () {
        img.src = photoUrls[idx];
        img.alt = 'Photo ' + (idx + 1) + ' of ' + photoUrls.length;
        counter.textContent = (idx + 1) + ' of ' + photoUrls.length;
      };
      prevBtn.addEventListener('click', function () {
        idx = (idx - 1 + photoUrls.length) % photoUrls.length;
        updateCarousel();
      });
      nextBtn.addEventListener('click', function () {
        idx = (idx + 1) % photoUrls.length;
        updateCarousel();
      });
      nav.appendChild(prevBtn);
      nav.appendChild(counter);
      nav.appendChild(nextBtn);
      carousel.appendChild(nav);
      updateCarousel();
    }
    container.appendChild(carousel);
  }

  // Notes
  if (pin.notes) container.appendChild(el('p', 'popup-notes', pin.notes));

  // Details
  const grid = el('dl', 'data-grid');
  function addRow(label, value, valueEl) {
    grid.appendChild(el('dt', 'data-label', label));
    if (valueEl) {
      grid.appendChild(valueEl);
    } else {
      grid.appendChild(el('dd', 'data-value', String(value)));
    }
  }
  if (pin.frequency_ghz != null) {
    const band = FREQUENCY_BANDS.find(function (b) { return b.ghz === pin.frequency_ghz; });
    if (band && band.label) addRow('Band', band.label);
  }
  if (pin.cell_type) addRow('Cell type', prettyLabel(pin.cell_type));
  if (pin.cell_id) addRow('Cell ID', pin.cell_id);
  if (pin.measurement_device) addRow('Measured with', pin.measurement_device);
  if (pin.detection_source && pin.detection_source !== 'manual') {
    addRow('Source', prettyLabel(pin.detection_source));
    if (pin.detection_confidence != null) addRow('Confidence', Math.round(pin.detection_confidence * 100) + '%');
  }
  const dqScore = pin.data_quality_score || 0;
  const dqInfo = dataQualityInfo(dqScore);
  const dqValue = el('dd', 'data-value popup-quality-badge', dqInfo.label + ' (' + dqScore + '%)');
  dqValue.style.setProperty('--quality', dqInfo.color);
  addRow('Data quality', null, dqValue);
  addRow('Coordinates', pin.lat.toFixed(5) + ', ' + pin.lng.toFixed(5));
  container.appendChild(grid);

  // --- Actions ---
  const userId = getCurrentUserId();
  const isOwner = !!userId && pin.created_by === userId;
  const actions = el('div', 'tower-actions');
  container.appendChild(actions);

  function actionButton(label, extraClass) {
    const btn = el('button', 'edit-btn' + (extraClass ? ' ' + extraClass : ''), label);
    btn.type = 'button';
    return btn;
  }

  // Share: the native share sheet where there is one, the clipboard elsewhere
  const shareBtn = actionButton('Share');
  shareBtn.addEventListener('click', function () {
    // Relative to the current page, so it also works under a subpath (GitHub Pages)
    const url = new URL('share.html#/share/pin/' + pin.id, window.location.href).href;
    if (navigator.share) {
      navigator.share({ title: pin.name || 'Cell tower', text: 'A cell tower on Tower Survey', url: url })
        .catch(function () { /* share sheet dismissed */ });
      return;
    }
    copyText(url).then(function (ok) {
      shareBtn.textContent = ok ? 'Link copied' : 'Could not copy';
      setTimeout(function () { shareBtn.textContent = 'Share'; }, 2000);
    });
  });
  actions.appendChild(shareBtn);

  const svLink = el('a', 'edit-btn popup-btn-sv', 'Street View');
  svLink.href = 'https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=' + pin.lat + ',' + pin.lng + '&fov=90&pitch=10';
  svLink.target = '_blank';
  svLink.rel = 'noopener noreferrer';
  actions.appendChild(svLink);

  if (isOwner) {
    const editBtn = actionButton('Edit');
    editBtn.addEventListener('click', function () { onEdit(pin.id); });
    actions.appendChild(editBtn);

    if (pin.dispute_flag) {
      const resolveBtn = actionButton('Mark problem as solved', 'edit-btn-resolve');
      resolveBtn.addEventListener('click', async function () {
        resolveBtn.disabled = true;
        try {
          await resolveDispute(pin.id);
          const fresh = await refreshPin(pin.id);
          if (onRefresh) onRefresh(fresh);
        } catch (err) {
          console.error('Resolve failed:', err);
          showToast('Could not mark the problem as solved. Try again.', 'error');
          resolveBtn.disabled = false;
        }
      });
      actions.appendChild(resolveBtn);
    }

    // How often the shared link was opened (owner only)
    getViewCount(pin.id).then(function (count) {
      if (count > 0) {
        container.insertBefore(el('p', 'popup-views', 'Shared link opened ' + count + (count === 1 ? ' time' : ' times')), actions.nextSibling);
      }
    }).catch(function () { /* the count is optional */ });
  }

  if (userId && !isOwner && !pin.dispute_flag) {
    const flagBtn = actionButton('Report a problem', 'edit-btn-flag');
    flagBtn.addEventListener('click', function () {
      showDisputePrompt(pin.id, flagBtn, onRefresh);
    });
    actions.appendChild(flagBtn);
  }

  // Admins can verify
  getCachedProfile().then(function (profile) {
    if (profile && profile.role === 'admin' && !pin.verified) {
      const verBtn = actionButton('Mark as verified', 'edit-btn-verify');
      verBtn.addEventListener('click', async function () {
        verBtn.disabled = true;
        try {
          await dbVerifyPin(pin.id);
          const fresh = await refreshPin(pin.id);
          if (onRefresh) onRefresh(fresh);
        } catch (err) {
          console.error('Verify failed:', err);
          showToast('Could not verify this tower. Try again.', 'error');
          verBtn.disabled = false;
        }
      });
      actions.appendChild(verBtn);
    }
  }).catch(function () { /* no profile: no admin actions */ });

  // --- Log a signal reading ---
  if (userId) {
    const logSection = el('div', 'rssi-log-section');
    const logToggle = el('button', 'rssi-log-toggle section-toggle', 'Log a signal reading');
    logToggle.type = 'button';
    logToggle.setAttribute('aria-expanded', 'false');
    logSection.appendChild(logToggle);

    const logBody = el('div', 'rssi-log-body');
    const rssiInput = document.createElement('input');
    rssiInput.type = 'number';
    rssiInput.className = 'rssi-log-input';
    rssiInput.placeholder = 'dBm, for example -85';
    rssiInput.setAttribute('aria-label', 'Signal strength in dBm');
    rssiInput.min = -130;
    rssiInput.max = 0;
    rssiInput.step = 1;
    logBody.appendChild(rssiInput);

    const logBtn = el('button', 'rssi-log-btn', 'Save reading');
    logBtn.type = 'button';
    const logHint = el('p', 'rssi-log-hint', 'The weather at this spot is saved with the reading.');
    logBtn.addEventListener('click', async function () {
      const val = parseFloat(rssiInput.value);
      if (isNaN(val) || val < -130 || val > 0) {
        logHint.textContent = 'Enter a value between -130 and 0 dBm.';
        logHint.classList.add('is-error');
        rssiInput.focus();
        return;
      }
      logHint.classList.remove('is-error');
      logBtn.disabled = true;
      logBtn.textContent = 'Saving\u2026';
      try {
        await logMeasurementWithWeather(pin.id, val, pin.lat, pin.lng);
        rssiInput.value = '';
        logHint.textContent = 'Reading saved.';
      } catch (err) {
        console.error('RSSI log failed:', err);
        logHint.textContent = 'Could not save the reading. Try again.';
        logHint.classList.add('is-error');
      } finally {
        logBtn.textContent = 'Save reading';
        logBtn.disabled = false;
      }
    });
    logBody.appendChild(logBtn);
    logBody.appendChild(logHint);
    logSection.appendChild(logBody);

    logToggle.addEventListener('click', function () {
      const open = logBody.classList.toggle('open');
      logToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) rssiInput.focus();
    });

    container.appendChild(logSection);
  }

  // --- Signal against weather (loaded when the sheet opens) ---
  const corrSection = el('div', 'weather-corr-section');
  const corrPlaceholder = el('div', 'weather-corr-placeholder');
  corrSection.appendChild(corrPlaceholder);
  container.appendChild(corrSection);

  getSignalWeatherCorrelation(pin.id).then(function (correlation) {
    if (!correlation || correlation.totalSamples < 5) {
      if (correlation && correlation.totalSamples > 0) {
        corrPlaceholder.textContent = 'Signal against weather: ' + correlation.totalSamples + ' of the 5 readings needed.';
        corrPlaceholder.className = 'weather-corr-placeholder weather-corr-pending';
      }
      return;
    }
    corrPlaceholder.remove();
    corrSection.appendChild(buildCorrelationElement(correlation));
  }).catch(function (err) {
    console.warn('[weather] Correlation load failed:', err);
  });

  // --- Field notes ---
  const commentsSection = el('div', 'popup-comments');
  const commentsHeader = el('button', 'comments-toggle section-toggle', 'Field notes');
  commentsHeader.type = 'button';
  commentsHeader.setAttribute('aria-expanded', 'false');
  commentsSection.appendChild(commentsHeader);

  const commentsBody = el('div', 'comments-body');
  commentsSection.appendChild(commentsBody);

  let commentsLoaded = false;
  commentsHeader.addEventListener('click', async function () {
    const open = commentsBody.classList.toggle('open');
    commentsHeader.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (commentsLoaded) return;
    commentsLoaded = true;
    commentsBody.textContent = 'Loading notes\u2026';
    try {
      const comments = await fetchComments(pin.id);
      commentsBody.textContent = '';
      commentsHeader.textContent = 'Field notes (' + comments.length + ')';
      renderCommentsList(commentsBody, comments, pin.id, commentsHeader);
    } catch (err) {
      commentsLoaded = false;
      commentsBody.textContent = 'Could not load the notes. Close and open this section to try again.';
      console.error('Comments load failed:', err);
    }
  });

  container.appendChild(commentsSection);

  return container;
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return false; });
  }
  let ok = false;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px';
    document.body.appendChild(ta);
    ta.select();
    ok = document.execCommand('copy');
    ta.remove();
  } catch (e) { ok = false; }
  return Promise.resolve(ok);
}

// --- Notes list ---
function renderCommentsList(container, comments, pinId, headerEl) {
  container.querySelectorAll('.comment-item, .comment-empty').forEach(function (node) { node.remove(); });
  const uid = getCurrentUserId();

  if (!comments.length) {
    container.insertBefore(el('p', 'comment-empty', 'No notes yet.'), container.querySelector('.comment-input-area'));
  }

  comments.forEach(function (c) {
    const item = el('div', 'comment-item');
    const meta = el('div', 'comment-meta');
    const name = (c.profiles && c.profiles.display_name) ? c.profiles.display_name : 'Anonymous';
    const role = (c.profiles && c.profiles.role === 'admin') ? ' (admin)' : '';
    meta.textContent = name + role + ', ' + formatDate(c.created_at);
    item.appendChild(meta);
    item.appendChild(el('div', 'comment-body', c.body));

    // Delete own notes
    if (uid && c.owner_id === uid) {
      const delBtn = el('button', 'comment-delete', '\u00D7');
      delBtn.type = 'button';
      delBtn.setAttribute('aria-label', 'Delete this note');
      delBtn.addEventListener('click', async function () {
        delBtn.disabled = true;
        try {
          await deleteComment(c.id);
          const index = comments.indexOf(c);
          if (index !== -1) comments.splice(index, 1);
          item.remove();
          headerEl.textContent = 'Field notes (' + comments.length + ')';
        } catch (err) {
          console.error('Delete comment failed:', err);
          showToast('Could not delete the note. Try again.', 'error');
          delBtn.disabled = false;
        }
      });
      meta.appendChild(delBtn);
    }

    container.insertBefore(item, container.querySelector('.comment-input-area'));
  });

  // The composer is only for signed-in people
  if (uid && !container.querySelector('.comment-input-area')) {
    const inputArea = el('div', 'comment-input-area');

    const textarea = document.createElement('textarea');
    textarea.className = 'comment-textarea';
    textarea.placeholder = 'Add a note';
    textarea.setAttribute('aria-label', 'Add a note');
    textarea.maxLength = 600;
    textarea.rows = 2;

    const postBtn = el('button', 'comment-post-btn', 'Post note');
    postBtn.type = 'button';
    postBtn.addEventListener('click', async function () {
      const val = textarea.value.trim();
      if (!val) { textarea.focus(); return; }
      postBtn.disabled = true;
      try {
        const newComment = await postComment(pinId, val);
        textarea.value = '';
        comments.push(newComment);
        renderCommentsList(container, comments, pinId, headerEl);
        headerEl.textContent = 'Field notes (' + comments.length + ')';
      } catch (err) {
        console.error('Post comment failed:', err);
        showToast('Could not post the note. Try again.', 'error');
      } finally {
        postBtn.disabled = false;
      }
    });

    inputArea.appendChild(textarea);
    inputArea.appendChild(postBtn);
    container.appendChild(inputArea);
  }
}

// --- Report a problem (inline form) ---
function showDisputePrompt(pinId, flagBtn, onRefresh) {
  const parent = flagBtn.parentNode;
  flagBtn.style.display = 'none';

  const form = el('div', 'dispute-form');
  form.appendChild(el('div', 'dispute-label', 'What is wrong with this tower?'));

  const textarea = document.createElement('textarea');
  textarea.className = 'comment-textarea';
  textarea.placeholder = 'For example: it was removed, or it is on the wrong building';
  textarea.setAttribute('aria-label', 'What is wrong with this tower?');
  textarea.maxLength = 300;
  textarea.rows = 2;
  form.appendChild(textarea);

  const actions = el('div', 'dispute-actions');

  const cancelBtn = el('button', 'suggestion-dismiss', 'Cancel');
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', function () {
    form.remove();
    flagBtn.style.display = '';
  });

  const submitBtn = el('button', 'suggestion-confirm', 'Send report');
  submitBtn.type = 'button';
  submitBtn.addEventListener('click', async function () {
    const reason = textarea.value.trim();
    if (!reason) { textarea.focus(); return; }
    submitBtn.disabled = true;
    try {
      await flagDispute(pinId, reason);
      form.remove();
      const fresh = await refreshPin(pinId);
      if (onRefresh) onRefresh(fresh);
    } catch (err) {
      console.error('Flag failed:', err);
      showToast('Could not send the report. Try again.', 'error');
      submitBtn.disabled = false;
    }
  });

  actions.appendChild(cancelBtn);
  actions.appendChild(submitBtn);
  form.appendChild(actions);
  parent.appendChild(form);
  textarea.focus();
}

// --- Tower lifecycle (the only write path into the map) ---

function sameTower(a, b) {
  try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; }
}

/** Adds or updates a tower. detailFactory() returns the detail DOM for it. */
export function addMarkerToMap(pin, detailFactory) {
  const previous = pins[pin.id];
  const changed = !previous || !sameTower(previous, pin);
  pins[pin.id] = pin;
  factories[pin.id] = detailFactory;
  if (!changed) return;
  scheduleData();
  // Refresh the open detail only when the tower really changed, so a sync
  // never throws away what the user is reading or typing.
  if (previous && selectedId === pin.id && onSelectCallback) {
    onSelectCallback(pin, detailFactory, { refresh: true });
  }
}

export function removeMarker(id) {
  if (!pins[id]) return;
  delete pins[id];
  delete factories[id];
  if (selectedId === id) clearSelection();
  scheduleData();
}

// Coverage is drawn from the same tower data: these stay as no-ops that
// trigger a redraw so existing callers keep working.
export function addCoverageCircle() { scheduleData(); }
export function removeCoverageCircle() { scheduleData(); }

export function toggleCoverage() {
  coverageVisible = !coverageVisible;
  if (map && styleReady) {
    ['coverage-fill', 'coverage-line'].forEach(function (layerId) {
      if (map.getLayer(layerId)) map.setLayoutProperty(layerId, 'visibility', coverageVisible ? 'visible' : 'none');
    });
  }
  return coverageVisible;
}

export function isCoverageVisible() { return coverageVisible; }
