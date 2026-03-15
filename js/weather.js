import { getMap } from './map.js';
import { sb, getCurrentUserId } from './db.js';

// --- WMO Weather Code Interpretation ---
const WMO_CODES = {
  0:  { label: 'CLEAR SKY',          impact: 'NONE',     severity: 0 },
  1:  { label: 'MAINLY CLEAR',       impact: 'MINIMAL',  severity: 0.1 },
  2:  { label: 'PARTLY CLOUDY',      impact: 'MINIMAL',  severity: 0.15 },
  3:  { label: 'OVERCAST',           impact: 'LOW',      severity: 0.2 },
  45: { label: 'FOG',                impact: 'MODERATE', severity: 0.4 },
  48: { label: 'DEPOSITING FOG',     impact: 'MODERATE', severity: 0.45 },
  51: { label: 'LIGHT DRIZZLE',      impact: 'MODERATE', severity: 0.35 },
  53: { label: 'MODERATE DRIZZLE',   impact: 'MODERATE', severity: 0.4 },
  55: { label: 'DENSE DRIZZLE',      impact: 'MODERATE', severity: 0.45 },
  61: { label: 'LIGHT RAIN',         impact: 'MODERATE', severity: 0.45 },
  63: { label: 'MODERATE RAIN',      impact: 'HIGH',     severity: 0.65 },
  65: { label: 'HEAVY RAIN',         impact: 'HIGH',     severity: 0.8 },
  66: { label: 'FREEZING RAIN LT',   impact: 'HIGH',     severity: 0.7 },
  67: { label: 'FREEZING RAIN HV',   impact: 'HIGH',     severity: 0.85 },
  71: { label: 'LIGHT SNOW',         impact: 'MODERATE', severity: 0.4 },
  73: { label: 'MODERATE SNOW',      impact: 'HIGH',     severity: 0.6 },
  75: { label: 'HEAVY SNOW',         impact: 'HIGH',     severity: 0.75 },
  77: { label: 'SNOW GRAINS',        impact: 'MODERATE', severity: 0.45 },
  80: { label: 'RAIN SHOWERS LT',    impact: 'MODERATE', severity: 0.5 },
  81: { label: 'RAIN SHOWERS MD',    impact: 'HIGH',     severity: 0.7 },
  82: { label: 'RAIN SHOWERS HV',    impact: 'HIGH',     severity: 0.85 },
  85: { label: 'SNOW SHOWERS LT',    impact: 'MODERATE', severity: 0.5 },
  86: { label: 'SNOW SHOWERS HV',    impact: 'HIGH',     severity: 0.75 },
  95: { label: 'THUNDERSTORM',       impact: 'CRITICAL', severity: 1.0 },
  96: { label: 'THUNDER + HAIL LT',  impact: 'CRITICAL', severity: 0.95 },
  99: { label: 'THUNDER + HAIL HV',  impact: 'CRITICAL', severity: 1.0 },
};

function getWMO(code) {
  return WMO_CODES[code] || { label: 'UNKNOWN (' + code + ')', impact: 'UNKNOWN', severity: 0.5 };
}

// --- Impact badge color ---
function impactColor(impact) {
  switch (impact) {
    case 'NONE':     return '#00ff88';
    case 'MINIMAL':  return '#00cc66';
    case 'LOW':      return '#88cc00';
    case 'MODERATE': return '#ffaa00';
    case 'HIGH':     return '#ff5500';
    case 'CRITICAL': return '#ff0000';
    default:         return '#555555';
  }
}

// --- Weather cache ---
const WEATHER_CACHE_TTL = 10 * 60 * 1000; // 10 minutes
let weatherCache = { data: null, ts: 0, bounds: null };

// --- State ---
let weatherHeatLayer = null;
let activeMetric = null; // null = off, 'rain' | 'humidity' | 'cloud_cover' | 'wind'
let weatherPanelEl = null;
let lastWeatherData = null;

