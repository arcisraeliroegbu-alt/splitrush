// Validates req.body / req.query / req.params against a zod schema and replaces it with the cleaned data.
const { AppError } = require('../utils/errors');
module.exports = (schema, source = 'body') => (req, res, next) => {
  const result = schema.safeParse(req[source]);
  if (!result.success) return next(new AppError(400, 'Validation failed', 'VALIDATION', result.error.flatten()));
  req[source] = result.data; // unknown fields are stripped by the schemas
  next();
};
