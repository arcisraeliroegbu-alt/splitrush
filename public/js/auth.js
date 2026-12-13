(() => {
  const dialog = document.getElementById('auth');
  if (!dialog) return;

  const views = [...dialog.querySelectorAll('[data-auth-view]')];
  const closeButton = dialog.querySelector('[data-auth-close]');
  let mode = 'signup';
  let closeTimer;
  let backdropPressed = false;
  let authSucceeded = false;

  // A listing the visitor tried to join before logging in. Only a UUID is ever stored or used, and
  // the return destination is built here (/subscriptions/<id>), never taken from the URL.
  const PENDING_JOIN_KEY = 'splitrush:pending-join';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  // A signed-in page to return to after login (?next=, set by the server when a page needed login).
  // Same rule as src/utils/returnPath.js: SplitRush /home or /admin paths only, never another site.
  const SAFE_RETURN_PATH = /^\/(home|admin)(\/[A-Za-z0-9_-]+)*\/?(\?[A-Za-z0-9_=&%.-]*)?$/;
  let returnTo = null;
  const pendingJoin = {
    get() {
      try {
        const value = window.sessionStorage.getItem(PENDING_JOIN_KEY);
        return value && UUID.test(value) ? value : null;
      } catch { return null; }
    },
    set(value) {
      if (!UUID.test(String(value || ''))) return;
      try { window.sessionStorage.setItem(PENDING_JOIN_KEY, value); } catch { /* unavailable */ }
    },
    clear() {
      try { window.sessionStorage.removeItem(PENDING_JOIN_KEY); } catch { /* unavailable */ }
    },
  };

  function currentStatus() {
    return dialog.querySelector(`[data-auth-view="${mode}"] [data-auth-status]`);
  }

  function showStatus(message, state) {
    const status = currentStatus();
    if (!status) return;
    status.textContent = message;
    if (state) status.dataset.state = state;
    else delete status.dataset.state;
  }

  function setMode(next) {
    if (!['signup', 'login', 'forgot'].includes(next)) return;
    mode = next;
    dialog.dataset.mode = mode;
    dialog.setAttribute('aria-labelledby', `${mode}-title`);
    const join = pendingJoin.get();
    dialog.querySelectorAll('[data-google-auth]').forEach((link) => {
      link.href = `/api/auth/google?mode=${mode === 'login' ? 'login' : 'signup'}${join ? `&join=${join}` : ''}${returnTo ? `&next=${encodeURIComponent(returnTo)}` : ''}`;
    });
    views.forEach((view) => {
      view.hidden = view.dataset.authView !== mode;
    });
    dialog.querySelectorAll('[data-auth-status]').forEach((status) => {
      status.textContent = '';
      delete status.dataset.state;
    });
    dialog.querySelectorAll('[aria-invalid="true"]').forEach((field) => field.removeAttribute('aria-invalid'));
    // Live hints start hidden; each appears once its field is typed in (see liveHint below).
    dialog.querySelectorAll('[data-live-hint]').forEach((hint) => { delete hint.dataset.state; hint.hidden = true; });
    window.requestAnimationFrame(() => {
      dialog.querySelector(`[data-auth-view="${mode}"] input`)?.focus({ preventScroll: true });
    });
  }

  function openDialog(next) {
    setMode(next);
    if (!dialog.open) dialog.showModal();
    dialog.classList.remove('is-closing');
    document.body.classList.add('is-locked');
  }

  function closeDialog() {
    if (!dialog.open || closeTimer) return;
    // Dismissing login (close button, Escape, backdrop) abandons a pending join: checkout never starts.
    if (!authSucceeded) pendingJoin.clear();
    dialog.classList.add('is-closing');
    closeTimer = window.setTimeout(() => {
      if (dialog.open) dialog.close();
      dialog.classList.remove('is-closing');
      closeTimer = undefined;
    }, 200);
  }

  document.querySelectorAll('[data-auth]').forEach((trigger) => {
    trigger.addEventListener('click', (event) => {
      event.preventDefault();
      openDialog(trigger.dataset.auth);
    });
  });

  dialog.querySelectorAll('[data-auth-switch]').forEach((trigger) => {
    trigger.addEventListener('click', () => setMode(trigger.dataset.authSwitch));
  });

  dialog.querySelector('[data-auth-forgot]')?.addEventListener('click', () => setMode('forgot'));
  closeButton?.addEventListener('click', closeDialog);
  // Closing the login dialog without signing in abandons the join: checkout never starts by itself.
  dialog.addEventListener('close', () => {
    if (!authSucceeded) pendingJoin.clear();
  });
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeDialog();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && dialog.open) {
      event.preventDefault();
      closeDialog();
    }
  }, true);
  dialog.addEventListener('mousedown', (event) => {
    backdropPressed = event.target === dialog;
  });
  dialog.addEventListener('mouseup', (event) => {
    if (backdropPressed && event.target === dialog) closeDialog();
    backdropPressed = false;
  });
  dialog.addEventListener('mouseleave', () => {
    backdropPressed = false;
  });
  dialog.addEventListener('close', () => {
    window.clearTimeout(closeTimer);
    closeTimer = undefined;
    dialog.classList.remove('is-closing');
    document.body.classList.remove('is-locked');
  });

  dialog.querySelectorAll('[data-password-toggle]').forEach((toggle) => {
    toggle.addEventListener('click', () => {
      const input = document.getElementById(toggle.getAttribute('aria-controls'));
      if (!input) return;
      const revealing = input.type === 'password';
      input.type = revealing ? 'text' : 'password';
      toggle.textContent = revealing ? 'Hide' : 'Show';
      toggle.setAttribute('aria-label', `${revealing ? 'Hide' : 'Show'} password`);
      toggle.setAttribute('aria-pressed', String(revealing));
    });
  });

  function csrfToken() {
    return document.cookie
      .split('; ')
      .find((cookie) => cookie.startsWith('csrf_token='))
      ?.split('=')[1] || '';
  }

  async function ensureCsrfToken(refresh = false) {
    const currentToken = csrfToken();
    if (currentToken && !refresh) return currentToken;

    const endpoint = refresh ? '/api/auth/csrf?refresh=1' : '/api/auth/csrf';
    const response = await fetch(endpoint, { credentials: 'same-origin', cache: 'no-store' });
    const body = await responseBody(response);
    if (!response.ok) throw new Error(errorMessage(body));
    const token = csrfToken();
    if (!token) throw new Error('Unable to secure this request. Please reload and try again.');
    return token;
  }

  async function responseBody(response) {
    try {
      const body = await response.text();
      try {
        const parsed = JSON.parse(body);
        return parsed && typeof parsed === 'object' ? parsed : { message: String(parsed || '') };
      } catch {
        return { message: body };
      }
    } catch {
      return {};
    }
  }

  function errorMessage(body = {}) {
    const fieldErrors = body.details?.fieldErrors;
    const firstFieldEntry = fieldErrors && Object.entries(fieldErrors)
      .find(([, messages]) => Array.isArray(messages) && messages.length);
    const firstFieldError = firstFieldEntry && firstFieldEntry[1][0];
    const message = typeof body.message === 'string' ? body.message : body.message?.error;
    return firstFieldError || body.error || message || 'Something went wrong. Please try again.';
  }

  function markInvalidField(form, body) {
    const fieldErrors = body.details?.fieldErrors;
    const firstFieldEntry = fieldErrors && Object.entries(fieldErrors)
      .find(([, messages]) => Array.isArray(messages) && messages.length);
    if (!firstFieldEntry) return;
    const field = Array.from(form.elements).find((element) => element.name === firstFieldEntry[0]);
    field?.setAttribute('aria-invalid', 'true');
  }

  async function sendAuthRequest(endpoint, values) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await ensureCsrfToken(attempt === 1);
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        body: JSON.stringify(values),
      });
      const body = await responseBody(response);
      if (response.status === 403 && body.error === 'Invalid CSRF token' && attempt === 0) continue;
      return { response, body };
    }
    throw new Error('Unable to secure this request. Please reload and try again.');
  }

  dialog.querySelectorAll('[data-auth-form]').forEach((form) => {
    form.addEventListener('input', (event) => event.target.removeAttribute('aria-invalid'));
    form.addEventListener('change', (event) => event.target.removeAttribute('aria-invalid'));
    // Live hints: a field whose hint has [data-live-hint] is checked as the member types, against the
    // rules already on the input (minlength, maxlength, pattern), so there is one set of rules, not two.
    // Hidden until the member starts typing in that field (the form opens clean); then it stays, updating
    // live: empty = normal, breaks the rule = red, meets it = green. The server still checks everything
    // (including "too easy to guess", which only it can judge).
    const liveHint = (input, typed) => {
      const hint = input.getAttribute('aria-describedby') && document.getElementById(input.getAttribute('aria-describedby'));
      if (!hint || !hint.hasAttribute('data-live-hint')) return;
      if (typed) hint.hidden = false;
      if (hint.hidden) return;                     // not typed in yet: no hint, no error
      if (!input.value) {
        delete hint.dataset.state;
        input.removeAttribute('aria-invalid');
        return;
      }
      // Browsers only report minlength/maxlength for some kinds of typing, so the lengths are read here too.
      const { length } = input.value;
      const valid = input.checkValidity()
        && (input.minLength < 0 || length >= input.minLength)
        && (input.maxLength < 0 || length <= input.maxLength);
      hint.dataset.state = valid ? 'ok' : 'error';
      if (valid) input.removeAttribute('aria-invalid');
      else input.setAttribute('aria-invalid', 'true');
    };
    form.addEventListener('input', (event) => liveHint(event.target, true));
    form.addEventListener('change', (event) => liveHint(event.target, false));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;

      const formMode = form.dataset.authForm;
      const submit = form.querySelector('[type="submit"]');
      const originalLabel = submit.textContent;
      const status = form.querySelector('[data-auth-status]');
      submit.disabled = true;
      submit.classList.add('is-loading');
      submit.setAttribute('aria-busy', 'true');
      status.textContent = formMode === 'login' ? 'Signing in…' : formMode === 'forgot' ? 'Sending request…' : 'Creating your account…';
      status.dataset.state = '';

      const values = Object.fromEntries(new FormData(form).entries());
      if (formMode === 'signup') {
        const nationalNumber = normalizeNigerianPhone(values.phone);
        values.phone = `+234${nationalNumber}`;
        values.acceptTerms = values.acceptTerms === 'true';
      }
      const endpoint = {
        signup: '/api/auth/register',
        login: '/api/auth/login',
        forgot: '/api/auth/password-reset/request',
      }[formMode];

      try {
        const { response, body } = await sendAuthRequest(endpoint, values);
        if (!response.ok) {
          markInvalidField(form, body);
          throw new Error(errorMessage(body));
        }

        if (formMode === 'signup' || formMode === 'login') {
          // A customer who started joining comes back to Explore with that listing's details open.
          const join = pendingJoin.get();
          status.textContent = formMode === 'signup'
            ? (join ? 'Account created. Taking you back to the subscription…' : 'Account created. Taking you to your dashboard…')
            : 'Signed in. Redirecting…';
          status.dataset.state = 'success';
          authSucceeded = true;
          pendingJoin.clear();
          const next = join ? `/home/explore?listing=${join}` : (returnTo || '/home');
          window.setTimeout(() => window.location.assign(next), 350);
          return;
        }

        status.textContent = body.message || 'If an account exists for that email, a reset link will be sent.';
        status.dataset.state = 'success';
        form.reset();
      } catch (error) {
        status.textContent = error.message || 'Unable to complete that request. Please try again.';
        status.dataset.state = 'error';
      } finally {
        if (status.dataset.state !== 'success' || formMode === 'forgot') {
          submit.disabled = false;
          submit.classList.remove('is-loading');
          submit.removeAttribute('aria-busy');
          submit.textContent = originalLabel;
        }
      }
    });

    function normalizeNigerianPhone(value) {
      let digits = String(value || '').replace(/\D/g, '');
      if (digits.startsWith('234')) digits = digits.slice(3);
      if (digits.startsWith('0')) digits = digits.slice(1);
      return digits.slice(0, 10);
    }

    dialog.querySelector('#auth-phone')?.addEventListener('input', (event) => {
      event.target.value = normalizeNigerianPhone(event.target.value);
      event.target.removeAttribute('aria-invalid');
    });
  });

  const query = new URLSearchParams(window.location.search);
  const authError = query.get('auth_error');
  if (authError) {
    const messages = {
      google_unavailable: 'Google sign-in is not configured yet. Use email and password instead.',
      google_cancelled: 'Google sign-in was cancelled.',
      google_account_inactive: 'This account is currently unavailable. Please contact support.',
      google_failed: 'Google sign-in could not be completed. Please try again.',
    };
    openDialog(query.get('auth_mode') === 'login' ? 'login' : 'signup');
    showStatus(messages[authError] || messages.google_failed, 'error');
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.hash}`);
  } else if (query.get('auth') === 'login' || query.get('auth') === 'signup') {
    // /?auth=login&join=<listing-id>: sent here by "Join" while signed out.
    if (query.get('join')) pendingJoin.set(query.get('join'));
    // /?auth=login&next=/home/...: a signed-in page (e.g. from an email link) needed a login first.
    const nextPath = query.get('next');
    if (nextPath && nextPath.length <= 300 && SAFE_RETURN_PATH.test(nextPath)) returnTo = nextPath;
    openDialog(query.get('auth'));
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.hash}`);
  }
})();