// --- Generate sparse grid of points within bounds ---
function generateSparseGrid(bounds, stepMeters) {
  const points = [];
  const south = bounds.getSouth();
  const north = bounds.getNorth();
  const west = bounds.getWest();
  const east = bounds.getEast();

  // Approximate degree step from meters
  const latStep = stepMeters / 111320;
  const midLat = (south + north) / 2;
  const lngStep = stepMeters / (111320 * Math.cos(midLat * Math.PI / 180));

  for (let lat = south; lat <= north; lat += latStep) {
    for (let lng = west; lng <= east; lng += lngStep) {
      points.push({ lat: parseFloat(lat.toFixed(4)), lng: parseFloat(lng.toFixed(4)) });
    }
  }
  return points;
}

// --- Fetch weather grid from Open-Meteo ---
async function fetchWeatherGrid(bounds) {
  const points = generateSparseGrid(bounds, 1500);
  if (!points.length) return [];

  // Open-Meteo supports max ~50 locations per request
  // Chunk if needed
  const chunks = [];
  for (let i = 0; i < points.length; i += 50) {
    chunks.push(points.slice(i, i + 50));
  }

  console.log('[weather] Grid: ' + points.length + ' points in ' + chunks.length + ' chunks');

  const allResults = [];
  for (const chunk of chunks) {
    const latList = chunk.map(function (p) { return p.lat; }).join(',');
    const lngList = chunk.map(function (p) { return p.lng; }).join(',');

    const url = 'https://api.open-meteo.com/v1/forecast'
      + '?latitude=' + latList
      + '&longitude=' + lngList
      + '&current=precipitation,rain,relative_humidity_2m,weather_code,wind_speed_10m,cloud_cover'
      + '&timezone=auto';

    try {
      const res = await fetch(url);
      if (!res.ok) {
        console.warn('[weather] Chunk fetch failed:', res.status);
        continue;
      }
      const json = await res.json();

      // Open-Meteo returns array for multiple locations or single object for one
      if (Array.isArray(json)) {
        allResults.push(...json);
      } else if (json.current) {
        // Single location result
        allResults.push(json);
      } else {
        console.warn('[weather] Unexpected response shape:', Object.keys(json));
      }
    } catch (err) {
      console.warn('[weather] Grid fetch failed for chunk:', err);
    }
  }

  console.log('[weather] Total results: ' + allResults.length);
  if (allResults.length > 0) {
    var sample = allResults[0];
    console.log('[weather] Sample point:', sample.latitude, sample.longitude,
      'humidity=' + (sample.current ? sample.current.relative_humidity_2m : 'N/A'),
      'wind=' + (sample.current ? sample.current.wind_speed_10m : 'N/A'),
      'rain=' + (sample.current ? sample.current.rain : 'N/A'));
  }

  return allResults;
}

// --- Fetch weather for a single coordinate ---
export async function fetchWeatherAt(lat, lng) {
  const url = 'https://api.open-meteo.com/v1/forecast'
    + '?latitude=' + lat
    + '&longitude=' + lng
    + '&current=precipitation,rain,relative_humidity_2m,weather_code,cloud_cover'
    + '&timezone=auto';

  const res = await fetch(url);
  if (!res.ok) throw new Error('Weather fetch failed: ' + res.status);
  return await res.json();
}

// --- Get weather with cache ---
async function getWeatherWithCache(bounds) {
  if (Date.now() - weatherCache.ts < WEATHER_CACHE_TTL && weatherCache.data) {
    return weatherCache.data;
  }
  const fresh = await fetchWeatherGrid(bounds);
  weatherCache = { data: fresh, ts: Date.now(), bounds: bounds };
  return fresh;
}

// --- Render weather heatmap layer ---
const GRADIENTS = {
  rain: {
    0.0: '#001122',
    0.2: '#003366',
    0.4: '#0066cc',
    0.7: '#00aaff',
    1.0: '#00eeff',
  },
  humidity: {
    0.0: '#001a11',
    0.2: '#003322',
    0.4: '#006644',
    0.7: '#00cc88',
    1.0: '#00ffaa',
  },
  cloud_cover: {
    0.0: '#111118',
    0.2: '#222233',
    0.5: '#444466',
    0.75: '#777799',
    1.0: '#aaaacc',
  },
  wind: {
    0.0: '#1a1100',
    0.2: '#443300',
    0.5: '#cc6600',
    0.75: '#ff9900',
    1.0: '#ffdd00',
  },
};

