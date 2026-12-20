import { DEFAULT_CENTER, DEFAULT_ZOOM, GEOLOCATED_ZOOM, PIN_STATUSES, FREQUENCY_BANDS } from './config.js';
import { getCurrentUserId, fetchComments, postComment, deleteComment, flagDispute, resolveDispute, verifyPin as dbVerifyPin, getCachedProfile, sb, refreshPin, getViewCount } from './db.js';
import { getUserLatLng, haversineDistance, formatDistance } from './geolocation.js';
import { getSignalWeatherCorrelation, buildCorrelationElement, logMeasurementWithWeather } from './weather.js';

let map = null;
let clusterGroup = null;
const markers = {};
let coverageGeoJSON = null;  // single unified L.geoJSON layer
let coverageVisible = true;
let coverageDebounce = null;
let dragging = false;

// Data quality label/color lookup
function dataQualityInfo(score) {
  if (score >= 86) return { label: 'VERIFIED DATA', color: '#00ff88' };
  if (score >= 61) return { label: 'GOOD', color: '#00cc66' };
  if (score >= 31) return { label: 'PARTIAL DATA', color: '#ffaa00' };
  return { label: 'VISUAL ONLY', color: '#555555' };
}

export function getMap() { return map; }
export function getMarkers() { return markers; }
export function getClusterGroup() { return clusterGroup; }

export function initMap() {
  map = L.map('map', { zoomControl: true, maxZoom: 20 }).setView(DEFAULT_CENTER, DEFAULT_ZOOM);
  // Base tile layer is managed by providers.js

  // Marker clustering
  clusterGroup = L.markerClusterGroup({
    chunkedLoading: true,
    maxClusterRadius: 50,
    spiderfyOnMaxZoom: true,
    showCoverageOnHover: false,
    iconCreateFunction: function (cluster) {
      const count = cluster.getChildCount();
      return L.divIcon({
        html: '<div class="cluster-marker">' + count + '</div>',
        className: '',
        iconSize: [36, 36],
      });
    },
  });
  map.addLayer(clusterGroup);

  // Geolocation is now managed by geolocation.js module

  // Track drag to prevent accidental click-after-pan on mobile
  map.on('dragstart', function () { dragging = true; });
  map.on('dragend', function () {
    setTimeout(function () { dragging = false; }, 50);
  });

  return map;
}

export function isDragging() { return dragging; }

