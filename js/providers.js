import { toggleCoverage, isCoverageVisible } from './map.js';
import { toggleEMF, isEMFVisible } from './emf.js';
import { snapToLocation, getGeoStatus, getUserLatLng } from './geolocation.js';
import { togglePanel as toggleLeaderboard } from './leaderboard.js';
import { buildWeatherPanelSection, setWeatherPanelRef, setWeatherMetric, forceRefreshWeather, refreshWeather } from './weather.js';

// Tile provider registry — all free, no API keys required.
// CARTO basemaps now require an API key, so we use Esri's Canvas basemaps:
// a base layer plus a transparent place-name ("Reference") layer on top.
// Esri Canvas has no data past zoom 16; Leaflet upscales beyond that.
const ESRI_CANVAS = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/';
const ESRI_ATTRIBUTION = 'Tiles &copy; <a href="https://www.esri.com/">Esri</a> &mdash; Esri, HERE, Garmin, &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

const PROVIDERS = [
  {
    id: 'light',
    label: 'Minimal',
    url: ESRI_CANVAS + 'World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    labelsUrl: ESRI_CANVAS + 'World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
    attribution: ESRI_ATTRIBUTION,
    maxNativeZoom: 16,
    maxZoom: 20,
  },
  {
    id: 'dark',
    label: 'Dark',
    url: ESRI_CANVAS + 'World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    labelsUrl: ESRI_CANVAS + 'World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
    attribution: ESRI_ATTRIBUTION,
    maxNativeZoom: 16,
    maxZoom: 20,
  },
];

const DEFAULT_PROVIDER_ID = 'dark';
// Choices saved before the switch away from CARTO
const LEGACY_PROVIDER_IDS = { 'carto-light': 'light', 'carto-dark': 'dark' };

const STORAGE_KEY = 'g-towers-tile-provider';
let currentBaseLayer = null;
let currentLabelsLayer = null;

function getSavedProviderId() {
  const saved = localStorage.getItem(STORAGE_KEY);
  const id = LEGACY_PROVIDER_IDS[saved] || saved;
  const exists = PROVIDERS.some(function (p) { return p.id === id; });
  return exists ? id : DEFAULT_PROVIDER_ID;
}

// Place names sit above base tiles (and other tile overlays such as rain),
// but below vector overlays (400) and markers (600). Clicks pass through.
function getLabelsPane(map) {
  if (!map.getPane('labels')) {
    const pane = map.createPane('labels');
    pane.style.zIndex = 250;
    pane.style.pointerEvents = 'none';
  }
  return 'labels';
}

function setProvider(map, providerId) {
  const provider = PROVIDERS.find(function (p) { return p.id === providerId; })
    || PROVIDERS.find(function (p) { return p.id === DEFAULT_PROVIDER_ID; });

  if (currentBaseLayer) {
    map.removeLayer(currentBaseLayer);
  }
  if (currentLabelsLayer) {
    map.removeLayer(currentLabelsLayer);
    currentLabelsLayer = null;
  }

  currentBaseLayer = L.tileLayer(provider.url, {
    attribution: provider.attribution,
    maxZoom: provider.maxZoom,
    maxNativeZoom: provider.maxNativeZoom,
  });
  currentBaseLayer.addTo(map);
  currentBaseLayer.bringToBack();

  if (provider.labelsUrl) {
    currentLabelsLayer = L.tileLayer(provider.labelsUrl, {
      pane: getLabelsPane(map),
      maxZoom: provider.maxZoom,
      maxNativeZoom: provider.maxNativeZoom,
    });
    currentLabelsLayer.addTo(map);
  }

  localStorage.setItem(STORAGE_KEY, provider.id);
}

