import { DEFAULT_STATUS, PIN_STATUSES, FREQUENCY_BANDS, CELL_TYPES } from './config.js';
import { UI, showToast, showConfirm, showLoading, hideLoading } from './ui.js';
import { createPin, updatePin, deletePin as dbDeletePin, refreshPin, uploadPhoto, deletePhotos, deletePhotoFiles, photoPublicUrl, getCurrentUserId } from './db.js';
import { getPendingPhotos, setPendingPhotos, clearPendingPhotos, processNewFiles, renderPhotoPreview } from './photos.js';
import { addMarkerToMap, removeMarker, removeCoverageCircle, addCoverageCircle, buildPopupElement, selectTower } from './map.js';
import { openLightbox } from './lightbox.js';
import { putCachedPin, deleteCachedPin } from './cache.js';
import { refreshEMF } from './emf.js';
import { validatePin, parseSupabaseError } from './validate.js';

// --- State ---
let editingId = null;
let saving = false;
const pinsCache = {};
const GUIDE_SEEN_KEY = '5g_measurement_guide_seen';

// --- Data quality calculation ---
const DATA_QUALITY_FIELDS = [
  { key: 'frequency_ghz',       label: 'Frequency band',    weight: 25 },
  { key: 'power_dbm',           label: 'Power',             weight: 20 },
  { key: 'radius_m',            label: 'Reach',            weight: 15 },
  { key: 'cell_id',             label: 'Cell ID',           weight: 15 },
  { key: 'measured_rssi_dbm',   label: 'Measured signal',              weight: 15 },
  { key: 'measurement_device',  label: 'Measuring device', weight: 10 },
];

export function calculateDataQuality(pin) {
  return DATA_QUALITY_FIELDS.reduce(function (score, f) {
    return score + (pin[f.key] ? f.weight : 0);
  }, 0);
}

export function dataQualityLabel(score) {
  if (score >= 86) return { label: 'Verified data', color: '#3DDC97' };
  if (score >= 61) return { label: 'Good data', color: '#7FE3B8' };
  if (score >= 31) return { label: 'Partial data', color: '#FFB224' };
  return { label: 'Visual only', color: '#A3B0C9' };
}

export function getPinsCache() { return pinsCache; }

export function getEditingId() { return editingId; }
export function isSaving() { return saving; }

// --- Populate dropdowns from config ---
export function initDropdowns() {
  UI.pinStatus.textContent = '';
  PIN_STATUSES.forEach(function (s) {
    const opt = document.createElement('option');
    opt.value = s.value;
    opt.textContent = s.label;
    UI.pinStatus.appendChild(opt);
  });

  UI.pinFrequency.textContent = '';
  FREQUENCY_BANDS.forEach(function (b) {
    const opt = document.createElement('option');
    opt.value = b.value;
    opt.textContent = b.label;
    UI.pinFrequency.appendChild(opt);
  });

  UI.pinCellType.textContent = '';
  CELL_TYPES.forEach(function (t) {
    const opt = document.createElement('option');
    opt.value = t.value;
    opt.textContent = t.label;
    UI.pinCellType.appendChild(opt);
  });

  // Auto-fill radius when band changes
  UI.pinFrequency.addEventListener('change', function () {
    const band = FREQUENCY_BANDS.find(function (b) { return b.value === UI.pinFrequency.value; });
    if (band && band.defaultRadius && !UI.pinRadius.value) {
      UI.pinRadius.value = band.defaultRadius;
    }
  });

  // Signal section collapse toggle
  UI.signalToggle.addEventListener('click', function () {
    const open = UI.signalFields.classList.toggle('open');
    UI.signalToggle.textContent = open ? 'Signal data' : 'Signal data';
  });

  // Measurement guide modal buttons
  UI.guideHaveData.addEventListener('click', function () {
    localStorage.setItem(GUIDE_SEEN_KEY, 'true');
    UI.measureGuideModal.classList.remove('active');
    // Auto-expand signal params since user has data
    UI.signalFields.classList.add('open');
    UI.signalToggle.textContent = 'Signal data';
  });
  UI.guideSkip.addEventListener('click', function () {
    localStorage.setItem(GUIDE_SEEN_KEY, 'true');
    UI.measureGuideModal.classList.remove('active');
  });

  // Close guide on overlay click
  UI.measureGuideModal.addEventListener('click', function (e) {
    if (e.target === UI.measureGuideModal) {
      localStorage.setItem(GUIDE_SEEN_KEY, 'true');
      UI.measureGuideModal.classList.remove('active');
    }
  });

  // Data quality: listen for changes on signal fields
  var qualityInputs = [UI.pinFrequency, UI.pinPower, UI.pinRadius, UI.pinCellId, UI.pinMeasuredRssi, UI.pinMeasurementDevice];
  qualityInputs.forEach(function (el) {
    el.addEventListener('input', updateDataQualityUI);
    el.addEventListener('change', updateDataQualityUI);
  });

  // How-to toggle text update
  var howto = document.getElementById('measureHowto');
  howto.addEventListener('toggle', function () {
    var summary = howto.querySelector('summary');
    summary.textContent = howto.open ? 'How to measure these' : 'How to measure these';
  });
}

