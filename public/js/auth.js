(() => {
  const dialog = document.getElementById('auth');
  if (!dialog) return;
  const form = dialog.querySelector('.auth__form');
  const status = dialog.querySelector('.auth__status');
  const title = document.getElementById('auth-title');
  const sub = document.getElementById('auth-sub');
  const submit = dialog.querySelector('.auth__submit');
  let mode = 'signup';

  function setMode(next) {
    mode = next;
    const signup = mode === 'signup';
    dialog.dataset.mode = mode;
    title.textContent = signup ? 'Create your SplitRush account' : 'Welcome back';
    sub.textContent = signup ? 'Join a shared subscription or become a host.' : 'Log in to manage your seats and subscriptions.';
    submit.textContent = signup ? 'Get Started' : 'Log in';
    dialog.querySelectorAll('[data-for]').forEach((element) => {
      element.hidden = element.dataset.for !== mode;
    });
    status.textContent = '';
  }

  document.querySelectorAll('[data-auth]').forEach((trigger) => {
    trigger.addEventListener('click', (event) => {
      event.preventDefault();
      setMode(trigger.dataset.auth);
      dialog.showModal();
      document.body.classList.add('is-locked');
    });
  });
  dialog.querySelectorAll('[data-auth-switch]').forEach((trigger) => {
    trigger.addEventListener('click', () => setMode(trigger.dataset.authSwitch));
  });
  dialog.querySelectorAll('[data-auth-close]').forEach((trigger) => {
    trigger.addEventListener('click', () => dialog.close());
  });
  dialog.addEventListener('close', () => document.body.classList.remove('is-locked'));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    status.textContent = 'Please wait...';
    const data = Object.fromEntries(new FormData(form).entries());
    const csrf = document.cookie.split('; ').find((row) => row.startsWith('csrf_token='))?.split('=')[1];
    try {
      const endpoint = mode === 'signup' ? '/api/auth/register' : '/api/auth/login';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf || '' },
        body: JSON.stringify(mode === 'signup'
          ? { email: data.email, password: data.password, role: data.role }
          : { email: data.email, password: data.password }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.message || 'Request failed');
      if (mode === 'login') {
        window.location.reload();
      } else {
        status.textContent = 'Account created. Please log in.';
        setMode('login');
      }
    } catch (error) {
      status.textContent = error.message;
    }
  });
})();