function buildSwitcherUI(map) {
  const saved = getSavedProviderId();
  const optionEls = [];

  // Container
  const switcher = document.createElement('div');
  switcher.className = 'tile-switcher';

  // Toggle button
  const toggle = document.createElement('button');
  toggle.className = 'tile-switcher-toggle';
  toggle.type = 'button';
  toggle.setAttribute('aria-label', 'Map style');
  toggle.textContent = '\u{2630}';
  switcher.appendChild(toggle);

  // Panel
  const panel = document.createElement('div');
  panel.className = 'tile-switcher-panel';

  // Title
  const title = document.createElement('div');
  title.className = 'tile-switcher-title';
  title.textContent = '> MAP LAYER';
  panel.appendChild(title);

  function updateActive(activeId) {
    optionEls.forEach(function (item) {
      const isActive = item.dataset.id === activeId;
      item.el.classList.toggle('active', isActive);
      item.indicator.textContent = isActive ? '[\u25CF]' : '[\u25CB]';
    });
  }

  PROVIDERS.forEach(function (provider) {
    const row = document.createElement('div');
    row.className = 'tile-option';
    if (provider.id === saved) row.classList.add('active');

    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'tileProvider';
    radio.value = provider.id;
    if (provider.id === saved) radio.checked = true;

    const indicator = document.createElement('span');
    indicator.className = 'tile-option-indicator';
    indicator.textContent = provider.id === saved ? '[\u25CF]' : '[\u25CB]';

    const label = document.createElement('span');
    label.className = 'tile-option-label';
    label.textContent = provider.label;

    row.appendChild(radio);
    row.appendChild(indicator);
    row.appendChild(label);
    panel.appendChild(row);

    optionEls.push({ el: row, indicator: indicator, dataset: { id: provider.id } });

    row.addEventListener('click', function () {
      radio.checked = true;
      setProvider(map, provider.id);
      updateActive(provider.id);
    });
  });

  // Divider
  const divider = document.createElement('div');
  divider.className = 'tile-switcher-divider';
  panel.appendChild(divider);

  // Coverage toggle
  const covRow = document.createElement('div');
  covRow.className = 'tile-option active';
  const covIndicator = document.createElement('span');
  covIndicator.className = 'tile-option-indicator';
  covIndicator.textContent = '[\u25CF]';
  const covLabel = document.createElement('span');
  covLabel.className = 'tile-option-label';
  covLabel.textContent = 'Coverage';
  covRow.appendChild(covIndicator);
  covRow.appendChild(covLabel);
  panel.appendChild(covRow);

  covRow.addEventListener('click', function () {
    const visible = toggleCoverage();
    covRow.classList.toggle('active', visible);
    covIndicator.textContent = visible ? '[\u25CF]' : '[\u25CB]';
  });

  // Divider 2
  const divider2 = document.createElement('div');
  divider2.className = 'tile-switcher-divider';
  panel.appendChild(divider2);

  // EMF title
  const emfTitle = document.createElement('div');
  emfTitle.className = 'tile-switcher-title';
  emfTitle.textContent = '> EMF EXPOSURE';
  panel.appendChild(emfTitle);

  // EMF toggle
  const emfRow = document.createElement('div');
  emfRow.className = 'tile-option';
  const emfIndicator = document.createElement('span');
  emfIndicator.className = 'tile-option-indicator';
  emfIndicator.textContent = '[\u25CB]';
  const emfLabel = document.createElement('span');
  emfLabel.className = 'tile-option-label';
  emfLabel.textContent = 'Heatmap';
  emfRow.appendChild(emfIndicator);
  emfRow.appendChild(emfLabel);
  panel.appendChild(emfRow);

  emfRow.addEventListener('click', function () {
    const visible = toggleEMF();
    emfRow.classList.toggle('active', visible);
    emfIndicator.textContent = visible ? '[\u25CF]' : '[\u25CB]';
    emfLegend.style.display = visible ? 'block' : 'none';
  });

  // EMF legend bar
  const emfLegend = document.createElement('div');
  emfLegend.className = 'emf-legend';
  emfLegend.style.display = 'none';

  const legendBar = document.createElement('div');
  legendBar.className = 'emf-legend-bar';
  emfLegend.appendChild(legendBar);

  const legendLabels = document.createElement('div');
  legendLabels.className = 'emf-legend-labels';
  const lLow = document.createElement('span');
  lLow.textContent = 'LOW';
  const lHigh = document.createElement('span');
  lHigh.textContent = 'CRITICAL';
  legendLabels.appendChild(lLow);
  legendLabels.appendChild(lHigh);
  emfLegend.appendChild(legendLabels);

  panel.appendChild(emfLegend);

  // Divider 3
  var divider3 = document.createElement('div');
  divider3.className = 'tile-switcher-divider';
  panel.appendChild(divider3);

  // MY LOCATION section
  var geoTitle = document.createElement('div');
  geoTitle.className = 'tile-switcher-title';
  geoTitle.textContent = '> MY LOCATION';
  panel.appendChild(geoTitle);

  var geoStatusRow = document.createElement('div');
  geoStatusRow.className = 'geo-status-row';
  geoStatusRow.textContent = 'STATUS : [\u25CB PENDING]';
  panel.appendChild(geoStatusRow);

  var geoAccuracyRow = document.createElement('div');
  geoAccuracyRow.className = 'geo-accuracy-row';
  geoAccuracyRow.textContent = '';
  panel.appendChild(geoAccuracyRow);

  var geoSnapBtn = document.createElement('button');
  geoSnapBtn.type = 'button';
  geoSnapBtn.className = 'geo-snap-btn';
  geoSnapBtn.textContent = '> SNAP TO LOCATION';
  geoSnapBtn.style.display = 'none';
  geoSnapBtn.addEventListener('click', function () { snapToLocation(); });
  panel.appendChild(geoSnapBtn);

  // Divider 4
  var divider4 = document.createElement('div');
  divider4.className = 'tile-switcher-divider';
  panel.appendChild(divider4);

  // LEADERBOARD section
  var lbTitle = document.createElement('div');
  lbTitle.className = 'tile-switcher-title';
  lbTitle.textContent = '> LEADERBOARD';
  panel.appendChild(lbTitle);

  var lbRow = document.createElement('div');
  lbRow.className = 'tile-option';
  var lbIndicator = document.createElement('span');
  lbIndicator.className = 'tile-option-indicator';
  lbIndicator.textContent = '[\u25CB]';
  var lbLabel = document.createElement('span');
  lbLabel.className = 'tile-option-label';
  lbLabel.textContent = 'Rankings';
  lbRow.appendChild(lbIndicator);
  lbRow.appendChild(lbLabel);
  panel.appendChild(lbRow);

  lbRow.addEventListener('click', function () {
    var visible = toggleLeaderboard();
    lbRow.classList.toggle('active', visible);
    lbIndicator.textContent = visible ? '[\u25CF]' : '[\u25CB]';
  });

  // Store refs for external status updates
  switcher._geoStatusRow = geoStatusRow;
  switcher._geoAccuracyRow = geoAccuracyRow;
  switcher._geoSnapBtn = geoSnapBtn;

  // Divider 5 — Weather
  var divider5 = document.createElement('div');
  divider5.className = 'tile-switcher-divider';
  panel.appendChild(divider5);

  // Weather panel section
  var weatherSection = buildWeatherPanelSection(
    function onMetricChange(metric) {
      setWeatherMetric(metric);
    },
    function onRefresh() {
      return forceRefreshWeather();
    }
  );
  panel.appendChild(weatherSection);
  setWeatherPanelRef(weatherSection);

  // Divider — Share
  var shareDivider = document.createElement('div');
  shareDivider.className = 'tile-switcher-divider';
  panel.appendChild(shareDivider);

  // SHARE AREA button
  var shareAreaBtn = document.createElement('button');
  shareAreaBtn.type = 'button';
  shareAreaBtn.className = 'geo-snap-btn';
  shareAreaBtn.textContent = '> SHARE VISIBLE AREA';
  shareAreaBtn.addEventListener('click', function () {
    var bounds = map.getBounds();
    var bbox = [
      bounds.getSouth().toFixed(5),
      bounds.getWest().toFixed(5),
      bounds.getNorth().toFixed(5),
      bounds.getEast().toFixed(5),
    ].join(',');
    // Relative to the current page, so it also works under a subpath (GitHub Pages)
    var url = new URL('share.html#/share/area?bbox=' + bbox, window.location.href).href;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function () {
        shareAreaBtn.textContent = '> LINK COPIED';
        setTimeout(function () { shareAreaBtn.textContent = '> SHARE VISIBLE AREA'; }, 2000);
      });
    } else {
      var ta = document.createElement('textarea');
      ta.value = url;
      ta.style.cssText = 'position:fixed;left:-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      shareAreaBtn.textContent = '> LINK COPIED';
      setTimeout(function () { shareAreaBtn.textContent = '> SHARE VISIBLE AREA'; }, 2000);
    }
  });
  panel.appendChild(shareAreaBtn);

  // Sign out button (bottom of panel)
  var logoutDivider = document.createElement('div');
  logoutDivider.className = 'tile-switcher-divider';
  panel.appendChild(logoutDivider);

  var logoutBtn = document.createElement('button');
  logoutBtn.type = 'button';
  logoutBtn.id = 'logoutBtn';
  logoutBtn.className = 'logout-btn';
  logoutBtn.textContent = '[ SIGN OUT ]';
  logoutBtn.style.display = 'none';
  panel.appendChild(logoutBtn);

  switcher.appendChild(panel);

  if (window.innerWidth >= 768) {
    panel.classList.add('open');
  }

  toggle.addEventListener('click', function () {
    panel.classList.toggle('open');
  });

  document.body.appendChild(switcher);
  switcherEl = switcher;
}

let switcherEl = null;

export function initTileSwitcher(map) {
  setProvider(map, getSavedProviderId());
  buildSwitcherUI(map);
}

export function updateGeoStatusUI(status, userLatLng) {
  if (!switcherEl) {
    switcherEl = document.querySelector('.tile-switcher');
  }
  if (!switcherEl || !switcherEl._geoStatusRow) return;

  var statusRow = switcherEl._geoStatusRow;
  var accuracyRow = switcherEl._geoAccuracyRow;
  var snapBtn = switcherEl._geoSnapBtn;

  if (status === 'active') {
    statusRow.textContent = 'STATUS : [\u25CF ACTIVE]';
    statusRow.className = 'geo-status-row geo-status-active';
    snapBtn.style.display = 'block';
    if (userLatLng && userLatLng.accuracy != null) {
      accuracyRow.textContent = 'ACCURACY: \u00B1' + Math.round(userLatLng.accuracy) + 'm';
    }
  } else if (status === 'unavailable') {
    statusRow.textContent = 'STATUS : [\u25CB UNAVAILABLE]';
    statusRow.className = 'geo-status-row geo-status-unavailable';
    snapBtn.style.display = 'none';
    accuracyRow.textContent = '';
  }
}
