import { getMap } from './map.js';
import { sb, getCurrentUserId } from './db.js';

// --- WMO Weather Code Interpretation ---
const WMO_CODES = {
  0:  { label: 'Clear sky',          impact: 'NONE',     severity: 0 },
  1:  { label: 'Mainly clear',       impact: 'MINIMAL',  severity: 0.1 },
  2:  { label: 'Partly cloudy',      impact: 'MINIMAL',  severity: 0.15 },
  3:  { label: 'Overcast',           impact: 'LOW',      severity: 0.2 },
  45: { label: 'Fog',                impact: 'MODERATE', severity: 0.4 },
  48: { label: 'Depositing fog',     impact: 'MODERATE', severity: 0.45 },
  51: { label: 'Light drizzle',      impact: 'MODERATE', severity: 0.35 },
  53: { label: 'Moderate drizzle',   impact: 'MODERATE', severity: 0.4 },
  55: { label: 'Dense drizzle',      impact: 'MODERATE', severity: 0.45 },
  61: { label: 'Light rain',         impact: 'MODERATE', severity: 0.45 },
  63: { label: 'Moderate rain',      impact: 'HIGH',     severity: 0.65 },
  65: { label: 'Heavy rain',         impact: 'HIGH',     severity: 0.8 },
  66: { label: 'Light freezing rain',   impact: 'HIGH',     severity: 0.7 },
  67: { label: 'Heavy freezing rain',   impact: 'HIGH',     severity: 0.85 },
  71: { label: 'Light snow',         impact: 'MODERATE', severity: 0.4 },
  73: { label: 'Moderate snow',      impact: 'HIGH',     severity: 0.6 },
  75: { label: 'Heavy snow',         impact: 'HIGH',     severity: 0.75 },
  77: { label: 'Snow grains',        impact: 'MODERATE', severity: 0.45 },
  80: { label: 'Light rain showers',    impact: 'MODERATE', severity: 0.5 },
  81: { label: 'Rain showers',    impact: 'HIGH',     severity: 0.7 },
  82: { label: 'Heavy rain showers',    impact: 'HIGH',     severity: 0.85 },
  85: { label: 'Light snow showers',    impact: 'MODERATE', severity: 0.5 },
  86: { label: 'Heavy snow showers',    impact: 'HIGH',     severity: 0.75 },
  95: { label: 'Thunderstorm',       impact: 'CRITICAL', severity: 1.0 },
  96: { label: 'Thunderstorm with light hail',  impact: 'CRITICAL', severity: 0.95 },
  99: { label: 'Thunderstorm with heavy hail',  impact: 'CRITICAL', severity: 1.0 },
};

function getWMO(code) {
  return WMO_CODES[code] || { label: 'Unknown (' + code + ')', impact: 'UNKNOWN', severity: 0.5 };
}

// --- Impact badge color ---
function impactColor(impact) {
  switch (impact) {
    case 'NONE':     return '#3DDC97';
    case 'MINIMAL':  return '#7FE3B8';
    case 'LOW':      return '#88cc00';
    case 'MODERATE': return '#FFB224';
    case 'HIGH':     return '#FF8A4C';
    case 'CRITICAL': return '#FF5C5C';
    default:         return '#A3B0C9';
  }
}

// --- Weather cache ---
const WEATHER_CACHE_TTL = 10 * 60 * 1000; // 10 minutes
let weatherCache = { data: null, ts: 0, bounds: null };

// --- State ---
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
  // At most a 3 x 3 grid: the panel shows an average, so a zoomed-out view
  // must not turn into hundreds of requests.
  const midLat = (south + north) / 2;
  const latStep = Math.max(stepMeters / 111320, (north - south) / 2.001);
  const lngStep = Math.max(stepMeters / (111320 * Math.cos(midLat * Math.PI / 180)), (east - west) / 2.001);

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
      + '&current=precipitation,rain,relative_humidity_2m,weather_code,wind_speed_10m,wind_direction_10m,cloud_cover'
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

