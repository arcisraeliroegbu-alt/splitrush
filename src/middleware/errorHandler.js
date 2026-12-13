// Central error responses. Expected AppErrors show their message; unexpected errors are logged and hidden.
const { AppError } = require('../utils/errors');
const monitoring = require('../monitoring');

const notFound = (req, res, next) => next(new AppError(404, 'Route not found'));

// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, next) => {
  if (err instanceof AppError) {
    if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
    return res.status(err.status).json({ error: err.message, code: err.code, details: err.details });
  }
  // A request body the JSON parser refused (bad JSON, too large, wrong charset): the client's mistake, so
  // a 4xx, and never logged: the raw body can hold a password (security audit L1).
  if (err.type && typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
    const messages = {
      'entity.parse.failed': ['The request body is not valid JSON.', 'BAD_JSON'],
      'entity.too.large': ['The request is too large.', 'TOO_LARGE'],
    };
    const [message, code] = messages[err.type] || ['The request could not be read.', 'BAD_REQUEST'];
    return res.status(err.status).json({ error: message, code });
  }
  if (err.code === '23505') return res.status(409).json({ error: 'Duplicate record', code: 'DUPLICATE' }); // unique violation
  if (err.code === '23514') return res.status(422).json({ error: 'Value violates a rule', code: 'CONSTRAINT' }); // CHECK violation
  // Never leak stack traces or SQL to clients, and never log request bodies.
  if (err && typeof err === 'object' && 'body' in err) delete err.body;
  console.error(err);
  // Reported with the route pattern (never ids, query strings or the body) and the member's id only.
  monitoring.captureError(err, {
    area: 'http', method: req.method, route: `${req.baseUrl || ''}${req.route ? req.route.path : ''}` || 'unmatched',
    user_id: req.user && req.user.id,
  });
  res.status(500).json({ error: 'Internal server error', code: 'INTERNAL' });
};
module.exports = { notFound, errorHandler };
