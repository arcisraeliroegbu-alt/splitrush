// Contact page form: sends POST /api/contact with the CSRF header and shows the server's field
// errors next to each field. The server validates everything; this only helps people fix typos.
(() => {
  const form = document.querySelector('[data-contact-form]');
  if (!form) return;
  const status = form.querySelector('[data-contact-status]');
  const button = form.querySelector('button[type="submit"]');
  const csrfToken = () => decodeURIComponent(document.cookie.split('; ').find((c) => c.startsWith('csrf_token='))?.split('=')[1] || '');
  const FIELDS = ['fullName', 'email', 'category', 'subject', 'message', 'reference'];

  const setStatus = (message, state) => {
    status.textContent = message;
    if (state) status.dataset.state = state; else delete status.dataset.state;
  };
  const setError = (name, message) => {
    const input = form.elements[name];
    const slot = form.querySelector(`[data-error-for="${name}"]`);
    if (slot) slot.textContent = message || '';
    if (input) {
      if (message) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
    }
  };
  const clearErrors = () => FIELDS.forEach((name) => setError(name, ''));

  FIELDS.forEach((name) => {
    const input = form.elements[name];
    if (input) input.addEventListener('input', () => setError(name, ''));
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors();
    setStatus('');
    const payload = {};
    FIELDS.forEach((name) => { payload[name] = String(form.elements[name].value || '').trim(); });
    if (!payload.reference) delete payload.reference;
    payload.website = form.elements.website.value;
    payload.formToken = form.elements.formToken.value;

    button.disabled = true;
    setStatus('Sending…');
    try {
      const response = await fetch('/api/contact', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': csrfToken() },
        body: JSON.stringify(payload),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const fieldErrors = (body.details && body.details.fieldErrors) || {};
        let first = null;
        Object.entries(fieldErrors).forEach(([name, messages]) => {
          setError(name, messages[0]);
          if (!first && form.elements[name]) first = form.elements[name];
        });
        if (first) first.focus();
        setStatus(first ? 'Please check the highlighted fields.' : (body.error || 'Your message could not be sent. Please try again.'));
        button.disabled = false;
        return;
      }
      form.reset();
      setStatus(body.message || 'Your message has been sent.', 'success');
      // The form stays disabled after a successful send; reload the page to send another.
    } catch {
      setStatus('Your message could not be sent. Check your connection and try again.');
      button.disabled = false;
    }
  });
})();
