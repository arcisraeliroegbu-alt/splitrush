// In-app notifications stored in the DB. `db` may be a pool or a transaction client, so the
// notification commits or rolls back together with the action that caused it.
async function notify(db, userId, type, message, data = {}) {
  await db.query('INSERT INTO notifications(user_id, type, message, data) VALUES ($1,$2,$3,$4)', [userId, type, message, data]);
  // Integration point: also send email/SMS/push here (e.g. via a queue) once a provider is chosen.
}
module.exports = { notify };
