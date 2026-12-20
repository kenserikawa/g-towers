// Cached DOM element references (fail-fast on typo at import time)
export const UI = {
  map:            document.getElementById('map'),
  modal:          document.getElementById('pinModal'),
  modalTitle:     document.getElementById('modalTitle'),
  pinId:          document.getElementById('pinId'),
  pinLat:         document.getElementById('pinLat'),
  pinLng:         document.getElementById('pinLng'),
  pinName:        document.getElementById('pinName'),
  pinStatus:      document.getElementById('pinStatus'),
  pinNotes:       document.getElementById('pinNotes'),
  pinPhotos:      document.getElementById('pinPhotos'),
  photoPreview:   document.getElementById('photoPreview'),
  saveBtn:        document.getElementById('saveBtn'),
  deleteBtn:      document.getElementById('deleteBtn'),
  loadingBanner:  document.getElementById('loadingBanner'),
  lightbox:       document.getElementById('lightbox'),
  lbImage:        document.getElementById('lbImage'),
  toastContainer: document.getElementById('toastContainer'),
  authOverlay:       document.getElementById('authOverlay'),
  authBoxLogin:      document.getElementById('authBoxLogin'),
  authEmail:         document.getElementById('authEmail'),
  authPassword:      document.getElementById('authPassword'),
  authSubmit:        document.getElementById('authSubmit'),
  authToggle:        document.getElementById('authToggle'),
  authTitle:         document.getElementById('authTitle'),
  authError:         document.getElementById('authError'),
  authForgot:        document.getElementById('authForgot'),
  authBoxForgot:     document.getElementById('authBoxForgot'),
  forgotEmail:       document.getElementById('forgotEmail'),
  forgotError:       document.getElementById('forgotError'),
  forgotSubmit:      document.getElementById('forgotSubmit'),
  forgotBack:        document.getElementById('forgotBack'),
  authBoxSent:       document.getElementById('authBoxSent'),
  sentBack:          document.getElementById('sentBack'),
  authBoxReset:      document.getElementById('authBoxReset'),
  resetPassword:     document.getElementById('resetPassword'),
  resetConfirm:      document.getElementById('resetConfirm'),
  resetError:        document.getElementById('resetError'),
  resetSubmit:       document.getElementById('resetSubmit'),
  resetStrengthBar:  document.getElementById('resetStrengthBar'),
  resetStrengthText: document.getElementById('resetStrengthText'),
  authBoxSuccess:    document.getElementById('authBoxSuccess'),
  logoutBtn:         document.getElementById('logoutBtn'),
  confirmOverlay: document.getElementById('confirmOverlay'),
  confirmMessage: document.getElementById('confirmMessage'),
  confirmYes:     document.getElementById('confirmYes'),
  confirmNo:      document.getElementById('confirmNo'),
  viewToggleBar:  document.getElementById('viewToggleBar'),
  btnMapView:     document.getElementById('btnMapView'),
  btnGraphView:   document.getElementById('btnGraphView'),
  graphView:      document.getElementById('graphView'),
  graphFilters:   document.getElementById('graphFilters'),
  nodePanel:      document.getElementById('nodePanel'),
  nodePanelBody:  document.getElementById('nodePanelBody'),
  nodePanelClose: document.getElementById('nodePanelClose'),
  scanBtn:        document.getElementById('scanBtn'),
  scanStatus:     document.getElementById('scanStatus'),
  signalToggle:   document.getElementById('signalToggle'),
  signalFields:   document.getElementById('signalFields'),
  pinFrequency:      document.getElementById('pinFrequency'),
  pinPower:          document.getElementById('pinPower'),
  pinRadius:         document.getElementById('pinRadius'),
  pinCellType:       document.getElementById('pinCellType'),
  pinCellId:         document.getElementById('pinCellId'),
  pinMeasuredRssi:   document.getElementById('pinMeasuredRssi'),
  pinMeasurementDevice: document.getElementById('pinMeasurementDevice'),
  measureGuideModal: document.getElementById('measureGuideModal'),
  guideHaveData:     document.getElementById('guideHaveData'),
  guideSkip:         document.getElementById('guideSkip'),
  dataQualitySection: document.getElementById('dataQualitySection'),
  dataQualityBar:    document.getElementById('dataQualityBar'),
  dataQualityPct:    document.getElementById('dataQualityPct'),
  dataQualityBadge:  document.getElementById('dataQualityBadge'),
  dataQualityChecklist: document.getElementById('dataQualityChecklist'),
  mobileTopBar:    document.getElementById('mobileTopBar'),
  mobileMenuBtn:   document.getElementById('mobileMenuBtn'),
  mobileSnapBtn:   document.getElementById('mobileSnapBtn'),
  bottomSheetOverlay: document.getElementById('bottomSheetOverlay'),
};

// --- Toast notifications (replaces alert()) ---
export function showToast(message, type = 'error', duration = 4000) {
  const container = UI.toastContainer;
  const toast = document.createElement('div');
  toast.className = 'toast toast-' + type;
  toast.textContent = message;
  container.appendChild(toast);
  // Force reflow for animation
  toast.offsetHeight;
  toast.classList.add('toast-visible');

  setTimeout(function () {
    toast.classList.remove('toast-visible');
    setTimeout(function () { toast.remove(); }, 300);
  }, duration);
}

// --- Custom confirm dialog (replaces confirm()) ---
let confirmResolve = null;

export function showConfirm(message) {
  return new Promise(function (resolve) {
    confirmResolve = resolve;
    UI.confirmMessage.textContent = message;
    UI.confirmOverlay.classList.add('active');
  });
}

UI.confirmYes.addEventListener('click', function () {
  UI.confirmOverlay.classList.remove('active');
  if (confirmResolve) confirmResolve(true);
  confirmResolve = null;
});

UI.confirmNo.addEventListener('click', function () {
  UI.confirmOverlay.classList.remove('active');
  if (confirmResolve) confirmResolve(false);
  confirmResolve = null;
});

// --- Loading banner ---
export function showLoading(msg) {
  UI.loadingBanner.textContent = msg || 'Loading...';
  UI.loadingBanner.classList.add('active');
}

export function hideLoading() {
  UI.loadingBanner.classList.remove('active');
}