function getFormDataQuality() {
  return {
    frequency_ghz: UI.pinFrequency.value || null,
    power_dbm: UI.pinPower.value || null,
    radius_m: UI.pinRadius.value || null,
    cell_id: UI.pinCellId.value.trim() || null,
    measured_rssi_dbm: UI.pinMeasuredRssi.value || null,
    measurement_device: UI.pinMeasurementDevice.value.trim() || null,
  };
}

function updateDataQualityUI() {
  var pin = getFormDataQuality();
  var score = calculateDataQuality(pin);
  var info = dataQualityLabel(score);

  // Show section when any signal field has data
  var hasAny = score > 0;
  UI.dataQualitySection.style.display = hasAny ? '' : 'none';
  if (!hasAny) return;

  UI.dataQualityBar.style.setProperty('--quality-pct', score + '%');
  UI.dataQualityBar.style.setProperty('--quality-color', info.color);
  UI.dataQualityPct.textContent = score + '%';
  UI.dataQualityBadge.textContent = info.label;
  UI.dataQualityBadge.style.color = info.color;
  UI.dataQualityBadge.style.borderColor = info.color;

  // Rebuild checklist using DOM methods
  UI.dataQualityChecklist.textContent = '';
  DATA_QUALITY_FIELDS.forEach(function (f) {
    var has = !!pin[f.key];
    var div = document.createElement('div');
    div.className = has ? 'dq-item dq-item-ok' : 'dq-item dq-item-missing';
    var icon = has ? '\u2713' : '\u2013';
    var suffix = has ? '— provided' : '— missing  (+' + f.weight + '%)';
    div.textContent = icon + ' ' + f.label + ' ' + suffix;
    UI.dataQualityChecklist.appendChild(div);
  });
}

// --- Detection prefill state (set by scan confirm, read by handleSave) ---
let detectionPrefill = null;

