import { UI } from './ui.js';

let lbPhotos = [];
let lbIndex = 0;
let openedFrom = null;

const prevBtn = UI.lightbox.querySelector('.lb-prev');
const nextBtn = UI.lightbox.querySelector('.lb-next');
const closeBtn = UI.lightbox.querySelector('.lb-close');

function show() {
  UI.lbImage.src = lbPhotos[lbIndex];
  const many = lbPhotos.length > 1;
  UI.lbImage.alt = many ? 'Tower photo ' + (lbIndex + 1) + ' of ' + lbPhotos.length : 'Tower photo';
  UI.lightbox.setAttribute('aria-label', UI.lbImage.alt);
}

export function openLightbox(urls, index) {
  if (!urls || !urls.length) return;
  lbPhotos = urls;
  lbIndex = Math.min(Math.max(index || 0, 0), urls.length - 1);
  openedFrom = document.activeElement;
  // With a single photo there is nowhere to go: no arrows
  const many = lbPhotos.length > 1;
  if (prevBtn) prevBtn.hidden = !many;
  if (nextBtn) nextBtn.hidden = !many;
  show();
  UI.lightbox.classList.add('active');
  if (closeBtn) closeBtn.focus();
}

export function closeLightbox() {
  UI.lightbox.classList.remove('active');
  UI.lbImage.style.transform = '';
  if (openedFrom && document.contains(openedFrom) && openedFrom.focus) openedFrom.focus();
  openedFrom = null;
}

export function navLightbox(dir) {
  if (lbPhotos.length < 2) return;
  lbIndex = (lbIndex + dir + lbPhotos.length) % lbPhotos.length;
  show();
}

export function isLightboxOpen() {
  return UI.lightbox.classList.contains('active');
}

// Tap outside the photo closes
UI.lightbox.addEventListener('click', function (e) {
  if (e.target === UI.lightbox) closeLightbox();
});

// Swipe sideways for the next photo, down to close
let swipe = null;
UI.lightbox.addEventListener('pointerdown', function (e) {
  if (e.pointerType === 'mouse' || (e.target.closest && e.target.closest('button'))) return;
  swipe = { x: e.clientX, y: e.clientY, id: e.pointerId };
});
UI.lightbox.addEventListener('pointermove', function (e) {
  if (!swipe || e.pointerId !== swipe.id) return;
  const dx = e.clientX - swipe.x;
  const dy = e.clientY - swipe.y;
  // The photo follows the finger along the direction that dominates
  UI.lbImage.style.transform = Math.abs(dx) > Math.abs(dy)
    ? (lbPhotos.length > 1 ? 'translateX(' + dx + 'px)' : '')
    : (dy > 0 ? 'translateY(' + dy + 'px)' : '');
});
function endSwipe(e) {
  if (!swipe || e.pointerId !== swipe.id) return;
  const dx = e.clientX - swipe.x;
  const dy = e.clientY - swipe.y;
  swipe = null;
  UI.lbImage.style.transform = '';
  if (e.type === 'pointercancel') return;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) navLightbox(dx < 0 ? 1 : -1);
  else if (dy > 90 && dy > Math.abs(dx)) closeLightbox();
}
UI.lightbox.addEventListener('pointerup', endSwipe);
UI.lightbox.addEventListener('pointercancel', endSwipe);
