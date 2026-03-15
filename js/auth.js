import { UI, showToast } from './ui.js';
import { getSession, signIn, signUp, signOut, onAuthStateChange, resetPasswordForEmail, updateUserPassword } from './db.js';

let isSignUp = false;

function getLogoutBtn() {
  return document.getElementById('logoutBtn');
}

function setLogoutVisible(visible) {
  var btn = getLogoutBtn();
  if (btn) btn.style.display = visible ? 'block' : 'none';
}

// --- Auth view state machine ---
// Views: 'login' | 'forgot' | 'sent' | 'reset' | 'success'
function showAuthView(view) {
  UI.authBoxLogin.style.display = view === 'login' ? '' : 'none';
  UI.authBoxForgot.style.display = view === 'forgot' ? '' : 'none';
  UI.authBoxSent.style.display = view === 'sent' ? '' : 'none';
  UI.authBoxReset.style.display = view === 'reset' ? '' : 'none';
  UI.authBoxSuccess.style.display = view === 'success' ? '' : 'none';
}

// --- Password strength ---
function getPasswordStrength(password) {
  var score = 0;
  if (password.length >= 8) score += 25;
  if (password.length >= 12) score += 15;
  if (/[A-Z]/.test(password)) score += 20;
  if (/[0-9]/.test(password)) score += 20;
  if (/[^A-Za-z0-9]/.test(password)) score += 20;

  var label, color;
  if (score < 40) { label = 'WEAK'; color = '#ff3c3c'; }
  else if (score < 70) { label = 'MODERATE'; color = '#ffaa00'; }
  else { label = 'STRONG'; color = '#00ff88'; }

  return { score: score, label: label, color: color };
}

function updateStrengthUI(password) {
  var s = getPasswordStrength(password);
  UI.resetStrengthBar.style.setProperty('--str-pct', s.score + '%');
  UI.resetStrengthBar.style.setProperty('--str-color', s.color);
  UI.resetStrengthText.textContent = s.label;
  UI.resetStrengthText.style.color = s.color;
}

// --- Init ---
export async function initAuth(onAuthenticated, onSignedOut) {
  // Listen for auth state changes (including PASSWORD_RECOVERY)
  onAuthStateChange(function (event, session) {
    if (event === 'PASSWORD_RECOVERY') {
      // User clicked the reset link in their email — show new password form
      UI.authOverlay.classList.add('active');
      showAuthView('reset');
      return;
    }
    if (event === 'SIGNED_IN' && session) {
      hideAuthOverlay();
      onAuthenticated(session);
    } else if (event === 'SIGNED_OUT') {
      showAuthOverlay();
      onSignedOut();
    }
  });

  // Check existing session
  var session = await getSession();
  if (session) {
    hideAuthOverlay();
    onAuthenticated(session);
  } else {
    showAuthOverlay();
  }

  // --- Login / Signup form ---
  UI.authSubmit.addEventListener('click', handleAuthSubmit);
  UI.authPassword.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') handleAuthSubmit();
  });

  UI.authToggle.addEventListener('click', function () {
    isSignUp = !isSignUp;
    UI.authTitle.textContent = isSignUp ? '> CREATE ACCOUNT' : '> SIGN IN';
    UI.authSubmit.textContent = isSignUp ? '[ SIGN UP ]' : '[ SIGN IN ]';
    UI.authToggle.textContent = isSignUp ? 'HAVE AN ACCOUNT? SIGN IN' : 'NO ACCOUNT? SIGN UP';
    UI.authForgot.style.display = isSignUp ? 'none' : '';
    UI.authError.textContent = '';
  });

  // --- Forgot password ---
  UI.authForgot.addEventListener('click', function () {
    showAuthView('forgot');
    UI.forgotEmail.value = UI.authEmail.value; // carry over email if typed
    UI.forgotError.textContent = '';
  });

  UI.forgotSubmit.addEventListener('click', handleForgotSubmit);
  UI.forgotEmail.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') handleForgotSubmit();
  });

  UI.forgotBack.addEventListener('click', function () {
    showAuthView('login');
  });

  // --- Sent confirmation back ---
  UI.sentBack.addEventListener('click', function () {
    showAuthView('login');
  });

  // --- Reset password form ---
  UI.resetPassword.addEventListener('input', function () {
    updateStrengthUI(UI.resetPassword.value);
  });

  UI.resetSubmit.addEventListener('click', handleResetSubmit);
  UI.resetConfirm.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') handleResetSubmit();
  });

  // --- Logout ---
  var logoutEl = getLogoutBtn();
  if (logoutEl) {
    logoutEl.addEventListener('click', async function () {
      try {
        await signOut();
      } catch (err) {
        showToast('Sign out failed. Please try again.', 'error');
      }
    });
  }
}