const METRIC_MAP = {
  rain:        function (p) { var v = (p.current ? (p.current.rain || p.current.precipitation) : 0) || 0; return Math.min(v / 10, 1); },
  humidity:    function (p) { return ((p.current ? p.current.relative_humidity_2m : 0) || 0) / 100; },
  cloud_cover: function (p) { return ((p.current ? p.current.cloud_cover : 0) || 0) / 100; },
  wind:        function (p) { return Math.min(((p.current ? p.current.wind_speed_10m : 0) || 0) / 50, 1); },
};

function getWeatherRadiusForZoom(zoom) {
  return Math.max(20, Math.min(80, zoom * 4));
}

function renderWeatherLayer(weatherPoints, metric) {
  var map = getMap();
  if (weatherHeatLayer) {
    map.removeLayer(weatherHeatLayer);
    weatherHeatLayer = null;
  }

  if (!metric || !weatherPoints || !weatherPoints.length) {
    console.log('[weather] renderWeatherLayer: no metric or no points', metric, weatherPoints ? weatherPoints.length : 0);
    return;
  }

  var getValue = METRIC_MAP[metric];
  if (!getValue) return;

  var points = [];
  var maxVal = 0;
  weatherPoints.forEach(function (p) {
    var val = getValue(p);
    if (val > maxVal) maxVal = val;
    if (val > 0.005) {
      points.push([p.latitude, p.longitude, val]);
    }
  });

  console.log('[weather] metric=' + metric + ' points=' + points.length + '/' + weatherPoints.length + ' maxVal=' + maxVal.toFixed(3));

  if (!points.length) {
    console.log('[weather] No points above threshold for metric: ' + metric);
    return;
  }

  var zoom = map.getZoom();
  var radius = getWeatherRadiusForZoom(zoom);

  weatherHeatLayer = L.heatLayer(points, {
    radius: radius,
    blur: Math.round(radius * 0.7),
    maxZoom: 18,
    max: 1.0,
    minOpacity: 0.35,
    gradient: GRADIENTS[metric],
  }).addTo(map);

  console.log('[weather] Layer added: radius=' + radius + ' blur=' + Math.round(radius * 0.7) + ' max=1.0 minOpacity=0.35');
}

// --- Weather panel update ---
function updateWeatherPanel(weatherPoints) {
  if (!weatherPanelEl) return;

  var condRow = weatherPanelEl.querySelector('.weather-condition');
  var impactRow = weatherPanelEl.querySelector('.weather-impact');
  var humRow = weatherPanelEl.querySelector('.weather-humidity');
  var rainRow = weatherPanelEl.querySelector('.weather-rain');
  var windRow = weatherPanelEl.querySelector('.weather-wind');
  var cloudRow = weatherPanelEl.querySelector('.weather-cloud');
  var updatedRow = weatherPanelEl.querySelector('.weather-updated');

  if (!weatherPoints || !weatherPoints.length) {
    condRow.textContent = 'CONDITION  : --';
    impactRow.textContent = 'SIGNAL IMP : --';
    humRow.textContent = 'HUMIDITY   : --';
    rainRow.textContent = 'RAIN       : --';
    windRow.textContent = 'WIND       : --';
    cloudRow.textContent = 'CLOUD CVR  : --';
    updatedRow.textContent = 'STATUS: NO DATA';
    return;
  }

  // Use center point (first in list) as representative
  var center = weatherPoints[0];
  if (!center.current) return;

  var wmo = getWMO(center.current.weather_code);

  condRow.textContent = 'CONDITION  : ' + wmo.label;

  // Impact badge
  impactRow.textContent = '';
  var impLabel = document.createElement('span');
  impLabel.textContent = 'SIGNAL IMP : ';
  var impBadge = document.createElement('span');
  impBadge.className = 'weather-impact-badge';
  impBadge.textContent = '[' + wmo.impact + ']';
  impBadge.style.color = impactColor(wmo.impact);
  impBadge.style.borderColor = impactColor(wmo.impact);
  impactRow.appendChild(impLabel);
  impactRow.appendChild(impBadge);

  humRow.textContent = 'HUMIDITY   : ' + (center.current.relative_humidity_2m || 0) + '%';
  rainRow.textContent = 'RAIN       : ' + (center.current.rain || 0) + ' mm/h';
  windRow.textContent = 'WIND       : ' + (center.current.wind_speed_10m || 0) + ' km/h';
  cloudRow.textContent = 'CLOUD CVR  : ' + (center.current.cloud_cover || 0) + '%';

  var mins = Math.round((Date.now() - weatherCache.ts) / 60000);
  updatedRow.textContent = 'UPDATED: ' + (mins < 1 ? 'JUST NOW' : mins + ' MIN AGO');
}