// --- Extract average weather values from grid ---
function getAverageWeather(weatherPoints) {
  if (!weatherPoints || !weatherPoints.length) return null;
  var sum = { rain: 0, humidity: 0, cloud: 0, wind: 0, windDir: 0 };
  weatherPoints.forEach(function (p) {
    var c = p.current || {};
    sum.rain += (c.rain || c.precipitation || 0);
    sum.humidity += (c.relative_humidity_2m || 0);
    sum.cloud += (c.cloud_cover || 0);
    sum.wind += (c.wind_speed_10m || 0);
    sum.windDir += (c.wind_direction_10m || 0);
  });
  var n = weatherPoints.length;
  return {
    rain: sum.rain / n,
    humidity: sum.humidity / n,
    cloud: sum.cloud / n,
    wind: sum.wind / n,
    windDir: sum.windDir / n,
  };
}

// =================================================================
// CANVAS WEATHER OVERLAY — animated, fullscreen, tied to map pane
// =================================================================

var weatherCanvas = null;
var weatherCtx = null;
var weatherAnimId = null;
var particles = [];

function ensureCanvas() {
  if (weatherCanvas) return;
  var map = getMap();
  weatherCanvas = document.createElement('canvas');
  weatherCanvas.className = 'weather-canvas-overlay';
  weatherCanvas.style.cssText =
    'position:absolute;top:0;left:0;width:100%;height:100%;' +
    'pointer-events:none;z-index:399;';
  map.getContainer().appendChild(weatherCanvas);
  weatherCtx = weatherCanvas.getContext('2d');
  resizeCanvas();
  window.addEventListener('resize', resizeCanvas);
}

function resizeCanvas() {
  if (!weatherCanvas) return;
  var container = getMap().getContainer();
  weatherCanvas.width = container.clientWidth;
  weatherCanvas.height = container.clientHeight;
}

function removeCanvas() {
  if (weatherAnimId) { cancelAnimationFrame(weatherAnimId); weatherAnimId = null; }
  if (weatherCanvas) { weatherCanvas.remove(); weatherCanvas = null; weatherCtx = null; }
  particles = [];
}

// --- Rain: falling blue droplets ---
function initRainParticles(intensity) {
  var w = weatherCanvas.width;
  var h = weatherCanvas.height;
  // intensity 0-10mm → 50-400 particles
  var count = Math.max(50, Math.min(400, Math.round(intensity * 40 + 50)));
  particles = [];
  for (var i = 0; i < count; i++) {
    particles.push({
      x: Math.random() * w,
      y: Math.random() * h,
      speed: 3 + Math.random() * 4 + intensity * 0.5,
      length: 8 + Math.random() * 12 + intensity * 2,
      opacity: 0.15 + Math.random() * 0.25,
    });
  }
}

function drawRain() {
  var w = weatherCanvas.width;
  var h = weatherCanvas.height;
  weatherCtx.clearRect(0, 0, w, h);
  for (var i = 0; i < particles.length; i++) {
    var p = particles[i];
    weatherCtx.beginPath();
    weatherCtx.moveTo(p.x, p.y);
    weatherCtx.lineTo(p.x - 0.5, p.y + p.length);
    weatherCtx.strokeStyle = 'rgba(100,180,255,' + p.opacity + ')';
    weatherCtx.lineWidth = 1.2;
    weatherCtx.stroke();
    p.y += p.speed;
    p.x -= 0.3;
    if (p.y > h) { p.y = -p.length; p.x = Math.random() * w; }
  }
  weatherAnimId = requestAnimationFrame(drawRain);
}

