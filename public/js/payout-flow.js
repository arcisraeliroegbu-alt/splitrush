// Shared browser helpers for Settings and the Withdraw window (design/WITHDRAWALS.md rule 3: one
// payout-account backend; this is the one client for it). Exposes window.SplitRushFlow:
//   api(url, method, body, headers)      JSON request with CSRF; errors carry { code, status, fieldErrors }
//   clearErrors / showError / fieldError form error display
//   busy(button, work)                   disables a button while a request runs
//   confirmIt(form, purpose, method)     "Confirm it's you": password and/or emailed code -> a grant
//                                        (HttpOnly cookie set by the server; nothing is kept here)
//   wireConfirmBlocks(scope)             Send-code buttons and code fields inside [data-confirm-block]
//   bankPicker({input,list,value}, onError)  bank search field with an overlay dropdown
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

  // Bank field: a search box with an overlay dropdown (combobox). The bank list comes from our server
  // (cached there). Typing filters it; choosing a bank fills the box with its name, closes the list and
  // sets the hidden `value` input (the form's bankCode), firing 'change' on it so the account lookup runs.
  // The list floats over the form (absolutely positioned), so nothing below it moves.
  //   bankPicker({ input, list, value }, onError) -> { load(), reset() }
  const MAX_SHOWN = 50;
  function bankPicker({ input, list, value }, onError) {
    let banks = null;
    let shown = [];
    let active = -1;
    const chosenName = () => (banks || []).find((b) => b.code === value.value)?.name || '';
    function setValue(code) {
      if (value.value === code) return;
      value.value = code;
      value.dispatchEvent(new Event('change', { bubbles: true }));
    }
    function close() {
      list.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      active = -1;
    }
    function highlight(index) {
      active = index;
      list.querySelectorAll('[role="option"]').forEach((li, i) => li.setAttribute('aria-selected', String(i === index)));
      const li = list.children[index];
      if (li && li.id) { input.setAttribute('aria-activedescendant', li.id); li.scrollIntoView({ block: 'nearest' }); }
    }
    function render() {
      const query = input.value.trim().toLowerCase();
      if (!banks) {
        list.replaceChildren(Object.assign(document.createElement('li'), { className: 'bank-combo__empty', textContent: 'Loading banks…' }));
      } else {
        const all = banks.filter((b) => b.name.toLowerCase().includes(query));
        shown = all.slice(0, MAX_SHOWN);
        const items = shown.map((b, i) => {
          const li = document.createElement('li');
          li.id = `${list.id}-opt-${i}`;
          li.className = 'bank-combo__option';
          li.setAttribute('role', 'option');
          li.setAttribute('aria-selected', 'false');
          li.dataset.code = b.code;
          li.textContent = b.name;
          return li;
        });
        if (!shown.length) items.push(Object.assign(document.createElement('li'), { className: 'bank-combo__empty', textContent: 'No bank matches your search' }));
        else if (all.length > shown.length) items.push(Object.assign(document.createElement('li'), { className: 'bank-combo__empty', textContent: 'Keep typing to see more banks' }));
        list.replaceChildren(...items);
      }
      active = -1;
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
    }
    function choose(index) {
      const bank = shown[index];
      if (!bank) return;
      input.value = bank.name;
      setValue(bank.code);
      close();
    }
    // Opens when the member clicks or types (not when the step focuses the field for them).
    input.addEventListener('click', () => { if (list.hidden) { input.select(); render(); } });
    input.addEventListener('input', () => {
      if (value.value && input.value !== chosenName()) setValue('');      // editing the name clears the choice
      render();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') { event.preventDefault(); if (list.hidden) render(); highlight(Math.min(active + 1, shown.length - 1)); } else if (event.key === 'ArrowUp') { event.preventDefault(); highlight(Math.max(active - 1, 0)); } else if (event.key === 'Enter' && !list.hidden) {
        event.preventDefault();                                            // never submit the form from here
        choose(active >= 0 ? active : (shown.length === 1 ? 0 : -1));
      } else if (event.key === 'Escape' && !list.hidden) {
        event.preventDefault(); event.stopPropagation();                   // close the list, not the dialog
        close();
      } else if (event.key === 'Tab') close();
    });
    // mousedown (not click) so the choice lands before the input loses focus.
    list.addEventListener('mousedown', (event) => {
      const li = event.target.closest('[role="option"]');
      if (!li) return;
      event.preventDefault();
      choose(shown.findIndex((b) => b.code === li.dataset.code));
    });
    input.addEventListener('blur', () => {
      close();
      if (value.value) input.value = chosenName();                         // show the chosen bank again
    });
    return {
      async load() {
        if (banks) return;
        try { banks = await api('/api/wallet/banks'); if (!list.hidden) render(); } catch {
          if (onError) onError("We couldn't load the bank list. Close this and try again.");
        }
      },
      reset() { input.value = ''; setValue(''); close(); },
    };
  }

  window.SplitRushFlow = { api, clearErrors, showError, fieldError, busy, confirmIt, wireConfirmBlocks, bankPicker };
})();
