// Role-based access control. Usage: authorize('admin') or authorize('sharer', 'admin').
const { AppError } = require('../utils/errors');
module.exports = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : next(new AppError(403, 'You do not have permission for this action'));
