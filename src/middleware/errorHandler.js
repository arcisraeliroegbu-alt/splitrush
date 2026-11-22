// Central error responses. Expected AppErrors show their message; unexpected errors are logged and hidden.
const { AppError } = require('../utils/errors');

const notFound = (req, res, next) => next(new AppError(404, 'Route not found'));

// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, next) => {
  if (err instanceof AppError) return res.status(err.status).json({ error: err.message, code: err.code, details: err.details });
  if (err.code === '23505') return res.status(409).json({ error: 'Duplicate record', code: 'DUPLICATE' }); // unique violation
  if (err.code === '23514') return res.status(422).json({ error: 'Value violates a rule', code: 'CONSTRAINT' }); // CHECK violation
  console.error(err); // never leak stack traces or SQL to clients
  res.status(500).json({ error: 'Internal server error', code: 'INTERNAL' });
};
module.exports = { notFound, errorHandler };
