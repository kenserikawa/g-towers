import { UI } from './ui.js';

let lbPhotos = [];
let lbIndex = 0;

export function openLightbox(urls, index) {
  if (!urls || !urls.length) return;
  lbPhotos = urls;
  lbIndex = index;
  UI.lbImage.src = lbPhotos[lbIndex];
  UI.lightbox.classList.add('active');
}

export function closeLightbox() {
  UI.lightbox.classList.remove('active');
}

export function navLightbox(dir) {
  lbIndex = (lbIndex + dir + lbPhotos.length) % lbPhotos.length;
  UI.lbImage.src = lbPhotos[lbIndex];
}

export function isLightboxOpen() {
  return UI.lightbox.classList.contains('active');
}

// Event listeners
UI.lightbox.addEventListener('click', function (e) {
  if (e.target === UI.lightbox) closeLightbox();
});
