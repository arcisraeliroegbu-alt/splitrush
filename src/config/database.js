// PostgreSQL connection pool and the transaction helper used by every money/seat operation.
const { Pool, types } = require('pg');

// BIGINT (type id 20) arrives as a string by default. Money is stored as integer kobo and stays
// far below 2^53, so parsing to Number is safe and avoids string-math bugs.
types.setTypeParser(20, (v) => parseInt(v, 10));

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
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
