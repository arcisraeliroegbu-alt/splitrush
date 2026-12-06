// Settings (/home/settings menu and /home/settings/<section> pages). Collects input and shows the server's answers; every rule is
// checked on the server (/api/settings/*). Nothing sensitive is stored in the browser: the account
// number and passwords live only in the open dialog and are cleared when it closes.
(() => {
  const root = document.querySelector('[data-settings]');
  if (!root || !window.SplitRushFlow) return;
  // Requests, form errors and "Confirm it's you" are shared with the Withdraw window (payout-flow.js).
  const { api, clearErrors, showError, fieldError, busy, wireConfirmBlocks } = window.SplitRushFlow;
  const FLASH_KEY = 'splitrush:settings-flash';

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
      dialog.querySelectorAll('input[type="password"], [name="accountNumber"], [name="code"], [inputmode="numeric"]').forEach((input) => { input.value = ''; });
      if (lastTrigger && document.contains(lastTrigger)) lastTrigger.focus();
    });
  });
  function openDialog(name, trigger) {
    const dialog = dialogs[name];
    if (!dialog) return;
    lastTrigger = trigger || null;
    dialog.querySelectorAll('form').forEach((form) => { if (name !== 'profile') form.reset(); clearErrors(form); });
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
  wireConfirmBlocks(document);
  // Returns true when confirmed; shows the error on the form otherwise.
  const confirmIt = (form, purpose) => window.SplitRushFlow.confirmIt(form, purpose, confirmMethod);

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

  // ---- Withdrawal PIN (Part 4A.6): set (confirm it's you), change (current PIN), reset (confirm it's
  // you: password + emailed code, or the code for Google-only accounts; pauses withdrawals) ----------
  document.querySelectorAll('.settings-pin').forEach((input) => {
    input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, input.maxLength > 0 ? input.maxLength : 4); });
  });
  const PIN_FIELD_CODES = { PIN_INVALID: 'pin', PIN_WEAK: 'pin', PIN_MISMATCH: 'confirmPin', PIN_WRONG: 'currentPin' };
  function pinForm(name, { purpose, url }) {
    const form = document.querySelector(`[data-form="${name}"]`);
    if (!form) return;
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      clearErrors(form);
      const len = form.pin.maxLength > 0 ? form.pin.maxLength : 4;
      const digits = new RegExp(`^\\d{${len}}$`);
      if (form.currentPin && !digits.test(form.currentPin.value)) return fieldError(form, 'currentPin', `Enter your current ${len}-digit PIN.`);
      if (!digits.test(form.pin.value)) return fieldError(form, 'pin', `Your PIN must be ${len} digits.`);
      if (form.pin.value !== form.confirmPin.value) return fieldError(form, 'confirmPin', "The PINs don't match.");
      const body = { pin: form.pin.value, confirmPin: form.confirmPin.value };
      if (form.currentPin) body.currentPin = form.currentPin.value;
      return busy(form.querySelector('[type="submit"]'), async () => {
        if (purpose && !(await confirmIt(form, purpose))) return;
        try {
          reloadWith((await api(url, 'POST', body)).message);
        } catch (error) {
          const field = PIN_FIELD_CODES[error.code];
          if (field) {
            form.querySelectorAll('.settings-pin').forEach((i) => { i.value = ''; });
            fieldError(form, field, error.message);
          } else if (error.code === 'PIN_LOCKED') reloadWith(error.message);
          else showError(form, error);
        }
      });
    });
  }
  pinForm('pin-set', { purpose: 'pin_set', url: '/api/settings/pin' });
  pinForm('pin-change', { url: '/api/settings/pin/change' });
  pinForm('pin-reset', { purpose: 'pin_reset', url: '/api/settings/pin/reset' });

  // The payout account (Settings → Payout account) is added or changed in the Withdraw window
  // (withdraw-window.js): info -> legal name -> emailed code -> bank details -> result. Reload after a save.
  document.addEventListener('splitrush:payout-account-saved', (event) => {
    const dialog = document.querySelector('[data-withdraw-window]');
    if (dialog) dialog.addEventListener('close', () => reloadWith((event.detail && event.detail.message) || ''), { once: true });
  });
})();
