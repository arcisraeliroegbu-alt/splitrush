(() => {
  const csrfToken = () => document.cookie.split('; ').find((cookie) => cookie.startsWith('csrf_token='))?.split('=')[1] || '';
  const setStatus = (form, message, isError = false) => {
    const status = form.querySelector('[data-form-status]');
    if (!status) return;
    status.textContent = message;
    status.dataset.error = isError ? 'true' : 'false';
  };

  document.querySelectorAll('[data-evidence-list]').forEach(async (list) => {
    try {
      const response = await fetch(list.dataset.evidenceList, { credentials: 'same-origin' });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Could not load evidence');
      list.replaceChildren();
      if (!body.length) {
        list.textContent = 'No evidence uploaded.';
        return;
      }
      body.forEach((file) => {
        const link = document.createElement('a');
        link.href = file.file_url;
        link.textContent = `${file.original_name} (${Math.ceil(file.file_size / 1024)} KB)`;
        link.rel = 'noopener';
        list.append(link);
      });
    } catch (error) {
      list.textContent = error.message;
    }
  });

  // Copy buttons (bank name, account number, account name on the withdrawals page).
  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-copy]');
    if (!button) return;
    const label = button.textContent;
    try { await navigator.clipboard.writeText(button.dataset.copy); button.textContent = 'Copied'; } catch { button.textContent = 'Select and copy'; }
    setTimeout(() => { button.textContent = label; }, 1500);
  });

  document.addEventListener('submit', async (event) => {
    const form = event.target.closest('[data-api-form]');
    if (!form) return;
    event.preventDefault();
    // A form that moves money asks first (e.g. "Confirm you have paid ₦5,000.00 to …?").
    if (form.dataset.confirm && !window.confirm(form.dataset.confirm)) return;
    const button = form.querySelector('button[type="submit"]');
    const originalText = button?.textContent;
    if (button) {
      button.disabled = true;
      button.textContent = 'Saving…';
    }
    setStatus(form, '');
    try {
      const formData = new FormData(form);
      let payload = formData;
      if (!form.hasAttribute('data-upload')) {
        payload = {};
        for (const element of Array.from(form.elements)) {
          if (!element.name || element.disabled || element.type === 'file') continue;
          if (element.dataset.boolean !== undefined) {
            payload[element.name] = Boolean(element.checked);
            continue;
          }
          if (element.dataset.array !== undefined) {
            if (element.checked) {
              payload[element.name] = payload[element.name] || [];
              payload[element.name].push(element.value);
            }
            continue;
          }
          if (element.type === 'checkbox' && !element.checked) continue;
          const value = String(element.value || '').trim();
          if (element.dataset.money !== undefined) {
            if (value) payload[element.name] = Math.round(Number(value) * 100);
          } else if (element.dataset.scale !== undefined) {
            if (value) payload[element.name] = Math.round(Number(value) * Number(element.dataset.scale) * 1e6) / 1e6;
          } else if (element.dataset.number !== undefined) {
            if (value) payload[element.name] = Number(value);
          } else if (value) {
            payload[element.name] = value;
          }
        }
      }
      const response = await fetch(form.dataset.endpoint, {
        method: form.dataset.method || 'POST',
        credentials: 'same-origin',
        headers: {
          'X-CSRF-Token': decodeURIComponent(csrfToken()),
          ...(form.hasAttribute('data-upload') ? {} : { 'Content-Type': 'application/json' }),
        },
        body: form.hasAttribute('data-upload') ? payload : JSON.stringify(payload),
      });
      const responseText = await response.text();
      let body = {};
      try { body = responseText ? JSON.parse(responseText) : {}; } catch { body = {}; }
      if (!response.ok) throw new Error(body.error || body.message?.error || 'The request could not be completed');
      if (form.hasAttribute('data-reload')) {
        window.location.reload();
        return;
      }
      setStatus(form, 'Saved.');
    } catch (error) {
      setStatus(form, error.message, true);
      if (button) {
        button.disabled = false;
        button.textContent = originalText;
      }
    }
  });
})();