// --- Open modal (with re-entry guard) ---
// prefill: optional object from scan detection { name, cell_type, detection_source, detection_confidence, detection_model }
export function openModal(pin, lat, lng, prefill) {
  // Prevent re-entry while modal is already open
  if (UI.modal.classList.contains('active')) return;

  clearFieldErrors();
  detectionPrefill = prefill || null;
  editingId = pin ? pin.id : null;

  const isDetection = !pin && detectionPrefill;
  UI.modalTitle.textContent = pin ? 'Edit tower' : (isDetection ? 'Add the detected tower' : 'Add a tower');
  UI.pinId.value = pin ? pin.id : '';

  // Fix: explicit null check instead of || to handle lat=0 / lng=0
  UI.pinLat.value = (lat != null) ? lat : (pin ? pin.lat : '');
  UI.pinLng.value = (lng != null) ? lng : (pin ? pin.lng : '');

  UI.pinName.value = pin ? pin.name : (isDetection ? detectionPrefill.name || '' : '');
  UI.pinStatus.value = pin ? pin.status : DEFAULT_STATUS;
  UI.pinNotes.value = pin ? pin.notes : '';
  UI.deleteBtn.style.display = pin ? 'block' : 'none';
  UI.pinPhotos.value = '';
  UI.saveBtn.disabled = false;
  UI.saveBtn.textContent = isDetection ? 'Save tower' : 'Save tower';

  // Signal parameters — populate from pin data or detection prefill
  UI.pinFrequency.value = pin && pin.frequency_ghz ? String(pin.frequency_ghz) : (isDetection && detectionPrefill.frequency_ghz ? String(detectionPrefill.frequency_ghz) : '');
  UI.pinPower.value = pin && pin.power_dbm ? pin.power_dbm : '';
  UI.pinRadius.value = pin && pin.radius_m ? pin.radius_m : '';
  UI.pinCellType.value = pin && pin.cell_type ? pin.cell_type : (isDetection && detectionPrefill.cell_type ? detectionPrefill.cell_type : '');
  UI.pinCellId.value = pin && pin.cell_id ? pin.cell_id : (isDetection && detectionPrefill.cell_id ? detectionPrefill.cell_id : '');
  UI.pinMeasuredRssi.value = pin && pin.measured_rssi_dbm ? pin.measured_rssi_dbm : (isDetection && detectionPrefill.measured_rssi_dbm ? detectionPrefill.measured_rssi_dbm : '');
  UI.pinMeasurementDevice.value = pin && pin.measurement_device ? pin.measurement_device : (isDetection && detectionPrefill.measurement_device ? detectionPrefill.measurement_device : '');

  // Collapse signal section by default
  UI.signalFields.classList.remove('open');
  UI.signalToggle.textContent = 'Signal data';
  // Auto-expand if pin has signal data or detection has enriched data
  var hasSignalData = pin && (pin.frequency_ghz || pin.radius_m || pin.cell_id || pin.measured_rssi_dbm);
  var hasDetectionData = isDetection && (detectionPrefill.cell_type || detectionPrefill.cell_id || detectionPrefill.frequency_ghz);
  if (hasSignalData || hasDetectionData) {
    UI.signalFields.classList.add('open');
    UI.signalToggle.textContent = 'Signal data';
  }

  // Update data quality UI for existing pin data
  updateDataQualityUI();

  // Existing photos become { url, isNew: false, path, dbId }
  const photos = pin ? (pin.photos || []).map(function (p) {
    return { url: p.url, isNew: false, path: p.path, dbId: p.id };
  }) : [];
  setPendingPhotos(photos);
  renderPhotoPreview();

  // Show measurement guide on first-ever pin creation
  if (!pin && !localStorage.getItem(GUIDE_SEEN_KEY)) {
    UI.measureGuideModal.classList.add('active');
  }

  UI.modal.classList.add('active');
}

export function closeModal() {
  UI.modal.classList.remove('active');
  editingId = null;
  clearPendingPhotos();
}

// --- Edit pin from popup (ownership-gated) ---
export function editPin(id) {
  const pin = pinsCache[id];
  if (!pin) return;
  const userId = getCurrentUserId();
  if (!userId || pin.created_by !== userId) return;
  openModal(pin);
}

// --- Popup factory (wires edit + lightbox callbacks) ---
function popupFactoryFor(pin) {
  return function () {
    return buildPopupElement(pin, editPin, openLightbox, function (freshPin) {
      // Re-render pin on map after dispute/verify action
      cacheAndRenderPin(freshPin);
    });
  };
}

