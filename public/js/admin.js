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

  // Forms with [data-access-switch]: show only the access-details fields for the chosen method.
  // Hidden fieldsets are also disabled, so their fields are neither required nor sent. While a
  // member listing is being edited (data-no-access) none show: sellers manage their own details.
  function syncAccessFields(form) {
    const select = form.querySelector('[data-access-method]');
    if (!select) return;
    form.querySelectorAll('[data-access-for]').forEach((fieldset) => {
      const on = fieldset.dataset.accessFor === select.value && !form.dataset.noAccess;
      fieldset.hidden = !on;
      fieldset.disabled = !on;
    });
  }
  document.querySelectorAll('[data-access-switch]').forEach(syncAccessFields);
  document.addEventListener('change', (event) => {
    if (event.target.matches('[data-access-method]')) syncAccessFields(event.target.closest('form'));
  });

  // After a reload, say what just happened (e.g. "Saved changes to Netflix.").
  const FLASH_KEY = 'splitrush:admin-flash';
  const flash = (message) => { try { sessionStorage.setItem(FLASH_KEY, message); } catch { /* private mode */ } };
  (() => {
    let message = null;
    try { message = sessionStorage.getItem(FLASH_KEY); sessionStorage.removeItem(FLASH_KEY); } catch { /* private mode */ }
    const main = document.querySelector('.admin-main');
    if (!message || !main) return;
    const note = document.createElement('p');
    note.className = 'admin-flash';
    note.setAttribute('role', 'status');
    note.textContent = message;
    main.prepend(note);
  })();

  /* ---- Saved items: Edit loads an item into its section's own creation form ------------------------
     Form attributes: data-manage, data-endpoint (create), data-update-endpoint ("/api/…/:id"),
     data-update-method (default PATCH), data-title-target (id of the heading), data-create-title,
     data-edit-title ("{name}" is replaced), data-create-label / data-edit-label (submit button text).
     Inside the form: [data-create-only] fields are hidden and not sent while editing,
     [data-edit-only] fields only show while editing, [data-lock-on-edit] fields show but can't change
     (and are not sent), [data-optional-on-edit] fields stop being required, [data-edit-text="key"]
     shows item.text[key], [data-send-if-changed] fields are only sent if changed while editing,
     and a [data-edit-extra] fieldset is sent separately after the update
     (data-endpoint with ":id", data-method, data-upload for files) only when something is filled in.
     The item comes from the row's data-item JSON: { id, name, fields: {name: value}, labels, text,
     official }. It never contains passwords or other secrets.                                      */
  // Shows/hides a block and switches its controls on/off (a <fieldset> or a single control directly;
  // any other wrapper, like a <label>, through the controls inside it).
  const toggleBlock = (el, on) => {
    el.hidden = !on;
    if ('disabled' in el) el.disabled = !on;
    else el.querySelectorAll('input, select, textarea').forEach((control) => { control.disabled = !on; });
  };

  function setMode(form, item) {
    const editing = Boolean(item);
    form.dataset.editingId = editing ? item.id : '';
    if (!editing) delete form.dataset.editingId;
    Array.from(form.elements).forEach((el) => { delete el.dataset.initial; });   // set again by fill()
    form.querySelectorAll('[data-create-only]').forEach((el) => toggleBlock(el, !editing));
    form.querySelectorAll('[data-edit-only]').forEach((el) => toggleBlock(el, editing));
    form.querySelectorAll('[data-lock-on-edit]').forEach((el) => { el.disabled = editing; });
    form.querySelectorAll('[data-optional-on-edit]').forEach((el) => {
      if (el.dataset.wasRequired === undefined) el.dataset.wasRequired = el.required ? '1' : '';
      el.required = editing ? false : Boolean(el.dataset.wasRequired);
    });
    form.querySelectorAll('[data-edit-text]').forEach((el) => {
      el.textContent = editing ? ((item.text || {})[el.dataset.editText] || '') : '';
      el.hidden = !el.textContent;
    });
    if (editing && item.official === false) form.dataset.noAccess = '1'; else delete form.dataset.noAccess;
    const heading = form.dataset.titleTarget && document.getElementById(form.dataset.titleTarget);
    if (heading) heading.textContent = editing ? form.dataset.editTitle.replace('{name}', item.name) : form.dataset.createTitle;
    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.textContent = editing ? form.dataset.editLabel : form.dataset.createLabel;
    form.querySelectorAll('[data-edit-cancel]').forEach((button) => { button.hidden = !editing; });
    form.classList.toggle('is-editing', editing);
    document.querySelectorAll('.admin-item.is-editing').forEach((row) => row.classList.remove('is-editing'));
    syncAccessFields(form);
    setStatus(form, '');
  }

  function fill(form, item) {
    const values = item.fields || {};
    for (const el of Array.from(form.elements)) {
      if (!el.name || !(el.name in values) || el.closest('[data-edit-extra]') || el.type === 'file') continue;
      const value = values[el.name];
      if (el.dataset.array !== undefined) el.checked = [].concat(value || []).includes(el.value);
      else if (el.dataset.boolean !== undefined || el.type === 'checkbox') el.checked = Boolean(value);
      else {
        if (el.tagName === 'SELECT' && value && !Array.from(el.options).some((o) => o.value === String(value))) {
          el.add(new Option((item.labels || {})[el.name] || String(value), String(value)));   // e.g. an inactive category
        }
        el.value = value === null || value === undefined ? '' : String(value);
      }
      el.dataset.initial = el.type === 'checkbox' ? String(el.checked) : el.value;
    }
  }

  document.addEventListener('click', (event) => {
    const edit = event.target.closest('[data-edit-item]');
    if (edit) {
      const form = document.querySelector(edit.dataset.form);
      const row = edit.closest('[data-item]');
      if (!form || !row) return;
      const item = JSON.parse(row.dataset.item);
      form.reset();
      setMode(form, item);
      fill(form, item);
      syncAccessFields(form);
      row.classList.add('is-editing');
      form.closest('section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      const first = Array.from(form.elements).find((el) => el.name && !el.matches(':disabled') && el.type !== 'hidden' && !el.closest('[hidden]'));
      if (first) first.focus({ preventScroll: true });
      return;
    }
    const cancel = event.target.closest('[data-edit-cancel]');
    if (cancel) {
      const form = cancel.closest('form');
      form.reset();
      setMode(form, null);
    }
  });

  // Turns a form's enabled fields into the JSON body (see data-* rules above). `skipExtras` leaves out
  // fields of [data-edit-extra] blocks; `flat` ignores data-group (extras are sent on their own).
  function collect(form, elements, { skipExtras = false, flat = false } = {}) {
    const payload = {};
    for (const element of elements) {
      // :disabled also covers fields inside a disabled <fieldset> (element.disabled does not).
      if (!element.name || element.matches(':disabled') || element.type === 'file') continue;
      if (skipExtras && element.closest('[data-edit-extra]')) continue;
      // [data-send-if-changed]: while editing, sent only when the admin changed it (e.g. a listing's
      // status, which records a history row, or its profit %, which re-prices it).
      if (form.dataset.editingId && element.dataset.sendIfChanged !== undefined
          && (element.type === 'checkbox' ? String(element.checked) : element.value) === element.dataset.initial) continue;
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
      // data-raw keeps the text exactly as typed (passwords may start or end with a space).
      const value = element.dataset.raw !== undefined ? String(element.value || '') : String(element.value || '').trim();
      // data-group="x" sends the field inside an object: { x: { name: value } }.
      if (element.dataset.group && !flat) {
        if (value) {
          payload[element.dataset.group] = payload[element.dataset.group] || {};
          payload[element.dataset.group][element.name] = value;
        }
        continue;
      }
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
    return payload;
  }

  async function send(endpoint, method, body, upload) {
    const response = await fetch(endpoint, {
      method,
      credentials: 'same-origin',
      headers: {
        'X-CSRF-Token': decodeURIComponent(csrfToken()),
        ...(upload ? {} : { 'Content-Type': 'application/json' }),
      },
      body: upload ? body : JSON.stringify(body),
    });
    const responseText = await response.text();
    let parsed = {};
    try { parsed = responseText ? JSON.parse(responseText) : {}; } catch { parsed = {}; }
    if (!response.ok) throw new Error(parsed.error || parsed.message?.error || 'The request could not be completed');
    return parsed;
  }

  document.addEventListener('submit', async (event) => {
    const form = event.target.closest('[data-api-form]');
    if (!form) return;
    event.preventDefault();
    // A form that moves money asks first (e.g. "Confirm you have paid ₦5,000.00 to …?").
    if (form.dataset.confirm && !window.confirm(form.dataset.confirm)) return;
    const button = form.querySelector('button[type="submit"]');
    if (button && button.disabled) return;                      // already sending
    const originalText = button?.textContent;
    if (button) {
      button.disabled = true;
      button.textContent = 'Saving…';
    }
    setStatus(form, '');
    const editingId = form.dataset.editingId;
    let mainDone = false;
    try {
      if (editingId) {
        // Update the existing record (same id), then any filled-in extras (logo, login details…).
        await send(form.dataset.updateEndpoint.replace(':id', editingId), form.dataset.updateMethod || 'PATCH',
          collect(form, Array.from(form.elements), { skipExtras: true }));
        mainDone = true;
        for (const extra of Array.from(form.querySelectorAll('[data-edit-extra]'))) {
          if (extra.matches(':disabled') || extra.closest('[hidden]')) continue;
          const fields = Array.from(extra.querySelectorAll('input, select, textarea'));
          const endpoint = extra.dataset.endpoint.replace(':id', editingId);
          if (extra.hasAttribute('data-upload')) {
            const file = fields.find((el) => el.type === 'file' && el.files && el.files.length);
            if (!file) continue;
            const data = new FormData();
            data.append(file.name, file.files[0]);
            await send(endpoint, extra.dataset.method || 'POST', data, true);
          } else {
            const body = collect(form, fields, { flat: true });
            if (!Object.keys(body).length) continue;           // nothing typed: keep what is saved
            await send(endpoint, extra.dataset.method || 'PUT', body);
          }
        }
        flash(`Saved changes to ${form.querySelector('[data-edit-name]')?.value || 'the item'}.`);
        window.location.reload();
        return;
      }
      const upload = form.hasAttribute('data-upload');
      await send(form.dataset.endpoint, form.dataset.method || 'POST', upload ? new FormData(form) : collect(form, Array.from(form.elements)), upload);
      if (form.hasAttribute('data-reload')) {
        if (form.hasAttribute('data-manage')) flash(`Created ${form.querySelector('[data-edit-name]')?.value || 'the item'}.`);
        window.location.reload();
        return;
      }
      setStatus(form, 'Saved.');
    } catch (error) {
      // If the main update went through but an extra failed, say so: the record did change.
      setStatus(form, mainDone ? `Changes saved, but: ${error.message}` : error.message, true);
      if (button) {
        button.disabled = false;
        button.textContent = originalText;
      }
    }
  });

  /* ---- Delete: a Yes/No dialog, then one request ---------------------------------------------------
     Buttons: data-delete-endpoint, data-delete-name. Nothing is sent until "Yes, delete" is pressed;
     both buttons are disabled while the request runs, so a double click can't send it twice. The
     server refuses anything still in use and says why (shown in the dialog).                      */
  let dialog = null;
  function deleteDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.className = 'admin-dialog';
    dialog.setAttribute('aria-labelledby', 'admin-dialog-title');
    const title = Object.assign(document.createElement('h2'), { id: 'admin-dialog-title', textContent: 'Delete this item?' });
    const text = Object.assign(document.createElement('p'), { className: 'admin-dialog__text' });
    const error = Object.assign(document.createElement('p'), { className: 'admin-status' });
    error.setAttribute('role', 'alert');
    const actions = Object.assign(document.createElement('div'), { className: 'admin-actions' });
    const no = Object.assign(document.createElement('button'), { type: 'button', className: 'button button--secondary', textContent: 'Cancel' });
    const yes = Object.assign(document.createElement('button'), { type: 'button', className: 'button button--danger', textContent: 'Yes, delete' });
    actions.append(no, yes);
    dialog.append(title, text, error, actions);
    document.body.append(dialog);
    no.addEventListener('click', () => dialog.close());
    yes.addEventListener('click', async () => {
      if (yes.disabled) return;
      yes.disabled = true; no.disabled = true;
      yes.textContent = 'Deleting…';
      error.textContent = '';
      try {
        await send(dialog.dataset.endpoint, 'DELETE', {});
        flash(`Deleted "${dialog.dataset.name}".`);
        window.location.reload();
      } catch (problem) {
        error.textContent = problem.message;
        error.dataset.error = 'true';
        yes.disabled = false; no.disabled = false;
        yes.textContent = 'Yes, delete';
      }
    });
    dialog.parts = { text, error, yes, no };
    return dialog;
  }
  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-delete-endpoint]');
    if (!button) return;
    const d = deleteDialog();
    d.dataset.endpoint = button.dataset.deleteEndpoint;
    d.dataset.name = button.dataset.deleteName;
    d.parts.text.textContent = `Are you sure you want to delete "${button.dataset.deleteName}"? This action may affect other records associated with this item.`;
    d.parts.error.textContent = '';
    d.parts.yes.disabled = false; d.parts.no.disabled = false;
    d.parts.yes.textContent = 'Yes, delete';
    d.showModal();
    d.parts.no.focus();                                        // the safe choice has focus
  });
})();