// --- Refresh weather data ---
export async function refreshWeather() {
  var map = getMap();
  var bounds = map.getBounds();

  try {
    var data = await getWeatherWithCache(bounds);
    lastWeatherData = data;
    updateWeatherPanel(data);

    if (activeMetric) {
      renderWeatherLayer(data, activeMetric);
    }
  } catch (err) {
    console.warn('[weather] Refresh failed:', err);
  }
}

// --- Force refresh (invalidate cache) ---
export async function forceRefreshWeather() {
  weatherCache = { data: null, ts: 0, bounds: null };
  await refreshWeather();
}

// --- Set active metric (or null to disable heatmap) ---
export function setWeatherMetric(metric) {
  var map = getMap();
  activeMetric = metric;

  // Manage zoom listener for dynamic radius
  map.off('zoomend', onWeatherZoom);
  if (metric) {
    map.on('zoomend', onWeatherZoom);
  }

  if (lastWeatherData) {
    renderWeatherLayer(lastWeatherData, metric);
  }
}

function onWeatherZoom() {
  if (!weatherHeatLayer || !activeMetric) return;
  var zoom = getMap().getZoom();
  weatherHeatLayer.setOptions({
    radius: getWeatherRadiusForZoom(zoom),
    blur: Math.round(getWeatherRadiusForZoom(zoom) * 0.75),
  });
}

export function getActiveMetric() { return activeMetric; }

// --- Cleanup ---
export function removeWeatherLayer() {
  var map = getMap();
  map.off('zoomend', onWeatherZoom);
  if (weatherHeatLayer) {
    map.removeLayer(weatherHeatLayer);
    weatherHeatLayer = null;
  }
  activeMetric = null;
}

// --- Store ref to panel for updates ---
export function setWeatherPanelRef(el) {
  weatherPanelEl = el;
}

// --- Pearson correlation ---
export function pearsonCorrelation(xs, ys) {
  var n = xs.length;
  if (n < 3) return 0;
  var meanX = xs.reduce(function (a, b) { return a + b; }, 0) / n;
  var meanY = ys.reduce(function (a, b) { return a + b; }, 0) / n;
  var num = xs.reduce(function (s, x, i) { return s + (x - meanX) * (ys[i] - meanY); }, 0);
  var denX = xs.reduce(function (s, x) { return s + (x - meanX) * (x - meanX); }, 0);
  var denY = ys.reduce(function (s, y) { return s + (y - meanY) * (y - meanY); }, 0);
  var den = Math.sqrt(denX * denY);
  return den === 0 ? 0 : num / den;
}

export function correlationLabel(r) {
  var abs = Math.abs(r);
  if (abs >= 0.7) return r < 0 ? 'STRONG NEGATIVE' : 'STRONG POSITIVE';
  if (abs >= 0.4) return r < 0 ? 'MODERATE NEGATIVE' : 'MODERATE POSITIVE';
  return 'WEAK / NO CORRELATION';
}

