// /home/wallet-setup: phone number + Terms for the Paystack wallet account, then on to data-next.
// The server validates everything (POST /api/wallet/dedicated-account) and creates the account in the
// background, so this page never waits for Paystack.
(() => {
  const form = document.querySelector('[data-wallet-setup-form]');
  if (!form) return;
  const status = form.querySelector('[data-wallet-setup-status]');
  const phone = form.querySelector('[name="phone"]');
  const terms = form.querySelector('[name="termsAccepted"]');
  const submit = form.querySelector('[type="submit"]');
  // Only our own paths (the server already checked this value before rendering it).
  const next = /^\/[A-Za-z0-9/_?=&%.-]*$/.test(form.dataset.next || '') && !form.dataset.next.startsWith('//') ? form.dataset.next : '/home';
  const csrfToken = () => document.cookie.split('; ').find((c) => c.startsWith('csrf_token='))?.split('=')[1] || '';
  const normalize = (value) => {
    let digits = String(value || '').replace(/\D/g, '');
    if (digits.startsWith('234')) digits = digits.slice(3);
    if (digits.startsWith('0')) digits = digits.slice(1);
    return digits.slice(0, 10);
  };
  const setStatus = (message, state) => {
    status.textContent = message;
    if (state) status.dataset.state = state; else delete status.dataset.state;
  };

  if (phone) {
    phone.addEventListener('input', () => {
      phone.value = normalize(phone.value);
      phone.removeAttribute('aria-invalid');
    });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const body = {};
    if (phone) {
      const digits = normalize(phone.value);
      if (!/^[1-9][0-9]{9}$/.test(digits)) {
        phone.setAttribute('aria-invalid', 'true');
        setStatus('Enter a valid Nigerian phone number.', 'error');
        phone.focus();
        return;
      }
      body.phone = `+234${digits}`;
    }
    if (terms) {
      if (!terms.checked) {
        setStatus('Please agree to the Terms to create your wallet account.', 'error');
        terms.focus();
        return;
      }
      body.termsAccepted = true;
    }
    submit.disabled = true;
    setStatus('Setting up…');
    try {
      const response = await fetch('/api/wallet/dedicated-account', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': csrfToken() },
        body: JSON.stringify(body),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Your wallet account could not be set up. Try again.');
      setStatus('Done. Your account is being created; we’ll let you know when it’s ready.', 'success');
      window.setTimeout(() => window.location.assign(next), 900);
    } catch (error) {
      setStatus(error.message, 'error');
      submit.disabled = false;
    }
  });
})();
