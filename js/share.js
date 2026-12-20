// --- Config (credentials from js/env.js, loaded before this script) ---
var ENV = window.G_TOWERS_ENV || {};
var SUPABASE_URL = ENV.SUPABASE_URL || '';
var SUPABASE_ANON_KEY = ENV.SUPABASE_ANON_KEY || '';

var sb = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
var map = null;

// --- Tower icon (duplicated from map.js — share page is standalone) ---
function createTowerIcon(pin) {
  var statusMap = {
    'Active': '#00ff88',
    'Damaged': '#ff3c3c',
    'Under Maintenance': '#ffaa00',
    'Unknown': '#444444',
  };
  var color = (pin && statusMap[pin.status]) || '#444444';
  var opacity = (pin && pin.verified) ? '1' : '0.75';
  var arcOpacity = (pin && pin.dispute_flag) ? '0.3' : '0.6';
  var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 44" width="32" height="36" opacity="' + opacity + '">'
    + '<path d="M14 10 Q8 14 8 20" fill="none" stroke="' + color + '" stroke-width="1.8" stroke-linecap="square"/>'
    + '<path d="M12 7  Q4 12 4 20" fill="none" stroke="' + color + '" stroke-width="1.4" stroke-linecap="square" opacity="' + arcOpacity + '"/>'
    + '<path d="M26 10 Q32 14 32 20" fill="none" stroke="' + color + '" stroke-width="1.8" stroke-linecap="square"/>'
    + '<path d="M28 7  Q36 12 36 20" fill="none" stroke="' + color + '" stroke-width="1.4" stroke-linecap="square" opacity="' + arcOpacity + '"/>'
    + '<line x1="20" y1="0" x2="20" y2="8" stroke="' + color + '" stroke-width="2"/>'
    + '<rect x="18" y="7" width="4" height="4" fill="' + color + '"/>'
    + '<line x1="10" y1="14" x2="30" y2="14" stroke="' + color + '" stroke-width="1.5"/>'
    + '<line x1="20" y1="8" x2="6" y2="44" stroke="' + color + '" stroke-width="1.5"/>'
    + '<line x1="20" y1="8" x2="34" y2="44" stroke="' + color + '" stroke-width="1.5"/>'
    + '<line x1="10" y1="14" x2="28" y2="24" stroke="' + color + '" stroke-width="0.8"/>'
    + '<line x1="30" y1="14" x2="12" y2="24" stroke="' + color + '" stroke-width="0.8"/>'
    + '<line x1="12" y1="24" x2="31" y2="34" stroke="' + color + '" stroke-width="0.8"/>'
    + '<line x1="28" y1="24" x2="9" y2="34" stroke="' + color + '" stroke-width="0.8"/>'
    + '<line x1="12" y1="24" x2="28" y2="24" stroke="' + color + '" stroke-width="1.2"/>'
    + '<line x1="9" y1="34" x2="31" y2="34" stroke="' + color + '" stroke-width="1.2"/>'
    + '<line x1="6" y1="44" x2="34" y2="44" stroke="' + color + '" stroke-width="1.5"/>'
    + '</svg>';
  return L.divIcon({ className: '', html: svg, iconSize: [32, 36], iconAnchor: [16, 36], popupAnchor: [0, -38] });
}

// --- Photo URL helper ---
function photoUrl(storagePath) {
  return sb.storage.from('pin-photos').getPublicUrl(storagePath).data.publicUrl;
}

// --- Clipboard with fallback ---
function copyToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(function () {
      showShareToast('LINK COPIED TO CLIPBOARD');
    }).catch(function () {
      fallbackCopy(text);
    });
  } else {
    fallbackCopy(text);
  }
}

function fallbackCopy(text) {
  var ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;left:-9999px';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
  showShareToast('LINK COPIED TO CLIPBOARD');
}

function showShareToast(msg) {
  var t = document.createElement('div');
  t.className = 'share-toast';
  t.textContent = '> ' + msg;
  document.body.appendChild(t);
  setTimeout(function () { t.remove(); }, 2500);
}