// --- Wind: flowing streaks in wind direction ---
function initWindParticles(speed, direction) {
  var w = weatherCanvas.width;
  var h = weatherCanvas.height;
  // speed 0-50 km/h → 30-200 particles
  var count = Math.max(30, Math.min(200, Math.round(speed * 4 + 30)));
  var rad = (direction || 0) * Math.PI / 180;
  particles = [];
  for (var i = 0; i < count; i++) {
    particles.push({
      x: Math.random() * w,
      y: Math.random() * h,
      speed: 1 + Math.random() * 2 + speed * 0.08,
      dx: Math.sin(rad),
      dy: -Math.cos(rad),
      length: 10 + Math.random() * 20 + speed * 0.5,
      opacity: 0.08 + Math.random() * 0.15,
      life: Math.random(),
    });
  }
}

function drawWind() {
  var w = weatherCanvas.width;
  var h = weatherCanvas.height;
  weatherCtx.clearRect(0, 0, w, h);
  for (var i = 0; i < particles.length; i++) {
    var p = particles[i];
    var endX = p.x + p.dx * p.length;
    var endY = p.y + p.dy * p.length;
    // Fade in/out based on life
    var fade = Math.sin(p.life * Math.PI);
    weatherCtx.beginPath();
    weatherCtx.moveTo(p.x, p.y);
    weatherCtx.lineTo(endX, endY);
    weatherCtx.strokeStyle = 'rgba(255,200,100,' + (p.opacity * fade) + ')';
    weatherCtx.lineWidth = 0.8;
    weatherCtx.stroke();
    p.x += p.dx * p.speed;
    p.y += p.dy * p.speed;
    p.life += 0.005 + Math.random() * 0.005;
    if (p.life > 1 || p.x < -50 || p.x > w + 50 || p.y < -50 || p.y > h + 50) {
      // Reset particle from upwind edge
      p.life = 0;
      if (Math.abs(p.dx) > Math.abs(p.dy)) {
        p.x = p.dx > 0 ? -10 : w + 10;
        p.y = Math.random() * h;
      } else {
        p.y = p.dy > 0 ? -10 : h + 10;
        p.x = Math.random() * w;
      }
    }
  }
  weatherAnimId = requestAnimationFrame(drawWind);
}

// --- Cloud cover: drifting translucent blobs ---
function initCloudParticles(coverPct) {
  var w = weatherCanvas.width;
  var h = weatherCanvas.height;
  // coverPct 0-100 → 5-30 blobs
  var count = Math.max(5, Math.min(30, Math.round(coverPct * 0.3 + 5)));
  particles = [];
  for (var i = 0; i < count; i++) {
    particles.push({
      x: Math.random() * (w + 200) - 100,
      y: Math.random() * h,
      radius: 60 + Math.random() * 120,
      speed: 0.15 + Math.random() * 0.3,
      opacity: 0.04 + (coverPct / 100) * 0.12,
    });
  }
}

function drawClouds() {
  var w = weatherCanvas.width;
  var h = weatherCanvas.height;
  weatherCtx.clearRect(0, 0, w, h);
  for (var i = 0; i < particles.length; i++) {
    var p = particles[i];
    var grad = weatherCtx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.radius);
    grad.addColorStop(0, 'rgba(180,180,200,' + p.opacity + ')');
    grad.addColorStop(0.5, 'rgba(140,140,170,' + (p.opacity * 0.5) + ')');
    grad.addColorStop(1, 'rgba(100,100,140,0)');
    weatherCtx.fillStyle = grad;
    weatherCtx.beginPath();
    weatherCtx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
    weatherCtx.fill();
    p.x += p.speed;
    if (p.x - p.radius > w + 50) {
      p.x = -p.radius - 50;
      p.y = Math.random() * h;
    }
  }
  weatherAnimId = requestAnimationFrame(drawClouds);
}

// --- Humidity: slow pulsing green-teal tint overlay ---
var humidityPhase = 0;

