import { PIN_STATUSES, CELL_TYPES } from './config.js';

// Validation rules
const VALID_STATUSES = PIN_STATUSES.map(function (s) { return s.value; });
const VALID_CELL_TYPES = CELL_TYPES.filter(function (t) { return t.value; }).map(function (t) { return t.value; });
const ALLOWED_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
// Every photo is resized to a small JPEG before upload, so the 5 MB rule is
// applied to that result. The limit on the file as picked is only there to
// keep a huge image from exhausting memory while it is decoded.
const MAX_PHOTO_INPUT_MB = 25;
const MAX_PHOTO_SIZE_MB = 5;
const MAX_PHOTOS_PER_PIN = 10;

// --- Layer 1: Client-side pin validation ---
// Returns array of { field, code, message } or empty if valid
export function validatePin(pinData) {
  const errors = [];

  // Name
  if (!pinData.name || !pinData.name.trim()) {
    errors.push({ field: 'pinName', code: 'REQUIRED', message: 'Name is required' });
  } else if (pinData.name.length > 80) {
    errors.push({ field: 'pinName', code: 'MAX_LENGTH', message: 'Max 80 characters' });
  }

  // Status
  if (!pinData.status || VALID_STATUSES.indexOf(pinData.status) === -1) {
    errors.push({ field: 'pinStatus', code: 'INVALID_STATUS', message: 'Invalid status' });
  }

  // Notes
  if (pinData.notes && pinData.notes.length > 500) {
    errors.push({ field: 'pinNotes', code: 'MAX_LENGTH', message: 'Max 500 characters' });
  }

  // Coordinates
  if (pinData.lat == null || isNaN(pinData.lat) || pinData.lat < -90 || pinData.lat > 90) {
    errors.push({ field: null, code: 'INVALID_COORDS', message: 'Invalid latitude' });
  }
  if (pinData.lng == null || isNaN(pinData.lng) || pinData.lng < -180 || pinData.lng > 180) {
    errors.push({ field: null, code: 'INVALID_COORDS', message: 'Invalid longitude' });
  }

  // Signal parameters (optional — validate only if provided)
  if (pinData.frequency_ghz != null) {
    if (isNaN(pinData.frequency_ghz) || pinData.frequency_ghz < 0.1 || pinData.frequency_ghz > 100) {
      errors.push({ field: 'pinFrequency', code: 'OUT_OF_RANGE', message: '0.1–100 GHz' });
    }
  }
  if (pinData.power_dbm != null) {
    if (isNaN(pinData.power_dbm) || pinData.power_dbm < 0 || pinData.power_dbm > 60) {
      errors.push({ field: 'pinPower', code: 'OUT_OF_RANGE', message: '0–60 dBm' });
    }
  }
  if (pinData.radius_m != null) {
    if (isNaN(pinData.radius_m) || pinData.radius_m < 10 || pinData.radius_m > 50000) {
      errors.push({ field: 'pinRadius', code: 'OUT_OF_RANGE', message: '10–50000 m' });
    }
  }
  if (pinData.cell_type && VALID_CELL_TYPES.indexOf(pinData.cell_type) === -1) {
    errors.push({ field: 'pinCellType', code: 'INVALID_CELL_TYPE', message: 'Invalid cell type' });
  }

  // Cell ID
  if (pinData.cell_id != null && pinData.cell_id.length > 20) {
    errors.push({ field: 'pinCellId', code: 'MAX_LENGTH', message: 'Max 20 characters' });
  }

  // Measured RSSI
  if (pinData.measured_rssi_dbm != null) {
    if (isNaN(pinData.measured_rssi_dbm) || pinData.measured_rssi_dbm < -140 || pinData.measured_rssi_dbm > 0) {
      errors.push({ field: 'pinMeasuredRssi', code: 'OUT_OF_RANGE', message: '-140 to 0 dBm' });
    }
  }

  // Measurement device
  if (pinData.measurement_device != null && pinData.measurement_device.length > 100) {
    errors.push({ field: 'pinMeasurementDevice', code: 'MAX_LENGTH', message: 'Max 100 characters' });
  }

  return errors;
}

