// PostgreSQL connection pool and the transaction helper used by every money/seat operation.
const { Pool, types } = require('pg');

// BIGINT (type id 20) arrives as a string by default. Money is stored as integer kobo and stays
// far below 2^53, so parsing to Number is safe and avoids string-math bugs.
types.setTypeParser(20, (v) => parseInt(v, 10));

// Connection string from DATABASE_URL; SSL from APP_ENV / DATABASE_SSL (src/config/environment.js).
const pool = new Pool(require('./environment').poolConfig(process.env, { max: 20 }));
// An idle connection that breaks (database restart, network drop) emits 'error' on the pool; without a
// listener that would crash the server. The pool replaces the connection by itself.
pool.on('error', (err) => {
  console.error('[db] idle connection error', err.code || err.message);
  require('../monitoring').captureError(err, { area: 'database', op: 'idle_client' }, { key: 'db:idle', ms: 15 * 60 * 1000 });
});
const query = (text, params) => pool.query(text, params);

// Runs fn inside BEGIN/COMMIT. Any thrown error rolls everything back, so partial
// state (e.g. a payment recorded but no membership) can never persist.
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, withTransaction };