// --- RSSI Measurement logging with weather snapshot ---
export async function logMeasurementWithWeather(pinId, rssiDbm, lat, lng) {
  var uid = getCurrentUserId();
  if (!uid) throw new Error('Not authenticated');

  // Fetch weather at pin location
  var weatherData = null;
  try {
    var weatherRes = await fetchWeatherAt(lat, lng);
    if (weatherRes && weatherRes.current) {
      weatherData = weatherRes.current;
    }
  } catch (err) {
    console.warn('[weather] Could not fetch weather for measurement:', err);
  }

  var row = {
    pin_id: pinId,
    owner_id: uid,
    rssi_dbm: rssiDbm,
    measured_at: new Date().toISOString(),
    weather_code: weatherData ? weatherData.weather_code : null,
    rain_mm: weatherData ? (weatherData.rain || 0) : null,
    humidity_pct: weatherData ? weatherData.relative_humidity_2m : null,
    cloud_cover_pct: weatherData ? weatherData.cloud_cover : null,
  };

  var result = await sb.from('rssi_measurements').insert(row).select().single();
  if (result.error) throw result.error;
  return result.data;
}

// --- Get signal/weather correlation for a pin ---
export async function getSignalWeatherCorrelation(pinId) {
  var result = await sb
    .from('rssi_measurements')
    .select('rssi_dbm, rain_mm, humidity_pct, weather_code')
    .eq('pin_id', pinId)
    .order('measured_at', { ascending: true });

  if (result.error) throw result.error;
  var data = result.data || [];

  if (data.length < 2) return null;

  // Group by weather severity bucket
  var buckets = {
    'DRY':      data.filter(function (m) { return m.rain_mm === 0 || m.rain_mm === null; }),
    'LIGHT':    data.filter(function (m) { return m.rain_mm > 0 && m.rain_mm <= 2; }),
    'MODERATE': data.filter(function (m) { return m.rain_mm > 2 && m.rain_mm <= 8; }),
    'HEAVY':    data.filter(function (m) { return m.rain_mm > 8; }),
  };

  var correlation = Object.keys(buckets).map(function (condition) {
    var readings = buckets[condition];
    return {
      condition: condition,
      count: readings.length,
      avgRssi: readings.length
        ? readings.reduce(function (s, r) { return s + r.rssi_dbm; }, 0) / readings.length
        : null,
    };
  });

  // Pearson: humidity vs RSSI
  var withHumidity = data.filter(function (m) { return m.humidity_pct != null; });
  var humidityR = 0;
  if (withHumidity.length >= 3) {
    var xs = withHumidity.map(function (m) { return m.humidity_pct; });
    var ys = withHumidity.map(function (m) { return m.rssi_dbm; });
    humidityR = pearsonCorrelation(xs, ys);
  }

  // Rain impact delta
  var dryAvg = correlation.find(function (c) { return c.condition === 'DRY'; });
  var heavyAvg = correlation.find(function (c) { return c.condition === 'HEAVY'; });
  var rainDelta = (dryAvg && dryAvg.avgRssi != null && heavyAvg && heavyAvg.avgRssi != null)
    ? Math.round(heavyAvg.avgRssi - dryAvg.avgRssi)
    : null;

  return {
    totalSamples: data.length,
    buckets: correlation,
    humidityR: humidityR,
    rainDelta: rainDelta,
  };
}