// --- Data quality label ---
function qualityLabel(score) {
  if (score >= 86) return { label: 'VERIFIED DATA', color: '#00ff88' };
  if (score >= 61) return { label: 'GOOD', color: '#00cc66' };
  if (score >= 31) return { label: 'PARTIAL DATA', color: '#ffaa00' };
  return { label: 'VISUAL ONLY', color: '#555555' };
}

// --- Render error ---
function renderError(msg) {
  document.getElementById('shareApp').textContent = '';
  var el = document.createElement('div');
  el.className = 'share-error';
  el.textContent = '> ' + msg;
  document.getElementById('shareApp').appendChild(el);
}

// --- Init map ---
function initShareMap(containerId) {
  map = L.map(containerId, { zoomControl: true, maxZoom: 20 });
  // Same Esri dark basemap as the main map (see providers.js): base + place names
  var esri = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/';
  L.tileLayer(esri + 'World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
    attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
    maxZoom: 20,
    maxNativeZoom: 16,
  }).addTo(map);
  var labelsPane = map.createPane('labels');
  labelsPane.style.zIndex = 250;
  labelsPane.style.pointerEvents = 'none';
  L.tileLayer(esri + 'World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', {
    pane: 'labels',
    maxZoom: 20,
    maxNativeZoom: 16,
  }).addTo(map);
  return map;
}

