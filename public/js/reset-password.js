(() => {
  const form = document.querySelector('[data-reset-form]');
  if (!form) return;

  const password = form.querySelector('input[name="password"]');
  const toggle = form.querySelector('[data-reset-toggle]');
  const submit = form.querySelector('[type="submit"]');
  const status = form.querySelector('[data-reset-status]');

  toggle.addEventListener('click', () => {
    const revealing = password.type === 'password';
    password.type = revealing ? 'text' : 'password';
    toggle.textContent = revealing ? 'Hide' : 'Show';
    toggle.setAttribute('aria-label', `${revealing ? 'Hide' : 'Show'} password`);
    toggle.setAttribute('aria-pressed', String(revealing));
  });

  function getCsrfToken() {
    return document.cookie
      .split('; ')
      .find((cookie) => cookie.startsWith('csrf_token='))
      ?.split('=')[1] || '';
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;

    submit.disabled = true;
    submit.classList.add('is-loading');
    submit.setAttribute('aria-busy', 'true');
    status.textContent = 'Updating password…';
    delete status.dataset.state;

    try {
      const response = await fetch('/api/auth/password-reset/complete', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': getCsrfToken() },
        body: JSON.stringify({ token: form.dataset.token, password: password.value }),
      });
      let body = {};
      try {
        body = await response.json();
      } catch {
        body = {};
      }
      if (!response.ok) throw new Error(body.error || body.message || 'Unable to update your password.');
      status.textContent = body.message || 'Password updated. You can now sign in.';
      status.dataset.state = 'success';
      window.setTimeout(() => window.location.assign('/?auth=login'), 1200);
    } catch (error) {
      status.textContent = error.message || 'Unable to update your password.';
      status.dataset.state = 'error';
      submit.disabled = false;
      submit.classList.remove('is-loading');
      submit.removeAttribute('aria-busy');
    }
  });
})();
