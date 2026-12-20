import { MAX_PHOTO_WIDTH, PHOTO_QUALITY } from './config.js';
import { UI } from './ui.js';
import { validatePhoto, validatePhotoCount } from './validate.js';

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
export function compressImageToBlob(file) {
  return new Promise(function (resolve, reject) {
    const reader = new FileReader();
    reader.onerror = function () { reject(new Error('Failed to read file')); };
    reader.onload = function (e) {
      const img = new Image();
      img.onerror = function () { reject(new Error('Failed to decode image')); };
      img.onload = function () {
        const canvas = document.createElement('canvas');
        let w = img.width, h = img.height;
        if (w > MAX_PHOTO_WIDTH) {
          h = Math.round(h * MAX_PHOTO_WIDTH / w);
          w = MAX_PHOTO_WIDTH;
        }
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob(
          function (blob) {
            // Release GPU-backed canvas memory
            canvas.width = 0;
            canvas.height = 0;
            resolve(blob);
          },
          'image/jpeg',
          PHOTO_QUALITY
        );
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

// --- Process newly selected files (with validation) ---
export async function processNewFiles(files) {
  // Clear previous photo errors
  const errEl = document.querySelector('.field-error[data-field="pinPhotos"]');
  if (errEl) errEl.textContent = '';

  // Check total count
  const countErr = validatePhotoCount(pendingPhotos.length, files.length);
  if (countErr) {
    if (errEl) errEl.textContent = '> ' + countErr.message;
    return;
  }

  for (let i = 0; i < files.length; i++) {
    // Validate each file before processing
    const fileErrors = validatePhoto(files[i]);
    if (fileErrors.length) {
      if (errEl) errEl.textContent = '> ' + fileErrors[0].message;
      continue; // skip invalid files, process valid ones
    }
    const blob = await compressImageToBlob(files[i]);
    const objectUrl = URL.createObjectURL(blob);
    pendingPhotos.push({ url: objectUrl, isNew: true, blob: blob });
  }
  renderPhotoPreview();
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
    img.title = photo.isNew ? 'Click to remove' : 'Click to mark for deletion';
    wrapper.appendChild(img);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'photo-remove-btn';
    removeBtn.textContent = '\u00D7';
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