// --- Handlers ---
async function handleAuthSubmit() {
  var email = UI.authEmail.value.trim();
  var password = UI.authPassword.value;
  UI.authError.textContent = '';

  if (!email || !password) {
    UI.authError.textContent = 'Email and password are required.';
    return;
  }
  if (password.length < 6) {
    UI.authError.textContent = 'Password must be at least 6 characters.';
    return;
  }

  UI.authSubmit.disabled = true;
  UI.authSubmit.textContent = isSignUp ? '[ SIGNING UP... ]' : '[ SIGNING IN... ]';

  try {
    if (isSignUp) {
      var data = await signUp(email, password);
      if (data.user && !data.session) {
        UI.authError.textContent = '';
        showToast('Check your email to confirm your account.', 'success', 6000);
      }
    } else {
      await signIn(email, password);
    }
  } catch (err) {
    UI.authError.textContent = err.message || 'Authentication failed. Please try again.';
  } finally {
    UI.authSubmit.disabled = false;
    UI.authSubmit.textContent = isSignUp ? '[ SIGN UP ]' : '[ SIGN IN ]';
  }
}

async function handleForgotSubmit() {
  var email = UI.forgotEmail.value.trim();
  UI.forgotError.textContent = '';

  if (!email) {
    UI.forgotError.textContent = 'Email is required.';
    return;
  }

  UI.forgotSubmit.disabled = true;
  UI.forgotSubmit.textContent = '[ SENDING... ]';

  try {
    await resetPasswordForEmail(email);
    console.log('[auth] Reset email sent successfully for:', email);
  } catch (err) {
    console.error('[auth] Reset email FAILED:', err.message, err);
    // Show the actual error during development — helps debug SMTP issues
    UI.forgotError.textContent = err.message || 'Failed to send reset email.';
    UI.forgotSubmit.disabled = false;
    UI.forgotSubmit.textContent = '[ > SEND RESET LINK ]';
    return;
  }

  UI.forgotSubmit.disabled = false;
  UI.forgotSubmit.textContent = '[ > SEND RESET LINK ]';
  showAuthView('sent');
}

async function handleResetSubmit() {
  var password = UI.resetPassword.value;
  var confirm = UI.resetConfirm.value;
  UI.resetError.textContent = '';

  if (!password) {
    UI.resetError.textContent = 'Password is required.';
    return;
  }
  if (password.length < 8) {
    UI.resetError.textContent = 'Minimum 8 characters.';
    return;
  }
  if (password !== confirm) {
    UI.resetError.textContent = 'Passwords do not match.';
    return;
  }

  UI.resetSubmit.disabled = true;
  UI.resetSubmit.textContent = '[ UPDATING... ]';

  try {
    await updateUserPassword(password);
    showAuthView('success');
    // Redirect to map after brief confirmation
    setTimeout(function () {
      UI.authOverlay.classList.remove('active');
      // The SIGNED_IN event will fire from onAuthStateChange and trigger onAuthenticated
    }, 2000);
  } catch (err) {
    UI.resetError.textContent = err.message || 'Failed to update password.';
    UI.resetSubmit.disabled = false;
    UI.resetSubmit.textContent = '[ > UPDATE PASSWORD ]';
  }
}

// --- View helpers ---
function showAuthOverlay() {
  showAuthView('login');
  UI.authOverlay.classList.add('active');
  setLogoutVisible(false);
}

function hideAuthOverlay() {
  UI.authOverlay.classList.remove('active');
  setLogoutVisible(true);
  UI.authEmail.value = '';
  UI.authPassword.value = '';
  UI.authError.textContent = '';
  UI.resetPassword.value = '';
  UI.resetConfirm.value = '';
  UI.resetError.textContent = '';
}
