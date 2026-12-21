import { UI, showToast } from './ui.js';
import { getSession, signIn, signUp, signOut, onAuthStateChange, resetPasswordForEmail, updateUserPassword } from './db.js';

let isSignUp = false;
// A password-reset link signs the person in with a temporary session. Until
// they have chosen the new password, nothing may close the reset form.
let recovering = /[#&]type=recovery/.test(window.location.hash);
let authenticatedCallback = null;

// What the auth server says, in words a person can act on
function friendlyAuthError(err, fallback) {
  var msg = (err && err.message) || '';
  var code = (err && (err.code || err.error_code)) || '';
  if (code === 'invalid_credentials' || /invalid login credentials/i.test(msg)) return 'That email and password do not match an account.';
  if (code === 'email_not_confirmed' || /email not confirmed/i.test(msg)) return 'Confirm your email first: open the link we sent you.';
  if (/failed to fetch|networkerror|load failed/i.test(msg)) return 'The server could not be reached. Check your connection and try again.';
  if (/rate limit|too many/i.test(msg)) return 'Too many attempts. Wait a minute and try again.';
  if (/already registered|already been registered/i.test(msg)) return 'There is already an account with that email. Sign in instead.';
  if (code === 'weak_password' || /password should be/i.test(msg)) return 'Choose a longer password: at least 8 characters.';
  if (code === 'same_password' || /different from the old/i.test(msg)) return 'Choose a password you have not used here before.';
  return fallback;
}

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
  if (score < 40) { label = 'Weak'; color = '#FF5C5C'; }
  else if (score < 70) { label = 'Fair'; color = '#FFB224'; }
  else { label = 'Strong'; color = '#3DDC97'; }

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
  authenticatedCallback = onAuthenticated;
  if (recovering) {
    UI.authOverlay.classList.add('active');
    showAuthView('reset');
  }
  // Listen for auth state changes (including PASSWORD_RECOVERY)
  onAuthStateChange(function (event, session) {
    if (event === 'PASSWORD_RECOVERY') {
      // User clicked the reset link in their email — show new password form
      recovering = true;
      UI.authOverlay.classList.add('active');
      showAuthView('reset');
      return;
    }
    if (event === 'SIGNED_IN' && session) {
      if (recovering) return; // the reset form stays until the new password is saved
      hideAuthOverlay();
      onAuthenticated(session);
    } else if (event === 'SIGNED_OUT') {
      recovering = false;
      showAuthOverlay();
      onSignedOut();
    }
  });

  // --- Login / Signup form ---
  UI.authSubmit.addEventListener('click', handleAuthSubmit);
  UI.authPassword.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') handleAuthSubmit();
  });

  UI.authToggle.addEventListener('click', function () {
    isSignUp = !isSignUp;
    UI.authTitle.textContent = isSignUp ? 'Create account' : 'Sign in';
    UI.authSubmit.textContent = isSignUp ? 'Create account' : 'Sign in';
    UI.authToggle.textContent = isSignUp ? 'Already have an account? Sign in' : 'No account yet? Create one';
    UI.authForgot.style.display = isSignUp ? 'none' : '';
    UI.authPassword.autocomplete = isSignUp ? 'new-password' : 'current-password';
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
        showToast('Could not sign out. Try again.', 'error');
      }
    });
  }

  // Existing session? Checked last, so the form above already works if this
  // takes long (offline with an expired session, it can take half a minute).
  var session = null;
  try {
    session = await getSession();
  } catch (err) {
    console.warn('[auth] Could not read the session:', err);
  }
  if (recovering) return;
  if (session) {
    hideAuthOverlay();
    onAuthenticated(session);
  } else if (!UI.authOverlay.classList.contains('active')) {
    showAuthOverlay();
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
  if (isSignUp && password.length < 8) {
    UI.authError.textContent = 'Choose a password of at least 8 characters.';
    return;
  }

  UI.authSubmit.disabled = true;
  UI.authSubmit.textContent = isSignUp ? 'Creating your account…' : 'Signing in…';

  try {
    if (isSignUp) {
      var data = await signUp(email, password);
      if (data.user && data.user.identities && data.user.identities.length === 0) {
        // The server answers "ok" for an address that already has an account
        UI.authError.textContent = 'There is already an account with that email. Sign in instead.';
      } else if (data.user && !data.session) {
        UI.authError.textContent = '';
        showToast('Almost there: open the confirmation link we sent to your email, then sign in.', 'success', 9000);
      }
    } else {
      await signIn(email, password);
    }
  } catch (err) {
    UI.authError.textContent = friendlyAuthError(err, isSignUp ? 'The account could not be created. Try again.' : 'Could not sign in. Try again.');
  } finally {
    UI.authSubmit.disabled = false;
    UI.authSubmit.textContent = isSignUp ? 'Create account' : 'Sign in';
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
  UI.forgotSubmit.textContent = 'Sending…';

  try {
    await resetPasswordForEmail(email);
  } catch (err) {
    console.error('[auth] Reset email failed:', err && err.message);
    UI.forgotError.textContent = friendlyAuthError(err, 'The reset email could not be sent. Try again in a few minutes.');
    UI.forgotSubmit.disabled = false;
    UI.forgotSubmit.textContent = 'Send reset link';
    return;
  }

  UI.forgotSubmit.disabled = false;
  UI.forgotSubmit.textContent = 'Send reset link';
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
    UI.resetError.textContent = 'Use at least 8 characters.';
    return;
  }
  if (password !== confirm) {
    UI.resetError.textContent = 'Passwords do not match.';
    return;
  }

  UI.resetSubmit.disabled = true;
  UI.resetSubmit.textContent = 'Updating…';

  try {
    await updateUserPassword(password);
    showAuthView('success');
    recovering = false;
    // A short confirmation, then on to the map with the session the link gave
    setTimeout(async function () {
      hideAuthOverlay();
      try {
        var session = await getSession();
        if (session && authenticatedCallback) authenticatedCallback(session);
      } catch (err) {
        showAuthOverlay();
      }
    }, 1600);
  } catch (err) {
    UI.resetError.textContent = friendlyAuthError(err, 'The password could not be updated. Try again.');
    UI.resetSubmit.disabled = false;
    UI.resetSubmit.textContent = 'Update password';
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
