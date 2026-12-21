import { getMap } from './map.js';

// --- Built-in city registry ---
const CITIES = [
  // Spain
  { name: 'Madrid',        country: 'ES', lat: 40.4168,  lng: -3.7038,  zoom: 13 },
  { name: 'Barcelona',     country: 'ES', lat: 41.3874,  lng: 2.1686,   zoom: 13 },
  { name: 'Valencia',      country: 'ES', lat: 39.4699,  lng: -0.3763,  zoom: 13 },
  { name: 'Sevilla',       country: 'ES', lat: 37.3891,  lng: -5.9845,  zoom: 13 },
  { name: 'Zaragoza',      country: 'ES', lat: 41.6488,  lng: -0.8891,  zoom: 13 },
  { name: 'Málaga',        country: 'ES', lat: 36.7213,  lng: -4.4214,  zoom: 13 },
  { name: 'Bilbao',        country: 'ES', lat: 43.2630,  lng: -2.9350,  zoom: 13 },
  { name: 'Alicante',      country: 'ES', lat: 38.3452,  lng: -0.4815,  zoom: 13 },
  { name: 'Murcia',        country: 'ES', lat: 37.9922,  lng: -1.1307,  zoom: 13 },
  { name: 'Palma',         country: 'ES', lat: 39.5696,  lng: 2.6502,   zoom: 13 },
  { name: 'Las Palmas',    country: 'ES', lat: 28.1248,  lng: -15.4300, zoom: 13 },
  { name: 'Valladolid',    country: 'ES', lat: 41.6523,  lng: -4.7245,  zoom: 13 },

  // Europe
  { name: 'London',        country: 'UK', lat: 51.5074,  lng: -0.1278,  zoom: 12 },
  { name: 'Paris',         country: 'FR', lat: 48.8566,  lng: 2.3522,   zoom: 12 },
  { name: 'Berlin',        country: 'DE', lat: 52.5200,  lng: 13.4050,  zoom: 12 },
  { name: 'Amsterdam',     country: 'NL', lat: 52.3676,  lng: 4.9041,   zoom: 13 },
  { name: 'Rome',          country: 'IT', lat: 41.9028,  lng: 12.4964,  zoom: 12 },
  { name: 'Milan',         country: 'IT', lat: 45.4642,  lng: 9.1900,   zoom: 13 },
  { name: 'Brussels',      country: 'BE', lat: 50.8503,  lng: 4.3517,   zoom: 13 },
  { name: 'Vienna',        country: 'AT', lat: 48.2082,  lng: 16.3738,  zoom: 12 },
  { name: 'Lisbon',        country: 'PT', lat: 38.7169,  lng: -9.1395,  zoom: 13 },
  { name: 'Zurich',        country: 'CH', lat: 47.3769,  lng: 8.5417,   zoom: 13 },
  { name: 'Stockholm',     country: 'SE', lat: 59.3293,  lng: 18.0686,  zoom: 12 },
  { name: 'Warsaw',        country: 'PL', lat: 52.2297,  lng: 21.0122,  zoom: 12 },

  // Americas
  { name: 'New York',      country: 'US', lat: 40.7128,  lng: -74.0060, zoom: 12 },
  { name: 'Los Angeles',   country: 'US', lat: 34.0522,  lng: -118.2437,zoom: 11 },
  { name: 'Chicago',       country: 'US', lat: 41.8781,  lng: -87.6298, zoom: 12 },
  { name: 'São Paulo',     country: 'BR', lat: -23.5505, lng: -46.6333, zoom: 12 },
  { name: 'Mexico City',   country: 'MX', lat: 19.4326,  lng: -99.1332, zoom: 12 },
  { name: 'Buenos Aires',  country: 'AR', lat: -34.6037, lng: -58.3816, zoom: 12 },

  // Asia & rest
  { name: 'Tokyo',         country: 'JP', lat: 35.6762,  lng: 139.6503, zoom: 12 },
  { name: 'Seoul',         country: 'KR', lat: 37.5665,  lng: 126.9780, zoom: 12 },
  { name: 'Singapore',     country: 'SG', lat: 1.3521,   lng: 103.8198, zoom: 13 },
  { name: 'Dubai',         country: 'AE', lat: 25.2048,  lng: 55.2708,  zoom: 12 },
  { name: 'Sydney',        country: 'AU', lat: -33.8688, lng: 151.2093, zoom: 12 },
];

