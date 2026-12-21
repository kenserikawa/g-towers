import { toggleCoverage, isCoverageVisible, BASE_STYLES, setBaseStyle, getBaseStyleId } from './map.js';
import { toggleEMF, isEMFVisible } from './emf.js';
import { snapToLocation, getGeoStatus, getUserLatLng } from './geolocation.js';
import { buildWeatherPanelSection, setWeatherPanelRef, setWeatherMetric, forceRefreshWeather, refreshWeather } from './weather.js';

// Base map styles live in map.js (OpenFreeMap vector styles, no API key).
const PROVIDERS = BASE_STYLES;

function getSavedProviderId() { return getBaseStyleId(); }

function setProvider(map, providerId) { setBaseStyle(providerId); }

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
  title.textContent = 'Map style';
  panel.appendChild(title);

  function updateActive(activeId) {
    optionEls.forEach(function (item) {
      const isActive = item.dataset.id === activeId;
      item.el.classList.toggle('active', isActive);
      item.indicator.textContent = isActive ? '' : '';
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
    indicator.textContent = provider.id === saved ? '' : '';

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
  covRow.className = 'tile-option tile-switch active';
  covRow.setAttribute('role', 'switch');
  covRow.setAttribute('aria-checked', 'true');
  covRow.tabIndex = 0;
  const covIndicator = document.createElement('span');
  covIndicator.className = 'tile-option-indicator';
  covIndicator.textContent = '';
  const covLabel = document.createElement('span');
  covLabel.className = 'tile-option-label';
  covLabel.textContent = 'Coverage rings';
  covRow.appendChild(covIndicator);
  covRow.appendChild(covLabel);
  panel.appendChild(covRow);

  covRow.addEventListener('click', function () {
    const visible = toggleCoverage();
    covRow.classList.toggle('active', visible);
    covRow.setAttribute('aria-checked', visible ? 'true' : 'false');
    covIndicator.textContent = visible ? '' : '';
  });

  // Divider 2
  const divider2 = document.createElement('div');
  divider2.className = 'tile-switcher-divider';
  panel.appendChild(divider2);

  // EMF title
  const emfTitle = document.createElement('div');
  emfTitle.className = 'tile-switcher-title';
  emfTitle.textContent = 'Estimated exposure';
  panel.appendChild(emfTitle);

  // EMF toggle
  const emfRow = document.createElement('div');
  emfRow.className = 'tile-option tile-switch';
  emfRow.setAttribute('role', 'switch');
  emfRow.setAttribute('aria-checked', 'false');
  emfRow.tabIndex = 0;
  const emfIndicator = document.createElement('span');
  emfIndicator.className = 'tile-option-indicator';
  emfIndicator.textContent = '';
  const emfLabel = document.createElement('span');
  emfLabel.className = 'tile-option-label';
  emfLabel.textContent = 'Exposure heatmap';
  emfRow.appendChild(emfIndicator);
  emfRow.appendChild(emfLabel);
  panel.appendChild(emfRow);

  emfRow.addEventListener('click', function () {
    const visible = toggleEMF();
    emfRow.classList.toggle('active', visible);
    emfRow.setAttribute('aria-checked', visible ? 'true' : 'false');
    emfIndicator.textContent = visible ? '' : '';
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
  lLow.textContent = 'Lower';
  const lHigh = document.createElement('span');
  lHigh.textContent = 'Higher';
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
  geoTitle.textContent = 'My location';
  panel.appendChild(geoTitle);

  var geoStatusRow = document.createElement('div');
  geoStatusRow.className = 'geo-status-row';
  geoStatusRow.textContent = 'Waiting for your position\u2026';
  panel.appendChild(geoStatusRow);

  var geoAccuracyRow = document.createElement('div');
  geoAccuracyRow.className = 'geo-accuracy-row';
  geoAccuracyRow.textContent = '';
  panel.appendChild(geoAccuracyRow);

  var geoSnapBtn = document.createElement('button');
  geoSnapBtn.type = 'button';
  geoSnapBtn.className = 'geo-snap-btn';
  geoSnapBtn.textContent = 'Go to my location';
  geoSnapBtn.style.display = 'none';
  geoSnapBtn.addEventListener('click', function () { snapToLocation(); });
  panel.appendChild(geoSnapBtn);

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
  shareAreaBtn.textContent = 'Share this view';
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
    if (navigator.share) {
      navigator.share({ title: 'Tower Survey', text: 'Cell towers in this area', url: url }).catch(function () { /* dismissed */ });
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function () {
        shareAreaBtn.textContent = 'Link copied';
        setTimeout(function () { shareAreaBtn.textContent = 'Share this view'; }, 2000);
      });
    } else {
      var ta = document.createElement('textarea');
      ta.value = url;
      ta.style.cssText = 'position:fixed;left:-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      shareAreaBtn.textContent = 'Link copied';
      setTimeout(function () { shareAreaBtn.textContent = 'Share this view'; }, 2000);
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
  logoutBtn.textContent = 'Sign out';
  logoutBtn.style.display = 'none';
  panel.appendChild(logoutBtn);

  switcher.appendChild(panel);


  toggle.addEventListener('click', function () {
    panel.classList.toggle('open');
  });

  // Rows are divs: make them reachable and operable from the keyboard
  panel.querySelectorAll('.tile-option').forEach(function (row) {
    if (!row.hasAttribute('tabindex')) row.tabIndex = 0;
    if (!row.hasAttribute('role')) row.setAttribute('role', 'button');
    row.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); }
    });
  });

  document.body.appendChild(switcher);
  switcherEl = switcher;
}

let switcherEl = null;

export function initTileSwitcher(map) {
  // The map is created with the saved style already (see initMap).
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
    statusRow.textContent = 'Position found';
    statusRow.className = 'geo-status-row geo-status-active';
    snapBtn.style.display = 'block';
    if (userLatLng && userLatLng.accuracy != null) {
      accuracyRow.textContent = 'Accurate to \u00B1' + Math.round(userLatLng.accuracy) + ' m';
    }
  } else if (status === 'unavailable') {
    statusRow.textContent = 'Position unavailable. Allow location access to see where you are.';
    statusRow.className = 'geo-status-row geo-status-unavailable';
    snapBtn.style.display = 'none';
    accuracyRow.textContent = '';
  }
}
