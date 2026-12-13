'use strict';

const form = document.getElementById('auth-form');
const emailInput = document.getElementById('email');
const passwordInput = document.getElementById('password');
const nameInput = document.getElementById('name');
const nameField = document.getElementById('name-field');
const errorBox = document.getElementById('auth-error');
const heading = document.getElementById('auth-heading');
const lead = document.getElementById('auth-lead');
const submitBtn = document.getElementById('auth-submit');
const modeToggle = document.getElementById('auth-mode-toggle');
const requestPasswordReset = document.getElementById('request-password-reset');
const passwordResetRow = document.getElementById('password-reset-row');
const passwordHint = document.getElementById('password-hint');

let isRegistering = false;

function showError(message, isSuccess = false) {
  errorBox.textContent = message;
  errorBox.classList.add('visible');
  errorBox.setAttribute('role', isSuccess ? 'status' : 'alert');
  if (isSuccess) {
    errorBox.style.background = 'rgba(27, 128, 61, 0.5)';
    errorBox.style.borderColor = 'rgba(34, 197, 94, 0.5)';
    errorBox.style.color = '#fff';
  } else {
    errorBox.style.background = 'var(--error-bg)';
    errorBox.style.borderColor = 'rgba(255, 174, 174, 0.35)';
    errorBox.style.color = '#fff1f1';
  }
}

function clearError() {
  errorBox.textContent = '';
  errorBox.classList.remove('visible');
  errorBox.style.background = '';
  errorBox.style.borderColor = '';
  errorBox.style.color = '';
}

function showResetLink(resetUrl) {
  const url = new URL(resetUrl, window.location.origin);
  if (url.origin !== window.location.origin) {
    showError('If the account exists, a reset email will be sent.', true);
    return;
  }
  errorBox.replaceChildren(document.createTextNode('Password reset link ready. '));
  const link = document.createElement('a');
  link.href = url.href;
  link.className = 'auth-success-link';
  link.textContent = 'Set a new password';
  errorBox.append(link);
  errorBox.classList.add('visible');
  errorBox.setAttribute('role', 'status');
  errorBox.style.background = 'rgba(27, 128, 61, 0.5)';
  errorBox.style.borderColor = 'rgba(34, 197, 94, 0.5)';
  errorBox.style.color = '#fff';
}

function toggleAuthMode() {
  isRegistering = !isRegistering;
  if (isRegistering) {
    nameField.classList.remove('hidden');
    nameInput.required = true;
    passwordInput.autocomplete = 'new-password';
    passwordInput.minLength = 12;
    passwordInput.setAttribute('aria-describedby', 'password-hint');
    passwordHint.classList.remove('hidden');
    passwordResetRow.classList.add('hidden');
    heading.textContent = 'Create your account';
    lead.textContent = 'Start with an empty, private ledger. You can add accounts and transactions next.';
    submitBtn.textContent = 'Create account';
    modeToggle.textContent = 'Already have an account? Sign in';
  } else {
    nameField.classList.add('hidden');
    nameInput.required = false;
    passwordInput.autocomplete = 'current-password';
    passwordInput.removeAttribute('minlength');
    passwordInput.removeAttribute('aria-describedby');
    passwordHint.classList.add('hidden');
    passwordResetRow.classList.remove('hidden');
    heading.textContent = 'Welcome back';
    lead.textContent = 'Sign in to view and manage your personal ledger.';
    submitBtn.textContent = 'Sign in';
    modeToggle.textContent = 'Create a new account';
  }
  passwordInput.value = '';
  clearError();
  (isRegistering ? nameInput : emailInput).focus();
}

modeToggle?.addEventListener('click', toggleAuthMode);

requestPasswordReset?.addEventListener('click', async () => {
  if (!emailInput.value.trim() || !emailInput.checkValidity()) {
    showError('Enter your email address first.');
    emailInput.reportValidity();
    return;
  }
  const resetLabel = requestPasswordReset.textContent;
  requestPasswordReset.disabled = true;
  requestPasswordReset.textContent = 'Sending link…';
  try {
    const response = await fetch('/api/auth/password-reset/request', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailInput.value.trim() })
    });
    const data = await response.json().catch(() => ({}));
    if (data.reset_url) showResetLink(data.reset_url);
    else showError(data.detail || 'If the account exists, a reset email will be sent.', true);
  } catch {
    showError('Could not request a password reset. Please try again.');
  } finally {
    requestPasswordReset.disabled = false;
    requestPasswordReset.textContent = resetLabel;
  }
});

form?.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError();
  
  const payload = {
    email: emailInput.value.trim(),
    password: passwordInput.value
  };
  
  if (isRegistering) {
    payload.name = nameInput.value.trim();
  }

  submitBtn.disabled = true;
  submitBtn.textContent = isRegistering ? 'Creating account…' : 'Signing in…';
  modeToggle.disabled = true;

  try {
    const endpoint = isRegistering ? '/api/auth/register' : '/api/auth/login';
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    
    if (!response.ok) {
      const detail = Array.isArray(data.detail)
        ? data.detail.map((issue) => issue.msg).join(' ')
        : data.detail;
      throw new Error(detail || 'Request failed');
    }

    if (isRegistering) {
      toggleAuthMode(); // Switch back to login mode
      showError('Account created. You can now sign in.', true);
    } else {
      // Login successful - redirect to dashboard
      window.location.href = '/dashboard';
    }
  } catch (error) {
    showError(error.message || 'Unable to complete request. Please try again.');
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = isRegistering ? 'Create account' : 'Sign in';
    modeToggle.disabled = false;
  }
});

// Password visibility toggle
const togglePasswordBtn = document.getElementById('toggle-password');
const eyeIcon = document.getElementById('eye-icon');
const eyeOffIcon = document.getElementById('eye-off-icon');

togglePasswordBtn?.addEventListener('click', () => {
  const type = passwordInput.getAttribute('type') === 'password' ? 'text' : 'password';
  passwordInput.setAttribute('type', type);
  eyeIcon.style.display = type === 'password' ? 'block' : 'none';
  eyeOffIcon.style.display = type === 'password' ? 'none' : 'block';
  togglePasswordBtn.setAttribute('aria-label', type === 'password' ? 'Show password' : 'Hide password');
  togglePasswordBtn.setAttribute('aria-pressed', type === 'text' ? 'true' : 'false');
});

[emailInput, passwordInput, nameInput].forEach((input) => {
  input?.addEventListener('input', clearError);
});