const RECENT_KEY = '5g_recent_cities';
const MAX_RECENT = 3;

// --- Helpers ---
function clearChildren(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

// --- Recent cities ---
function getRecentCities() {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
  } catch (e) { return []; }
}

function saveRecentCity(city) {
  var recent = getRecentCities();
  recent = [city].concat(recent.filter(function (c) { return c.name !== city.name; })).slice(0, MAX_RECENT);
  localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
}

// --- Search logic ---
function searchCities(query) {
  if (!query || query.length < 2) return [];
  var q = query.toLowerCase().trim();

  return CITIES
    .filter(function (city) {
      return city.name.toLowerCase().startsWith(q) ||
             city.name.toLowerCase().includes(q) ||
             city.country.toLowerCase() === q;
    })
    .sort(function (a, b) {
      var aStarts = a.name.toLowerCase().startsWith(q);
      var bStarts = b.name.toLowerCase().startsWith(q);
      if (aStarts && !bStarts) return -1;
      if (!aStarts && bStarts) return 1;
      return a.name.localeCompare(b.name);
    })
    .slice(0, 6);
}

// --- Nominatim fallback (debounced externally) ---
var nominatimAbort = null;

async function nominatimFallback(query) {
  if (nominatimAbort) nominatimAbort.abort();
  nominatimAbort = new AbortController();

  try {
    var res = await fetch(
      'https://nominatim.openstreetmap.org/search?q=' + encodeURIComponent(query) +
      '&format=json&limit=3&addressdetails=1',
      {
        headers: { 'Accept-Language': 'en' },
        signal: nominatimAbort.signal,
      }
    );
    var results = await res.json();
    return results.map(function (r) {
      return {
        name: r.display_name.split(',')[0],
        country: (r.address && r.address.country_code) ? r.address.country_code.toUpperCase() : '??',
        lat: parseFloat(r.lat),
        lng: parseFloat(r.lon),
        zoom: 13,
        source: 'nominatim',
      };
    });
  } catch (e) {
    if (e.name === 'AbortError') return [];
    console.warn('[search] Nominatim fallback failed:', e);
    return [];
  }
}

// --- Navigation ---
function flyToCity(city) {
  var map = getMap();
  // Search results carry Leaflet-style zoom levels; this engine's are one lower.
  map.flyTo({ center: [city.lng, city.lat], zoom: Math.max(3, (city.zoom || 13) - 1), duration: 1400 });
  saveRecentCity({ name: city.name, country: city.country, lat: city.lat, lng: city.lng, zoom: city.zoom });
}

// --- DOM setup (supports multiple instances: desktop + mobile) ---
var instances = [];

function createInstance(inputId, dropdownId) {
  var input = document.getElementById(inputId);
  var dropdown = document.getElementById(dropdownId);
  if (!input || !dropdown) return null;

  var state = {
    input: input,
    dropdown: dropdown,
    highlightIdx: -1,
    currentItems: [],
    debounceTimer: null,
  };

  input.addEventListener('focus', function () {
    // Close other instances
    instances.forEach(function (inst) { if (inst !== state) closeInstance(inst); });
    if (!input.value.trim()) {
      showRecentAndAll(state);
    }
  });

  input.addEventListener('input', function () {
    clearTimeout(state.debounceTimer);
    var q = input.value.trim();

    if (!q) {
      showRecentAndAll(state);
      return;
    }

    var local = searchCities(q);
    if (local.length) {
      renderDropdown(state, local);
    } else {
      renderDropdown(state, [], 'Searching\u2026');
      state.debounceTimer = setTimeout(async function () {
        var remote = await nominatimFallback(q);
        if (input.value.trim() === q) {
          if (remote.length) {
            renderDropdown(state, remote);
          } else {
            renderDropdown(state, [], 'No places found. Try another spelling.');
          }
        }
      }, 500);
    }
  });

  input.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); highlightNext(state); }
    if (e.key === 'ArrowUp') { e.preventDefault(); highlightPrev(state); }
    if (e.key === 'Enter') { e.preventDefault(); selectHighlighted(state); }
    if (e.key === 'Escape') { closeInstance(state); input.blur(); }
  });

  return state;
}