// --- Build pin data panel ---
function buildPinPanel(pin, comments, authors) {
  var panel = document.createElement('div');
  panel.className = 'share-panel';

  // Header
  var header = document.createElement('div');
  header.className = 'share-header';
  header.textContent = '> 5G TOWER MAP // FIELD REPORT';
  panel.appendChild(header);

  // Data grid
  var grid = document.createElement('div');
  grid.className = 'share-grid';

  function addRow(label, value) {
    var lbl = document.createElement('span');
    lbl.className = 'share-label';
    lbl.textContent = label;
    grid.appendChild(lbl);
    var val = document.createElement('span');
    val.className = 'share-value';
    val.textContent = value;
    grid.appendChild(val);
  }

  addRow('TOWER', pin.name || '--');
  addRow('LAT', pin.lat.toFixed(5));
  addRow('LNG', pin.lng.toFixed(5));

  // Status badge
  var statusLbl = document.createElement('span');
  statusLbl.className = 'share-label';
  statusLbl.textContent = 'STATUS';
  grid.appendChild(statusLbl);
  var statusVal = document.createElement('span');
  statusVal.className = 'share-value';
  var statusBadge = document.createElement('span');
  var badgeClass = {
    'Active': 'share-badge-active',
    'Damaged': 'share-badge-damaged',
    'Under Maintenance': 'share-badge-maintenance',
  }[pin.status] || 'share-badge-unknown';
  statusBadge.className = 'share-badge ' + badgeClass;
  statusBadge.textContent = (pin.status || 'UNKNOWN').toUpperCase();
  statusVal.appendChild(statusBadge);
  grid.appendChild(statusVal);

  // Verified badge
  var verLbl = document.createElement('span');
  verLbl.className = 'share-label';
  verLbl.textContent = 'VERIFIED';
  grid.appendChild(verLbl);
  var verVal = document.createElement('span');
  verVal.className = 'share-value';
  var verBadge = document.createElement('span');
  verBadge.className = 'share-badge ' + (pin.verified ? 'share-badge-verified' : 'share-badge-unverified');
  verBadge.textContent = pin.verified ? 'YES' : 'NO';
  verVal.appendChild(verBadge);
  grid.appendChild(verVal);

  // Timestamp
  var dateStr = pin.created_at ? new Date(pin.created_at).toISOString().replace('T', ' ').slice(0, 19) + 'Z' : '--';
  addRow('LOGGED', dateStr);

  // Signal data
  if (pin.frequency_ghz) addRow('FREQUENCY', pin.frequency_ghz + ' GHz');
  if (pin.cell_type) addRow('CELL TYPE', pin.cell_type.toUpperCase().replace('_', ' '));
  if (pin.power_dbm) addRow('POWER', pin.power_dbm + ' dBm');
  if (pin.cell_id) addRow('CELL ID', pin.cell_id);
  if (pin.radius_m) addRow('RADIUS', pin.radius_m + ' m');

  // Data quality bar
  var dqScore = pin.data_quality_score || 0;
  var dqInfo = qualityLabel(dqScore);
  var dqLbl = document.createElement('span');
  dqLbl.className = 'share-label';
  dqLbl.textContent = 'DATA QUAL';
  grid.appendChild(dqLbl);
  var dqVal = document.createElement('span');
  dqVal.className = 'share-value';
  var barContainer = document.createElement('span');
  barContainer.className = 'share-quality-bar';
  for (var b = 0; b < 10; b++) {
    var seg = document.createElement('span');
    if (b < Math.round(dqScore / 10)) seg.className = 'filled';
    barContainer.appendChild(seg);
  }
  dqVal.appendChild(barContainer);
  var dqText = document.createTextNode(' ' + dqInfo.label);
  dqVal.appendChild(dqText);
  dqVal.style.color = dqInfo.color;
  grid.appendChild(dqVal);

  panel.appendChild(grid);

  // Photos
  var photos = pin.pin_photos || [];
  if (photos.length) {
    var photosDiv = document.createElement('div');
    photosDiv.className = 'share-photos';
    photos.forEach(function (p) {
      var img = document.createElement('img');
      img.src = photoUrl(p.storage_path);
      img.alt = 'Tower photo';
      photosDiv.appendChild(img);
    });
    panel.appendChild(photosDiv);
  }

  // Comments
  var pinComments = pin.pin_comments || [];
  if (pinComments.length) {
    var authorsMap = {};
    (authors || []).forEach(function (a) { authorsMap[a.owner_id] = a.display_name; });

    var commDiv = document.createElement('div');
    commDiv.className = 'share-comments';
    var commTitle = document.createElement('div');
    commTitle.className = 'share-comments-title';
    commTitle.textContent = '> FIELD NOTES (' + pinComments.length + ')';
    commDiv.appendChild(commTitle);

    pinComments.forEach(function (c) {
      var item = document.createElement('div');
      item.className = 'share-comment';
      var authorSpan = document.createElement('span');
      authorSpan.className = 'share-comment-author';
      authorSpan.textContent = authorsMap[c.owner_id] || 'ANON';
      var dateSpan = document.createElement('span');
      dateSpan.className = 'share-comment-date';
      dateSpan.textContent = c.created_at ? new Date(c.created_at).toISOString().slice(0, 10) : '';
      var bodyDiv = document.createElement('div');
      bodyDiv.className = 'share-comment-body';
      bodyDiv.textContent = c.body;
      item.appendChild(authorSpan);
      item.appendChild(dateSpan);
      item.appendChild(bodyDiv);
      commDiv.appendChild(item);
    });
    panel.appendChild(commDiv);
  }

  // Footer
  var footer = document.createElement('div');
  footer.className = 'share-footer';

  var openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'share-btn';
  openBtn.textContent = '> OPEN FULL MAP';
  openBtn.addEventListener('click', function () {
    window.location.href = 'index.html?pin=' + pin.id;
  });

  var copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'share-btn';
  copyBtn.textContent = '> COPY LINK';
  copyBtn.addEventListener('click', function () {
    copyToClipboard(window.location.href);
  });

  var svLink = document.createElement('a');
  svLink.className = 'share-btn';
  svLink.href = 'https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=' + pin.lat + ',' + pin.lng + '&fov=90&pitch=10';
  svLink.target = '_blank';
  svLink.rel = 'noopener noreferrer';
  svLink.textContent = '> STREET VIEW [\u2197]';

  footer.appendChild(openBtn);
  footer.appendChild(copyBtn);
  footer.appendChild(svLink);
  panel.appendChild(footer);

  return panel;
}

// --- Build area popup (condensed) ---
function buildAreaPopup(pin) {
  var container = document.createElement('div');
  container.className = 'pin-popup';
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

  addRow('TOWER', pin.name || '--');
  addRow('STATUS', (pin.status || 'Unknown').toUpperCase());
  if (pin.frequency_ghz) addRow('FREQ', pin.frequency_ghz + ' GHz');
  if (pin.cell_type) addRow('CELL', pin.cell_type.toUpperCase().replace('_', ' '));
  container.appendChild(grid);
  return container;
}