// --- Layer 4: Photo validation ---
export function validatePhoto(file) {
  const errors = [];

  if (ALLOWED_PHOTO_TYPES.indexOf(file.type) === -1) {
    errors.push({ field: 'pinPhotos', code: 'INVALID_TYPE', message: 'Photos must be JPG, PNG or WebP.' });
  }

  if (file.size > MAX_PHOTO_INPUT_MB * 1024 * 1024) {
    errors.push({
      field: 'pinPhotos',
      code: 'FILE_TOO_LARGE',
      message: 'That photo is too big to open here. Pick one under ' + MAX_PHOTO_INPUT_MB + ' MB.',
    });
  }

  return errors;
}

// Checks the resized JPEG that is actually uploaded. Returns an error or null.
export function validateCompressedPhoto(blob) {
  if (!blob || !blob.size) {
    return { field: 'pinPhotos', code: 'INVALID_PHOTO', message: "Couldn't read that photo. Try a different one." };
  }
  if (blob.size > MAX_PHOTO_SIZE_MB * 1024 * 1024) {
    return {
      field: 'pinPhotos',
      code: 'FILE_TOO_LARGE',
      message: 'That photo is still over ' + MAX_PHOTO_SIZE_MB + ' MB after resizing. Try a different one.',
    };
  }
  return null;
}

// currentCount is the number of photos being kept (not ones marked for deletion).
export function validatePhotoCount(currentCount, newCount) {
  if (currentCount + newCount > MAX_PHOTOS_PER_PIN) {
    return {
      field: 'pinPhotos',
      code: 'TOO_MANY_PHOTOS',
      message: 'A tower can have up to ' + MAX_PHOTOS_PER_PIN + ' photos.',
    };
  }
  return null;
}

// --- Layer 5: Parse Supabase error into consistent shape ---
export function parseSupabaseError(err) {
  const msg = (err && err.message) ? err.message : String(err);

  // Map known Postgres constraint violations
  if (msg.indexOf('chk_name_length') !== -1) {
    return { field: 'pinName', code: 'MAX_LENGTH', message: 'Name too long (max 80 chars)' };
  }
  if (msg.indexOf('chk_status') !== -1) {
    return { field: 'pinStatus', code: 'INVALID_STATUS', message: 'Invalid status value' };
  }
  if (msg.indexOf('chk_notes_length') !== -1) {
    return { field: 'pinNotes', code: 'MAX_LENGTH', message: 'Notes too long (max 500 chars)' };
  }
  if (msg.indexOf('chk_lat') !== -1) {
    return { field: null, code: 'INVALID_COORDS', message: 'Latitude out of range' };
  }
  if (msg.indexOf('chk_lng') !== -1) {
    return { field: null, code: 'INVALID_COORDS', message: 'Longitude out of range' };
  }
  if (msg.indexOf('chk_frequency') !== -1) {
    return { field: 'pinFrequency', code: 'OUT_OF_RANGE', message: 'Frequency out of range' };
  }
  if (msg.indexOf('chk_power') !== -1) {
    return { field: 'pinPower', code: 'OUT_OF_RANGE', message: 'Power out of range' };
  }
  if (msg.indexOf('chk_radius') !== -1) {
    return { field: 'pinRadius', code: 'OUT_OF_RANGE', message: 'Radius out of range' };
  }
  if (msg.indexOf('chk_cell_type') !== -1) {
    return { field: 'pinCellType', code: 'INVALID_CELL_TYPE', message: 'Invalid cell type' };
  }
  if (msg.indexOf('chk_measured_rssi') !== -1) {
    return { field: 'pinMeasuredRssi', code: 'OUT_OF_RANGE', message: 'RSSI out of range (-140 to 0)' };
  }
  if (msg.indexOf('chk_cell_id_length') !== -1) {
    return { field: 'pinCellId', code: 'MAX_LENGTH', message: 'Cell ID too long' };
  }
  if (msg.indexOf('chk_measurement_device_length') !== -1) {
    return { field: 'pinMeasurementDevice', code: 'MAX_LENGTH', message: 'Device name too long' };
  }
  if (msg.indexOf('row-level security') !== -1) {
    return { field: null, code: 'PERMISSION_DENIED', message: 'Permission denied' };
  }

  // Generic fallback
  return { field: null, code: 'UNKNOWN', message: 'Something went wrong. Please try again.' };
}