function initSearch() {
  var desktop = createInstance('citySearch', 'cityDropdown');
  var mobile = createInstance('citySearchMobile', 'cityDropdownMobile');
  if (desktop) instances.push(desktop);
  if (mobile) instances.push(mobile);

  // Close all dropdowns on outside click
  document.addEventListener('click', function (e) {
    if (!e.target.closest('.city-search-wrap')) {
      instances.forEach(closeInstance);
    }
  });
}

function showRecentAndAll(s) {
  var recent = getRecentCities();
  var items = [];

  if (recent.length) {
    items = items.concat(recent.map(function (c) {
      return Object.assign({}, c, { _section: 'recent' });
    }));
  }

  var allCities = CITIES.map(function (c) {
    return Object.assign({}, c, { _section: 'all' });
  });
  items = items.concat(allCities);

  renderDropdown(s, items, null, recent.length > 0);
}

function renderDropdown(s, items, message, showSections) {
  clearChildren(s.dropdown);
  s.currentItems = [];
  s.highlightIdx = -1;

  if (message) {
    var msg = document.createElement('div');
    msg.className = 'city-message';
    msg.textContent = message;
    s.dropdown.appendChild(msg);
    s.dropdown.classList.add('open');
    return;
  }

  if (!items.length) {
    closeInstance(s);
    return;
  }

  var lastSection = null;

  items.forEach(function (city) {
    if (showSections && city._section && city._section !== lastSection) {
      lastSection = city._section;
      var header = document.createElement('div');
      header.className = 'city-section-header';
      header.textContent = city._section === 'recent' ? 'Recent' : 'All cities';
      s.dropdown.appendChild(header);
    }

    var div = document.createElement('div');
    div.className = 'city-item';
    div.dataset.index = String(s.currentItems.length);

    var nameSpan = document.createElement('span');
    nameSpan.className = 'city-name';
    nameSpan.textContent = city.name.toUpperCase();

    var rightSpan = document.createElement('span');
    rightSpan.className = 'city-right';

    if (city.source === 'nominatim') {
      var osmTag = document.createElement('span');
      osmTag.className = 'city-osm-tag';
      osmTag.textContent = '[OSM]';
      rightSpan.appendChild(osmTag);
    }

    var countrySpan = document.createElement('span');
    countrySpan.className = 'city-country';
    countrySpan.textContent = city.country;
    rightSpan.appendChild(countrySpan);

    var arrow = document.createElement('span');
    arrow.className = 'city-arrow';
    arrow.textContent = '\u2192';
    rightSpan.appendChild(arrow);

    div.appendChild(nameSpan);
    div.appendChild(rightSpan);

    div.addEventListener('click', function () {
      selectCity(s, city);
    });

    s.dropdown.appendChild(div);
    s.currentItems.push(city);
  });

  s.dropdown.classList.add('open');
}

function highlightNext(s) {
  if (!s.currentItems.length) return;
  s.highlightIdx = Math.min(s.highlightIdx + 1, s.currentItems.length - 1);
  updateHighlight(s);
}

function highlightPrev(s) {
  if (!s.currentItems.length) return;
  s.highlightIdx = Math.max(s.highlightIdx - 1, 0);
  updateHighlight(s);
}

function updateHighlight(s) {
  var items = s.dropdown.querySelectorAll('.city-item');
  items.forEach(function (el, i) {
    el.classList.toggle('highlighted', i === s.highlightIdx);
  });
  if (items[s.highlightIdx]) {
    items[s.highlightIdx].scrollIntoView({ block: 'nearest' });
  }
}

function selectHighlighted(s) {
  if (s.highlightIdx >= 0 && s.highlightIdx < s.currentItems.length) {
    selectCity(s, s.currentItems[s.highlightIdx]);
  } else if (s.currentItems.length) {
    // Enter (or Go on a phone keyboard) with nothing highlighted takes the first result.
    selectCity(s, s.currentItems[0]);
  }
}

function selectCity(s, city) {
  s.input.value = city.name;
  closeInstance(s);
  flyToCity(city);
}

function closeInstance(s) {
  s.dropdown.classList.remove('open');
  clearChildren(s.dropdown);
  s.currentItems = [];
  s.highlightIdx = -1;
}

export { initSearch };
