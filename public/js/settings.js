// Settings (/home/settings menu and /home/settings/<section> pages). Collects input and shows the server's answers; every rule is
// checked on the server (/api/settings/*). Nothing sensitive is stored in the browser: the account
// number and passwords live only in the open dialog and are cleared when it closes.
(() => {
  const root = document.querySelector('[data-settings]');
  if (!root) return;
  const csrfToken = () => document.cookie.split('; ').find((row) => row.startsWith('csrf_token='))?.split('=')[1] || '';
  const FLASH_KEY = 'splitrush:settings-flash';
  const GENERIC = 'Something went wrong. Please try again.';

  // ---- Requests --------------------------------------------------------------------------------
  async function api(url, method = 'GET', body) {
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
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw Object.assign(new Error(GENERIC), { code: 'NETWORK' });
    }
    const data = await response.json().catch(() => null);
    if (response.status === 401) {
      window.location.assign(`/?auth=login&next=${encodeURIComponent(window.location.pathname)}`);
      throw Object.assign(new Error('Please sign in again.'), { code: 'SIGNED_OUT' });
    }
    if (!response.ok) {
      const fieldErrors = (data && data.details && data.details.fieldErrors) || {};
      const message = response.status >= 500 ? GENERIC : ((data && data.error) || GENERIC);
      throw Object.assign(new Error(message === 'Validation failed' ? 'Please check the highlighted fields.' : message), {
        code: data && data.code, status: response.status, fieldErrors,
      });
    }
    return data;
  }

  // ---- Toast and flash (a message shown after the page reloads) ---------------------------------
  const toastEl = root.querySelector('[data-toast]');
  let toastTimer;
  function toast(message, isError = false) {
    toastEl.textContent = message;
    toastEl.classList.toggle('is-error', isError);
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 6000);
  }
  function reloadWith(message) {
    try { sessionStorage.setItem(FLASH_KEY, message); } catch { /* storage blocked: reload without it */ }
    window.location.reload();
  }
  try {
    const flash = sessionStorage.getItem(FLASH_KEY);
    if (flash) { sessionStorage.removeItem(FLASH_KEY); toast(flash); }
  } catch { /* storage blocked */ }

  // ---- Dialogs -----------------------------------------------------------------------------------
  let lastTrigger = null;
  const dialogs = {};
  document.querySelectorAll('[data-dialog]').forEach((dialog) => {
    dialogs[dialog.dataset.dialog] = dialog;
    dialog.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', () => dialog.close()));
    dialog.addEventListener('close', () => {
      dialog.querySelectorAll('input[type="password"], [name="accountNumber"], [name="code"]').forEach((input) => { input.value = ''; });
      if (lastTrigger && document.contains(lastTrigger)) lastTrigger.focus();
    });
  });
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
  // Disables the submit button while a request runs (no double submits).
  async function busy(button, work) {
    if (button.disabled) return;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try { await work(); } finally { button.disabled = false; button.removeAttribute('aria-busy'); }
  }
  function openDialog(name, trigger) {
    const dialog = dialogs[name];
    if (!dialog) return;
    lastTrigger = trigger || null;
    dialog.querySelectorAll('form').forEach((form) => { if (name !== 'profile') form.reset(); clearErrors(form); });
    if (name === 'payout') payout.start();
    if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
    const first = dialog.querySelector('form:not([hidden]) input:not([type="hidden"]), form:not([hidden]) select, form:not([hidden]) [type="submit"]');
    if (first) first.focus();
  }
  root.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-open]');
    if (trigger) openDialog(trigger.dataset.open, trigger);
  });

  // ---- Profile -----------------------------------------------------------------------------------
  const profileForm = document.querySelector('[data-form="profile"]');
  if (profileForm) profileForm.addEventListener('submit', (event) => {
    event.preventDefault();
    clearErrors(profileForm);
    const displayName = profileForm.displayName.value.trim().replace(/\s+/g, ' ');
    if (displayName.length < 2 || displayName.length > 50) return fieldError(profileForm, 'displayName', 'Your display name must be 2 to 50 characters.');
    return busy(profileForm.querySelector('[type="submit"]'), async () => {
      try {
        const result = await api('/api/settings/profile', 'PATCH', { displayName });
        root.querySelector('[data-display-name]').textContent = result.displayName;
        profileForm.displayName.value = result.displayName;
        dialogs.profile.close();
        toast(result.message);
      } catch (error) {
        if (error.code === 'NAME_INVALID') fieldError(profileForm, 'displayName', error.message); else showError(profileForm, error);
      }
    });
  });

  // ---- Email ---------------------------------------------------------------------------------------
  const emailForm = document.querySelector('[data-form="email"]');
  if (emailForm) {
    emailForm.addEventListener('submit', (event) => {
      event.preventDefault();
      clearErrors(emailForm);
      const newEmail = emailForm.newEmail.value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) return fieldError(emailForm, 'newEmail', 'Enter a valid email address.');
      if (!emailForm.password.value) return fieldError(emailForm, 'password', 'Enter your current password.');
      return busy(emailForm.querySelector('[type="submit"]'), async () => {
        try {
          const result = await api('/api/settings/email/change', 'POST', { newEmail, password: emailForm.password.value });
          reloadWith(result.message);
        } catch (error) {
          if (error.code === 'EMAIL_IN_USE' || error.code === 'SAME_EMAIL') fieldError(emailForm, 'newEmail', error.message);
          else if (error.code === 'WRONG_PASSWORD') { emailForm.password.value = ''; fieldError(emailForm, 'password', error.message); }
          else showError(emailForm, error);
        }
      });
    });
  }
  const cancelEmail = root.querySelector('[data-cancel-email]');
  if (cancelEmail) {
    cancelEmail.addEventListener('click', () => busy(cancelEmail, async () => {
      try { reloadWith((await api('/api/settings/email/cancel', 'POST', {})).message); } catch (error) { toast(error.message, true); }
    }));
  }
  const resend = root.querySelector('[data-resend-verification]');
  if (resend) {
    resend.addEventListener('click', () => busy(resend, async () => {
      try { toast((await api('/api/auth/resend-verification', 'POST', {})).message); } catch (error) { toast(error.message, true); }
    }));
  }
  // Google-only accounts: the existing "forgot password" email adds a password.
  const addPassword = root.querySelector('[data-add-password]');
  if (addPassword) {
    addPassword.addEventListener('click', () => busy(addPassword, async () => {
      try {
        await api('/api/auth/password-reset/request', 'POST', { email: root.dataset.email });
        toast('Check your email for a link to add a password. It expires in 30 minutes.');
      } catch (error) { toast(error.message, true); }
    }));
  }

  // ---- Notifications (saves immediately) --------------------------------------------------------
  const reminders = root.querySelector('[data-email-reminders]');
  if (reminders) reminders.addEventListener('change', async () => {
    const wanted = reminders.checked;
    reminders.setAttribute('aria-checked', String(wanted));
    reminders.disabled = true;
    try {
      toast((await api('/api/settings/notifications', 'PATCH', { emailReminders: wanted })).message);
    } catch (error) {
      reminders.checked = !wanted;
      reminders.setAttribute('aria-checked', String(!wanted));
      toast(error.message, true);
    } finally { reminders.disabled = false; reminders.focus(); }
  });

  // ---- Password ------------------------------------------------------------------------------------
  const passwordForm = document.querySelector('[data-form="password"]');
  if (passwordForm) {
    passwordForm.addEventListener('submit', (event) => {
      event.preventDefault();
      clearErrors(passwordForm);
      const { currentPassword, newPassword, confirmPassword } = passwordForm;
      if (!currentPassword.value) return fieldError(passwordForm, 'currentPassword', 'Enter your current password.');
      if (newPassword.value.length < 10) return fieldError(passwordForm, 'newPassword', 'Password must be at least 10 characters.');
      if (newPassword.value !== confirmPassword.value) return fieldError(passwordForm, 'confirmPassword', "The new passwords don't match.");
      return busy(passwordForm.querySelector('[type="submit"]'), async () => {
        try {
          const result = await api('/api/settings/password', 'POST', {
            currentPassword: currentPassword.value, newPassword: newPassword.value, confirmPassword: confirmPassword.value,
          });
          dialogs.password.close();
          toast(result.message);
        } catch (error) {
          if (['PASSWORD_INVALID', 'PASSWORD_UNCHANGED'].includes(error.code)) fieldError(passwordForm, 'newPassword', error.message);
          else if (error.code === 'WRONG_PASSWORD') { currentPassword.value = ''; fieldError(passwordForm, 'currentPassword', error.message); }
          else showError(passwordForm, error);
        }
      });
    });
  }

  // ---- Sign out of other devices / sign out ----------------------------------------------------
  const sessionsForm = document.querySelector('[data-form="sessions"]');
  if (sessionsForm) sessionsForm.addEventListener('submit', (event) => {
    event.preventDefault();
    clearErrors(sessionsForm);
    busy(sessionsForm.querySelector('[type="submit"]'), async () => {
      try {
        const result = await api('/api/settings/sessions/revoke-others', 'POST', {});
        dialogs.sessions.close();
        toast(result.message);
      } catch (error) { showError(sessionsForm, error); }
    });
  });
  const signOut = root.querySelector('[data-sign-out]');
  if (signOut) signOut.addEventListener('click', () => busy(signOut, async () => {
    try { await api('/api/auth/logout', 'POST', {}); window.location.assign('/'); } catch (error) { toast(error.message, true); }
  }));

  // ---- "Confirm it's you" (design/WITHDRAWALS.md Part 4C) ------------------------------------------
  // The server decides the method (data-confirm-method). A correct password or emailed code gives a
  // short-lived grant (HttpOnly cookie) that the next request uses; nothing here is trusted by the server.
  const confirmMethod = root.dataset.confirmMethod;
  document.querySelectorAll('[data-confirm-block] [data-send-code]').forEach((button) => {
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
  document.querySelectorAll('[data-confirm-block] [name="code"]').forEach((input) => {
    input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, 6); });
  });
  // Returns true when confirmed; shows the error on the form otherwise.
  async function confirmIt(form, purpose) {
    const body = { purpose };
    if (confirmMethod === 'password') {
      if (!form.password.value) { fieldError(form, 'password', 'Enter your password.'); return false; }
      body.password = form.password.value;
    } else {
      if (!/^\d{6}$/.test(form.code.value)) { fieldError(form, 'code', 'Enter the 6-digit code from the email.'); return false; }
      body.code = form.code.value;
    }
    try {
      await api('/api/settings/confirm', 'POST', body);
      return true;
    } catch (error) {
      if (error.code === 'WRONG_PASSWORD') { form.password.value = ''; fieldError(form, 'password', error.message); } else if (['WRONG_CODE', 'CODE_EXPIRED'].includes(error.code)) { form.code.value = ''; fieldError(form, 'code', error.message); } else showError(form, error);
      return false;
    }
  }

  // ---- Legal name (Part 4D): first set needs no confirmation; a change needs "Confirm it's you" ----
  const legalForm = document.querySelector('[data-form="legal-name"]');
  if (legalForm) {
    legalForm.addEventListener('submit', (event) => {
      event.preventDefault();
      clearErrors(legalForm);
      const legalName = legalForm.legalName.value.trim().replace(/\s+/g, ' ');
      if (legalName.length < 2 || legalName.split(' ').length < 2) return fieldError(legalForm, 'legalName', 'Enter at least your first and last name.');
      const isChange = Boolean(legalForm.querySelector('[data-confirm-block]'));
      return busy(legalForm.querySelector('[type="submit"]'), async () => {
        if (isChange && !(await confirmIt(legalForm, 'legal_name'))) return;
        try {
          const result = await api('/api/settings/legal-name', 'PUT', { legalName });
          reloadWith(result.message);
        } catch (error) {
          if (['LEGAL_NAME_INVALID', 'LEGAL_NAME_UNCHANGED'].includes(error.code)) fieldError(legalForm, 'legalName', error.message); else showError(legalForm, error);
        }
      });
    });
  }

  // ---- Payout account: 1) bank + number, 2) the bank's account name, 3) confirm it's you ----------
  const payout = (() => {
    const dialog = dialogs.payout;
    if (!dialog) return { start() {} };
    const detailsForm = dialog.querySelector('[data-form="payout-details"]');
    const check = dialog.querySelector('[data-payout-check]');
    const confirmForm = dialog.querySelector('[data-form="payout-confirm"]');
    const stepLabel = dialog.querySelector('[data-payout-step-label]');
    const select = dialog.querySelector('[data-bank-select]');
    const search = dialog.querySelector('[data-bank-search]');
    let banks = null;
    let preview = null;

    function step(n) {
      detailsForm.hidden = n !== 1;
      check.hidden = n !== 2;
      confirmForm.hidden = n !== 3;
      stepLabel.textContent = `Step ${n} of 3`;
      const focusTarget = n === 1 ? detailsForm.accountNumber : (n === 2 ? check.querySelector('[data-payout-continue]') : (confirmForm.password || confirmForm.querySelector('[data-send-code]')));
      if (focusTarget) focusTarget.focus();
    }
    function renderBanks() {
      const query = search.value.trim().toLowerCase();
      const current = select.value;
      const shown = (banks || []).filter((b) => b.name.toLowerCase().includes(query));
      select.replaceChildren(...shown.map((b) => new Option(b.name, b.code, false, b.code === current)));
      if (!shown.length) select.append(new Option('No bank matches your search', ''));
    }
    async function loadBanks() {
      if (banks) { renderBanks(); return; }
      try {
        banks = await api('/api/wallet/banks');
        renderBanks();
      } catch {
        select.replaceChildren(new Option('Banks could not be loaded', ''));
        detailsForm.querySelector('[data-form-error]').textContent = "We couldn't load the bank list. Close this and try again.";
      }
    }
    search.addEventListener('input', renderBanks);
    detailsForm.accountNumber.addEventListener('input', () => {
      detailsForm.accountNumber.value = detailsForm.accountNumber.value.replace(/\D/g, '').slice(0, 10);
    });

    detailsForm.addEventListener('submit', (event) => {
      event.preventDefault();
      clearErrors(detailsForm);
      const bankCode = select.value;
      const accountNumber = detailsForm.accountNumber.value.trim();
      if (!bankCode) return fieldError(detailsForm, 'bankCode', 'Choose your bank.');
      if (!/^\d{10}$/.test(accountNumber)) return fieldError(detailsForm, 'accountNumber', 'Enter your 10-digit account number.');
      return busy(detailsForm.querySelector('[type="submit"]'), async () => {
        try {
          preview = await api('/api/settings/payout-account/resolve', 'POST', { bankCode, accountNumber });
          preview.bankCode = bankCode;
          check.querySelector('[data-check-bank]').textContent = preview.bankName;
          check.querySelector('[data-check-number]').textContent = preview.maskedNumber;
          check.querySelector('[data-check-name]').textContent = preview.accountName;
          const mismatch = check.querySelector('[data-check-mismatch]');
          mismatch.textContent = preview.message || '';
          mismatch.hidden = !preview.message;
          step(2);
        } catch (error) { showError(detailsForm, error); }
      });
    });
    check.querySelector('[data-payout-continue]').addEventListener('click', () => {
      confirmForm.querySelector('[data-confirm-summary]').textContent = `${preview.bankName} · ${preview.maskedNumber} · ${preview.accountName}`;
      clearErrors(confirmForm);
      step(3);
    });
    dialog.querySelectorAll('[data-payout-back]').forEach((button) => button.addEventListener('click', () => {
      step(confirmForm.hidden ? 1 : 2);
    }));
    confirmForm.addEventListener('submit', (event) => {
      event.preventDefault();
      clearErrors(confirmForm);
      return busy(confirmForm.querySelector('[type="submit"]'), async () => {
        if (!(await confirmIt(confirmForm, 'payout_account'))) return;
        try {
          const result = await api('/api/settings/payout-account', 'POST', {
            bankCode: preview.bankCode, accountNumber: detailsForm.accountNumber.value.trim(),
          });
          reloadWith(result.message);
        } catch (error) { showError(confirmForm, error); }
      });
    });
    dialog.addEventListener('close', () => { preview = null; search.value = ''; });

    return {
      start() {
        preview = null;
        search.value = '';
        step(1);
        loadBanks();
      },
    };
  })();
})();
