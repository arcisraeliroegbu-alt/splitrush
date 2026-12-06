// Shared browser helpers for Settings and the Withdraw window (design/WITHDRAWALS.md rule 3: one
// payout-account backend; this is the one client for it). Exposes window.SplitRushFlow:
//   api(url, method, body, headers)      JSON request with CSRF; errors carry { code, status, fieldErrors }
//   clearErrors / showError / fieldError form error display
//   busy(button, work)                   disables a button while a request runs
//   confirmIt(form, purpose, method)     "Confirm it's you": password and/or emailed code -> a grant
//                                        (HttpOnly cookie set by the server; nothing is kept here)
//   wireConfirmBlocks(scope)             Send-code buttons and code fields inside [data-confirm-block]
//   bankPicker(select, search, onError)  the server's bank list with a search box
// Nothing sensitive is stored: PINs, passwords, codes and account numbers stay in the open form only.
(() => {
  const csrfToken = () => document.cookie.split('; ').find((row) => row.startsWith('csrf_token='))?.split('=')[1] || '';
  const GENERIC = 'Something went wrong. Please try again.';

  async function api(url, method = 'GET', body, headers = {}) {
    let response;
    try {
      response = await fetch(url, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(method !== 'GET' ? { 'X-CSRF-Token': csrfToken() } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw Object.assign(new Error(GENERIC), { code: 'NETWORK' });
    }
    const data = await response.json().catch(() => null);
    if (response.status === 403 && data && data.code === 'EMAIL_NOT_VERIFIED') {
      window.location.assign(`/home/verify-email?next=${encodeURIComponent(window.location.pathname)}`);
    }
    if (response.status === 401) {
      window.location.assign(`/?auth=login&next=${encodeURIComponent(window.location.pathname)}`);
      throw Object.assign(new Error('Please sign in again.'), { code: 'SIGNED_OUT' });
    }
    if (!response.ok) {
      const fieldErrors = (data && data.details && data.details.fieldErrors) || {};
      // Deliberate server errors (with a code) are written for members, 5xx included ("try again in a
      // few minutes"); unexpected ones (INTERNAL, or no JSON) get the generic text.
      const deliberate = data && data.error && data.code && data.code !== 'INTERNAL';
      const message = deliberate || (response.status < 500 && data && data.error) ? data.error : GENERIC;
      throw Object.assign(new Error(message === 'Validation failed' ? 'Please check the highlighted fields.' : message), {
        code: data && data.code, status: response.status, fieldErrors,
      });
    }
    return data;
  }

  function clearErrors(scope) {
    scope.querySelectorAll('[data-field-error], [data-form-error]').forEach((el) => { el.textContent = ''; });
    scope.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
  }
  function showError(form, error) {
    const fields = error.fieldErrors || {};
    let first = null;
    Object.entries(fields).forEach(([name, messages]) => {
      const slot = form.querySelector(`[data-field-error="${name}"]`);
      const input = form.querySelector(`[name="${name}"]`);
      if (slot) slot.textContent = [].concat(messages)[0] || '';
      if (input) { input.setAttribute('aria-invalid', 'true'); first = first || input; }
    });
    const slot = form.querySelector('[data-form-error]');
    if (slot && !(Object.keys(fields).length && error.message === 'Please check the highlighted fields.')) slot.textContent = error.message;
    if (error.code === 'WRONG_PASSWORD') {
      const pwd = form.querySelector('input[type="password"]');
      if (pwd) { pwd.setAttribute('aria-invalid', 'true'); pwd.value = ''; first = pwd; }
    }
    if (first) first.focus();
  }
  function fieldError(form, name, message) {
    const slot = form.querySelector(`[data-field-error="${name}"]`);
    const input = form.querySelector(`[name="${name}"]`);
    if (slot) slot.textContent = message;
    if (input) { input.setAttribute('aria-invalid', 'true'); input.focus(); }
    return false;
  }
  async function busy(button, work) {
    if (!button || button.disabled) return;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try { await work(); } finally { button.disabled = false; button.removeAttribute('aria-busy'); }
  }

  // "Confirm it's you" (Part 4C). method comes from the server: 'password' or 'email_code'. A PIN reset
  // on an account with a password needs both (§4A.4): the form then has both fields.
  async function confirmIt(form, purpose, method) {
    const body = { purpose };
    const needsPassword = method === 'password';
    const needsCode = method !== 'password' || purpose === 'pin_reset';
    if (needsPassword) {
      if (!form.password || !form.password.value) { fieldError(form, 'password', 'Enter your password.'); return false; }
      body.password = form.password.value;
    }
    if (needsCode) {
      if (!form.code || !/^\d{6}$/.test(form.code.value)) { fieldError(form, 'code', 'Enter the 6-digit code from the email.'); return false; }
      body.code = form.code.value;
    }
    try {
      await api('/api/settings/confirm', 'POST', body);
      return true;
    } catch (error) {
      if (error.code === 'WRONG_PASSWORD') { form.password.value = ''; fieldError(form, 'password', error.message); }
      else if (['WRONG_CODE', 'CODE_EXPIRED'].includes(error.code)) { form.code.value = ''; fieldError(form, 'code', error.message); }
      else showError(form, error);
      return false;
    }
  }

  function wireConfirmBlocks(scope) {
    scope.querySelectorAll('[data-confirm-block] [data-send-code]').forEach((button) => {
      if (button.dataset.wired) return;
      button.dataset.wired = '1';
      const block = button.closest('[data-confirm-block]');
      button.addEventListener('click', () => busy(button, async () => {
        const status = block.querySelector('[data-code-status]');
        try {
          const result = await api('/api/settings/confirm/code', 'POST', { purpose: block.dataset.purpose });
          status.textContent = result.message;
          button.textContent = 'Send a new code';
          block.querySelector('[name="code"]').focus();
        } catch (error) { status.textContent = ''; fieldError(block.closest('form'), 'code', error.message); }
      }));
    });
    scope.querySelectorAll('[data-confirm-block] [name="code"]').forEach((input) => {
      input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, 6); });
    });
  }

  // The bank list comes from our server (cached there); filtered as the user types.
  function bankPicker(select, search, onError) {
    let banks = null;
    function render() {
      const query = search.value.trim().toLowerCase();
      const current = select.value;
      const shown = (banks || []).filter((b) => b.name.toLowerCase().includes(query));
      select.replaceChildren(...shown.map((b) => new Option(b.name, b.code, false, b.code === current)));
      if (!shown.length) select.append(new Option('No bank matches your search', ''));
      // Searching only filters; when exactly one bank is left, choose it (and tell listeners).
      if (query && shown.length === 1 && select.value !== shown[0].code) {
        select.value = shown[0].code;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    search.addEventListener('input', render);
    return {
      async load() {
        if (banks) { render(); return; }
        try { banks = await api('/api/wallet/banks'); render(); } catch {
          select.replaceChildren(new Option('Banks could not be loaded', ''));
          if (onError) onError("We couldn't load the bank list. Close this and try again.");
        }
      },
      reset() { search.value = ''; render(); },
    };
  }

  window.SplitRushFlow = { api, clearErrors, showError, fieldError, busy, confirmIt, wireConfirmBlocks, bankPicker };
})();