// --- Cache + render a pin ---
export function cacheAndRenderPin(pin) {
  pinsCache[pin.id] = pin;
  addMarkerToMap(pin, popupFactoryFor(pin));
  addCoverageCircle(pin);
}

export function removePinFromCache(id) {
  removeMarker(id);
  removeCoverageCircle(id);
  delete pinsCache[id];
}

// --- Inline error display ---
function clearFieldErrors() {
  document.querySelectorAll('.field-error').forEach(function (el) { el.textContent = ''; });
  document.querySelectorAll('.form-group.has-error').forEach(function (el) { el.classList.remove('has-error'); });
}

function showFieldErrors(errors) {
  clearFieldErrors();
  errors.forEach(function (err) {
    const targetField = err.field || 'global';
    const el = document.querySelector('.field-error[data-field="' + targetField + '"]');
    if (el) {
      el.textContent = err.message;
      // Highlight the parent form-group
      const group = el.closest('.form-group');
      if (group) group.classList.add('has-error');
    }
  });
}

// --- Save handler (double-submit guarded, per-photo progress) ---
export async function handleSave(e) {
  e.preventDefault();
  if (saving) return false;
  clearFieldErrors();
  saving = true;
  UI.saveBtn.disabled = true;
  UI.saveBtn.textContent = 'Saving…';

  try {
    const freqVal = UI.pinFrequency.value;
    const powerVal = UI.pinPower.value;
    const radiusVal = UI.pinRadius.value;
    const cellVal = UI.pinCellType.value;
    const cellIdVal = UI.pinCellId.value.trim();
    const rssiVal = UI.pinMeasuredRssi.value;
    const deviceVal = UI.pinMeasurementDevice.value.trim();

    const pinData = {
      name: UI.pinName.value.trim(),
      status: UI.pinStatus.value,
      notes: UI.pinNotes.value.trim(),
      lat: parseFloat(UI.pinLat.value),
      lng: parseFloat(UI.pinLng.value),
      frequency_ghz: freqVal ? parseFloat(freqVal) : null,
      power_dbm: powerVal ? parseFloat(powerVal) : null,
      radius_m: radiusVal ? parseFloat(radiusVal) : null,
      cell_type: cellVal || null,
      cell_id: cellIdVal || null,
      measured_rssi_dbm: rssiVal ? parseFloat(rssiVal) : null,
      measurement_device: deviceVal || null,
    };

    // Calculate and attach data quality score
    pinData.data_quality_score = calculateDataQuality(pinData);

    // Attach detection metadata if confirming a scan result
    if (!editingId && detectionPrefill) {
      pinData.detection_source = detectionPrefill.detection_source || 'opencellid_scan';
      pinData.detection_confidence = detectionPrefill.detection_confidence || null;
      pinData.detection_model = detectionPrefill.detection_model || null;
      pinData.confirmed_by_user = true;
    }

    // Layer 1: Client-side validation
    const validationErrors = validatePin(pinData);
    if (validationErrors.length) {
      showFieldErrors(validationErrors);
      UI.saveBtn.disabled = false;
      UI.saveBtn.textContent = 'Save tower';
      saving = false;
      return false;
    }

    let pinId;
    let createdNow = false;

    if (editingId) {
      await updatePin(editingId, pinData);
      pinId = editingId;

      // Delete photos marked for deletion (partial failures collected, not thrown)
      const pending = getPendingPhotos();
      const toDelete = pending.filter(function (p) { return !p.isNew && p.markedForDeletion; });
      if (toDelete.length) {
        const delErrors = await deletePhotos(toDelete);
        if (delErrors.length) {
          console.warn('Some photos could not be deleted:', delErrors);
          showToast('Some photos could not be removed. They may need manual cleanup.', 'warning');
        }
      }
    } else {
      pinId = await createPin(pinData);
      // From here on this is an edit: if a photo fails and the user presses
      // Save again, the tower is updated instead of created a second time.
      editingId = pinId;
      createdNow = true;
    }

    // Upload new photos with per-photo progress
    const pending = getPendingPhotos();
    const newPhotos = pending.filter(function (p) { return p.isNew; });
    const uploadedPhotos = []; // track successful uploads for fallback
    for (let i = 0; i < newPhotos.length; i++) {
      UI.saveBtn.textContent = 'Uploading ' + (i + 1) + '/' + newPhotos.length + '... ]';
      const result = await uploadPhoto(pinId, newPhotos[i].blob, i);
      uploadedPhotos.push(result);
      // Uploaded: a retry must not send it again.
      newPhotos[i].isNew = false;
      newPhotos[i].dbId = result.dbId;
      newPhotos[i].path = result.path;
    }

    // Refresh from DB to get authoritative state
    // If refresh fails, build from known-good data (fix: pinsCache divergence)
    let pin;
    try {
      pin = await refreshPin(pinId);
    } catch (refreshErr) {
      console.warn('Pin refresh failed, using local data:', refreshErr);
      // Build best-effort pin — include BOTH kept existing photos AND newly uploaded ones
      const keptPhotos = pending
        .filter(function (p) { return !p.isNew && !p.markedForDeletion; })
        .map(function (p) { return { id: p.dbId, path: p.path, url: p.url }; });
      const newPhotoEntries = uploadedPhotos.map(function (u) {
        return { id: u.dbId, path: u.path, url: photoPublicUrl(u.path) };
      });
      pin = {
        id: pinId,
        name: pinData.name,
        status: pinData.status,
        notes: pinData.notes,
        lat: pinData.lat,
        lng: pinData.lng,
        frequency_ghz: pinData.frequency_ghz,
        power_dbm: pinData.power_dbm,
        radius_m: pinData.radius_m,
        cell_type: pinData.cell_type,
        cell_id: pinData.cell_id,
        measured_rssi_dbm: pinData.measured_rssi_dbm,
        measurement_device: pinData.measurement_device,
        data_quality_score: pinData.data_quality_score,
        created_at: pinsCache[pinId] ? pinsCache[pinId].created_at : new Date().toISOString(),
        created_by: pinsCache[pinId] ? pinsCache[pinId].created_by : getCurrentUserId(),
        photos: keptPhotos.concat(newPhotoEntries),
      };
    }

    cacheAndRenderPin(pin);
    putCachedPin(pin);
    refreshEMF();
    closeModal();
    showToast(createdNow ? 'Tower added.' : 'Changes saved.', 'success');
    selectTower(pin.id, { zoom: 15.5 });

  } catch (err) {
    console.error('Save failed:', err);
    // Layer 5: Parse DB constraint errors into field-specific messages
    const parsed = parseSupabaseError(err);
    if (parsed.field) {
      showFieldErrors([parsed]);
    } else {
      showToast(parsed.message, 'error');
    }
    UI.saveBtn.disabled = false;
    UI.saveBtn.textContent = 'Save tower';
  } finally {
    saving = false;
  }

  return false;
}

// --- Delete handler (custom confirm, not native confirm()) ---
export async function handleDelete() {
  if (!editingId || saving) return;
  const confirmed = await showConfirm('Delete this tower and all its photos?');
  if (!confirmed) return;

  saving = true;
  UI.deleteBtn.disabled = true;
  try {
    const pin = pinsCache[editingId];
    if (pin && pin.photos && pin.photos.length) {
      const paths = pin.photos.map(function (p) { return p.path; });
      await deletePhotoFiles(paths);
    }
    await dbDeletePin(editingId);
    removePinFromCache(editingId);
    deleteCachedPin(editingId);
    refreshEMF();
    closeModal();
  } catch (err) {
    console.error('Delete failed:', err);
    showToast('Something went wrong while deleting. Please try again.', 'error');
  } finally {
    saving = false;
    UI.deleteBtn.disabled = false;
  }
}
