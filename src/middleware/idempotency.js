// Makes money-moving endpoints safe to retry. The client sends an `Idempotency-Key` header;
// a repeated key replays the stored response instead of repeating the action.
const crypto = require('crypto');
const db = require('../config/database');
const { AppError, asyncHandler } = require('../utils/errors');

module.exports = asyncHandler(async (req, res, next) => {
  const key = req.get('idempotency-key');
  if (!key || key.length > 100) throw new AppError(400, 'A valid Idempotency-Key header is required');
  const hash = crypto.createHash('sha256').update(JSON.stringify({ m: req.method, p: req.originalUrl, b: req.body })).digest('hex');

  // Atomic claim: only one concurrent request can insert the key.
  const claimed = await db.query(
    `INSERT INTO idempotency_keys(key, user_id, scope, request_hash, expires_at)
     VALUES ($1,$2,$3,$4, now() + interval '24 hours') ON CONFLICT (key, user_id) DO NOTHING RETURNING key`,
    [key, req.user.id, `${req.method} ${req.originalUrl}`, hash]);

  if (!claimed.rowCount) {
    const { rows: [row] } = await db.query('SELECT * FROM idempotency_keys WHERE key = $1 AND user_id = $2', [key, req.user.id]);
    if (row.request_hash !== hash) throw new AppError(422, 'Idempotency key was already used with a different request');
    if (row.response_status) return res.status(row.response_status).json(row.response_body); // replay
    throw new AppError(409, 'A request with this key is still being processed');
  }

  // Capture the response so a retry can replay it. 5xx results are not stored so the client may retry.
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    const sql = res.statusCode >= 500
      ? ['DELETE FROM idempotency_keys WHERE key=$1 AND user_id=$2', [key, req.user.id]]
      : ['UPDATE idempotency_keys SET response_status=$3, response_body=$4 WHERE key=$1 AND user_id=$2', [key, req.user.id, res.statusCode, body]];
    db.query(...sql).catch((e) => console.error('idempotency store failed', e.message));
    return originalJson(body);
  };
  next();
});
