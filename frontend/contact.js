'use strict';

const contactForm = document.getElementById('contact-form');

contactForm?.addEventListener('submit', async (event) => {
  event.preventDefault();

  const submitButton = document.getElementById('submit-btn');
  const loading = document.getElementById('loading');
  const successMessage = document.getElementById('success-message');
  const errorMessage = document.getElementById('error-message');

  successMessage.textContent = '';
  successMessage.style.display = 'none';
  errorMessage.textContent = '';
  errorMessage.style.display = 'none';
  submitButton.disabled = true;
  loading.classList.add('active');

  const payload = Object.fromEntries(new FormData(contactForm));

  try {
    const response = await fetch('/api/contact', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.detail || 'Your message could not be sent. Please try again.');
    successMessage.textContent = result.detail;
    successMessage.style.display = 'block';
    contactForm.reset();
  } catch (error) {
    errorMessage.textContent = error.message || 'Your message could not be sent. Please try again.';
    errorMessage.style.display = 'block';
  } finally {
    submitButton.disabled = false;
    loading.classList.remove('active');
  }
});
