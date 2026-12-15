// Where to send someone after they log in: only SplitRush's own signed-in pages (/home…, /admin…)
// with a simple query string. Anything else (other sites, "//evil", odd characters) is refused, so
// the value can't be used as an open redirect. public/js/auth.js applies the same pattern.
const SAFE_RETURN_PATH = /^\/(home|admin)(\/[A-Za-z0-9_-]+)*\/?(\?[A-Za-z0-9_=&%.-]*)?$/;

const isSafeReturnPath = (value) => typeof value === 'string' && value.length <= 300 && SAFE_RETURN_PATH.test(value);

// The login URL for a page request: /?auth=login, plus &next=<page> when the page is safe to return to.
function loginUrlFor(originalUrl) {
  return isSafeReturnPath(originalUrl) ? `/?auth=login&next=${encodeURIComponent(originalUrl)}` : '/?auth=login';
}

// The "Verify your email" page for a page request, with the page to return to afterwards.
function verifyUrlFor(originalUrl) {
  return isSafeReturnPath(originalUrl) && !originalUrl.startsWith('/home/verify-email')
    ? `/home/verify-email?next=${encodeURIComponent(originalUrl)}` : '/home/verify-email';
}

// The admin sign-in code page (audit M-8), with the page to return to afterwards.
function adminCodeUrlFor(originalUrl) {
  return isSafeReturnPath(originalUrl) && !originalUrl.startsWith('/home/admin-code')
    ? `/home/admin-code?next=${encodeURIComponent(originalUrl)}` : '/home/admin-code';
}

module.exports = { adminCodeUrlFor, SAFE_RETURN_PATH, isSafeReturnPath, loginUrlFor, verifyUrlFor };