function drawHumidity(humidityPct) {
  var w = weatherCanvas.width;
  var h = weatherCanvas.height;
  weatherCtx.clearRect(0, 0, w, h);
  // Intensity based on humidity %
  var base = (humidityPct / 100) * 0.18;
  var pulse = Math.sin(humidityPhase) * 0.03;
  var alpha = Math.max(0, base + pulse);
  weatherCtx.fillStyle = 'rgba(0,220,140,' + alpha.toFixed(3) + ')';
  weatherCtx.fillRect(0, 0, w, h);

  // Add subtle noise texture with scattered dots
  var dotCount = Math.round(humidityPct * 2);
  for (var i = 0; i < dotCount; i++) {
    var dx = (Math.sin(humidityPhase * 0.7 + i * 1.3) * 0.5 + 0.5) * w;
    var dy = (Math.cos(humidityPhase * 0.5 + i * 0.9) * 0.5 + 0.5) * h;
    weatherCtx.beginPath();
    weatherCtx.arc(dx, dy, 1.5, 0, Math.PI * 2);
    weatherCtx.fillStyle = 'rgba(0,255,170,' + (alpha * 0.8).toFixed(3) + ')';
    weatherCtx.fill();
  }

  humidityPhase += 0.015;
  weatherAnimId = requestAnimationFrame(function () { drawHumidity(humidityPct); });
}

// --- Main render dispatcher ---
function renderWeatherLayer(weatherPoints, metric) {
  // Remove any existing overlay
  removeCanvas();

  if (!metric || !weatherPoints || !weatherPoints.length) return;

  var avg = getAverageWeather(weatherPoints);
  if (!avg) return;

  ensureCanvas();
  resizeCanvas();

  switch (metric) {
    case 'rain':
      initRainParticles(avg.rain);
      if (avg.rain < 0.01) {
        // No rain — show a static "clear" indicator instead of empty canvas
        weatherCtx.fillStyle = 'rgba(100,180,255,0.03)';
        weatherCtx.fillRect(0, 0, weatherCanvas.width, weatherCanvas.height);
        weatherCtx.font = '600 13px "Sofia Sans", system-ui, sans-serif';
        weatherCtx.fillStyle = 'rgba(100,180,255,0.3)';
        weatherCtx.fillText('No rain right now', 20, weatherCanvas.height - 20);
        return;
      }
      drawRain();
      break;
    case 'humidity':
      drawHumidity(avg.humidity);
      break;
    case 'cloud_cover':
      initCloudParticles(avg.cloud);
      if (avg.cloud < 1) {
        weatherCtx.fillStyle = 'rgba(180,180,200,0.02)';
        weatherCtx.fillRect(0, 0, weatherCanvas.width, weatherCanvas.height);
        weatherCtx.font = '600 13px "Sofia Sans", system-ui, sans-serif';
        weatherCtx.fillStyle = 'rgba(180,180,200,0.3)';
        weatherCtx.fillText('Clear sky', 20, weatherCanvas.height - 20);
        return;
      }
      drawClouds();
      break;
    case 'wind':
      initWindParticles(avg.wind, avg.windDir);
      drawWind();
      break;
  }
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
    condRow.textContent = 'Conditions: --';
    impactRow.textContent = 'Effect on signal: --';
    humRow.textContent = 'Humidity: --';
    rainRow.textContent = 'Rain: --';
    windRow.textContent = 'Wind: --';
    cloudRow.textContent = 'Cloud cover: --';
    updatedRow.textContent = 'No weather data yet';
    return;
  }

  // Use center point (first in list) as representative
  var center = weatherPoints[0];
  if (!center.current) return;

  var wmo = getWMO(center.current.weather_code);

  condRow.textContent = 'Conditions: ' + wmo.label;

  // Impact badge
  impactRow.textContent = '';
  var impLabel = document.createElement('span');
  impLabel.textContent = 'Effect on signal: ';
  var impBadge = document.createElement('span');
  impBadge.className = 'weather-impact-badge';
  impBadge.textContent = wmo.impact.charAt(0) + wmo.impact.slice(1).toLowerCase();
  impBadge.style.color = impactColor(wmo.impact);
  impBadge.style.borderColor = impactColor(wmo.impact);
  impactRow.appendChild(impLabel);
  impactRow.appendChild(impBadge);

  humRow.textContent = 'Humidity: ' + (center.current.relative_humidity_2m || 0) + '%';
  rainRow.textContent = 'Rain: ' + (center.current.rain || 0) + ' mm/h';
  windRow.textContent = 'Wind: ' + (center.current.wind_speed_10m || 0) + ' km/h';
  cloudRow.textContent = 'Cloud cover: ' + (center.current.cloud_cover || 0) + '%';

  var mins = Math.round((Date.now() - weatherCache.ts) / 60000);
  updatedRow.textContent = 'Updated: ' + (mins < 1 ? 'just now' : mins + ' min ago');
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