// --- Build correlation DOM for pin popup ---
export function buildCorrelationElement(correlation) {
  var section = document.createElement('div');
  section.className = 'weather-correlation';

  var header = document.createElement('button');
  header.type = 'button';
  header.className = 'weather-corr-toggle';
  header.textContent = '> SIGNAL vs WEATHER  (' + correlation.totalSamples + ' samples)';
  section.appendChild(header);

  var body = document.createElement('div');
  body.className = 'weather-corr-body';

  // Bar chart
  var chart = document.createElement('div');
  chart.className = 'weather-corr-chart';

  // Find min/max for bar scaling
  var allAvg = correlation.buckets
    .filter(function (b) { return b.avgRssi != null; })
    .map(function (b) { return b.avgRssi; });

  if (allAvg.length) {
    var minRssi = Math.min.apply(null, allAvg);
    var maxRssi = Math.max.apply(null, allAvg);
    var range = maxRssi - minRssi || 1;

    correlation.buckets.forEach(function (b) {
      if (b.count === 0) return;
      var row = document.createElement('div');
      row.className = 'weather-corr-row';

      var label = document.createElement('span');
      label.className = 'weather-corr-label';
      label.textContent = b.condition.padEnd(10, ' ');

      var barWrap = document.createElement('span');
      barWrap.className = 'weather-corr-bar-wrap';
      var bar = document.createElement('span');
      bar.className = 'weather-corr-bar';
      // Scale bar 20% to 100%
      var pct = 20 + ((b.avgRssi - minRssi) / range) * 80;
      bar.style.width = pct + '%';
      barWrap.appendChild(bar);

      var val = document.createElement('span');
      val.className = 'weather-corr-val';
      val.textContent = Math.round(b.avgRssi) + ' dBm';

      row.appendChild(label);
      row.appendChild(barWrap);
      row.appendChild(val);
      chart.appendChild(row);
    });
  }

  body.appendChild(chart);

  // Rain impact
  if (correlation.rainDelta != null) {
    var rainImpact = document.createElement('div');
    rainImpact.className = 'weather-corr-stat';
    var impactLevel = Math.abs(correlation.rainDelta) > 15 ? 'HIGH' : (Math.abs(correlation.rainDelta) > 8 ? 'MODERATE' : 'LOW');
    rainImpact.textContent = 'RAIN IMPACT: ' + correlation.rainDelta + ' dBm  (' + impactLevel + ')';
    body.appendChild(rainImpact);
  }

  // Humidity correlation
  if (correlation.humidityR !== 0) {
    var humStat = document.createElement('div');
    humStat.className = 'weather-corr-stat';
    humStat.textContent = 'HUMIDITY CORRELATION: ' + correlation.humidityR.toFixed(2);
    body.appendChild(humStat);

    var humLabel = document.createElement('div');
    humLabel.className = 'weather-corr-warning';
    var label = correlationLabel(correlation.humidityR);
    var prefix = (Math.abs(correlation.humidityR) >= 0.4) ? '\u26A0 ' : '';
    humLabel.textContent = prefix + label + ' CORRELATION';
    body.appendChild(humLabel);
  }

  section.appendChild(body);

  // Toggle
  header.addEventListener('click', function () {
    body.classList.toggle('open');
  });

  return section;
}

