// Verify your email (/home/verify-email): enter the 6-digit code emailed at sign-up. If no code is live
// (e.g. an older account, or the sign-up email failed), one is sent when the page opens. "Send a new code"
// waits 60 seconds between codes (the server enforces it too). On success: back to the page they wanted.
// The admin sign-in code page (/home/admin-code) uses the same form with its own data-send-url / data-check-url.
(() => {
  const form = document.querySelector('[data-verify-form]');
  if (!form) return;
  const csrfToken = () => document.cookie.split('; ').find((c) => c.startsWith('csrf_token='))?.split('=')[1] || '';
  const status = form.querySelector('[data-verify-status]');
  const sentLine = document.querySelector('[data-verify-sent]');
  const resend = document.querySelector('[data-verify-resend]');
  const input = form.code;
  const sendUrl = form.dataset.sendUrl || '/api/auth/email-verification/code';
  const checkUrl = form.dataset.checkUrl || '/api/auth/email-verification';
  let timer = null;

  const say = (message, state) => { status.textContent = message; if (state) status.dataset.state = state; else delete status.dataset.state; };
  async function post(url, body) {
    const response = await fetch(url, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': csrfToken() },
      body: JSON.stringify(body || {}),
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) { window.location.assign('/?auth=login'); throw new Error('Please sign in again.'); }
    if (!response.ok) throw Object.assign(new Error(typeof data.error === 'string' ? data.error : 'Something went wrong. Please try again.'), { code: data.code });
    return data;
  }
  function countdown(seconds) {
    clearInterval(timer);
    let left = Math.max(0, Number(seconds) || 0);
    const tick = () => {
      if (left <= 0) { clearInterval(timer); resend.disabled = false; resend.textContent = 'send a new code'; return; }
      resend.disabled = true;
      resend.textContent = `send a new code (in ${left}s)`;
      left -= 1;
    };
    tick();
    timer = setInterval(tick, 1000);
  }
  async function sendCode() {
    resend.disabled = true;
    try {
      const result = await post(sendUrl);
      sentLine.textContent = `${result.message} Enter it below to continue.`;
      say('', null);
      countdown(result.resendAfterSeconds || 60);
      input.focus();
    } catch (error) {
      if (error.code === 'ALREADY_VERIFIED') { window.location.assign(form.dataset.next || '/home'); return; }
      say(error.message, 'error');
      countdown(error.code === 'CODE_TOO_SOON' ? 60 : 0);
    }
  }

  input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, 6); });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!/^\d{6}$/.test(input.value)) { say('Enter the 6-digit code from the email.', 'error'); input.focus(); return; }
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await post(checkUrl, { code: input.value });
      say(form.dataset.success || 'Email verified. Taking you back…', 'success');
      window.location.assign(form.dataset.next || '/home');
    } catch (error) {
      input.value = '';
      say(error.message, 'error');
      input.focus();
      button.disabled = false;
    }
  });
  resend.addEventListener('click', sendCode);
  document.querySelector('[data-verify-signout]').addEventListener('click', async () => {
    try { await post('/api/auth/logout'); } catch { /* signed out anyway */ }
    window.location.assign('/');
  });

  if (form.dataset.codeSent === 'true') countdown(form.dataset.resendAfter); else sendCode();
})();