// ==========================
// MAIN — route by hash
// ==========================
async function init() {
  var hash = window.location.hash || '';

  // Pin share: /#/share/pin/[uuid]
  var pinMatch = hash.match(/^#\/share\/pin\/([0-9a-f-]{36})$/i);
  if (pinMatch) {
    await initPinShare(pinMatch[1]);
    return;
  }

  // Area share: /#/share/area?bbox=s,w,n,e
  var areaMatch = hash.match(/^#\/share\/area\?bbox=([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)$/);
  if (areaMatch) {
    await initAreaShare(
      parseFloat(areaMatch[1]), parseFloat(areaMatch[2]),
      parseFloat(areaMatch[3]), parseFloat(areaMatch[4])
    );
    return;
  }

  renderError('INVALID SHARE LINK');
}

async function initPinShare(pinId) {
  // Log view
  try {
    await sb.rpc('log_share_view', {
      target_pin_id: pinId,
      p_referrer: document.referrer || null,
      p_user_agent: navigator.userAgent || null,
    });
  } catch (e) { /* non-critical */ }

  // Fetch pin
  var resp = await sb.from('pins')
    .select('*, pin_photos(id, storage_path), pin_comments(body, created_at, owner_id)')
    .eq('id', pinId)
    .single();

  if (resp.error || !resp.data) {
    renderError('PIN NOT FOUND OR NO LONGER AVAILABLE');
    return;
  }

  var pin = resp.data;

  // Fetch comment authors via RPC (no anon profile leak)
  var authors = [];
  if (pin.pin_comments && pin.pin_comments.length) {
    var authResp = await sb.rpc('get_comment_authors', { p_pin_id: pinId });
    if (authResp.data) authors = authResp.data;
  }

  // Build layout
  var app = document.getElementById('shareApp');
  app.textContent = '';
  var container = document.createElement('div');
  container.className = 'share-container';

  var mapDiv = document.createElement('div');
  mapDiv.id = 'shareMap';
  mapDiv.className = 'share-map';
  container.appendChild(mapDiv);

  var panel = buildPinPanel(pin, pin.pin_comments, authors);
  container.appendChild(panel);
  app.appendChild(container);

  // Init map
  var m = initShareMap('shareMap');
  m.setView([pin.lat, pin.lng], 16);
  L.marker([pin.lat, pin.lng], { icon: createTowerIcon(pin) }).addTo(m);
}

async function initAreaShare(south, west, north, east) {
  // Fetch pins BEFORE creating map to avoid orphaned Leaflet instance on error
  var resp = await sb.from('pins').select('*')
    .gte('lat', south).lte('lat', north)
    .gte('lng', west).lte('lng', east);

  if (resp.error || !resp.data || !resp.data.length) {
    renderError('NO TOWERS FOUND IN THIS AREA');
    return;
  }

  var app = document.getElementById('shareApp');
  app.textContent = '';
  var container = document.createElement('div');
  container.className = 'share-container';

  var mapDiv = document.createElement('div');
  mapDiv.id = 'shareMap';
  mapDiv.className = 'share-map';
  mapDiv.style.flex = '1';
  container.appendChild(mapDiv);
  app.appendChild(container);

  var m = initShareMap('shareMap');
  m.fitBounds([[south, west], [north, east]]);

  resp.data.forEach(function (pin) {
    L.marker([pin.lat, pin.lng], { icon: createTowerIcon(pin) })
      .bindPopup(function () { return buildAreaPopup(pin); },
        { maxWidth: 300, minWidth: 240, className: 'terminal-popup' })
      .addTo(m);
  });

  // Add footer bar for area view
  var footer = document.createElement('div');
  footer.style.cssText = 'position:fixed;bottom:0;left:0;right:0;background:var(--surface);border-top:1px solid var(--border);padding:10px 16px;display:flex;gap:8px;z-index:500;';

  var openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'share-btn';
  openBtn.textContent = '> OPEN FULL MAP';
  openBtn.addEventListener('click', function () {
    window.location.href = 'index.html?bbox=' + [south, west, north, east].join(',');
  });

  var copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'share-btn';
  copyBtn.textContent = '> COPY LINK';
  copyBtn.addEventListener('click', function () {
    copyToClipboard(window.location.href);
  });

  footer.appendChild(openBtn);
  footer.appendChild(copyBtn);
  document.body.appendChild(footer);
}

// Boot
init();
