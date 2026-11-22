// Writes an immutable audit record (table has an append-only trigger). `db` is a pool or a transaction client.
async function audit(db, { userId, action, entityType, entityId, details }) {
  await db.query(
    'INSERT INTO audit_logs(user_id, action, entity_type, entity_id, details) VALUES ($1,$2,$3,$4,$5)',
    [userId || null, action, entityType, entityId ? String(entityId) : null, details || {}]);
}
module.exports = { audit };