// --- SVG tower icon ---
export function towerIcon(pin) {
  var statusMap = {
    'Active':             '#00ff88',
    'Damaged':            '#ff3c3c',
    'Under Maintenance':  '#ffaa00',
    'Unknown':            '#444444',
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

  return L.divIcon({
    className: '',
    html: svg,
    iconSize: [32, 36],
    iconAnchor: [16, 36],
    popupAnchor: [0, -38],
  });
}

// --- Status CSS class lookup ---
function statusClass(status) {
  const found = PIN_STATUSES.find(function (s) { return s.value === status; });
  return found ? found.cssClass : 'status-unknown';
}

// --- Build popup DOM — terminal data-sheet layout ---
export function buildPopupElement(pin, onEdit, onLightbox, onRefresh) {
  const container = document.createElement('div');
  container.className = 'pin-popup';

  // Header
  const header = document.createElement('div');
  header.className = 'popup-header';
  const title = document.createElement('span');
  title.className = 'popup-header-title';
  title.textContent = '> TOWER_ID: ' + pin.name;
  header.appendChild(title);
  container.appendChild(header);

  // Data grid
  const grid = document.createElement('div');
  grid.className = 'data-grid';

  function addRow(label, value, valueEl) {
    const lbl = document.createElement('span');
    lbl.className = 'data-label';
    lbl.textContent = label;
    grid.appendChild(lbl);
    if (valueEl) {
      grid.appendChild(valueEl);
    } else {
      const val = document.createElement('span');
      val.className = 'data-value';
      val.textContent = ': ' + value;
      grid.appendChild(val);
    }
  }

  addRow('LAT', pin.lat.toFixed(5));
  addRow('LNG', pin.lng.toFixed(5));

  // Status with badge + data quality badge
  const statusVal = document.createElement('span');
  statusVal.className = 'data-value';
  statusVal.textContent = ': ';
  const badge = document.createElement('span');
  badge.className = 'status-badge ' + statusClass(pin.status);
  badge.textContent = pin.status.toUpperCase();
  statusVal.appendChild(badge);

  // Data quality badge
  const dqScore = pin.data_quality_score || 0;
  const dqInfo = dataQualityInfo(dqScore);
  const dqBadge = document.createElement('span');
  dqBadge.className = 'popup-quality-badge';
  dqBadge.textContent = dqInfo.label;
  dqBadge.style.color = dqInfo.color;
  dqBadge.style.borderColor = dqInfo.color;
  statusVal.appendChild(dqBadge);

  addRow('STATUS', null, statusVal);

  // Timestamp
  const dateStr = pin.created_at ? new Date(pin.created_at).toISOString().replace('T', ' ').slice(0, 19) + 'Z' : '--';
  addRow('LOGGED', dateStr);

  // Distance from user (only when geolocation is active)
  var uPos = getUserLatLng();
  if (uPos) {
    var dist = haversineDistance(uPos.lat, uPos.lng, pin.lat, pin.lng);
    addRow('DISTANCE', formatDistance(dist) + ' FROM YOU');
  }

  // Signal data (only show if populated)
  if (pin.frequency_ghz) {
    const band = FREQUENCY_BANDS.find(function (b) { return b.ghz === pin.frequency_ghz; });
    addRow('BAND', band ? band.label : pin.frequency_ghz + ' GHz');
  }
  if (pin.radius_m) addRow('RADIUS', pin.radius_m + ' m');
  if (pin.cell_type) addRow('CELL', pin.cell_type.toUpperCase().replace('_', ' '));
  if (pin.power_dbm) addRow('POWER', pin.power_dbm + ' dBm');

  // New signal fields
  if (pin.cell_id) addRow('CELL ID', pin.cell_id);
  if (pin.measured_rssi_dbm) addRow('RSSI', pin.measured_rssi_dbm + ' dBm');
  if (pin.measurement_device) addRow('DEVICE', pin.measurement_device.toUpperCase());

  // Detection source (if AI-detected)
  if (pin.detection_source && pin.detection_source !== 'manual') {
    addRow('SOURCE', pin.detection_source.toUpperCase().replace(/_/g, ' '));
    if (pin.detection_confidence) {
      addRow('AI CONF', Math.round(pin.detection_confidence * 100) + '%');
    }
  }

  // Photo count
  const photoUrls = (pin.photos || []).map(function (p) { return p.url; });
  addRow('PHOTOS', photoUrls.length + ' FILES');

  container.appendChild(grid);

  // Notes
  if (pin.notes) {
    const notes = document.createElement('div');
    notes.className = 'popup-notes';
    notes.textContent = pin.notes;
    container.appendChild(notes);
  }

  // Photo carousel
  if (photoUrls.length) {
    let idx = 0;

    const carousel = document.createElement('div');
    carousel.className = 'carousel';

    // Image container
    const viewer = document.createElement('div');
    viewer.className = 'carousel-viewer';
    const img = document.createElement('img');
    img.src = photoUrls[0];
    img.alt = 'Photo 1';
    img.addEventListener('click', function () { onLightbox(photoUrls, idx); });
    viewer.appendChild(img);
    carousel.appendChild(viewer);

    // Nav row (hidden if only 1 photo)
    if (photoUrls.length > 1) {
      const nav = document.createElement('div');
      nav.className = 'carousel-nav';

      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'carousel-arrow';
      prevBtn.textContent = '[ \u2190 ]';

      const counter = document.createElement('span');
      counter.className = 'carousel-counter';

      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'carousel-arrow';
      nextBtn.textContent = '[ \u2192 ]';

      function updateCarousel() {
        img.src = photoUrls[idx];
        img.alt = 'Photo ' + (idx + 1);
        const num = String(idx + 1).padStart(2, '0');
        const total = String(photoUrls.length).padStart(2, '0');
        counter.textContent = 'FILE ' + num + ' / ' + total;
      }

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

  // --- Status badges (verified / disputed) ---
  if (pin.verified) {
    const verBadge = document.createElement('div');
    verBadge.className = 'popup-badge popup-badge-verified';
    verBadge.textContent = '[\u2713 VERIFIED]';
    container.insertBefore(verBadge, grid);
  }
  if (pin.dispute_flag) {
    const disBadge = document.createElement('div');
    disBadge.className = 'popup-badge popup-badge-disputed';
    disBadge.textContent = '[\u26A0 DISPUTED]';
    container.insertBefore(disBadge, grid);
    if (pin.dispute_reason) {
      const reason = document.createElement('div');
      reason.className = 'popup-dispute-reason';
      reason.textContent = '> ' + pin.dispute_reason;
      // Insert after grid
      if (grid.nextSibling) {
        container.insertBefore(reason, grid.nextSibling);
      } else {
        container.appendChild(reason);
      }
    }
  }

  // --- Ownership ---
  const userId = getCurrentUserId();
  const isOwner = userId && pin.created_by === userId;

  if (isOwner) {
    const editBtn = document.createElement('button');
    editBtn.className = 'edit-btn';
    editBtn.textContent = '> EDIT PIN';
    editBtn.addEventListener('click', function () { onEdit(pin.id); });
    container.appendChild(editBtn);

    // View count (owner only)
    getViewCount(pin.id).then(function (count) {
      if (count > 0) {
        var viewRow = document.createElement('div');
        viewRow.className = 'popup-views';
        viewRow.textContent = 'SHARE VIEWS: ' + count;
        viewRow.style.cssText = 'color:var(--muted);font-size:0.6rem;margin-top:4px;letter-spacing:0.08em;';
        editBtn.parentNode.insertBefore(viewRow, editBtn);
      }
    });

    // Owner can resolve disputes
    if (pin.dispute_flag) {
      const resolveBtn = document.createElement('button');
      resolveBtn.className = 'edit-btn edit-btn-resolve';
      resolveBtn.textContent = '> RESOLVE DISPUTE';
      resolveBtn.addEventListener('click', async function () {
        try {
          await resolveDispute(pin.id);
          const fresh = await refreshPin(pin.id);
          if (onRefresh) onRefresh(fresh);
        } catch (err) { console.error('Resolve failed:', err); }
      });
      container.appendChild(resolveBtn);
    }
  }

  // --- RSSI Measurement logging ---
  if (userId) {
    const logSection = document.createElement('div');
    logSection.className = 'rssi-log-section';

    const logToggle = document.createElement('button');
    logToggle.type = 'button';
    logToggle.className = 'rssi-log-toggle';
    logToggle.textContent = '> LOG SIGNAL READING [+]';
    logSection.appendChild(logToggle);

    const logBody = document.createElement('div');
    logBody.className = 'rssi-log-body';

    const rssiInput = document.createElement('input');
    rssiInput.type = 'number';
    rssiInput.className = 'rssi-log-input';
    rssiInput.placeholder = 'RSSI (dBm) e.g. -85';
    rssiInput.min = -130;
    rssiInput.max = 0;
    rssiInput.step = 1;
    logBody.appendChild(rssiInput);

    const logBtn = document.createElement('button');
    logBtn.type = 'button';
    logBtn.className = 'rssi-log-btn';
    logBtn.textContent = '[ > LOG WITH WEATHER ]';
    logBtn.addEventListener('click', async function () {
      var val = parseFloat(rssiInput.value);
      if (isNaN(val) || val < -130 || val > 0) return;
      logBtn.disabled = true;
      logBtn.textContent = '[ LOGGING... ]';
      try {
        await logMeasurementWithWeather(pin.id, val, pin.lat, pin.lng);
        rssiInput.value = '';
        logBtn.textContent = '[ LOGGED OK ]';
        // Refresh correlation if section exists
        setTimeout(function () {
          logBtn.textContent = '[ > LOG WITH WEATHER ]';
          logBtn.disabled = false;
        }, 2000);
      } catch (err) {
        console.error('RSSI log failed:', err);
        logBtn.textContent = '[ ERROR ]';
        setTimeout(function () {
          logBtn.textContent = '[ > LOG WITH WEATHER ]';
          logBtn.disabled = false;
        }, 2000);
      }
    });
    logBody.appendChild(logBtn);
    logSection.appendChild(logBody);

    logToggle.addEventListener('click', function () {
      var open = logBody.classList.toggle('open');
      logToggle.textContent = open ? '> LOG SIGNAL READING [-]' : '> LOG SIGNAL READING [+]';
    });

    container.appendChild(logSection);
  }

  // --- Weather correlation section (lazy-loaded) ---
  const corrSection = document.createElement('div');
  corrSection.className = 'weather-corr-section';
  const corrPlaceholder = document.createElement('div');
  corrPlaceholder.className = 'weather-corr-placeholder';
  corrPlaceholder.textContent = '';
  corrSection.appendChild(corrPlaceholder);
  container.appendChild(corrSection);

  // Load correlation data async
  getSignalWeatherCorrelation(pin.id).then(function (correlation) {
    if (!correlation || correlation.totalSamples < 5) {
      if (correlation && correlation.totalSamples > 0) {
        corrPlaceholder.textContent = '> SIGNAL vs WEATHER (' + correlation.totalSamples + '/5 samples needed)';
        corrPlaceholder.className = 'weather-corr-placeholder weather-corr-pending';
      }
      return;
    }
    corrPlaceholder.remove();
    var corrEl = buildCorrelationElement(correlation);
    corrSection.appendChild(corrEl);
  }).catch(function (err) {
    console.warn('[weather] Correlation load failed:', err);
  });

  // --- Comments section ---
  const commentsSection = document.createElement('div');
  commentsSection.className = 'popup-comments';

  const commentsHeader = document.createElement('button');
  commentsHeader.type = 'button';
  commentsHeader.className = 'comments-toggle';
  commentsHeader.textContent = '> FIELD NOTES (...)';
  commentsSection.appendChild(commentsHeader);

  const commentsBody = document.createElement('div');
  commentsBody.className = 'comments-body';
  commentsSection.appendChild(commentsBody);

  // Load comments on toggle
  let commentsLoaded = false;
  commentsHeader.addEventListener('click', async function () {
    commentsBody.classList.toggle('open');
    if (commentsLoaded) return;
    commentsLoaded = true;
    try {
      const comments = await fetchComments(pin.id);
      commentsHeader.textContent = '> FIELD NOTES (' + comments.length + ')';
      renderCommentsList(commentsBody, comments, pin.id, commentsHeader);
    } catch (err) {
      commentsBody.textContent = '> Failed to load notes';
      console.error('Comments load failed:', err);
    }
  });

  container.appendChild(commentsSection);

  // --- Flag / Verify actions ---
  if (userId && !isOwner && !pin.dispute_flag) {
    const flagBtn = document.createElement('button');
    flagBtn.className = 'edit-btn edit-btn-flag';
    flagBtn.textContent = '> FLAG AS DISPUTED';
    flagBtn.addEventListener('click', function () {
      showDisputePrompt(pin.id, flagBtn, onRefresh);
    });
    container.appendChild(flagBtn);
  }

  // Admin verify button
  getCachedProfile().then(function (profile) {
    if (profile && profile.role === 'admin' && !pin.verified) {
      const verBtn = document.createElement('button');
      verBtn.className = 'edit-btn edit-btn-verify';
      verBtn.textContent = '> MARK AS VERIFIED';
      verBtn.addEventListener('click', async function () {
        try {
          await dbVerifyPin(pin.id);
          const fresh = await refreshPin(pin.id);
          if (onRefresh) onRefresh(fresh);
        } catch (err) { console.error('Verify failed:', err); }
      });
      container.appendChild(verBtn);
    }
  });

  // --- Share button ---
  if (userId) {
    var shareBtn = document.createElement('button');
    shareBtn.className = 'edit-btn';
    shareBtn.textContent = '> SHARE PIN';
    shareBtn.addEventListener('click', function () {
      // Relative to the current page, so it also works under a subpath (GitHub Pages)
      var url = new URL('share.html#/share/pin/' + pin.id, window.location.href).href;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(function () {
          shareBtn.textContent = '> LINK COPIED';
          setTimeout(function () { shareBtn.textContent = '> SHARE PIN'; }, 2000);
        });
      } else {
        var ta = document.createElement('textarea');
        ta.value = url;
        ta.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        shareBtn.textContent = '> LINK COPIED';
        setTimeout(function () { shareBtn.textContent = '> SHARE PIN'; }, 2000);
      }
    });
    container.appendChild(shareBtn);
  }

  // --- Street View link ---
  var svLink = document.createElement('a');
  svLink.className = 'popup-btn-sv';
  svLink.href = 'https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=' + pin.lat + ',' + pin.lng + '&fov=90&pitch=10';
  svLink.target = '_blank';
  svLink.rel = 'noopener noreferrer';
  svLink.textContent = '> STREET VIEW [\u2197]';
  container.appendChild(svLink);

  return container;
}

// --- Comments list renderer ---
function renderCommentsList(container, comments, pinId, headerEl) {
  // Clear body except the input area
  const existing = container.querySelectorAll('.comment-item');
  existing.forEach(function (el) { el.remove(); });

  comments.forEach(function (c) {
    const item = document.createElement('div');
    item.className = 'comment-item';

    const meta = document.createElement('div');
    meta.className = 'comment-meta';
    const name = (c.profiles && c.profiles.display_name) ? c.profiles.display_name.toUpperCase() : 'ANON';
    const role = (c.profiles && c.profiles.role === 'admin') ? ' [ADMIN]' : '';
    const date = new Date(c.created_at).toISOString().replace('T', ' ').slice(0, 16);
    meta.textContent = name + role + '  //  ' + date;

    const body = document.createElement('div');
    body.className = 'comment-body';
    body.textContent = c.body;

    item.appendChild(meta);
    item.appendChild(body);

    // Delete own comments
    const uid = getCurrentUserId();
    if (uid && c.owner_id === uid) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'comment-delete';
      delBtn.textContent = '[x]';
      delBtn.addEventListener('click', async function () {
        try {
          await deleteComment(c.id);
          item.remove();
          const count = container.querySelectorAll('.comment-item').length;
          headerEl.textContent = '> FIELD NOTES (' + count + ')';
        } catch (err) { console.error('Delete comment failed:', err); }
      });
      meta.appendChild(delBtn);
    }

    container.insertBefore(item, container.querySelector('.comment-input-area'));
  });

  // Add input area if not already present
  if (!container.querySelector('.comment-input-area')) {
    const inputArea = document.createElement('div');
    inputArea.className = 'comment-input-area';

    const textarea = document.createElement('textarea');
    textarea.className = 'comment-textarea';
    textarea.placeholder = 'Add note...';
    textarea.maxLength = 600;
    textarea.rows = 2;

    const postBtn = document.createElement('button');
    postBtn.type = 'button';
    postBtn.className = 'comment-post-btn';
    postBtn.textContent = '[ > POST NOTE ]';
    postBtn.addEventListener('click', async function () {
      const val = textarea.value.trim();
      if (!val) return;
      postBtn.disabled = true;
      try {
        const newComment = await postComment(pinId, val);
        textarea.value = '';
        renderCommentsList(container, [...comments, newComment], pinId, headerEl);
        comments.push(newComment);
        headerEl.textContent = '> FIELD NOTES (' + comments.length + ')';
      } catch (err) {
        console.error('Post comment failed:', err);
      } finally {
        postBtn.disabled = false;
      }
    });

    inputArea.appendChild(textarea);
    inputArea.appendChild(postBtn);
    container.appendChild(inputArea);
  }
}

// --- Dispute prompt (inline in popup) ---
function showDisputePrompt(pinId, flagBtn, onRefresh) {
  // Replace flag button with inline form
  const parent = flagBtn.parentNode;
  flagBtn.style.display = 'none';

  const form = document.createElement('div');
  form.className = 'dispute-form';

  const label = document.createElement('div');
  label.className = 'dispute-label';
  label.textContent = '> REASON FOR DISPUTE';
  form.appendChild(label);

  const textarea = document.createElement('textarea');
  textarea.className = 'comment-textarea';
  textarea.placeholder = 'Describe the issue...';
  textarea.maxLength = 300;
  textarea.rows = 2;
  form.appendChild(textarea);

  const actions = document.createElement('div');
  actions.className = 'dispute-actions';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'suggestion-dismiss';
  cancelBtn.textContent = '[ CANCEL ]';
  cancelBtn.addEventListener('click', function () {
    form.remove();
    flagBtn.style.display = '';
  });

  const submitBtn = document.createElement('button');
  submitBtn.type = 'button';
  submitBtn.className = 'suggestion-confirm';
  submitBtn.textContent = '[ > SUBMIT FLAG ]';
  submitBtn.addEventListener('click', async function () {
    const reason = textarea.value.trim();
    if (!reason) return;
    submitBtn.disabled = true;
    try {
      await flagDispute(pinId, reason);
      form.remove();
      const fresh = await refreshPin(pinId);
      if (onRefresh) onRefresh(fresh);
    } catch (err) {
      console.error('Flag failed:', err);
      submitBtn.disabled = false;
    }
  });

  actions.appendChild(cancelBtn);
  actions.appendChild(submitBtn);
  form.appendChild(actions);
  parent.appendChild(form);
}

// --- Marker lifecycle ---
export function addMarkerToMap(pin, popupFactory) {
  if (markers[pin.id]) {
    markers[pin.id].closePopup();
    clusterGroup.removeLayer(markers[pin.id]);
  }
  const marker = L.marker([pin.lat, pin.lng], { icon: towerIcon(pin) });
  var popupMaxWidth = Math.min(window.innerWidth - 32, 340);
  marker.bindPopup(popupFactory, { maxHeight: 420, minWidth: Math.min(280, popupMaxWidth), maxWidth: popupMaxWidth, className: 'terminal-popup' });
  clusterGroup.addLayer(marker);
  markers[pin.id] = marker;
}

export function removeMarker(id) {
  if (markers[id]) {
    markers[id].closePopup();
    clusterGroup.removeLayer(markers[id]);
    delete markers[id];
  }
}

// --- Unified coverage (Turf.js union) ---

// Recompute the merged coverage perimeter from all pins that have radius_m
function recomputeCoverage() {
  // Remove previous layer
  if (coverageGeoJSON) {
    map.removeLayer(coverageGeoJSON);
    coverageGeoJSON = null;
  }

  if (!coverageVisible) return;

  // Collect pins with coverage data
  const activePins = Object.values(markers).length
    ? Object.keys(markers).map(function (id) {
        // Find pin data — markers keys are pin IDs, look up in the closure
        return coveragePinData[id];
      }).filter(function (p) { return p && p.radius_m && p.radius_m > 0; })
    : [];

  if (!activePins.length) return;

  // Guard: ensure Turf is loaded
  if (typeof window.turf === 'undefined' || typeof window.turf.circle !== 'function') {
    console.warn('[coverage] Turf.js not loaded, skipping coverage render');
    return;
  }

  const T = window.turf;

  // Convert each pin radius to a GeoJSON polygon circle (turf uses [lng, lat], km)
  const turfCircles = activePins.map(function (pin) {
    return T.circle(
      [pin.lng, pin.lat],
      pin.radius_m / 1000,
      { steps: 64, units: 'kilometers' }
    );
  });

  // Progressively union all circles into one shape
  let unified = turfCircles[0];
  for (let i = 1; i < turfCircles.length; i++) {
    try {
      unified = T.union(unified, turfCircles[i]);
    } catch (err) {
      console.warn('[coverage] union failed at index', i, err);
    }
  }

  // Render as a single Leaflet GeoJSON layer
  coverageGeoJSON = L.geoJSON(unified, {
    style: {
      color: '#00ff88',
      fillColor: '#00ff88',
      fillOpacity: 0.07,
      weight: 1.5,
      dashArray: '5 5',
    },
    interactive: false,
  }).addTo(map);

  // Ensure coverage renders below markers
  coverageGeoJSON.bringToBack();
}

// Pin data store for coverage (lightweight: just id, lat, lng, radius_m)
const coveragePinData = {};

export function addCoverageCircle(pin) {
  // Store pin coverage data and schedule recompute
  if (pin.radius_m && pin.radius_m > 0) {
    coveragePinData[pin.id] = { lat: pin.lat, lng: pin.lng, radius_m: pin.radius_m };
  } else {
    delete coveragePinData[pin.id];
  }
  scheduleRecompute();
}

export function removeCoverageCircle(id) {
  delete coveragePinData[id];
  scheduleRecompute();
}

function scheduleRecompute() {
  clearTimeout(coverageDebounce);
  coverageDebounce = setTimeout(recomputeCoverage, 300);
}

export function toggleCoverage() {
  coverageVisible = !coverageVisible;
  if (coverageVisible) {
    recomputeCoverage();
  } else if (coverageGeoJSON) {
    map.removeLayer(coverageGeoJSON);
    coverageGeoJSON = null;
  }
  return coverageVisible;
}

export function isCoverageVisible() { return coverageVisible; }
