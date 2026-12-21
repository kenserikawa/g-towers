import { MAX_PHOTO_WIDTH, PHOTO_QUALITY } from './config.js';
import { UI, showToast } from './ui.js';
import { validatePhoto, validateCompressedPhoto, validatePhotoCount } from './validate.js';

// pendingPhotos: { url, isNew, blob?, path?, dbId?, markedForDeletion? }
let pendingPhotos = [];

export function getPendingPhotos() {
  return pendingPhotos;
}

export function setPendingPhotos(photos) {
  pendingPhotos = photos;
}

// Revoke all blob URLs and clear
export function clearPendingPhotos() {
  for (let i = 0; i < pendingPhotos.length; i++) {
    const p = pendingPhotos[i];
    if (p.isNew && p.url && p.url.startsWith('blob:')) {
      URL.revokeObjectURL(p.url);
    }
  }
  pendingPhotos = [];
}

// --- Compression with canvas memory release ---

// Draws a decoded image (HTMLImageElement or ImageBitmap) scaled down to
// MAX_PHOTO_WIDTH and encodes it as JPEG.
function drawToJpegBlob(source, srcW, srcH) {
  return new Promise(function (resolve, reject) {
    if (!srcW || !srcH) {
      reject(new Error('Image has no size'));
      return;
    }
    const canvas = document.createElement('canvas');
    let w = srcW, h = srcH;
    if (w > MAX_PHOTO_WIDTH) {
      h = Math.round(h * MAX_PHOTO_WIDTH / w);
      w = MAX_PHOTO_WIDTH;
    }
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(source, 0, 0, w, h);
    canvas.toBlob(
      function (blob) {
        // Release GPU-backed canvas memory
        canvas.width = 0;
        canvas.height = 0;
        if (blob) resolve(blob);
        else reject(new Error('Failed to encode image'));
      },
      'image/jpeg',
      PHOTO_QUALITY
    );
  });
}

// Fallback path for browsers without createImageBitmap (or where it rejects).
function compressViaFileReader(file) {
  return new Promise(function (resolve, reject) {
    const reader = new FileReader();
    reader.onerror = function () { reject(new Error('Failed to read file')); };
    reader.onload = function (e) {
      const img = new Image();
      img.onerror = function () { reject(new Error('Failed to decode image')); };
      img.onload = function () {
        drawToJpegBlob(img, img.naturalWidth || img.width, img.naturalHeight || img.height)
          .then(resolve, reject);
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

export async function compressImageToBlob(file) {
  if (typeof createImageBitmap === 'function') {
    let bitmap = null;
    try {
      // Applies the EXIF rotation, so portrait phone photos stay upright.
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch (err) {
      bitmap = null; // fall through to the FileReader path
    }
    if (bitmap) {
      try {
        return await drawToJpegBlob(bitmap, bitmap.width, bitmap.height);
      } finally {
        if (typeof bitmap.close === 'function') bitmap.close();
      }
    }
  }
  return compressViaFileReader(file);
}

// --- Process newly selected files (with validation) ---
function keptPhotoCount() {
  let n = 0;
  for (let i = 0; i < pendingPhotos.length; i++) {
    if (!pendingPhotos[i].markedForDeletion) n++;
  }
  return n;
}

// Shows a photo problem next to the photo field, or as a toast when the
// field's error slot is not on the page.
function reportPhotoProblems(errEl, problems) {
  if (!problems.length) return;
  let message = problems[0];
  if (problems.length > 1) {
    const more = problems.length - 1;
    message += ' ' + more + ' more ' + (more === 1 ? 'photo was' : 'photos were') + ' skipped too.';
  }
  if (errEl) errEl.textContent = message;
  else showToast(message, 'error');
}

export async function processNewFiles(files) {
  // Clear previous photo errors
  const errEl = document.querySelector('.field-error[data-field="pinPhotos"]');
  if (errEl) errEl.textContent = '';

  // Copy the list: the caller may reset the file input while we are working.
  const list = Array.prototype.slice.call(files || []);
  if (!list.length) return;

  // Check total count against the photos that will actually be kept
  const countErr = validatePhotoCount(keptPhotoCount(), list.length);
  if (countErr) {
    reportPhotoProblems(errEl, [countErr.message]);
    return;
  }

  const problems = [];
  try {
    for (let i = 0; i < list.length; i++) {
      const file = list[i];

      // Validate each file before processing; skip invalid ones, keep the rest
      const fileErrors = validatePhoto(file);
      if (fileErrors.length) {
        problems.push(fileErrors[0].message);
        continue;
      }

      try {
        const blob = await compressImageToBlob(file);
        const sizeErr = validateCompressedPhoto(blob);
        if (sizeErr) {
          problems.push(sizeErr.message);
          continue;
        }
        pendingPhotos.push({ url: URL.createObjectURL(blob), isNew: true, blob: blob });
      } catch (err) {
        // One unreadable file must not stop the rest of the batch
        console.error('[photos] could not process', file && file.name, err);
        problems.push("Couldn't read " + (file && file.name ? '"' + file.name + '"' : 'that photo') +
          '. Try a different one.');
      }
    }
  } finally {
    renderPhotoPreview();
  }

  reportPhotoProblems(errEl, problems);
}

// --- Render preview with undo support for existing photos ---
export function renderPhotoPreview() {
  const container = UI.photoPreview;
  container.textContent = '';

  pendingPhotos.forEach(function (photo, i) {
    if (photo.markedForDeletion) {
      // Show "undo" overlay for existing photos marked for deletion
      const wrapper = document.createElement('div');
      wrapper.className = 'photo-thumb-wrapper photo-marked-delete';

      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'photo-undo-btn';
      undoBtn.textContent = 'Undo';
      undoBtn.setAttribute('aria-label', 'Keep photo ' + (i + 1));
      undoBtn.addEventListener('click', function () {
        pendingPhotos[i].markedForDeletion = false;
        renderPhotoPreview();
      });
      wrapper.appendChild(undoBtn);
      container.appendChild(wrapper);
      return;
    }

    const wrapper = document.createElement('div');
    wrapper.className = 'photo-thumb-wrapper';

    const img = document.createElement('img');
    img.src = photo.url;
    img.alt = 'Photo ' + (i + 1);
    wrapper.appendChild(img);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'photo-remove-btn';
    removeBtn.textContent = '\u00D7';
    removeBtn.setAttribute('aria-label', 'Remove photo ' + (i + 1));
    removeBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (photo.isNew) {
        // New photo: revoke URL and remove immediately
        if (photo.url.startsWith('blob:')) {
          URL.revokeObjectURL(photo.url);
        }
        pendingPhotos.splice(i, 1);
      } else {
        // Existing photo: mark for deletion (undo-able)
        pendingPhotos[i].markedForDeletion = true;
      }
      renderPhotoPreview();
    });
    wrapper.appendChild(removeBtn);

    container.appendChild(wrapper);
  });
}