// --- Build weather control panel section (called from providers.js) ---
export function buildWeatherPanelSection(onMetricChange, onRefresh) {
  var container = document.createElement('div');
  container.className = 'weather-panel-section';

  // Section title — reuses tile-switcher-title class
  var title = document.createElement('div');
  title.className = 'tile-switcher-title';
  title.textContent = '> WEATHER CONDITIONS';
  container.appendChild(title);

  // Data rows — use geo-status-row pattern (padding 4px 12px)
  var rowDefs = [
    { key: 'condition', default: 'CONDITION  : [\u25CB PENDING]' },
    { key: 'impact',    default: 'SIGNAL IMP : --' },
    { key: 'humidity',  default: 'HUMIDITY   : --' },
    { key: 'rain',      default: 'RAIN       : --' },
    { key: 'wind',      default: 'WIND       : --' },
    { key: 'cloud',     default: 'CLOUD CVR  : --' },
  ];
  rowDefs.forEach(function (def) {
    var row = document.createElement('div');
    row.className = 'weather-data-row weather-' + def.key;
    row.textContent = def.default;
    container.appendChild(row);
  });

  // Updated / status row — dimmer than data rows
  var updatedRow = document.createElement('div');
  updatedRow.className = 'weather-data-row weather-updated weather-data-muted';
  updatedRow.textContent = 'STATUS: LOADING...';
  container.appendChild(updatedRow);

  // Divider before layer selector
  var layerDiv = document.createElement('div');
  layerDiv.className = 'tile-switcher-divider';
  container.appendChild(layerDiv);

  // Layer title
  var layerTitle = document.createElement('div');
  layerTitle.className = 'tile-switcher-title';
  layerTitle.textContent = '> WEATHER LAYER';
  container.appendChild(layerTitle);

  // Layer options — use tile-option pattern with indicator + label
  var metrics = [
    { id: 'rain',        label: 'Rain' },
    { id: 'humidity',    label: 'Humidity' },
    { id: 'cloud_cover', label: 'Cloud Cover' },
    { id: 'wind',        label: 'Wind Speed' },
  ];

  var metricRows = {};
  metrics.forEach(function (m) {
    var row = document.createElement('div');
    row.className = 'tile-option';

    var indicator = document.createElement('span');
    indicator.className = 'tile-option-indicator';
    indicator.textContent = '[\u25CB]';

    var label = document.createElement('span');
    label.className = 'tile-option-label';
    label.textContent = m.label;

    row.appendChild(indicator);
    row.appendChild(label);
    container.appendChild(row);

    metricRows[m.id] = { el: row, indicator: indicator };

    row.addEventListener('click', function () {
      var wasActive = row.classList.contains('active');

      // Deactivate all metric rows
      Object.keys(metricRows).forEach(function (k) {
        metricRows[k].el.classList.remove('active');
        metricRows[k].indicator.textContent = '[\u25CB]';
      });

      if (wasActive) {
        onMetricChange(null);
      } else {
        row.classList.add('active');
        indicator.textContent = '[\u25CF]';
        onMetricChange(m.id);
      }
    });
  });

  // Weather legend bar (hidden until a metric is active) — mirrors emf-legend
  var legend = document.createElement('div');
  legend.className = 'weather-legend';
  legend.style.display = 'none';

  var legendBar = document.createElement('div');
  legendBar.className = 'weather-legend-bar';
  legend.appendChild(legendBar);

  var legendLabels = document.createElement('div');
  legendLabels.className = 'weather-legend-labels';
  var lLow = document.createElement('span');
  lLow.textContent = 'LOW';
  var lHigh = document.createElement('span');
  lHigh.textContent = 'HIGH';
  legendLabels.appendChild(lLow);
  legendLabels.appendChild(lHigh);
  legend.appendChild(legendLabels);
  container.appendChild(legend);

  // Wire legend visibility + gradient color to active metric
  var legendGradients = {
    rain:        'linear-gradient(to right, #003366, #0066ff, #00ccff)',
    humidity:    'linear-gradient(to right, #004433, #006644, #00aa66)',
    cloud_cover: 'linear-gradient(to right, #1a1a1a, #333333, #555555)',
    wind:        'linear-gradient(to right, #332200, #aa5500, #ffaa00)',
  };

  // Patch onMetricChange to also toggle legend
  var origOnMetricChange = onMetricChange;
  onMetricChange = function (metric) {
    origOnMetricChange(metric);
    if (metric) {
      legend.style.display = 'block';
      legendBar.style.background = legendGradients[metric] || legendGradients.rain;
    } else {
      legend.style.display = 'none';
    }
  };
  // Re-bind click handlers to use patched callback
  metrics.forEach(function (m) {
    var row = metricRows[m.id].el;
    var indicator = metricRows[m.id].indicator;
    // Remove old listeners by cloning
    var newRow = row.cloneNode(true);
    row.parentNode.replaceChild(newRow, row);
    metricRows[m.id].el = newRow;
    metricRows[m.id].indicator = newRow.querySelector('.tile-option-indicator');

    newRow.addEventListener('click', function () {
      var wasActive = newRow.classList.contains('active');
      Object.keys(metricRows).forEach(function (k) {
        metricRows[k].el.classList.remove('active');
        metricRows[k].indicator.textContent = '[\u25CB]';
      });
      if (wasActive) {
        onMetricChange(null);
      } else {
        newRow.classList.add('active');
        metricRows[m.id].indicator.textContent = '[\u25CF]';
        onMetricChange(m.id);
      }
    });
  });

  // Refresh button — matches geo-snap-btn style
  var refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'weather-refresh-btn';
  refreshBtn.textContent = '> REFRESH WEATHER';
  refreshBtn.addEventListener('click', function () {
    refreshBtn.textContent = '> FETCHING...';
    refreshBtn.disabled = true;
    onRefresh().finally(function () {
      refreshBtn.textContent = '> REFRESH WEATHER';
      refreshBtn.disabled = false;
    });
  });
  container.appendChild(refreshBtn);

  return container;
}
