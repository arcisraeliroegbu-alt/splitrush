// Error monitoring (Sentry). Off unless SENTRY_DSN is set; while off, the functions here do nothing.
// Nothing secret or personal is sent: no request bodies, cookies, headers or query
// strings; email addresses and long digit runs (account numbers, codes, phones) are masked; console
// output is not attached; only the user id (a UUID) identifies a member. See design/MONITORING.md.
const Sentry = require('@sentry/node');

const SEEN = Symbol('monitoring.captured');
const HOUR = 60 * 60 * 1000;
const lastSent = new Map();                       // throttle key -> time of the last report
let enabled = false;

// ---- Scrubbing ---------------------------------------------------------------------------------------
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const DIGITS_RE = /\d{6,}/g;                     // verification codes, account numbers, phone numbers
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const scrubText = (s) => (typeof s === 'string' ? s.replace(EMAIL_RE, '[email]').replace(DIGITS_RE, '[number]') : s);

// A URL without its query string or fragment, and with token-like path parts (reset links) removed.
function scrubUrl(u) {
  if (typeof u !== 'string') return u;
  const [path] = u.split(/[?#]/);
  return scrubText(path.split('/').map((part) => (part.length >= 24 && !UUID_RE.test(part) && /^[\w-]+$/.test(part) ? ':token' : part)).join('/'));
}

function scrubObject(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/pass|secret|token|key|code|pin|authorization|cookie|account_number|email|phone|bvn|nin/i.test(k)) continue;
    out[k] = typeof v === 'string' ? scrubText(v).slice(0, 300) : (typeof v === 'object' ? undefined : v);
  }
  return out;
}

function beforeBreadcrumb(crumb) {
  if (!crumb || crumb.category === 'console') return null;       // console lines may hold anything
  const out = { ...crumb };
  if (out.message) out.message = scrubUrl(out.message);
  if (out.data) {
    const data = { ...out.data };
    if (data.url) data.url = scrubUrl(data.url);
    delete data['http.query']; delete data['http.fragment'];
    out.data = data;
  }
  return out;
}

function beforeSend(event) {
  if (event.request) {
    event.request = { method: event.request.method, url: scrubUrl(event.request.url) };
  }
  event.user = event.user && event.user.id ? { id: String(event.user.id) } : undefined;
  if (event.message) event.message = scrubText(event.message);
  if (event.exception && Array.isArray(event.exception.values)) {
    event.exception.values = event.exception.values.map((v) => ({ ...v, value: scrubText(v.value) }));
  }
  if (event.extra) event.extra = scrubObject(event.extra);
  if (Array.isArray(event.breadcrumbs)) event.breadcrumbs = event.breadcrumbs.map(beforeBreadcrumb).filter(Boolean);
  return event;
}

// ---- Setup -------------------------------------------------------------------------------------------
function init() {
  const dsn = String(process.env.SENTRY_DSN || '').trim();
  if (enabled || !dsn) return enabled;
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT || require('./config/environment').appEnv(),
    release: process.env.SENTRY_RELEASE || `splitrush@${require('../package.json').version}`,
    sendDefaultPii: false,
    includeLocalVariables: false,
    maxBreadcrumbs: 30,
    beforeSend,
    beforeBreadcrumb,
    // An unhandled rejection still ends the process, as Node does without Sentry (only reported first).
    // No console breadcrumbs and no local variables: either could carry customer data.
    integrations: (defaults) => [
      ...defaults.filter((i) => !['OnUnhandledRejection', 'Console', 'LocalVariablesAsync', 'LocalVariables'].includes(i.name)),
      Sentry.onUnhandledRejectionIntegration({ mode: 'strict' }),
    ],
  });
  enabled = true;
  console.log(`Error monitoring on (Sentry, environment ${process.env.SENTRY_ENVIRONMENT || require('./config/environment').appEnv()})`);
  return true;
}

// Where reports go. Tests replace it with setSink() to see what would be sent.
let sink = (kind, payload, context) => {
  if (!enabled) return;
  Sentry.withScope((scope) => {
    for (const [k, v] of Object.entries(context)) {
      if (v === undefined || v === null || k === 'level') continue;
      if (k === 'user_id') scope.setUser({ id: String(v) });
      else scope.setTag(k, String(v).slice(0, 200));
    }
    if (kind === 'message') Sentry.captureMessage(payload, context.level || 'warning');
    else Sentry.captureException(payload);
  });
};
const setSink = (fn) => { const old = sink; sink = fn; return old; };

// throttle: { key, ms }: the same key is reported at most once per ms (a job failing every minute
// becomes one report an hour; the console still logs every failure).
function throttled(throttle) {
  if (!throttle || !throttle.key) return false;
  const last = lastSent.get(throttle.key);
  if (last && Date.now() - last < throttle.ms) return true;
  lastSent.set(throttle.key, Date.now());
  return false;
}

// Report an unexpected error once (the same error object rethrown to the error handler is not sent twice).
function captureError(error, context = {}, throttle) {
  if (error && typeof error === 'object') {
    if (error[SEEN]) return false;
    try { Object.defineProperty(error, SEEN, { value: true }); } catch { /* frozen: report anyway */ }
  }
  if (throttled(throttle)) return false;
  sink('exception', error, context);
  return true;
}

function captureMessage(message, context = {}, throttle) {
  if (throttled(throttle)) return false;
  sink('message', message, context);
  return true;
}

// One item of a background job failed and the job carried on (a refund credit, a reconciliation...):
// reported at most once an hour per job and operation; the console still logs each one.
const reportBackground = (error, job, op) => captureError(error, { area: 'job', job, op }, { key: `job:${job}:${op}`, ms: HOUR });

const flush = (ms = 2000) => (enabled ? Sentry.flush(ms) : Promise.resolve(true));
const isEnabled = () => enabled;
const resetThrottle = () => lastSent.clear();

module.exports = {
  init, captureError, captureMessage, reportBackground, flush, isEnabled, setSink, resetThrottle, HOUR,
  _private: { beforeSend, beforeBreadcrumb, scrubUrl, scrubText },
};