// --- Set active metric (or null to disable overlay) ---
export function setWeatherMetric(metric) {
  activeMetric = metric;

  if (!metric) {
    removeCanvas();
    return;
  }

  if (lastWeatherData) {
    renderWeatherLayer(lastWeatherData, metric);
  }
}

export function getActiveMetric() { return activeMetric; }

// --- Cleanup ---
export function removeWeatherLayer() {
  removeCanvas();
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
  if (abs >= 0.7) return r < 0 ? 'Strong negative' : 'Strong positive';
  if (abs >= 0.4) return r < 0 ? 'Moderate negative' : 'Moderate positive';
  return 'Weak / no correlation';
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
  header.textContent = 'Signal against weather (' + correlation.totalSamples + ' samples)';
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
    rainImpact.textContent = 'Effect of rain: ' + correlation.rainDelta + ' dBm (' + impactLevel.toLowerCase() + ')';
    body.appendChild(rainImpact);
  }

  // Humidity correlation
  if (correlation.humidityR !== 0) {
    var humStat = document.createElement('div');
    humStat.className = 'weather-corr-stat';
    humStat.textContent = 'Humidity correlation: ' + correlation.humidityR.toFixed(2);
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
  title.textContent = 'Weather here';
  container.appendChild(title);

  // Data rows — use geo-status-row pattern (padding 4px 12px)
  var rowDefs = [
    { key: 'condition', default: 'Conditions: --' },
    { key: 'impact',    default: 'Effect on signal: --' },
    { key: 'humidity',  default: 'Humidity: --' },
    { key: 'rain',      default: 'Rain: --' },
    { key: 'wind',      default: 'Wind: --' },
    { key: 'cloud',     default: 'Cloud cover: --' },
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
  updatedRow.textContent = 'Loading the weather…';
  container.appendChild(updatedRow);

  // Divider before layer selector
  var layerDiv = document.createElement('div');
  layerDiv.className = 'tile-switcher-divider';
  container.appendChild(layerDiv);

  // Layer title
  var layerTitle = document.createElement('div');
  layerTitle.className = 'tile-switcher-title';
  layerTitle.textContent = 'Show on the map';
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
  lHigh.textContent = 'High';
  legendLabels.appendChild(lLow);
  legendLabels.appendChild(lHigh);
  legend.appendChild(legendLabels);
  container.appendChild(legend);

  // Wire legend visibility + gradient color to active metric
  var legendGradients = {
    rain:        'linear-gradient(to right, #003366, #0066ff, #00ccff)',
    humidity:    'linear-gradient(to right, #004433, #006644, #00aa66)',
    cloud_cover: 'linear-gradient(to right, #1A2438, #3A486A, #A3B0C9)',
    wind:        'linear-gradient(to right, #332200, #aa5500, #FFB224)',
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
  refreshBtn.textContent = 'Refresh weather';
  refreshBtn.addEventListener('click', function () {
    refreshBtn.textContent = 'Fetching…';
    refreshBtn.disabled = true;
    onRefresh().finally(function () {
      refreshBtn.textContent = 'Refresh weather';
      refreshBtn.disabled = false;
    });
  });
  container.appendChild(refreshBtn);

  return container;
}
